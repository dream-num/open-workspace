import { currentRelays } from "./relay-settings.ts";
import { randomUUID } from "node:crypto";
import {
  CALL_DEFAULTS, actionOfSource, actionsOf, callAllows, callOver, kindOfSource,
  type CallAction, type JoinAnswer, type ListeningState, type MediaObjectBinding, type ProducerView, type TrackSource,
} from "@open-workspace/core/call";
import {
  CALL_CODECS, SIGNALING_ROUTE, supportedCodecs,
  type ConsumerDescription, type OwnMedia, type SignalingChange, type SignalingError, type SignalingRefusal, type SignalingSnapshot, type TransportDescription,
} from "@open-workspace/core/call-signaling";
import { CALL_AGENT_BOUNDS, type AgentBlock, type AgentState } from "@open-workspace/core/call-agent";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { MEDIA_RPC, type MediaConsumer, type MediaExitTarget, type MediaLease, type MediaDtlsParameters, type MediaEvent, type MediaRtpCapabilities, type MediaRtpParameters, type MediaSrtpParameters, type MediaTransport } from "@open-workspace/core/media-service";
import type { CallExits } from "@open-workspace/server-core/call-exits";
import type { CallMembership, RtcPermissions } from "@open-workspace/server-core/call-permissions";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import { putTimedEndpoint } from "./attendance.ts";
import { callView, listeningViews } from "./call-service.ts";
import { eventForOwner, pairOf } from "./media-cascade.ts";
import { boundClient, chooseMediaNode, unavailable, type MediaNodes } from "./media-cluster.ts";
import { MediaServiceError, mediaServiceClient, type MediaServiceClient } from "./media-client.ts";
import type { EndpointRecord, MediaObjectRecord, RoomBindingRecord, RtcRepository } from "./repository.ts";
import { iceServersFor } from "./turn.ts";

/*
 * A call's media, as the control plane holds it (R3; docs/requirements-rtc-meet.md, RTC-015, RTC-018 to RTC-021,
 * RTC-024, RTC-030, RTC-034). The media service forwards the packets; this decides what may exist there, records it,
 * and makes the service match.
 *
 * - The database is the authority (section 2). A room's binding and every transport, producer and consumer is a row,
 *   written as an intent before the media service is asked and confirmed when it answered. A request whose answer was
 *   lost is looked up by its operation, never assumed to have failed (RTC-020).
 * - No request to the media service is made inside a transaction: a transaction holds the database's one writer.
 *   So every act is three steps: record the intent, ask the service, record what it answered. What changed in
 *   between, the call ended, the media was placed again, the endpoint left, is seen in the third step, and what
 *   the service made for nothing is closed there again.
 * - An object ends by being marked `closing` here first, at which moment nobody is shown it or may use it, and is
 *   then closed at the service; `reconcile` does that from the rows alone, so that it can be done again after any
 *   failure, by any process (RTC-020, RTC-025).
 * - Ids given to clients are these rows' ids. The service's handles stay here (RTC-015).
 * - Every act is checked again where it happens: the caller's membership and action by the permission service,
 *   the endpoint's connection epoch, the call's media epoch, and that the object named belongs to this call and,
 *   for anything but subscribing, to this endpoint (RTC-021, RTC-024).
 */

/** A refusal on the signaling channel: a standard code, and what exactly it was. */
export class SignalingFailure extends Error {
  readonly code: ErrorCode;
  readonly reason?: SignalingRefusal;
  readonly retryable?: boolean;
  constructor(code: ErrorCode, message: string, reason?: SignalingRefusal, retryable?: boolean) {
    super(message);
    this.code = code;
    if (reason) this.reason = reason;
    if (retryable !== undefined) this.retryable = retryable;
  }
  toError(): SignalingError {
    return { code: this.code, message: this.message, ...(this.reason ? { reason: this.reason } : {}), ...(this.retryable !== undefined ? { retryable: this.retryable } : {}) };
  }
}
const gone = (what = "media object") => new SignalingFailure("not_found", `There is no such ${what} in this call for you.`);
const staleEpoch = () => new SignalingFailure("conflict", "This call's media was placed again. Ask for the current state.", "stale_epoch", true);
const staleSession = () => new SignalingFailure("forbidden", "A newer session of this device took over, or it left the call.", "stale_session");
const noMedia = () => new SignalingFailure("unavailable", "Audio and video are unavailable right now. Try again shortly.", "media_unavailable", true);

/** One open signaling session: the subject it was bound to when its grant was consumed, and nothing a message can change. */
export interface MediaSession {
  context: ExecutionContext;
  workspace: string;
  call: string;
  endpoint: string;
  participant: string;
  connectionEpoch: number;
}
/** What a watcher of a call compares its sessions with, read in one go. */
export interface CallMediaState {
  /** The agents in the call now, each with what its tile shows and the revision of that (AGH-101). */
  agents: { delegation: string; participant: string; state: AgentState; utterance?: string; blocked?: AgentBlock; revision: number }[];
  /** The agents hearing the room now, sent as a live message whenever it changes (AGH-111). */
  listening: ListeningState[];
  over: boolean;
  /** The epoch the call's media is at, and whether its room is placed there: a session negotiates once it is. */
  ready: boolean;
  mediaEpoch: number;
  mediaVersion: number;
  revision: number;
  /** The endpoints that may still act, with the connection epoch each is at. */
  endpoints: Map<string, number>;
}

type Stopped = "audio" | "video" | "screen";
export const stoppedKind = (source: TrackSource): Stopped => source === "microphone" ? "audio" : source === "camera" ? "video" : "screen";
const visible = (object: MediaObjectRecord) => object.state === "active" || object.state === "paused";
const live = (endpoint: EndpointRecord | undefined): endpoint is EndpointRecord => !!endpoint && endpoint.state !== "left";
const producerView = (object: MediaObjectRecord): ProducerView => ({
  id: object.id, participant: object.participant, endpoint: object.endpoint, source: object.source!, kind: kindOfSource(object.source!), paused: object.state === "paused",
});
/** How long a request about an agent's endpoint waits for the media service: a stop lands within five seconds, and a renewal every second. */
const AGENT_REQUEST_MS = 1000;
/** How long an intent may wait for its confirmation before `reconcile` takes it for abandoned, in milliseconds. */
const PENDING_MS = 30_000;

/** Read the room's changes once per signaling pass; only the receiving endpoint sees its own closed handles. */
export async function roomMediaChanges(repository: Pick<RtcRepository, "mediaObjectsSince">, workspace: string, call: string, oldest: number, state: Pick<CallMediaState, "mediaEpoch" | "mediaVersion">) {
  const rows = await repository.mediaObjectsSince(workspace, call, oldest);
  // Keep the read order even when a producer and its dependent objects closed in the same revision.
  const shared: number[] = [];
  const privateChanges = new Map<string, number[]>();
  for (const [index, row] of rows.entries()) {
    if (row.mediaEpoch !== state.mediaEpoch || row.version > state.mediaVersion) continue;
    if (row.kind === "producer") shared.push(index);
    else if (row.handle && !visible(row)) {
      const group = privateChanges.get(row.endpoint);
      if (group) group.push(index);
      else privateChanges.set(row.endpoint, [index]);
    }
  }
  return (endpoint: string, since: number, known: Set<string>): SignalingChange[] => {
    const changes: SignalingChange[] = [];
    const own = privateChanges.get(endpoint);
    const indices = own ? shared.concat(own).sort((a, b) => a - b) : shared;
    for (const index of indices) {
      const object = rows[index];
      if (object.version <= since) continue;
      if (object.kind === "producer" && visible(object)) {
        changes.push({ type: known.has(object.id) ? "producer.changed" : "producer.added", producer: producerView(object) });
        known.add(object.id);
      } else if (object.kind === "producer" && object.handle) {
        known.delete(object.id);
        changes.push({ type: "producer.removed", producer: object.id, reason: object.closeReason ?? "closed" });
      } else if (object.endpoint === endpoint && !visible(object) && object.handle) {
        // One's own objects that ended without one's asking: a transport whose connection the service lost, a consumer whose track is gone.
        if (object.kind === "consumer") changes.push({ type: "consumer.closed", consumer: object.id, producer: object.producer!, reason: object.closeReason ?? "closed" });
        else if (object.kind === "transport") changes.push({ type: "transport.closed", transport: object.id, reason: object.closeReason ?? "closed" });
      }
    }
    return changes;
  };
}

/** Keep device lease renewals below the signed RPC body limit even when many rooms share a machine.
 * Agents have a separate, shorter lease. An oversized room can span requests because the SFU extends
 * only the named endpoints and leaves other devices' leases unchanged.
 */
export function deviceLeaseBatches(rooms: Omit<MediaLease, "agents">[], seconds: number) {
  const batches: MediaLease[][] = [];
  const envelope = Buffer.byteLength(JSON.stringify({ seconds, rooms: [] }));
  let batch: MediaLease[] = [], bytes = envelope;
  function add(room: Omit<MediaLease, "agents">) {
    const size = Buffer.byteLength(JSON.stringify(room));
    if (size + envelope > MEDIA_RPC.bodyBytes) {
      const middle = Math.floor(room.endpoints.length / 2);
      if (!middle) throw new Error("A single device lease exceeds the media RPC limit.");
      add({ ...room, endpoints: room.endpoints.slice(0, middle) });
      add({ ...room, endpoints: room.endpoints.slice(middle) });
      return;
    }
    if (batch.length && bytes + 1 + size > MEDIA_RPC.bodyBytes) {
      batches.push(batch);
      batch = [];
      bytes = envelope;
    }
    bytes += size + (batch.length ? 1 : 0);
    batch.push(room);
  }
  for (const room of rooms) add(room);
  if (batch.length) batches.push(batch);
  return batches;
}

export interface CallMediaOptions {
  cluster?: MediaNodes;
  repository: RtcRepository;
  configuration: ConfigurationService;
  permissions: RtcPermissions;
  events: Pick<Events, "publish">;
  /** Clears what a host stopped, as the participant's own act, where the call's rules let them (RTC-012). */
  unstop(context: ExecutionContext, call: string, kind: Stopped): Promise<void>;
  log(error: unknown, message: string): void;
  now?: () => number;
  /** Replaces the client of the media service, for tests of this file alone. */
  client?: MediaServiceClient;
  /**
   * The endpoints of a call whose media may go on now, by the call's current admission (R4; RTC-025): what the lease
   * renews. Without it, every endpoint that has not left is renewed.
   */
  authorized?(workspace: string, call: string): Promise<string[]>;
}

export function createCallMedia({ repository, configuration, cluster, permissions, events, unstop, log, now = Date.now, client: fixed, authorized }: CallMediaOptions) {
  const listeners = new Set<(workspace: string, call: string) => void>();
  const poke = (workspace: string, call: string) => { for (const listener of [...listeners]) listener(workspace, call); };
  const placing = new Map<string, Promise<RoomBindingRecord | undefined>>();
  let cached: { key: string; client: MediaServiceClient } | undefined;
  // A boot id and an event sequence belong to one machine. A restart there must leave other rooms alone.
  const boots = new Map<string, string>();
  const nodeKey = (node?: string) => cluster ? node ?? "" : "";

  async function settings() {
    const secret = await configuration.secret("rtc.mediaSecret");
    if (!secret || Buffer.byteLength(secret) < MEDIA_RPC.secretBytes) return undefined;
    const timeoutMs = ((await configuration.value<number>("rtc.mediaTimeoutSeconds")) ?? 5) * 1000;
    return { secret, timeoutMs };
  }
  async function targets() {
    const config = await settings();
    return cluster && config ? cluster(config.secret, config.timeoutMs) : [];
  }
  async function service(node?: string): Promise<MediaServiceClient | undefined> {
    if (fixed) return fixed;
    if (cluster) return boundClient(await targets(), node);
    const url = await configuration.value<string>("rtc.mediaUrl");
    if (!url) return undefined;
    const config = await settings();
    if (!config) return undefined;
    const key = JSON.stringify([url, config]);
    if (cached?.key !== key) cached = { key, client: mediaServiceClient({ url, ...config }) };
    return cached.client;
  }
  const configured = async () => cluster ? !!await settings() : !!await service();
  async function required(node?: string) {
    const client = await service(node);
    if (!client) throw cluster ? unavailable() : noMedia();
    return client;
  }
  const leaseSeconds = async () => (await configuration.value<number>("rtc.mediaLeaseSeconds")) ?? CALL_DEFAULTS.leaseSeconds;
  /** The STUN and TURN servers for one endpoint, with a TURN credential made now (RTC-033). */
  async function iceServers(endpoint: string) {
    const relay = await currentRelays(configuration);
    return iceServersFor(relay.urls, relay.secret, endpoint, now(), relay.lifetime);
  }
  const system = (workspace: string): ExecutionContext => ({ workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "page", requestId: randomUUID() });

  /** Raises the call's media version, for a change the others in the call see. */
  async function touch(store: RtcRepository, workspace: string, call: string) {
    const binding = (await store.binding(workspace, call))!;
    await store.putBinding({ ...binding, version: binding.version + 1, updatedAt: now() });
    return binding.version + 1;
  }
  /**
   * Marks objects, and what hangs on them, as ending: a transport takes its producers and consumers, a producer
   * its consumers. `final` when the service has closed them already, or closes them with their room.
   */
  async function end(store: RtcRepository, workspace: string, call: string, objects: MediaObjectRecord[], reason: string, final: boolean) {
    if (!objects.length) return [];
    const open = await store.openMediaObjects(workspace, call);
    const byId = new Map(open.map(object => [object.id, object]));
    const dependents = new Map<string, MediaObjectRecord[]>();
    for (const object of open) {
      for (const parent of [object.transport, object.producer]) {
        if (!parent) continue;
        const group = dependents.get(parent);
        if (group) group.push(object);
        else dependents.set(parent, [object]);
      }
    }
    // A single stopped microphone can close thousands of subscriptions.
    const doomed = new Map<string, MediaObjectRecord>();
    const add = (object: MediaObjectRecord) => {
      if (doomed.has(object.id)) return;
      doomed.set(object.id, object);
      for (const other of dependents.get(object.id) ?? []) add(other);
    };
    for (const object of objects) { const current = byId.get(object.id); if (current) add(current); }
    const seen = [...doomed.values()].some(visible);
    const version = seen ? await touch(store, workspace, call) : undefined;
    const at = now();
    for (const object of doomed.values()) {
      if (object.state === "closing" && !final) continue;
      await store.putMediaObject({ ...object, state: final ? "closed" : "closing", closeReason: object.closeReason ?? reason,
        version: visible(object) ? version! : object.version, closedAt: object.closedAt ?? at });
    }
    return [...doomed.values()];
  }

  /** Whether the session may still act, and for which call, endpoint, participant and binding (RTC-021, RTC-034). */
  async function stand(store: RtcRepository, session: MediaSession, epoch?: number) {
    const call = await store.call(session.workspace, session.call);
    if (!call || callOver(call.state)) throw new SignalingFailure("not_found", "This call is over.", "stale_session");
    const endpoint = await store.endpoint(session.workspace, session.endpoint);
    if (!live(endpoint) || endpoint.call !== call.id || endpoint.participant !== session.participant || endpoint.connectionEpoch !== session.connectionEpoch) throw staleSession();
    const participant = await store.participant(session.workspace, session.participant);
    if (!participant || participant.call !== call.id || participant.user !== session.context.actor.id || participant.admission !== "admitted") throw staleSession();
    if (epoch !== undefined && epoch !== call.mediaEpoch) throw staleEpoch();
    const binding = await store.binding(session.workspace, session.call);
    if (!binding || binding.state !== "ready" || binding.mediaEpoch !== call.mediaEpoch) throw noMedia();
    return { call, endpoint, participant, binding };
  }
  type Standing = Awaited<ReturnType<typeof stand>>;
  /** One of the session's own objects, of this epoch, that can still be used. Anyone else's is not found (RTC-024). */
  async function owned(store: RtcRepository, session: MediaSession, standing: Standing, id: string, kind: MediaObjectRecord["kind"]) {
    const object = await store.mediaObject(session.workspace, id);
    if (!object || object.call !== session.call || object.endpoint !== session.endpoint || object.kind !== kind || !visible(object) || object.mediaEpoch !== standing.call.mediaEpoch) throw gone(kind);
    return object;
  }

  /** What the media service said, as the client is told it. A lost room or a newer epoch there places the call again. */
  function refusal(error: unknown, session: { workspace: string; call: string }, epoch: number): unknown {
    if (!(error instanceof MediaServiceError)) return error;
    if ((error.code === "not_found" && error.subject === "room") || error.code === "stale_epoch") {
      void place(session.workspace, session.call, { lostEpoch: epoch, reason: "room_lost" }).catch((failure) => log(failure, "Placing a call's media again failed"));
      return staleEpoch();
    }
    switch (error.code) {
      case "not_found": return gone();
      case "conflict": return new SignalingFailure("conflict", error.message, "limit");
      case "out_of_order": return new SignalingFailure("conflict", error.message, "out_of_order");
      case "unsupported_codec": return new SignalingFailure("unsupported", "This device has none of the codecs that track is sent in, and nothing converts it.", "unsupported_codec");
      case "invalid_request": return new SignalingFailure("invalid_input", error.message, "invalid_message");
      default:
        if (error.code === "unauthenticated") log(error, "The media service refused the workspace's secret");
        return noMedia();
    }
  }

  /**
   * Places a call's media: the binding at the call's epoch, made at the media service. With `lost`, the room of that
   * epoch is gone and the call moves to the next one, which closes everything of the old (RTC-019, RTC-020).
   */
  function place(workspace: string, callId: string, lost?: { lostEpoch: number; reason: string }): Promise<RoomBindingRecord | undefined> {
    const key = JSON.stringify([workspace, callId, lost?.lostEpoch]);
    const running = placing.get(key);
    if (running) return running;
    const work = (async () => {
      const single = cluster ? undefined : await required();
      for (let attempt = 0; ; attempt++) {
        // The first writer pins the target before room.create. Concurrent API processes retry that same intent.
        const prior = cluster && await repository.binding(workspace, callId);
        if (prior?.state === "ready" && prior.mediaEpoch !== lost?.lostEpoch) return prior;
        let target: Awaited<ReturnType<MediaNodes>>[number] | undefined;
        if (cluster && (prior?.state !== "placing" || prior.mediaEpoch === lost?.lostEpoch)) {
          const nodes = await targets();
          const candidates = lost?.reason === "node_lost" ? nodes.filter(node => node.id !== prior?.node) : nodes;
          target = (await chooseMediaNode(candidates)).node;
        }
        const binding = await repository.atomically(async (store) => {
          const call = await store.call(workspace, callId);
          if (!call || callOver(call.state)) return undefined;
          const current = await store.binding(workspace, callId);
          const stands = current && current.mediaEpoch === call.mediaEpoch && (current.state === "ready" || current.state === "placing") && lost?.lostEpoch !== current.mediaEpoch;
          if (stands || (current?.state === "ready" && lost?.reason === "epoch_behind")) return current;
          // Another API may have renewed the owner while this one probed a replacement.
          if (lost?.reason === "node_lost" && current?.state === "ready" && current.leaseExpiresAt > now()) return current;
          const mediaEpoch = call.mediaEpoch + 1;
          await store.putCall({ ...call, mediaEpoch, revision: call.revision + 1 });
          const next: RoomBindingRecord = { workspace, call: callId, provider: "mediasoup", mediaEpoch, state: "placing", operationId: randomUUID(), ...(target && { node: target.id }),
            version: (current?.version ?? 0) + 1, leaseExpiresAt: 0, updatedAt: now() };
          await store.putBinding(next);
          // Everything of the older epoch ends with its room: the service closes it when the new room is made.
          const at = now();
          for (const object of await store.openMediaObjects(workspace, callId)) {
            await store.putMediaObject({ ...object, state: "closed", closeReason: object.closeReason ?? "epoch", version: visible(object) ? next.version : object.version, closedAt: at });
          }
          await events.publish(system(workspace), "rtc.call.media", { call: callId, mediaEpoch, reason: lost?.reason ?? "placed" }, { subject: callId });
          return next;
        });
        if (!binding || binding.state === "ready") return binding;
        poke(workspace, callId);
        // Replacing one member of a pair must also retire the old room on a surviving member.
        // A newer placement is protected by the SFU's epoch check. Unreachable peers enforce their leases.
        if (cluster && prior && prior.mediaEpoch < binding.mediaEpoch && prior.node !== binding.node) {
          const pair = pairOf(prior.node);
          const previous = pair ? [pair.origin, pair.edge] : [prior.node];
          const retired = (await targets()).filter(node => previous.includes(node.id));
          await Promise.allSettled(retired.map(node => node.client.settled("room.close", {
            callId, epoch: prior.mediaEpoch, operationId: randomUUID(),
          })));
        }
        try {
          const client = single ?? (target && binding.node === target.id ? target.client : await required(binding.node));
          const room = await client.settled("room.create", { callId, epoch: binding.mediaEpoch, workspace, operationId: binding.operationId, leaseSeconds: await leaseSeconds() });
          if (!pairOf(binding.node)) boots.set(nodeKey(binding.node), room.bootId);
          const ready = await repository.atomically(async (store) => {
            const current = await store.binding(workspace, callId);
            // Another process confirmed it, or the call moved on while the service worked: what is there now stands.
            if (!current || current.operationId !== binding.operationId || current.state !== "placing") return current;
            const confirmed: RoomBindingRecord = { ...current, state: "ready", node: cluster ? binding.node : room.nodeId, boot: room.bootId, roomHandle: room.roomHandle,
              capabilities: room.routerRtpCapabilities, leaseExpiresAt: now() + await leaseSeconds() * 1000, updatedAt: now() };
            await store.putBinding(confirmed);
            return confirmed;
          });
          poke(workspace, callId);
          return ready?.state === "ready" ? ready : undefined;
        } catch (error) {
          // The service holds a newer epoch than the database, as after a restored backup: move past it.
          if (error instanceof MediaServiceError && error.code === "stale_epoch" && attempt < 3) { lost = { lostEpoch: binding.mediaEpoch, reason: "epoch_behind" }; continue; }
          throw error;
        }
      }
    })().finally(() => placing.delete(key));
    placing.set(key, work);
    return work;
  }

  /** Closes at the media service what the rows say is ending, and records that it is closed. Safe to do again. */
  async function flush(workspace: string, callId: string) {
    const [binding, open] = [await repository.binding(workspace, callId), await repository.openMediaObjects(workspace, callId)];
    const closing = open.filter((object) => object.state === "closing");
    if (!closing.length || !binding) return;
    const settled: MediaObjectRecord[] = [];
    // A room that is not there any more took them with it.
    if (binding.state !== "ready") settled.push(...closing);
    else {
      const client = await service(binding.node);
      if (!client) return;
      const closingIds = new Set(closing.map(object => object.id));
      const under = (object: MediaObjectRecord) => (object.transport && closingIds.has(object.transport)) || (object.producer && closingIds.has(object.producer));
      for (const object of closing) {
        if (object.mediaEpoch !== binding.mediaEpoch || under(object)) { settled.push(object); continue; }
        const at = { callId, epoch: object.mediaEpoch, endpointId: object.endpoint };
        try {
          let handle = object.handle;
          if (!handle) {
            // Its confirmation never came: what the operation made, if anything, is what has to be closed.
            const known = await client.call("operation.get", { operationId: object.id });
            const made = known.state === "done" ? known.response as Partial<MediaTransport & MediaConsumer & { producerHandle: string }> : undefined;
            handle = made?.transportHandle ?? made?.producerHandle ?? made?.consumerHandle;
          }
          if (handle) {
            if (object.kind === "transport") await client.call("transport.close", { ...at, transportHandle: handle });
            else if (object.kind === "producer") await client.call("producer.close", { ...at, producerHandle: handle });
            else await client.call("consumer.close", { ...at, consumerHandle: handle });
          }
          settled.push(object);
        } catch (error) {
          // Gone already, or gone with its room: closed is what was wanted. Out of reach: it stays `closing`, and is tried again.
          if (error instanceof MediaServiceError && (error.code === "not_found" || error.code === "stale_epoch")) settled.push(object);
          else if (!(error instanceof MediaServiceError)) throw error;
        }
      }
      // What hung on an object that could not be closed waits with it.
      for (let again = true; again;) {
        again = false;
        for (const object of [...settled]) {
          const waits = closing.some((other) => (other.id === object.transport || other.id === object.producer) && !settled.includes(other));
          if (waits) { settled.splice(settled.indexOf(object), 1); again = true; }
        }
      }
    }
    if (settled.length) await repository.atomically(async (store) => {
      for (const object of settled) {
        const current = await store.mediaObject(workspace, object.id);
        if (current?.state === "closing") await store.putMediaObject({ ...current, state: "closed" });
      }
    });
  }

  /**
   * Makes the media match the call (RTC-020, RTC-025): a call that is over loses its room; an endpoint that left, a
   * participant no longer admitted, a device that gave its publishing seat away, a source a host stopped or the rules
   * no longer allow, and an intent nobody confirmed, each lose their objects. Derived from the rows alone.
   */
  const reconciling = new Map<string, { again: boolean; done: Promise<void> }>();
  function reconcile(workspace: string, callId: string): Promise<void> {
    // One at a time per call in this process; what changed while one ran is seen by one more run after it.
    const key = JSON.stringify([workspace, callId]), running = reconciling.get(key);
    if (running) { running.again = true; return running.done; }
    const entry = { again: false, done: Promise.resolve() };
    entry.done = (async () => {
      try {
        do { entry.again = false; await reconcileOnce(workspace, callId); } while (entry.again);
      } finally { reconciling.delete(key); }
    })();
    reconciling.set(key, entry);
    return entry.done;
  }
  async function reconcileOnce(workspace: string, callId: string) {
    const outcome = await repository.atomically(async (store) => {
      const binding = await store.binding(workspace, callId);
      if (!binding || binding.state === "closed") return undefined;
      const call = await store.call(workspace, callId);
      if (!call || callOver(call.state)) {
        if (binding.state === "closing") return binding;
        const open = await store.openMediaObjects(workspace, callId);
        const version = open.some(visible) ? binding.version + 1 : binding.version;
        for (const object of open) await store.putMediaObject({ ...object, state: "closed", closeReason: object.closeReason ?? "ended", version: visible(object) ? version : object.version, closedAt: now() });
        const closing: RoomBindingRecord = { ...binding, state: "closing", operationId: randomUUID(), version, updatedAt: now() };
        await store.putBinding(closing);
        return closing;
      }
      if (binding.state !== "ready") return binding;
      const open = await store.openMediaObjects(workspace, callId);
      if (!open.length) return binding;
      const endpoints = new Map((await store.endpoints(workspace, callId)).map((endpoint) => [endpoint.id, endpoint]));
      const participants = new Map((await store.participants(workspace, callId)).map((participant) => [participant.id, participant]));
      const doomed = new Map<string, MediaObjectRecord[]>();
      for (const object of open) {
        if (object.state === "closing") continue;
        const endpoint = endpoints.get(object.endpoint), participant = participants.get(object.participant);
        const why = participant?.admission === "removed" ? "removed"
          : !live(endpoint) ? "left"
          : participant?.admission !== "admitted" ? "removed"
          : object.state === "pending" ? (now() - object.createdAt > PENDING_MS ? "abandoned" : undefined)
          : object.kind !== "producer" ? undefined
          : endpoint.mode !== "publish" ? "handover"
          : participant.stopped[stoppedKind(object.source!)] ? "stopped"
          : !callAllows(participant.role, actionOfSource(object.source!), call.policy) ? "policy" : undefined;
        if (!why) continue;
        const group = doomed.get(why);
        if (group) group.push(object);
        else doomed.set(why, [object]);
      }
      for (const [why, objects] of doomed) await end(store, workspace, callId, objects, why, false);
      return binding;
    });
    if (!outcome) return;
    poke(workspace, callId);
    if (outcome.state === "closing") {
      // Removal from the roster must not prevent the surviving peer from releasing its router.
      // Removed relay nodes reclaim their own rooms when renewals stop.
      const pair = cluster && pairOf(outcome.node);
      const clients = pair
        ? (await targets()).filter(node => node.id === pair.origin || node.id === pair.edge).map(node => node.client)
        : [await service(outcome.node)];
      const answers = await Promise.all(clients.map(async client => {
        if (!client) return false;
        try {
          await client.settled("room.close", { callId, epoch: outcome.mediaEpoch, operationId: outcome.operationId });
          return true;
        } catch (error) {
          if (!(error instanceof MediaServiceError)) throw error;
          return error.code === "stale_epoch" || error.code === "not_found";
        }
      }));
      // Rotate unreachable bindings behind other calls in the bounded sweep.
      const state = answers.every(Boolean) ? "closed" : "closing";
      await repository.atomically(async (store) => {
        const current = await store.binding(workspace, callId);
        if (current?.operationId === outcome.operationId && current.state === "closing") await store.putBinding({ ...current, state, updatedAt: now() });
      });
      return;
    }
    await flush(workspace, callId);
  }

  /** The three steps of making an object: the intent, the service, the confirmation. */
  async function make<Answer>(session: MediaSession, epoch: number, operationId: string, kind: MediaObjectRecord["kind"], shown: boolean,
    intent: (store: RtcRepository, standing: Standing) => Promise<Partial<MediaObjectRecord>>,
    ask: (client: MediaServiceClient, object: MediaObjectRecord, standing: Standing) => Promise<{ handle: string; state: "active" | "paused"; answer: Answer }>) {
    const { object, standing } = await repository.atomically(async (store) => {
      const standing = await stand(store, session, epoch);
      const known = await store.mediaObjectByOperation(session.workspace, session.call, session.endpoint, operationId);
      const fields = known?.state === "closed" || known?.state === "closing" ? undefined : await intent(store, standing);
      if (known) {
        // The same act again answers the object the first one made; another act under its key is refused.
        // Older consumers name only their producer. Its immutable source can be recovered on demand.
        const sameSource = fields && (known.source === fields.source || (known.kind === "consumer" && known.source === undefined));
        const same = fields && known.kind === kind && known.direction === fields.direction && sameSource && known.transport === fields.transport && known.producer === fields.producer;
        if (!same) throw new SignalingFailure("conflict", "This operation id was used for something else, or what it made is closed. Use a new one.");
        return { object: known, standing };
      }
      const object: MediaObjectRecord = { workspace: session.workspace, id: randomUUID(), call: session.call, endpoint: session.endpoint, participant: session.participant,
        mediaEpoch: standing.call.mediaEpoch, connectionEpoch: session.connectionEpoch, kind, state: "pending", connected: false, operationId,
        version: standing.binding.version, createdAt: now(), ...fields };
      await store.putMediaObject(object);
      return { object, standing };
    });
    let made: Awaited<ReturnType<typeof ask>>;
    try {
      made = await ask(await required(standing.binding.node), object, standing);
    } catch (error) {
      // A refusal means the service made nothing: the intent ends here. No answer at all leaves it for the same act again.
      if (object.state === "pending" && error instanceof MediaServiceError && error.code !== "unreachable" && error.code !== "unavailable" && error.code !== "capacity") {
        await repository.atomically(async (store) => {
          const current = await store.mediaObject(session.workspace, object.id);
          if (current?.state === "pending") await store.putMediaObject({ ...current, state: "closed", closeReason: "refused", closedAt: now() });
        });
      }
      throw refusal(error, session, epoch);
    }
    const confirmed = await repository.atomically(async (store) => {
      const current = await store.mediaObject(session.workspace, object.id);
      if (!current || current.state !== "pending") return current;
      const call = await store.call(session.workspace, session.call), endpoint = await store.endpoint(session.workspace, session.endpoint);
      const stands = call && !callOver(call.state) && call.mediaEpoch === current.mediaEpoch && live(endpoint) && endpoint.connectionEpoch === session.connectionEpoch;
      if (!stands) {
        // The call moved on while the service worked: what it made is of no use, and is closed again.
        const closing: MediaObjectRecord = { ...current, handle: made.handle, state: "closing", closeReason: "superseded", closedAt: now() };
        await store.putMediaObject(closing);
        return closing;
      }
      const active: MediaObjectRecord = { ...current, handle: made.handle, state: made.state, version: shown ? await touch(store, session.workspace, session.call) : current.version };
      await store.putMediaObject(active);
      return active;
    });
    if (!confirmed || !visible(confirmed)) {
      await flush(session.workspace, session.call).catch((error) => log(error, "Closing a media object failed"));
      throw confirmed?.mediaEpoch === standing.call.mediaEpoch ? staleSession() : staleEpoch();
    }
    if (shown) poke(session.workspace, session.call);
    return { object: confirmed, answer: made.answer };
  }

  /** Does something to one of the session's own objects at the service, between a check and a record of it. */
  async function act<T>(session: MediaSession, epoch: number, id: string, kind: MediaObjectRecord["kind"],
    ask: (client: MediaServiceClient, object: MediaObjectRecord, at: { callId: string; epoch: number; endpointId: string }) => Promise<T>,
    record?: (object: MediaObjectRecord) => Partial<MediaObjectRecord> | undefined, check?: (store: RtcRepository, object: MediaObjectRecord) => Promise<void>) {
    const { object, node } = await repository.atomically(async (store) => {
      const standing = await stand(store, session, epoch);
      const object = await owned(store, session, standing, id, kind);
      await check?.(store, object);
      return { object, node: standing.binding.node };
    });
    let answer: T;
    try { answer = await ask(await required(node), object, { callId: session.call, epoch: object.mediaEpoch, endpointId: session.endpoint }); } catch (error) {
      if (error instanceof MediaServiceError && error.code === "not_found" && error.subject !== "room") {
        // The service has it no longer: neither does the call.
        await repository.atomically((store) => end(store, session.workspace, session.call, [object], "lost", true));
        poke(session.workspace, session.call);
      }
      throw refusal(error, session, epoch);
    }
    if (record) {
      const changed = await repository.atomically(async (store) => {
        const current = await store.mediaObject(session.workspace, id);
        const change = current && visible(current) ? record(current) : undefined;
        if (!change) return false;
        const seen = current!.kind === "producer" && change.state !== undefined && change.state !== current!.state;
        await store.putMediaObject({ ...current!, ...change, version: seen ? await touch(store, session.workspace, session.call) : current!.version });
        return seen;
      });
      if (changed) poke(session.workspace, session.call);
    }
    return answer;
  }

  /** Ends objects of the session's own and closes them at the service. Ending what has ended already is done. */
  async function close(session: MediaSession, pick: (open: MediaObjectRecord[], store: RtcRepository) => Promise<MediaObjectRecord[]> | MediaObjectRecord[], reason: string) {
    await repository.atomically(async (store) => {
      const open = (await store.openMediaObjects(session.workspace, session.call, { endpoint: session.endpoint })).filter((object) => object.endpoint === session.endpoint);
      await end(store, session.workspace, session.call, await pick(open, store), reason, false);
    });
    poke(session.workspace, session.call);
    await flush(session.workspace, session.call);
  }

  async function snapshot(session: MediaSession, member: CallMembership, opening = false): Promise<SignalingSnapshot> {
    return repository.atomically(async (store) => {
      const { call, endpoint, participant, binding } = await stand(store, session);
      if (opening && endpoint.state === "reconnecting") {
        const grace = (await configuration.value<number>("rtc.reconnectGraceSeconds")) ?? CALL_DEFAULTS.reconnectGraceSeconds;
        const at = now();
        if (endpoint.seenAt + grace * 1000 <= at) throw new SignalingFailure("forbidden", "The device's reconnection grace expired.", "stale_session");
        await putTimedEndpoint(store, call, { ...endpoint, state: "connected", seenAt: at });
        call.revision++;
        await store.putCall(call);
        await events.publish(session.context, "rtc.endpoint.changed", { call: call.id, participant: participant.id, endpoint: endpoint.id, state: "connected", reason: "returned" }, { subject: call.id });
      }
      const objects = (await store.openMediaObjects(session.workspace, session.call, { endpoint: session.endpoint, includeProducers: true })).filter((object) => visible(object) && object.mediaEpoch === call.mediaEpoch);
      const mine = objects.filter((object) => object.endpoint === session.endpoint);
      const own: OwnMedia = {
        transports: mine.filter((object) => object.kind === "transport").map((object) => ({ id: object.id, direction: object.direction!, connected: object.connected })),
        producers: mine.filter((object) => object.kind === "producer").map((object) => ({ id: object.id, transport: object.transport!, source: object.source!, paused: object.state === "paused" })),
        consumers: mine.filter((object) => object.kind === "consumer").map((object) => ({ id: object.id, transport: object.transport!, producer: object.producer!, paused: object.state === "paused" })),
      };
      const may = (action: CallAction) => !action.startsWith("media.publish") ||
        (endpoint.mode === "publish" && !participant.stopped[action === "media.publishAudio" ? "audio" : action === "media.publishVideo" ? "video" : "screen"]);
      const listening = await listeningViews(store, session.workspace, session.call);
      return {
        call: callView(call, listening), you: { participant: session.participant, endpoint: session.endpoint, role: member.role, actions: actionsOf(member.role, call.policy).filter(may) },
        producers: objects.filter((object) => object.kind === "producer").map(producerView), own,
        mediaEpoch: call.mediaEpoch, mediaVersion: binding.version, routerRtpCapabilities: binding.capabilities ?? {},
        codecs: { audio: [...CALL_CODECS.audio], video: [...CALL_CODECS.video] },
      };
    });
  }

  /** What a media service reported on its own, applied by what it names: a second delivery changes nothing (RTC-018). */
  async function apply(event: MediaEvent) {
    if (event.type === "room.lost") {
      await place(event.workspace, event.callId, { lostEpoch: event.epoch, reason: event.reason });
      return;
    }
    const changed = await repository.atomically(async (store) => {
      const object = await store.mediaObjectByHandle(event.workspace, event.callId, event.handle);
      if (!object || object.state === "closed" || object.mediaEpoch !== event.epoch || object.endpoint !== event.endpointId) return false;
      // A failed sender closes only the origin's objects. Keep its intent until the edge acknowledges detach.
      const sender = object.kind === "transport" && object.direction === "send";
      const detach = sender && !!pairOf((await store.binding(event.workspace, event.callId))?.node);
      await end(store, event.workspace, event.callId, [object], event.reason, !detach);
      return { detach };
    });
    if (!changed) return;
    poke(event.workspace, event.callId);
    if (changed.detach) await flush(event.workspace, event.callId);
  }

  // The loop that reads what the media service reports, for as long as the module runs.
  const stopping = new AbortController();
  // A node outage may arm many room deadlines. Share one shutdown listener across them.
  const timers = new Set<() => void>();
  stopping.signal.addEventListener("abort", () => { for (const done of timers) done(); }, { once: true });
  const pause = (ms: number) => new Promise<void>((resolve) => {
    if (stopping.signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    timer.unref();
    function done() { clearTimeout(timer); timers.delete(done); resolve(); }
    timers.add(done);
  });
  async function pump(waitMs: number, node: string) {
    let cursor = 0, boot: string | undefined;
    let failures = 0;
    while (!stopping.signal.aborted) {
      const client = await service(node).catch(() => undefined);
      if (cluster && !client) return;
      if (!client) { await pause(5000); continue; }
      try {
        const asked = now();
        const read = await client.call("events.read", { ...(boot ? { bootId: boot } : {}), after: boot ? cursor : 0, waitMs }, { timeoutMs: waitMs + 5000, signal: stopping.signal });
        failures = 0;
        boots.set(node, read.bootId);
        if (read.bootId !== boot) { boot = read.bootId; cursor = 0; }
        for (const event of read.events) {
          let routed = event;
          if (cluster) {
            const binding = await repository.binding(event.workspace, event.callId);
            const owned = eventForOwner(binding?.node, node, event);
            if (!owned || binding?.mediaEpoch !== event.epoch) { cursor = event.sequence; continue; }
            routed = owned;
          }
          await apply(routed).catch((error) => log(error, "Applying a media service event failed"));
          cursor = Math.max(cursor, event.sequence);
        }
        // A service that answers at once instead of waiting must not make this spin.
        if (!read.events.length && now() - asked < Math.min(waitMs, 1000) / 2) await pause(Math.min(Math.max(waitMs, 50), 1000));
      } catch {
        failures++;
        await pause(Math.min(30_000, 1000 * 2 ** Math.min(failures, 5)));
      }
    }
  }
  async function followNodes(waitMs: number) {
    if (!cluster) return pump(waitMs, "");
    const readers = new Map<string, Promise<void>>();
    while (!stopping.signal.aborted) {
      for (const { id } of await targets().catch(() => [])) {
        if (readers.has(id)) continue;
        readers.set(id, pump(waitMs, id).finally(() => { readers.delete(id); boots.delete(id); }));
      }
      await pause(1000);
    }
    await Promise.all(readers.values());
  }
  let pumping: Promise<void> | undefined;

  /*
   * Exits to a recorder (R5; RTC-038), for the recording module through CALL_EXITS. They are not rows here: an exit
   * lives within its producer and its room, which these rows already own, and the recording module keeps the intent
   * and the operation of each. A request names the workspace's own track id; the producer's handle never leaves this
   * module, and the media service checks the target again.
   */
  const exitFailure = (error: unknown): unknown => {
    if (!(error instanceof MediaServiceError)) return error;
    switch (error.code) {
      case "forbidden": return new WorkspaceError("forbidden", "The media service does not send tracks to that address.");
      case "not_found": return new WorkspaceError("not_found", "That track or its room is gone.");
      case "stale_epoch": case "conflict": return new WorkspaceError("conflict", "The call's media changed. Read its tracks again.");
      default: return new WorkspaceError("unavailable", "The media service cannot be reached right now.");
    }
  };
  async function exitClient(workspace: string, callId: string, epoch: number) {
    const binding = cluster && await repository.binding(workspace, callId);
    if (cluster && binding?.mediaEpoch !== epoch) throw new MediaServiceError("stale_epoch", "The call moved to a new room.");
    const client = await service(binding?.node);
    if (cluster && !client) throw unavailable();
    if (!client) throw new WorkspaceError("not_configured", "This workspace has no media service, so calls have no media to record.");
    return client;
  }
  // An agent can still heartbeat while its local SFU is down. Verify the owner after its lease expires.
  async function ownerLost(binding: RoomBindingRecord) {
    if (!cluster || (binding.state !== "ready" && binding.state !== "placing")) return false;
    const deadline = binding.state === "ready" ? binding.leaseExpiresAt : binding.updatedAt + await leaseSeconds() * 1000;
    if (deadline > now()) return false;
    const client = await service(binding.node);
    if (!client) return true;
    try {
      await client.call("node.describe", {});
      return false;
    } catch (error) {
      if (error instanceof MediaServiceError && error.code === "unreachable") return true;
      throw error;
    }
  }

  // One failed renewal is not authority to move a room. Probe at the existing deadline,
  // instead of waiting up to another sweep interval after the lease has expired.
  const checks = new Map<string, Promise<void>>();
  function checkOwnerAtExpiry(binding: RoomBindingRecord) {
    const key = JSON.stringify([binding.workspace, binding.call, binding.mediaEpoch]);
    if (checks.has(key) || stopping.signal.aborted) return;
    const check = pause(Math.max(0, binding.leaseExpiresAt - now())).then(async () => {
      if (stopping.signal.aborted) return;
      const current = await repository.binding(binding.workspace, binding.call);
      if (current?.state !== "ready" || current.mediaEpoch !== binding.mediaEpoch || current.node !== binding.node) return;
      if (await ownerLost(current) && !stopping.signal.aborted) {
        await place(current.workspace, current.call, { lostEpoch: current.mediaEpoch, reason: "node_lost" });
      }
    }).catch(error => log(error, "Checking an expired media owner failed")).finally(() => checks.delete(key));
    checks.set(key, check);
  }

  const exits: CallExits = {
    async tracks(workspace, callId) {
      if (!await configured()) return undefined;
      const call = await repository.call(workspace, callId);
      if (!call) return { over: true, mediaEpoch: 0, ready: false, encryption: "transport", tracks: [] };
      const binding = await repository.binding(workspace, callId);
      const people = new Map((await repository.participants(workspace, callId)).map((participant) => [participant.id, participant]));
      const tracks = (await repository.openMediaObjects(workspace, callId))
        .filter((object) => object.kind === "producer" && visible(object) && object.mediaEpoch === call.mediaEpoch && object.source)
        .map((object) => {
          const person = people.get(object.participant);
          return { id: object.id, participant: object.participant, user: { id: person?.user ?? "", name: person?.name ?? "" }, endpoint: object.endpoint,
            source: object.source!, kind: kindOfSource(object.source!), paused: object.state === "paused", mediaEpoch: object.mediaEpoch };
        });
      // DTLS-SRTP protects media in transit, and the media service reads it: that is what makes server recording possible (RTC-035).
      return { over: callOver(call.state), mediaEpoch: call.mediaEpoch, ready: binding?.state === "ready" && binding.mediaEpoch === call.mediaEpoch, encryption: "transport", tracks };
    },
    async open(workspace, callId, exit) {
      const client = await exitClient(workspace, callId, exit.mediaEpoch);
      const object = await repository.mediaObject(workspace, exit.track);
      if (!object || object.call !== callId || object.kind !== "producer" || !visible(object) || object.mediaEpoch !== exit.mediaEpoch || !object.handle) {
        throw new WorkspaceError("not_found", "That track is no longer published in this call.");
      }
      try {
        const made = await client.settled("exit.create", { callId, epoch: exit.mediaEpoch, endpointId: exit.recorder, operationId: exit.operationId,
          producerHandle: object.handle, target: exit.target, ...(exit.srtp ? { srtp: exit.srtp } : {}) });
        return { exit: made.exitHandle, kind: made.kind, rtpParameters: made.rtpParameters, ...(made.sendSrtp && { sendSrtp: made.sendSrtp }) };
      } catch (error) { throw exitFailure(error); }
    },
    async resume(workspace, callId, recorder, epoch, exit) {
      try { await (await exitClient(workspace, callId, epoch)).call("exit.resume", { callId, epoch, endpointId: recorder, exitHandle: exit }); } catch (error) { throw exitFailure(error); }
    },
    async close(workspace, callId, recorder, epoch, exit) {
      try { await (await exitClient(workspace, callId, epoch)).call("exit.close", { callId, epoch, endpointId: recorder, exitHandle: exit }); } catch (error) {
        // Closing what is gone already is done.
        if (error instanceof MediaServiceError && (error.code === "not_found" || error.code === "stale_epoch")) return;
        throw exitFailure(error);
      }
    },
    async renew(workspace, callId, recorder, epoch, seconds) {
      try {
        const answer = await (await exitClient(workspace, callId, epoch)).call("lease.renew", { seconds, rooms: [{ callId, epoch, endpoints: [recorder] }] });
        return answer.missing.length === 0;
      } catch (error) { throw exitFailure(error); }
    },
    watch(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async exitAddresses() {
      if (cluster) {
        const nodes = await targets();
        const lists = await Promise.all(nodes.map(async ({ client }) => (await client.call("node.describe", {})).exits?.addresses ?? []));
        return lists[0]?.filter(address => lists.every(list => list.includes(address)));
      }
      const client = await service();
      if (!client) return undefined;
      try { return (await client.call("node.describe", {})).exits?.addresses; } catch (error) { throw exitFailure(error); }
    },
  };

  return {
    exits,
    onChange(listener: (workspace: string, call: string) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    reconcile, apply,
    /** Starts reading what the media service reports. */
    start(waitMs = 20_000) { pumping ??= followNodes(waitMs).catch((error) => log(error, "Reading the media service's events stopped")); },
    async close() { stopping.abort(); await Promise.all([pumping, ...checks.values()]); },

    /** A join's answer with the way to its media, once the call's room is placed and a grant is made (section 6.2). */
    async prepare(context: ExecutionContext, answer: JoinAnswer): Promise<JoinAnswer> {
      if (!answer.endpoint || !await configured()) return answer;
      try {
        if (!await place(context.workspace, answer.call.id)) return answer;
      } catch (error) {
        if (!(error instanceof MediaServiceError)) throw error;
        return { ...answer, media: { state: "unavailable", reason: "The media service cannot be reached right now. You are in the call; audio and video start once it answers." } };
      }
      const call = await repository.call(context.workspace, answer.call.id);
      if (!call) return answer;
      const listening = await listeningViews(repository, call.workspace, call.id);
      try {
        const grant = await permissions.issue(context, call.id, answer.endpoint);
        return { ...answer, call: callView(call, listening), grant, signaling: SIGNALING_ROUTE, iceServers: await iceServers(answer.endpoint), media: { state: "ready" } };
      } catch (error) {
        if (isWorkspaceError(error) && error.code === "not_configured") return { ...answer, call: callView(call, listening), media: { state: "not_configured", reason: error.message } };
        throw error;
      }
    },

    /** The ownership of a media object, as the permission service asks for it (RTC-024). */
    async mediaObject(workspace: string, call: string, id: string): Promise<MediaObjectBinding | undefined> {
      const object = await repository.mediaObject(workspace, id);
      if (!object || object.call !== call) return undefined;
      return { workspace, call, endpoint: object.endpoint, epoch: object.mediaEpoch, kind: object.kind, active: visible(object) };
    },

    /** What a call's watcher needs to know of it, read at once. */
    async state(workspace: string, callId: string): Promise<CallMediaState> {
      return repository.atomically(async (store) => {
        const call = await store.call(workspace, callId), binding = await store.binding(workspace, callId);
        const endpoints = new Map((await store.endpoints(workspace, callId)).filter(live).map((endpoint) => [endpoint.id, endpoint.connectionEpoch]));
        // A held agent shows as held whatever it was doing: it hears and notes, and neither speaks nor acts (AGH-175).
        const agents = (await store.callAgents(workspace, callId)).filter((agent) => agent.leftAt === undefined).map((agent) => ({
          delegation: agent.delegation, participant: agent.participant, state: agent.held && agent.state !== "blocked" ? "held" as const : agent.state, revision: agent.revision,
          ...(agent.utterance !== undefined && { utterance: agent.utterance }), ...(agent.blocked !== undefined && { blocked: agent.blocked }) }));
        const listening = call && !callOver(call.state) ? await listeningViews(store, workspace, callId) : [];
        return { agents, listening, over: !call || callOver(call.state), ready: !!call && binding?.state === "ready" && binding.mediaEpoch === call.mediaEpoch, mediaEpoch: call?.mediaEpoch ?? 0, mediaVersion: binding?.version ?? 0, revision: call?.revision ?? 0, endpoints };
      });
    },
    changesAfter: (workspace: string, call: string, oldest: number, state: CallMediaState) =>
      roomMediaChanges(repository, workspace, call, oldest, state),

    /**
     * Opens a session's media. A page that was loaded again has nothing left of what the endpoint had, so that is
     * closed; one that only lost its connection says `resume` and keeps it (RTC-034).
     */
    async open(session: MediaSession, member: CallMembership, resume: boolean): Promise<SignalingSnapshot> {
      if (!await configured()) throw noMedia();
      if (!resume) await close(session, (open) => open, "reconnected");
      return snapshot(session, member, true);
    },
    snapshot,
    async leave(session: MediaSession) { await close(session, (open) => open, "left"); },

    async createTransport(session: MediaSession, epoch: number, operationId: string, direction: "send" | "recv", rtpCapabilities?: MediaRtpCapabilities): Promise<TransportDescription> {
      await permissions.check(session.context, session.call, direction === "send" ? "call.join" : "media.subscribe");
      if (direction === "recv") {
        const codecs = supportedCodecs(rtpCapabilities);
        if (!rtpCapabilities || !codecs.audio.length && !codecs.video.length) {
          throw new SignalingFailure("unsupported", "This device has none of the codecs a call carries (Opus, VP8, H.264), so it cannot receive.", "unsupported_codec");
        }
      }
      const { object, answer } = await make<MediaTransport>(session, epoch, operationId, "transport", false, async (store, { endpoint }) => {
        if (direction === "send" && endpoint.mode !== "publish") throw new SignalingFailure("forbidden", "This device listens. Hand the call over to it to publish from it.");
        const open = await store.openMediaObjects(session.workspace, session.call, { endpoint: session.endpoint });
        if (open.some((other) => other.endpoint === session.endpoint && other.kind === "transport" && other.direction === direction && other.operationId !== operationId && other.state !== "closing")) {
          throw new SignalingFailure("conflict", `This device already has a ${direction === "send" ? "sending" : "receiving"} transport.`, "limit");
        }
        return { direction, ...(direction === "recv" ? { capabilities: rtpCapabilities } : {}) };
      }, async (client, row) => {
        const made = await client.settled("transport.create", { callId: session.call, epoch: row.mediaEpoch, endpointId: session.endpoint, direction, operationId: row.id });
        return { handle: made.transportHandle, state: "active", answer: made };
      });
      return { id: object.id, direction, iceParameters: answer.iceParameters, iceCandidates: answer.iceCandidates, dtlsParameters: answer.dtlsParameters };
    },
    async connectTransport(session: MediaSession, epoch: number, id: string, dtlsParameters: MediaDtlsParameters) {
      await permissions.check(session.context, session.call, "call.join");
      await act(session, epoch, id, "transport", (client, object, at) => client.call("transport.connect", { ...at, transportHandle: object.handle!, dtlsParameters }),
        () => ({ connected: true }));
    },
    async restartIce(session: MediaSession, epoch: number, id: string) {
      await permissions.check(session.context, session.call, "call.join");
      const restarted = await act(session, epoch, id, "transport", (client, object, at) => client.call("transport.restartIce", { ...at, transportHandle: object.handle! }));
      // A device that restarts ICE may have been in the call longer than its TURN credential lasts: it gets one made now.
      const servers = await iceServers(session.endpoint);
      return { iceParameters: restarted.iceParameters, ...(servers.length ? { iceServers: servers } : {}) };
    },

    async produce(session: MediaSession, epoch: number, operationId: string, input: { transport: string; source: TrackSource; rtpParameters: MediaRtpParameters; paused?: boolean }) {
      const action = actionOfSource(input.source);
      // Turning on again what a host stopped is the participant's own act, here, where the call's rules allow it.
      await unstop(session.context, session.call, stoppedKind(input.source)).catch((error) => {
        throw isWorkspaceError(error) && error.code === "forbidden" ? new SignalingFailure("forbidden", error.message, "stopped") : error;
      });
      await permissions.check(session.context, session.call, action);
      const { object } = await make(session, epoch, operationId, "producer", true, async (store, standing) => {
        // An agent participant never publishes audio over device signaling; only the server-managed voice entry speaks for an authorized agent (AGH-025).
        if (standing.participant.kind === "agent" || standing.endpoint.clientKind === "agent") {
          throw new SignalingFailure("forbidden", "An agent participant cannot publish media directly.");
        }
        if (standing.endpoint.mode !== "publish") throw new SignalingFailure("forbidden", "This device listens. Hand the call over to it to publish from it.");
        if (standing.participant.stopped[stoppedKind(input.source)]) throw new SignalingFailure("forbidden", "A host stopped this.", "stopped");
        const transport = await owned(store, session, standing, input.transport, "transport");
        if (transport.direction !== "send") throw new SignalingFailure("invalid_input", "A track is published on the sending transport.", "invalid_message");
        if (!transport.connected) throw new SignalingFailure("conflict", "Connect the transport before publishing on it.", "out_of_order");
        const open = await store.openMediaObjects(session.workspace, session.call, { endpoint: session.endpoint });
        if (open.some((other) => other.endpoint === session.endpoint && other.kind === "producer" && other.source === input.source && other.operationId !== operationId && other.state !== "closing")) {
          throw new SignalingFailure("conflict", `This device already publishes its ${input.source}.`, "limit");
        }
        return { source: input.source, transport: transport.id };
      }, async (client, row, standing) => {
        if (row.state !== "pending") return { handle: row.handle!, state: row.state === "paused" ? "paused" : "active", answer: undefined };
        const transport = (await repository.mediaObject(session.workspace, row.transport!))!;
        const made = await client.settled("producer.create", { callId: session.call, epoch: standing.call.mediaEpoch, endpointId: session.endpoint, operationId: row.id,
          transportHandle: transport.handle!, kind: kindOfSource(input.source), source: input.source, rtpParameters: input.rtpParameters, ...(input.paused ? { paused: true } : {}) });
        return { handle: made.producerHandle, state: input.paused ? "paused" : "active", answer: undefined };
      });
      return object.id;
    },
    async pauseProducer(session: MediaSession, epoch: number, id: string) {
      await permissions.check(session.context, session.call, "call.join");
      await act(session, epoch, id, "producer", (client, object, at) => client.call("producer.pause", { ...at, producerHandle: object.handle! }), () => ({ state: "paused" }));
    },
    async resumeProducer(session: MediaSession, epoch: number, id: string) {
      const object = await repository.mediaObject(session.workspace, id);
      // A track a host stopped is closed, not paused: there is nothing left to resume, whoever asks.
      if (!object || object.call !== session.call || object.endpoint !== session.endpoint || object.kind !== "producer" || !visible(object)) throw gone("producer");
      await permissions.check(session.context, session.call, actionOfSource(object.source!));
      await act(session, epoch, id, "producer", (client, row, at) => client.call("producer.resume", { ...at, producerHandle: row.handle! }), () => ({ state: "active" }));
    },
    async closeProducer(session: MediaSession, epoch: number, id: string) {
      await permissions.media(session.context, session.call, session.endpoint, id, "close").catch(async (error) => { if (!await ended(session, id, "producer")) throw error; });
      await repository.atomically(async (store) => { await stand(store, session, epoch); });
      await close(session, (open) => open.filter((object) => object.id === id && object.kind === "producer"), "closed");
    },

    async consume(session: MediaSession, epoch: number, operationId: string, input: { transport: string; producer: string }): Promise<ConsumerDescription> {
      // The receiver's right and the publisher's current state, both, and only for a track of this call (RTC-024).
      await permissions.media(session.context, session.call, session.endpoint, input.producer, "subscribe");
      const { object, answer } = await make<MediaConsumer & { source: ProducerView }>(session, epoch, operationId, "consumer", false, async (store, standing) => {
        const transport = await owned(store, session, standing, input.transport, "transport");
        if (transport.direction !== "recv") throw new SignalingFailure("invalid_input", "A track is received on the receiving transport.", "invalid_message");
        const producer = await store.mediaObject(session.workspace, input.producer);
        if (!producer || producer.call !== session.call || producer.kind !== "producer" || !visible(producer) || producer.mediaEpoch !== standing.call.mediaEpoch) throw gone("track");
        if (producer.endpoint === session.endpoint) throw new SignalingFailure("invalid_input", "A device does not receive its own track.", "invalid_message");
        const open = (await store.openMediaObjects(session.workspace, session.call, { endpoint: session.endpoint })).filter((other) => other.endpoint === session.endpoint && other.kind === "consumer" && other.state !== "closing" && other.operationId !== operationId);
        if (open.some((other) => other.producer === producer.id)) throw new SignalingFailure("conflict", "This device already receives that track.", "limit");
        // Videos shown at once are limited, cameras and screens counted apart (RTC-032, section 9.1).
        if (producer.source === "camera" || producer.source === "screen") {
          let count = 0;
          for (const other of open) {
            const source = other.source ?? (await store.mediaObject(session.workspace, other.producer!))?.source;
            if (source === producer.source) count++;
          }
          if (count >= CALL_DEFAULTS.videos) {
            throw new SignalingFailure("conflict", `A device receives at most ${CALL_DEFAULTS.videos} ${producer.source === "camera" ? "cameras" : "screens"} at once.`, "limit");
          }
        }
        return { transport: transport.id, producer: producer.id, source: producer.source };
      }, async (client, row, standing) => {
        const transport = (await repository.mediaObject(session.workspace, row.transport!))!, producer = (await repository.mediaObject(session.workspace, row.producer!))!;
        const made = await client.settled("consumer.create", { callId: session.call, epoch: standing.call.mediaEpoch, endpointId: session.endpoint, operationId: row.id,
          transportHandle: transport.handle!, producerHandle: producer.handle!, rtpCapabilities: transport.capabilities ?? {} });
        return { handle: made.consumerHandle, state: "paused", answer: { ...made, source: producerView(producer) } };
      });
      const source = answer.source;
      return { id: object.id, producer: source.id, participant: source.participant, endpoint: source.endpoint, source: source.source, kind: answer.kind, rtpParameters: answer.rtpParameters, paused: true };
    },
    async resumeConsumer(session: MediaSession, epoch: number, id: string) {
      await permissions.check(session.context, session.call, "media.subscribe");
      await act(session, epoch, id, "consumer", (client, object, at) => client.call("consumer.resume", { ...at, consumerHandle: object.handle! }), () => ({ state: "active" }),
        async (store, object) => {
          const transport = await store.mediaObject(session.workspace, object.transport!);
          if (!transport?.connected) throw new SignalingFailure("conflict", "Connect the receiving transport before resuming what it receives.", "out_of_order");
        });
    },
    async closeConsumer(session: MediaSession, epoch: number, id: string) {
      await repository.atomically(async (store) => { await stand(store, session, epoch); });
      const object = await repository.mediaObject(session.workspace, id);
      if (!object || object.call !== session.call || object.endpoint !== session.endpoint || object.kind !== "consumer") throw gone("consumer");
      await close(session, (open) => open.filter((other) => other.id === id), "closed");
    },

    /**
     * Renews the media authorization of every endpoint that may go on, in one request per media machine
     * (R4; RTC-025, section 9.1). An endpoint no longer admitted is left out, and the media service ends its media
     * when its lease runs out, whether or not the revocation itself ever reached it. A room the service does not hold
     * any more is placed again under a new epoch (RTC-019, RTC-020). Answers how many endpoints were renewed.
     */
    async renew(): Promise<number> {
      if (!await configured()) return 0;
      const groups = new Map<string, MediaLease[]>();
      const bound = new Map<string, RoomBindingRecord>();
      const keyOf = (call: string, epoch: number) => JSON.stringify([call, epoch]);
      for (const binding of await repository.bindings(["ready"], 1000)) {
        try {
          const endpoints = authorized ? await authorized(binding.workspace, binding.call)
            : (await repository.endpoints(binding.workspace, binding.call)).filter((endpoint) => live(endpoint) && endpoint.clientKind !== "agent").map((endpoint) => endpoint.id);
          const node = nodeKey(binding.node);
          const leases = groups.get(node) ?? [];
          leases.push({ callId: binding.call, epoch: binding.mediaEpoch, endpoints });
          groups.set(node, leases);
          bound.set(keyOf(binding.call, binding.mediaEpoch), binding);
        } catch (error) {
          // A call whose admission cannot be read now is not renewed: its media stops within the lease, as a revocation's would.
          log(error, "Reading who may keep a call's media failed");
        }
      }
      if (!groups.size) return 0;
      const seconds = await leaseSeconds();
      // An unresponsive node must not hold the next renewal of healthy nodes past their deadline.
      const batches = [...groups].flatMap(([node, rooms]) => deviceLeaseBatches(rooms, seconds).map(batch => ({ node, rooms: batch })));
      const answers = await Promise.all(batches.map(async ({ node, rooms }) => {
        try {
          const client = await required(node);
          const result = await client.call("lease.renew", { seconds, rooms }, cluster ? { timeoutMs: Math.floor(seconds * 1000 / 3) } : {});
          const missing = new Set(result.missing.map(room => keyOf(room.callId, room.epoch)));
          return { renewed: result.renewed, missing: rooms.filter(room => missing.has(keyOf(room.callId, room.epoch))) };
        } catch (error) {
          if (!cluster) throw error;
          log(error, "A media machine did not renew its rooms");
          for (const room of rooms) {
            const key = keyOf(room.callId, room.epoch);
            const binding = bound.get(key);
            if (binding) checkOwnerAtExpiry(binding);
            bound.delete(key);
          }
          return { renewed: 0, missing: [] };
        }
      }));
      const answer = { renewed: answers.reduce((count, result) => count + result.renewed, 0), missing: answers.flatMap(result => result.missing) };
      const at = now(), missing = new Set(answer.missing.map((room) => keyOf(room.callId, room.epoch)));
      await repository.atomically(async (store) => {
        for (const [key, binding] of bound) {
          if (missing.has(key)) continue;
          const fresh = await store.binding(binding.workspace, binding.call);
          if (fresh?.state === "ready" && fresh.mediaEpoch === binding.mediaEpoch) await store.putBinding({ ...fresh, leaseExpiresAt: at + seconds * 1000, updatedAt: at });
        }
      });
      for (const key of missing) {
        const binding = bound.get(key);
        if (binding) await place(binding.workspace, binding.call, { lostEpoch: binding.mediaEpoch, reason: "room_lost" }).catch((error) => log(error, "Placing a call's media again failed"));
      }
      return answer.renewed;
    },

    /** Tells this process's signaling sessions of a call to look at it now: for a change that is no media object's. */
    poke,
    /** Whether this deployment has a media service: an agent joins no call without one (AGH-105). */
    configured,
    /** Ensures the call's room is placed at the media service and returns its ready media epoch, or nothing if ended. */
    async ensureRoom(workspace: string, callId: string): Promise<number | undefined> {
      let binding = await repository.binding(workspace, callId);
      if (!binding || binding.state !== "ready") binding = await place(workspace, callId);
      return binding?.state === "ready" ? binding.mediaEpoch : undefined;
    },
    /**
     * Closes everything an endpoint the server holds has at the media service, in the calling process and at once
     * (AGH-004, AGH-302): a stop waits for no worker. A service out of reach is not waited for either: the endpoint's
     * own short lease ends it there. Answers whether the service was told.
     */
    async closeEndpoint(workspace: string, callId: string, endpoint: string): Promise<boolean> {
      const binding = await repository.binding(workspace, callId), client = await service(binding?.node);
      if (!client || binding?.state !== "ready") return false;
      try {
        // A time limit of its own, well inside the stop's five seconds, whatever rtc.mediaTimeoutSeconds says.
        await client.call("endpoint.close", { callId, epoch: binding.mediaEpoch, endpointId: endpoint }, { timeoutMs: AGENT_REQUEST_MS });
        return true;
      } catch (error) {
        if (!(error instanceof MediaServiceError)) throw error;
        if (error.code !== "not_found" && error.code !== "stale_epoch") log(error, "Closing an agent's endpoint at the media service failed; its lease ends it");
        return false;
      }
    },
    /**
     * Renews the lease of agents' endpoints in one call, which the media service holds to three seconds whatever is
     * asked (AGH-302). Whoever holds the call's voice session calls it every second; a call without a room is skipped.
     */
    async renewAgents(workspace: string, callId: string, endpoints: string[]): Promise<boolean> {
      const binding = await repository.binding(workspace, callId), client = await service(binding?.node);
      if (!client || binding?.state !== "ready" || !endpoints.length) return false;
      try {
        // Renewed every second for three: a renewal that waits longer than a second is of no use.
        const answer = await client.call("lease.renew", { seconds: CALL_AGENT_BOUNDS.agentMediaLeaseSeconds, rooms: [{ callId, epoch: binding.mediaEpoch, endpoints: [], agents: endpoints }] },
          { timeoutMs: AGENT_REQUEST_MS });
        return answer.missing.length === 0;
      } catch (error) {
        if (!(error instanceof MediaServiceError)) throw error;
        return false;
      }
    },

    /**
     * Opens a media entry for an agent's track (MA3; AGH-120, AGH-025): creates the entry at the media service and
     * records its producer row in `rtc_media_objects` so every participant subscribes and recorders record it.
     */
    async openEntry(workspace: string, callId: string, agent: { endpoint: string; participant: string }, input: {
      operationId: string;
      source: MediaExitTarget;
      trackSource: Extract<TrackSource, "microphone">;
      rtpParameters: MediaRtpParameters;
      srtp?: MediaSrtpParameters;
      allowAttendeeTurn?: boolean;
    }): Promise<{ mediaEpoch: number; entryHandle: string; producerId: string; target: MediaExitTarget; recvSrtp?: MediaSrtpParameters }> {
      if (!await configured()) throw new WorkspaceError("not_configured", "This workspace has no media service, so an agent cannot speak into a call.");
      let binding = await repository.binding(workspace, callId);
      if (!binding || binding.state !== "ready") binding = await place(workspace, callId);
      if (!binding || binding.state !== "ready") throw new WorkspaceError("unavailable", "The call's media room is not ready.");
      const client = await required(binding.node);
      const epoch = binding.mediaEpoch;
      const { object } = await repository.atomically(async (store) => {
        const call = await store.call(workspace, callId);
        if (!call || callOver(call.state)) throw new WorkspaceError("conflict", "This call has ended.");
        if (call.mediaEpoch !== epoch) throw new WorkspaceError("conflict", "The call's media was placed again.");
        const currentBinding = await store.binding(workspace, callId);
        if (!currentBinding || currentBinding.state !== "ready" || currentBinding.mediaEpoch !== epoch) throw new WorkspaceError("unavailable", "The call's media room is not ready.");
        const endpoint = await store.endpoint(workspace, agent.endpoint);
        if (!live(endpoint) || endpoint.call !== callId || endpoint.participant !== agent.participant || endpoint.clientKind !== "agent") throw new WorkspaceError("not_found", "This agent is not in the call.");
        const participant = await store.participant(workspace, agent.participant);
        if (!participant || participant.admission !== "admitted" || participant.kind !== "agent" || !participant.agent) throw new WorkspaceError("not_found", "This agent is not in the call.");
        const callAgent = await store.callAgent(workspace, callId, participant.agent.delegation);
        if (!callAgent || callAgent.leftAt !== undefined) throw new WorkspaceError("not_found", "This agent is not in the call.");
        if (callAgent.held) throw new WorkspaceError("conflict", "A host took over from the agent, so it is held and cannot speak.");
        // Only the hosting agent speaks on its own; an attending agent requires an explicit granted turn (AGH-025, AGH-192).
        if (callAgent.role !== "host" && !input.allowAttendeeTurn) {
          throw new WorkspaceError("forbidden", "Only the hosting agent speaks on its own; an attending agent may speak only when given the floor (AGH-025).");
        }
        if (participant.stopped[stoppedKind(input.trackSource)]) throw new WorkspaceError("forbidden", "A host stopped this agent's audio.");
        const endpoints = new Map((await store.endpoints(workspace, callId)).map((e) => [e.id, e]));
        const open = await store.openMediaObjects(workspace, callId);
        // Only one agent speaks in a call at a time (AGH-025), including in-flight pending entries.
        if (open.some((other) => other.kind === "producer" && (visible(other) || other.state === "pending") && other.source === input.trackSource && other.endpoint !== agent.endpoint && endpoints.get(other.endpoint)?.clientKind === "agent")) {
          throw new WorkspaceError("conflict", "Another agent already speaks in this call.");
        }
        const known = await store.mediaObjectByOperation(workspace, callId, agent.endpoint, input.operationId);
        if (known && known.kind === "producer" && known.source === input.trackSource && known.state !== "closing" && known.state !== "closed") return { object: known };
        // End any previous entry producer of this same agent endpoint before opening a fresh one.
        const stale = open.filter((other) => other.endpoint === agent.endpoint && other.kind === "producer" && other.source === input.trackSource && other.state !== "closing");
        if (stale.length) await end(store, workspace, callId, stale, "replaced", false);
        const created: MediaObjectRecord = {
          workspace, id: randomUUID(), call: callId, endpoint: agent.endpoint, participant: agent.participant,
          mediaEpoch: epoch, connectionEpoch: endpoint.connectionEpoch, kind: "producer", source: input.trackSource,
          state: "pending", connected: true, operationId: input.operationId, version: currentBinding.version, createdAt: now(),
        };
        await store.putMediaObject(created);
        return { object: created };
      });
      let made: { entryHandle: string; producerHandle: string; target: MediaExitTarget; recvSrtp?: MediaSrtpParameters };
      try {
        made = await client.settled("entry.create", {
          callId, epoch, endpointId: agent.endpoint, operationId: object.id,
          source: input.source, kind: "audio", trackSource: input.trackSource, rtpParameters: input.rtpParameters, ...(input.srtp ? { srtp: input.srtp } : {}),
        });
      } catch (error) {
        if (object.state === "pending" && error instanceof MediaServiceError && error.code !== "unreachable" && error.code !== "unavailable" && error.code !== "capacity") {
          await repository.atomically(async (store) => {
            const current = await store.mediaObject(workspace, object.id);
            if (current?.state === "pending") await store.putMediaObject({ ...current, state: "closed", closeReason: "refused", closedAt: now() });
          });
        }
        throw exitFailure(error);
      }
      const confirmed = await repository.atomically(async (store) => {
        const current = await store.mediaObject(workspace, object.id);
        if (!current) return undefined;
        if (current.state === "active" && current.handle === made.producerHandle) return current;
        if (current.state !== "pending") return current;
        const call = await store.call(workspace, callId), endpoint = await store.endpoint(workspace, agent.endpoint);
        const stands = call && !callOver(call.state) && call.mediaEpoch === current.mediaEpoch && live(endpoint);
        if (!stands) {
          const closing: MediaObjectRecord = { ...current, handle: made.producerHandle, state: "closing", closeReason: "superseded", closedAt: now() };
          await store.putMediaObject(closing);
          return closing;
        }
        const active: MediaObjectRecord = { ...current, handle: made.producerHandle, state: "active", version: await touch(store, workspace, callId) };
        await store.putMediaObject(active);
        return active;
      });
      if (!confirmed || !visible(confirmed)) {
        await client.call("entry.close", { callId, epoch, endpointId: agent.endpoint, entryHandle: made.entryHandle }).catch(() => undefined);
        await flush(workspace, callId).catch((error) => log(error, "Closing an agent's superseded media entry failed"));
        throw new WorkspaceError("conflict", "The call or agent moved on while opening the audio entry.");
      }
      poke(workspace, callId);
      return { mediaEpoch: epoch, entryHandle: made.entryHandle, producerId: confirmed.id, target: made.target, ...(made.recvSrtp && { recvSrtp: made.recvSrtp }) };
    },
    /** Closes an agent's media entry and removes its producer from the call. */
    async closeEntry(workspace: string, callId: string, endpoint: string, epoch: number, entryHandle: string, producerId?: string): Promise<void> {
      if (producerId) {
        await repository.atomically(async (store) => {
          const current = await store.mediaObject(workspace, producerId);
          if (current && visible(current)) await end(store, workspace, callId, [current], "closed", true);
        });
        poke(workspace, callId);
      }
      const binding = await repository.binding(workspace, callId);
      if (binding?.mediaEpoch !== epoch) return;
      const client = await service(binding.node);
      if (!client) return;
      try {
        await client.call("entry.close", { callId, epoch, endpointId: endpoint, entryHandle }, { timeoutMs: AGENT_REQUEST_MS });
      } catch (error) {
        if (error instanceof MediaServiceError && (error.code === "not_found" || error.code === "stale_epoch")) return;
        log(error, "Closing an agent's media entry failed");
      }
    },

    /** Reconciles the calls that have media and places again the ones whose room is gone (RTC-019). */
    async sweep() {
      for (const binding of await repository.bindings(["placing", "ready", "closing"], 200)) {
        try {
          await reconcile(binding.workspace, binding.call);
          const current = await repository.binding(binding.workspace, binding.call);
          const pair = pairOf(current?.node), expected = pairOf(current?.boot);
          const changed = (id: string, before?: string) => boots.has(id) && boots.get(id) !== before;
          const restarted = pair && expected ? changed(pair.origin, expected.origin) || changed(pair.edge, expected.edge)
            : changed(nodeKey(current?.node), current?.boot);
          if (current && await ownerLost(current)) {
            await place(binding.workspace, binding.call, { lostEpoch: current.mediaEpoch, reason: "node_lost" });
          } else if (current?.state === "placing") await place(binding.workspace, binding.call);
          else if (current?.state === "ready" && restarted) await place(binding.workspace, binding.call, { lostEpoch: current.mediaEpoch, reason: "node_restarted" });

        } catch (error) {
          if (!(error instanceof MediaServiceError) && !(error instanceof SignalingFailure)) log(error, "Reconciling a call's media failed");
        }
      }
    },
  };

  /** Whether one of the session's own objects has ended already: closing it again is then done, not refused. */
  async function ended(session: MediaSession, id: string, kind: MediaObjectRecord["kind"]) {
    const object = await repository.mediaObject(session.workspace, id);
    return !!object && object.call === session.call && object.endpoint === session.endpoint && object.kind === kind && !visible(object);
  }
}
export type CallMedia = ReturnType<typeof createCallMedia>;
