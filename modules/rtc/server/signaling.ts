import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Principal } from "@open-workspace/core/api";
import {
  actionOfSource, callAllows, callOver, kindOfSource, readSignalingRequest, SIGNALING_LIMITS, SIGNALING_PROTOCOL, SIGNALING_ROUTE, SIGNALING_VERSION,
  trackSources, type CallSnapshot, type SignalingErrorCode, type SignalingNoticeName, type SignalingReply, type SignalingRequest, type TrackSource,
} from "@open-workspace/core/call";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { contextFor } from "@open-workspace/server-core/capabilities";
import { acceptWebSocket, closeCodes, type WebSocketConnection } from "@open-workspace/server-core/websocket";
import { verifyGrant } from "./grant.ts";
import { MediaRefusal } from "./media.ts";
import type { CallRecord, EndpointRecord, ParticipantRecord } from "./repository.ts";
import type { CallService } from "./service.ts";

/*
 * The signaling gateway (RTC-021, RTC-023, RTC-024, RTC-029, RTC-030; section 6.2): one WebSocket per endpoint, opened
 * with the person's session and bound by a join grant to one organization, call, participant and endpoint. No message
 * changes that: a request that names another call or endpoint is refused, whatever it carries. Every media operation is
 * checked here, against the call's rules and the ownership of each transport and track, and again by the media service,
 * against its registry and the epoch (RAT-10).
 *
 * The client's own media never passes here: the gateway asks the media service to make transports, producers and
 * consumers, and the browser sends its packets to the media service directly, or through TURN.
 */

interface Session {
  id: string;
  websocket: WebSocketConnection;
  principal: Principal;
  context: ExecutionContext;
  workspace: string;
  call: string;
  participant: string;
  endpoint: string;
  connectionEpoch: number;
  /** The transports this session made, by id, and which way each carries media. */
  transports: Map<string, "send" | "recv">;
  /** Answers to the operations it made, so that one sent again is answered the same (RTC-018). */
  operations: Map<string, unknown>;
  tokens: number;
  refilled: number;
  refusedInARow: number;
  again(): Promise<Principal | undefined>;
  left: boolean;
  /** Between session.open and its answer: told nothing yet, since the answer's snapshot holds what it would be told. */
  opening?: boolean;
}

/** How often each session's person is asked about again, and the media's lease renewed. */
const RECHECK_MS = 2_000;
const PING_MS = 15_000;
/** Answers to operations remembered per session. */
const REMEMBERED = 200;

const pathOf = (url = "") => url.split("?")[0];
function fromOwnPage(request: IncomingMessage, page: string | undefined) {
  const origin = request.headers.origin;
  if (!origin) return true;
  if (origin === page) return true;
  const host = URL.canParse(origin) ? new URL(origin).host : undefined;
  const forwarded = String(request.headers["x-forwarded-host"] ?? "").split(",")[0].trim();
  return Boolean(host && (host === request.headers.host || host === forwarded));
}

const refusal = (code: SignalingErrorCode, message: string) => Object.assign(new Error(message), { signaling: code });
const codeOf = (error: unknown): SignalingErrorCode => {
  if (error instanceof MediaRefusal) return error.code;
  if (isWorkspaceError(error)) return error.code;
  return (error as { signaling?: SignalingErrorCode }).signaling ?? "internal";
};

export interface Signaling {
  /** The HTTP server's upgrade handler: takes the requests for the signaling route, and leaves the others. */
  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  /** How many sessions are open, by call, for the tests. */
  open(call?: string): number;
  close(): void;
}

export function createSignaling(options: {
  service: CallService;
  grantKey: Buffer;
  identify(request: IncomingMessage): Promise<Principal | undefined>;
  isOn(workspace: string): Promise<boolean>;
  /** How long the media service keeps an endpoint's media without the lease being renewed (RTC-025). */
  leaseSeconds(workspace: string): Promise<number>;
  page?: string;
  log?(error: unknown): void;
  /** Told of each request refused, as the end-to-end tests want to see. */
  refused?(method: string, code: SignalingErrorCode, message: string): void;
}): Signaling {
  const { service } = options;
  const { repository, media, now } = service.internals;
  const log = options.log ?? (() => {});
  const sessions = new Map<string, Session>();
  const byCall = (call: string) => [...sessions.values()].filter((session) => session.call === call && !session.left && !session.opening);

  function send(session: Session, message: SignalingReply | Record<string, unknown>) {
    session.websocket.send(JSON.stringify(message));
  }

  service.sessions.notify = (call, notice, payload, endpoints) => {
    const targets = byCall(call).filter((session) => !endpoints || endpoints.includes(session.endpoint));
    if (!targets.length) return;
    void repository.call(targets[0].workspace, call).then((record) => {
      for (const session of targets) {
        send(session, { version: SIGNALING_VERSION, notice: notice as SignalingNoticeName, callId: call, mediaEpoch: record?.media.epoch ?? 0, revision: record?.revision ?? 0, payload });
      }
    }).catch(log);
  };
  service.sessions.close = (call, endpoints, reason) => {
    for (const session of byCall(call).filter((entry) => endpoints.includes(entry.endpoint))) {
      session.left = true;
      session.websocket.close(closeCodes.normal, reason);
    }
  };

  /** The call's media, placed where it is not yet: its room's router capabilities, or why there is no media. */
  async function placeMedia(record: CallRecord): Promise<{ state: "ready" | "not_configured" | "unavailable"; reason?: string; rtpCapabilities?: unknown; epoch: number }> {
    if (!await media.settings()) return { state: "not_configured", reason: "No media service is set up, so this call carries no audio or video.", epoch: record.media.epoch };
    try {
      if (!record.media.room) await service.internals.rebuild(record.workspace, record.id, "placed");
      const placed = (await repository.call(record.workspace, record.id))!;
      const room = await media.call<{ room: string; rtpCapabilities: unknown }>("room.ensure", { call: placed.id, epoch: placed.media.epoch, operationId: `${placed.id}:room:${placed.media.epoch}` });
      // The service forgot the room it had, as one that restarted does: the media is placed again under a new epoch (RTC-020).
      if (room.room !== placed.media.room) {
        await service.internals.rebuild(placed.workspace, placed.id, "lost");
        const rebuilt = (await repository.call(placed.workspace, placed.id))!;
        const again = await media.call<{ rtpCapabilities: unknown }>("room.ensure", { call: rebuilt.id, epoch: rebuilt.media.epoch, operationId: `${rebuilt.id}:room:${rebuilt.media.epoch}` });
        return { state: "ready", rtpCapabilities: again.rtpCapabilities, epoch: rebuilt.media.epoch };
      }
      return { state: "ready", rtpCapabilities: room.rtpCapabilities, epoch: placed.media.epoch };
    } catch (error) {
      log(error);
      return { state: "unavailable", reason: error instanceof Error ? error.message : String(error), epoch: record.media.epoch };
    }
  }

  async function opened(session: Session, request: SignalingRequest): Promise<unknown> {
    const grant = request.payload.grant;
    if (typeof grant !== "string") throw refusal("invalid_input", "session.open carries the join grant.");
    const claims = verifyGrant(grant, options.grantKey, Math.floor(now() / 1000));
    // The grant is the subject's, for this call and this endpoint, in the organization the session works in (RAT-10).
    if (claims.sub !== session.principal.user.id || claims.org !== session.workspace || claims.call !== request.callId || claims.endpoint !== request.endpointId) {
      throw refusal("forbidden", "This join grant is not yours, or not for this call and device.");
    }
    if (!await repository.useGrant(claims.jti, claims.org, claims.exp * 1000, now())) throw refusal("unauthenticated", "This join grant was used already. Join the call again.");
    if (!await options.isOn(session.workspace)) throw refusal("not_enabled", "Your organization has turned calls off.");
    const { call, endpoint, participant } = await service.internals.connected(session.workspace, claims.call, claims.endpoint);
    if (participant.id !== claims.participant) throw refusal("forbidden", "This join grant is not for this participant.");
    // While it opens, the session hears nothing: placing the call's media for the first time would otherwise tell it to
    // set up again a media it has not set up yet.
    Object.assign(session, { call: call.id, participant: participant.id, endpoint: endpoint.id, connectionEpoch: endpoint.connectionEpoch, opening: true });
    try {
      return await openedFor(session, call, endpoint, participant);
    } finally {
      session.opening = false;
    }
  }

  async function openedFor(session: Session, call: CallRecord, endpoint: EndpointRecord, participant: ParticipantRecord) {
    // A newer session of the same endpoint takes its place: the old one goes (RTC-034).
    for (const other of byCall(call.id)) {
      if (other !== session && other.endpoint === endpoint.id) { other.left = true; other.websocket.close(closeCodes.normal, "replaced"); sessions.delete(other.id); }
    }
    // A session that opens again for the same endpoint, after a dropped connection or a refresh, starts its media
    // afresh: what the old session made is closed, so nothing is left behind or made twice (RTC-034).
    if (endpoint.connectionEpoch > 1) {
      const stale = (await repository.tracks(session.workspace, call.id)).filter((track) => track.endpoint === endpoint.id && track.state !== "closed");
      for (const track of stale) await repository.putTrack({ ...track, state: "closed" });
      for (const track of stale) service.sessions.notify(call.id, "producer.closed", { producer: track.id, participant: track.participant, source: track.source });
      if (call.media.room) await media.call("endpoint.close", { call: call.id, epoch: call.media.epoch, endpoint: endpoint.id }).catch(log);
    }
    const placed = await placeMedia(call);
    const snapshot = await service.snapshot(session.workspace, call.id, participant.id, endpoint.id);
    return { snapshot, connectionEpoch: endpoint.connectionEpoch, media: { state: placed.state, ...(placed.reason ? { reason: placed.reason } : {}), mediaEpoch: placed.epoch, rtpCapabilities: placed.rtpCapabilities ?? null } };
  }

  async function current(session: Session) {
    const call = await repository.call(session.workspace, session.call);
    if (!call || callOver(call.state)) throw refusal("precondition_failed", "This call has ended.");
    const participant = await repository.participant(session.workspace, session.participant);
    if (!participant || participant.admission !== "admitted") throw refusal("forbidden", "You are no longer admitted to this call.");
    const endpoint = await repository.endpoint(session.workspace, session.endpoint);
    if (!endpoint || endpoint.state === "left" || endpoint.connectionEpoch !== session.connectionEpoch) throw refusal("forbidden", "This device's session was replaced or ended. Join the call again.");
    return { call, participant, endpoint };
  }

  async function handle(session: Session, request: SignalingRequest): Promise<unknown> {
    if (request.method === "session.open") {
      if (session.endpoint) throw refusal("conflict", "This session is open already.");
      return opened(session, request);
    }
    if (!session.endpoint) throw refusal("unauthenticated", "Open the session with session.open and the join grant first.");
    // The connection is bound to its subject: no message names another call or endpoint (RTC-029).
    if (request.callId !== session.call || request.endpointId !== session.endpoint) throw refusal("forbidden", "This session belongs to another call or device.");
    if (request.method === "endpoint.leave") {
      session.left = true;
      await service.leave(session.context, session.call, session.endpoint);
      return { left: true };
    }
    const { call, participant, endpoint } = await current(session);
    if (request.method === "session.sync") return service.snapshot(session.workspace, call.id, participant.id, endpoint.id);
    // A command of an old media epoch acts on nothing of the new one (RTC-019).
    if (request.mediaEpoch !== call.media.epoch) throw refusal("stale_epoch", `The media of this call is at epoch ${call.media.epoch}. Set it up again.`);
    const payload = request.payload;
    const base = { call: call.id, epoch: call.media.epoch, endpoint: endpoint.id };
    const owned = (key: string) => {
      const id = payload[key];
      if (typeof id !== "string" || !session.transports.has(id)) throw refusal("forbidden", "That transport is not this device's.");
      return id;
    };
    const ownTrack = async (key: string) => {
      const id = payload[key];
      const track = typeof id === "string" ? (await repository.tracks(session.workspace, call.id)).find((entry) => entry.id === id) : undefined;
      if (!track || track.endpoint !== endpoint.id) throw refusal("forbidden", "That track is not this device's.");
      if (track.state === "closed") throw refusal("not_found", "That track was closed.");
      return track;
    };
    switch (request.method) {
      case "transport.create": {
        const direction = payload.direction;
        if (direction !== "send" && direction !== "recv") throw refusal("invalid_input", "direction is send or recv.");
        if (direction === "send" && endpoint.mode !== "publish") throw refusal("forbidden", "This device joined to listen: it sends no media.");
        const made = await media.call<{ id: string }>("transport.create", { ...base, operationId: `${endpoint.id}:${request.operationId}`, payload: { direction } });
        session.transports.set(made.id, direction);
        return made;
      }
      case "transport.connect":
        return media.call("transport.connect", { ...base, payload: { transport: owned("transportId"), dtlsParameters: payload.dtlsParameters } });
      case "transport.restartIce":
        return media.call("transport.restartIce", { ...base, payload: { transport: owned("transportId") } });
      case "producer.create": {
        const transport = owned("transportId");
        if (session.transports.get(transport) !== "send") throw refusal("forbidden", "Media is sent on a send transport.");
        const source = payload.source as TrackSource;
        if (!trackSources.includes(source)) throw refusal("invalid_input", `source is one of ${trackSources.join(", ")}.`);
        // A screen never poses as a camera, nor a camera as a microphone: the kind follows the source (RTC-011).
        if (payload.kind !== kindOfSource(source)) throw refusal("invalid_input", `A ${source} track is ${kindOfSource(source)}.`);
        if (endpoint.mode !== "publish") throw refusal("forbidden", "This device joined to listen: it sends no media.");
        if (!callAllows(participant.role, actionOfSource(source), call.policy)) throw refusal("forbidden", "The call's hosts do not let you share that now.");
        const made = await media.call<{ id: string }>("producer.create", {
          ...base, operationId: `${endpoint.id}:${request.operationId}`, payload: { transport, kind: payload.kind, rtpParameters: payload.rtpParameters, source },
        });
        const track = { id: randomUUID(), workspace: session.workspace, call: call.id, endpoint: endpoint.id, participant: participant.id, source, kind: kindOfSource(source), handle: made.id, mediaEpoch: call.media.epoch, state: "live" as const, createdAt: now() };
        await service.internals.change(async (store) => {
          await store.putTrack(track);
          // Turning one's own microphone on again is the participant's own act, within the rules (RTC-012).
          const kind = source === "microphone" ? "audio" : source === "camera" ? "video" : "screen";
          const fresh = await store.participant(session.workspace, participant.id);
          if (fresh?.stopped[kind]) await store.putParticipant({ ...fresh, stopped: { ...fresh.stopped, [kind]: false }, revision: fresh.revision + 1 });
        });
        service.sessions.notify(call.id, "producer.added", { producer: { id: track.id, participant: participant.id, endpoint: endpoint.id, source, kind: track.kind, paused: false } });
        return { id: made.id, track: track.id };
      }
      case "producer.pause":
      case "producer.resume":
      case "producer.close": {
        const track = await ownTrack("track");
        if (request.method === "producer.resume" && !callAllows(participant.role, actionOfSource(track.source), call.policy)) {
          throw refusal("forbidden", "The call's hosts do not let you share that now.");
        }
        if (request.method === "producer.close") {
          await service.internals.change(async (store, after) => service.internals.closeTrack(store, call, track, after));
          return { closed: true };
        }
        await media.call(request.method, { ...base, payload: { producer: track.handle } });
        const state = request.method === "producer.pause" ? "paused" : "live";
        await repository.putTrack({ ...track, state });
        service.sessions.notify(call.id, request.method === "producer.pause" ? "producer.paused" : "producer.resumed", { producer: track.id });
        return { state };
      }
      case "consumer.create": {
        const transport = owned("transportId");
        if (session.transports.get(transport) !== "recv") throw refusal("forbidden", "Media is received on a recv transport.");
        if (!callAllows(participant.role, "media.subscribe", call.policy)) throw refusal("forbidden", "You may not receive media in this call.");
        const id = payload.track;
        // Only a track of this call and its epoch, never one named by an id from elsewhere (RTC-024).
        const track = typeof id === "string" ? (await repository.tracks(session.workspace, call.id)).find((entry) => entry.id === id) : undefined;
        if (!track || track.state === "closed" || track.mediaEpoch !== call.media.epoch) throw refusal("not_found", "There is no such track in this call.");
        if (track.endpoint === endpoint.id) throw refusal("invalid_input", "A device does not receive its own track.");
        const made = await media.call<{ id: string; kind: string; rtpParameters: unknown }>("consumer.create", {
          ...base, operationId: `${endpoint.id}:${request.operationId}`, payload: { transport, producer: track.handle, rtpCapabilities: payload.rtpCapabilities },
        });
        return { id: made.id, track: track.id, kind: made.kind, rtpParameters: made.rtpParameters, source: track.source, participant: track.participant };
      }
      case "consumer.resume":
      case "consumer.pause":
      case "consumer.close": {
        const consumer = payload.consumerId;
        if (typeof consumer !== "string") throw refusal("invalid_input", "consumerId names the consumer.");
        return media.call(request.method, { ...base, payload: { consumer } });
      }
      default:
        throw refusal("unsupported", `${request.method} is not served here.`);
    }
  }

  function receive(session: Session, text: string) {
    // A token bucket: a client that sends too fast is refused, and one that keeps on is disconnected (RTC-029).
    const at = now();
    session.tokens = Math.min(SIGNALING_LIMITS.burst, session.tokens + ((at - session.refilled) / 1000) * SIGNALING_LIMITS.perSecond);
    session.refilled = at;
    const read = readSignalingRequest(text);
    if ("problem" in read) {
      if (read.requestId) send(session, { version: SIGNALING_VERSION, requestId: read.requestId, ok: false, error: { code: read.code, message: read.problem } });
      else session.websocket.close(closeCodes.policy, read.problem);
      return;
    }
    const { request } = read;
    if (session.tokens < 1) {
      session.refusedInARow += 1;
      send(session, { version: SIGNALING_VERSION, requestId: request.requestId, ok: false, error: { code: "too_many", message: "Too many requests. Wait a moment." } });
      if (session.refusedInARow > SIGNALING_LIMITS.burst) session.websocket.close(closeCodes.policy, "Too many requests.");
      return;
    }
    session.tokens -= 1;
    session.refusedInARow = 0;
    const key = request.operationId ? `${request.method}\n${request.operationId}` : undefined;
    if (key && session.operations.has(key)) {
      send(session, { version: SIGNALING_VERSION, requestId: request.requestId, ok: true, result: session.operations.get(key) });
      return;
    }
    void handle(session, request).then((result) => {
      if (key) {
        session.operations.set(key, result);
        if (session.operations.size > REMEMBERED) session.operations.delete(session.operations.keys().next().value!);
      }
      send(session, { version: SIGNALING_VERSION, requestId: request.requestId, ok: true, result });
    }, (error: unknown) => {
      const code = codeOf(error);
      if (code === "internal") log(error);
      else options.refused?.(request.method, code, error instanceof Error ? error.message : String(error));
      send(session, { version: SIGNALING_VERSION, requestId: request.requestId, ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } });
      // A session refused at its opening is ended: it is bound to nothing.
      if (request.method === "session.open" && !session.endpoint) session.websocket.close(closeCodes.policy, "refused");
    });
  }

  async function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on("error", () => socket.destroy());
    const own = fromOwnPage(request, options.page);
    const principal = own ? await options.identify(request).catch((error: unknown) => { log(error); return undefined; }) : undefined;
    if (socket.destroyed) return;
    const websocket = acceptWebSocket(request, socket, head, { protocols: [SIGNALING_PROTOCOL], maxMessageBytes: SIGNALING_LIMITS.bytes });
    if (!websocket) return;
    const refuse = (code: SignalingErrorCode, message: string) => {
      websocket.send(JSON.stringify({ version: SIGNALING_VERSION, notice: "endpoint.closed", callId: "", mediaEpoch: 0, revision: 0, payload: { reason: code, message } }));
      websocket.close(closeCodes.policy, message);
    };
    if (!own) return refuse("forbidden", "A page of another site cannot open the workspace's signaling.");
    if (!principal) return refuse("unauthenticated", "Sign in to join calls.");
    let context: ExecutionContext;
    try { context = contextFor(principal, request.headers.authorization ? "http" : "page"); } catch (error) { return refuse("forbidden", (error as Error).message); }
    const session: Session = {
      id: randomUUID(), websocket, principal, context, workspace: context.workspace, call: "", participant: "", endpoint: "", connectionEpoch: 0,
      transports: new Map(), operations: new Map(), tokens: SIGNALING_LIMITS.burst, refilled: now(), refusedInARow: 0, again: () => options.identify(request), left: false,
    };
    sessions.set(session.id, session);
    let answered = true;
    const pinging = setInterval(() => {
      if (!answered) return websocket.terminate();
      answered = false;
      websocket.ping();
    }, PING_MS);
    pinging.unref();
    websocket.on("pong", () => { answered = true; });
    websocket.on("message", (text) => receive(session, text));
    websocket.on("close", () => {
      clearInterval(pinging);
      sessions.delete(session.id);
      if (session.endpoint && !session.left) void service.internals.disconnected(session.workspace, session.call, session.endpoint, session.connectionEpoch).catch(log);
    });
  }

  /*
   * Each session's person is asked about again, and the media of the endpoints still entitled to it has its lease
   * renewed (RTC-025): someone signed out, suspended or removed is cut off here within seconds, and if a notice is
   * lost, or this process stops, the media service closes their media once the lease runs out.
   */
  let rechecking = false;
  const recheck = setInterval(() => {
    if (rechecking) return;
    rechecking = true;
    void (async () => {
      const calls = new Map<string, Session[]>();
      for (const session of sessions.values()) {
        if (!session.endpoint || session.left) continue;
        const principal = await session.again().catch(() => undefined);
        if (!principal || principal.workspace?.id !== session.workspace) {
          session.left = true;
          send(session, { version: SIGNALING_VERSION, notice: "endpoint.closed", callId: session.call, mediaEpoch: 0, revision: 0, payload: { reason: "revoked" } });
          session.websocket.close(closeCodes.policy, "revoked");
          await service.leave(session.context, session.call, session.endpoint).catch(log);
          continue;
        }
        calls.set(`${session.workspace}\n${session.call}`, [...calls.get(`${session.workspace}\n${session.call}`) ?? [], session]);
      }
      for (const [key, members] of calls) {
        const [workspace, callId] = key.split("\n");
        const call = await repository.call(workspace, callId);
        if (!call?.media.room || callOver(call.state)) continue;
        const participants = await repository.participants(workspace, callId);
        const entitled = members.filter((session) => participants.find((entry) => entry.id === session.participant)?.admission === "admitted");
        try {
          await media.call("endpoint.renew", { call: callId, epoch: call.media.epoch, payload: { endpoints: entitled.map((session) => session.endpoint), until: now() + (await options.leaseSeconds(workspace)) * 1000 } });
        } catch (error) {
          // The room is gone from the media service, as after it restarted: the media is placed again (RAT-17).
          if (error instanceof MediaRefusal && (error.code === "not_found" || error.code === "stale_epoch")) await service.internals.rebuild(workspace, callId, "lost").catch(log);
          else log(error);
        }
      }
    })().catch(log).finally(() => { rechecking = false; });
  }, RECHECK_MS);
  recheck.unref();

  return {
    upgrade(request, socket, head) {
      if (pathOf(request.url) !== SIGNALING_ROUTE) return false;
      void upgrade(request, socket, head).catch((error: unknown) => { log(error); socket.destroy(); });
      return true;
    },
    open: (call) => [...sessions.values()].filter((session) => session.endpoint && !session.left && (!call || session.call === call)).length,
    close() {
      clearInterval(recheck);
      for (const session of sessions.values()) session.websocket.close(closeCodes.goingAway, "The server is stopping.");
      sessions.clear();
    },
  };
}

export type { CallSnapshot };
