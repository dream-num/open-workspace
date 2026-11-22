import { randomUUID } from "node:crypto";
import {
  actionsOf, admissionTransitions, callAllows, callOver, defaultCallPolicy, hosts, JOIN_GRANT_AUDIENCE, kindOfSource, mayMove, SIGNALING_ROUTE,
  type AdmissionDecision, type AdmissionState, type CallAction, type CallOrigin, type CallPolicy, type CallSnapshot, type CallView, type EndpointMode,
  type IceServer, type InvitationView, type JoinAnswer, type ParticipantRole, type ParticipantView, type ProducerView, type PublishRule, type TrackSource,
} from "@open-workspace/core/call";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { CallOriginRules, Calls, JoinCall, StartCall } from "@open-workspace/server-core/calls";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { newGrantId, signGrant } from "./grant.ts";
import type { MediaProvider } from "./media.ts";
import type { CallRecord, EndpointRecord, InvitationRecord, ParticipantRecord, RtcRepository, TrackRecord } from "./repository.ts";

/*
 * Calls, run by their state machines (RTC-007 to RTC-018, RTC-022): starting and ringing, answering on the first of
 * one's devices, the waiting room, hosts' acts, leaving, ending, and the timers that end ringing, empty calls and lost
 * devices. Every change is made inside the repository's transaction with the business event it causes, so the event
 * is kept exactly when the change is; what the media service and the open signaling sessions must then do runs once
 * the transaction has committed (`after`).
 *
 * The origin's rules decide who may join (RTC-022). On top of them the call's own state holds: someone removed waits
 * to be let in again, a locked call lets nobody new in without a host, a full call refuses, and one person has one
 * publishing seat unless they hand the call over (RTC-013).
 */

/** The limits of section 9.1, as the organization's settings have them for one call. */
export interface CallLimits {
  participants: number; ringSeconds: number; emptyGraceSeconds: number; reconnectGraceSeconds: number; seatsPerAccount: number; joinGrantSeconds: number;
}

/** What the signaling gateway is told to do once a change has committed. */
export interface SessionHooks {
  /** Sends a notice to the open sessions of a call: all of them, or those of some endpoints. */
  notify(call: string, notice: string, payload: Record<string, unknown>, endpoints?: string[]): void;
  /** Ends the sessions of these endpoints, telling them why. */
  close(call: string, endpoints: string[], reason: string): void;
}

export interface CallServiceOptions {
  repository: RtcRepository;
  media: MediaProvider;
  events?: Events;
  memberships?: Memberships;
  limits(workspace: string): Promise<CallLimits>;
  iceServers(user: string): Promise<IceServer[]>;
  grantKey: Buffer;
  now?: () => number;
  log?(error: unknown): void;
}

export interface CallService extends Calls {
  answer(context: ExecutionContext, call: string, accept: boolean, options?: JoinCall): Promise<JoinAnswer | { declined: true; call: CallView }>;
  leave(context: ExecutionContext, call: string, endpoint?: string): Promise<CallView>;
  end(context: ExecutionContext, call: string): Promise<CallView>;
  invite(context: ExecutionContext, call: string, users: string[]): Promise<InvitationView[]>;
  admit(context: ExecutionContext, call: string, participant: string, admit: boolean): Promise<ParticipantView>;
  remove(context: ExecutionContext, call: string, participant: string): Promise<ParticipantView>;
  restrict(context: ExecutionContext, call: string, participant: string, stop: ("audio" | "video" | "screen")[]): Promise<ParticipantView>;
  update(context: ExecutionContext, call: string, change: { locked?: boolean; publish?: Partial<CallPolicy["publish"]>; endsWithStarter?: boolean }): Promise<CallView>;
  hand(context: ExecutionContext, call: string, raised: boolean): Promise<ParticipantView>;
  snapshot(workspace: string, call: string, participant: string, endpoint?: string): Promise<CallSnapshot>;
  /** A person's calls, newest first. */
  list(context: ExecutionContext, limit: number): Promise<CallView[]>;
  /** What rings for a person now. */
  ringing(context: ExecutionContext): Promise<InvitationView[]>;
  /** Ends what the timers end: ringing that expired, calls left empty, devices that did not come back. */
  sweep(now?: number): Promise<void>;
  /** Starts the timers; answers the function that stops them. */
  timers(intervalMs?: number): () => void;
  /** Hooks the signaling gateway sets. */
  sessions: SessionHooks;
  /** The internals the signaling gateway works with. */
  internals: Internals;
}

export interface Internals {
  repository: RtcRepository;
  media: MediaProvider;
  now(): number;
  view(call: CallRecord): CallView;
  /** Runs a change and then what it leaves to do once committed. */
  change<T>(work: (store: RtcRepository, after: (effect: () => Promise<void> | void) => void) => Promise<T>): Promise<T>;
  /** The call's role-actions for a participant now. */
  actions(call: CallRecord, participant: ParticipantRecord): CallAction[];
  closeEndpoints(call: CallRecord, endpoints: string[]): Promise<void>;
  /** Places the call's media again under a new epoch, after its node or room was lost (RTC-019, RTC-020). */
  rebuild(workspace: string, call: string, reason: string): Promise<void>;
  publish(context: ExecutionContext, type: string, data: Record<string, unknown>, call: string): Promise<void>;
  systemContext(workspace: string): ExecutionContext;
  limits(workspace: string): Promise<CallLimits>;
  /** An endpoint's session opened: it is connected, and the call is active once someone besides a lone caller is. */
  connected(workspace: string, call: string, endpoint: string): Promise<{ call: CallRecord; endpoint: EndpointRecord; participant: ParticipantRecord }>;
  /** An endpoint's session closed without leaving: it reconnects, within the grace. */
  disconnected(workspace: string, call: string, endpoint: string, connectionEpoch: number): Promise<void>;
  closeTrack(store: RtcRepository, call: CallRecord, track: TrackRecord, after: (effect: () => Promise<void> | void) => void): Promise<void>;
}

const notFound = () => new WorkspaceError("not_found", "There is no such call, or you are not in it.");
const ended = () => new WorkspaceError("precondition_failed", "This call has ended.");
const publishOf: Record<"audio" | "video" | "screen", TrackSource[]> = { audio: ["microphone"], video: ["camera"], screen: ["screen", "screen-audio"] };

export function createCallService(options: CallServiceOptions): CallService {
  const { repository, media } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const origins = new Map<string, CallOriginRules>();
  const sessions: SessionHooks = { notify: () => {}, close: () => {} };

  const view = (call: CallRecord): CallView => ({
    id: call.id, workspace: call.workspace, origin: { type: call.originType, id: call.originId }, mode: call.mode, state: call.state,
    ...(call.title ? { title: call.title } : {}), createdBy: call.createdBy, createdAt: call.createdAt,
    ...(call.startedAt ? { startedAt: call.startedAt } : {}), ...(call.endedAt ? { endedAt: call.endedAt } : {}),
    policy: call.policy, policyRevision: call.policyRevision, revision: call.revision, mediaEpoch: call.media.epoch,
  });
  const invitationView = (entry: InvitationRecord): InvitationView => ({
    call: entry.call, invitee: { id: entry.invitee, name: entry.inviteeName }, invitedBy: entry.invitedBy, state: entry.state, offeredAt: entry.offeredAt,
    expiresAt: entry.expiresAt, ...(entry.answeredAt ? { answeredAt: entry.answeredAt } : {}), ...(entry.answeredEndpoint ? { answeredEndpoint: entry.answeredEndpoint } : {}),
  });
  const participantView = (entry: ParticipantRecord, endpoints: EndpointRecord[], picture?: string): ParticipantView => ({
    id: entry.id, user: { id: entry.user, name: entry.name, ...(picture ? { picture } : {}) }, role: entry.role, admission: entry.admission,
    endpoints: endpoints.filter((endpoint) => endpoint.participant === entry.id && endpoint.state !== "left")
      .map((endpoint) => ({ id: endpoint.id, clientKind: endpoint.clientKind, mode: endpoint.mode, state: endpoint.state })),
    ...(entry.hand ? { hand: entry.hand } : {}), stopped: entry.stopped, ...(entry.joinedAt ? { joinedAt: entry.joinedAt } : {}),
  });

  const systemContext = (workspace: string): ExecutionContext => ({ workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "page", requestId: randomUUID() });

  async function publish(context: ExecutionContext, type: string, data: Record<string, unknown>, call: string) {
    await options.events?.publish(context, type, data, { subject: call });
  }

  async function change<T>(work: (store: RtcRepository, after: (effect: () => Promise<void> | void) => void) => Promise<T>): Promise<T> {
    const effects: (() => Promise<void> | void)[] = [];
    const result = await repository.atomically((store) => work(store, (effect) => { effects.push(effect); }));
    for (const effect of effects) {
      try { await effect(); } catch (error) { log(error); }
    }
    return result;
  }

  async function load(store: RtcRepository, workspace: string, id: string) {
    const call = await store.call(workspace, id);
    if (!call) throw notFound();
    return call;
  }
  const touched = (call: CallRecord) => ({ ...call, revision: call.revision + 1 });
  const live = (endpoint: EndpointRecord) => endpoint.state !== "left";

  function actions(call: CallRecord, participant: ParticipantRecord): CallAction[] {
    if (participant.admission !== "admitted") return [];
    return actionsOf(participant.role, call.policy);
  }

  function require(call: CallRecord, participant: ParticipantRecord | undefined, action: CallAction) {
    if (!participant || participant.admission !== "admitted") throw notFound();
    if (!callAllows(participant.role, action, call.policy)) {
      throw new WorkspaceError("forbidden", `${action === "call.end" ? "Only hosts end a call for everyone; leave it instead." : "Only the call's hosts may do that."}`);
    }
  }

  async function closeEndpoints(call: CallRecord, endpoints: string[]) {
    if (!endpoints.length || !call.media.room) return;
    for (const endpoint of endpoints) {
      await media.call("endpoint.close", { call: call.id, epoch: call.media.epoch, endpoint }).catch(log);
    }
  }

  async function closeTrack(store: RtcRepository, call: CallRecord, track: TrackRecord, after: (effect: () => Promise<void> | void) => void) {
    if (track.state === "closed") return;
    await store.putTrack({ ...track, state: "closed" });
    after(async () => {
      if (track.mediaEpoch === call.media.epoch) await media.call("producer.close", { call: call.id, epoch: call.media.epoch, endpoint: track.endpoint, payload: { producer: track.handle } }).catch(log);
      sessions.notify(call.id, "producer.closed", { producer: track.id, participant: track.participant, source: track.source });
    });
  }

  /** Ends a call for everyone, whatever ended it, and closes its media and sessions once committed. */
  async function finish(store: RtcRepository, context: ExecutionContext, call: CallRecord, reason: string, after: (effect: () => Promise<void> | void) => void) {
    const at = now();
    const done: CallRecord = { ...touched(call), state: "ended", endedAt: at, endReason: reason };
    delete done.emptySince;
    await store.putCall(done);
    for (const invitation of await store.invitations(call.workspace, call.id)) {
      if (invitation.state !== "offered") continue;
      const state = reason === "missed" ? "expired" : "cancelled";
      await store.putInvitation({ ...invitation, state, answeredAt: at });
      await publish(context, "rtc.invitation.closed", { call: call.id, invitee: invitation.invitee, state }, call.id);
    }
    const endpoints = await store.endpoints(call.workspace, call.id);
    for (const endpoint of endpoints.filter(live)) await store.putEndpoint({ ...endpoint, state: "left", leftAt: at });
    for (const participant of await store.participants(call.workspace, call.id)) {
      if (participant.admission === "admitted" || participant.admission === "waiting" || participant.admission === "invited") {
        await store.putParticipant({ ...participant, admission: "left", leftAt: at, revision: participant.revision + 1 });
      }
    }
    for (const track of await store.tracks(call.workspace, call.id)) if (track.state !== "closed") await store.putTrack({ ...track, state: "closed" });
    await publish(context, "rtc.call.ended", { call: call.id, reason, endedAt: at }, call.id);
    after(async () => {
      sessions.notify(call.id, "call.ended", { reason });
      sessions.close(call.id, endpoints.filter(live).map((endpoint) => endpoint.id), reason);
      if (call.media.room) await media.call("room.close", { call: call.id, epoch: call.media.epoch }).catch(log);
    });
    return done;
  }

  /** Whether anyone besides the one who started a ringing call has joined it. */
  const othersJoined = (call: CallRecord, participants: ParticipantRecord[]) =>
    participants.some((participant) => participant.user !== call.createdBy && (participant.admission === "admitted" || participant.joinedAt !== undefined));

  async function admittedCount(store: RtcRepository, call: CallRecord) {
    return (await store.participants(call.workspace, call.id)).filter((participant) => participant.admission === "admitted").length;
  }

  function moved(participant: ParticipantRecord, to: AdmissionState): boolean {
    return participant.admission === to || mayMove(admissionTransitions, participant.admission, to);
  }

  async function grantFor(call: CallRecord, participant: ParticipantRecord, endpoint: EndpointRecord, limits: CallLimits) {
    const issued = Math.floor(now() / 1000);
    return signGrant({
      v: 1, aud: JOIN_GRANT_AUDIENCE, org: call.workspace, call: call.id, participant: participant.id, endpoint: endpoint.id, sub: participant.user,
      actions: actions(call, participant), iat: issued, exp: issued + limits.joinGrantSeconds, jti: newGrantId(), policy: call.policyRevision,
    }, options.grantKey);
  }

  async function mediaState(): Promise<JoinAnswer["media"]> {
    if (!await media.settings()) return { state: "not_configured", reason: "No media service is set up, so this call carries no audio or video. An administrator sets one up." };
    const health = await media.health();
    return health.ok ? { state: "ready" } : { state: "unavailable", reason: health.reason ?? "The media service does not answer." };
  }

  async function decide(context: ExecutionContext, call: CallRecord): Promise<AdmissionDecision> {
    const rules = origins.get(call.originType);
    if (!rules) throw new WorkspaceError("unavailable", `Calls started from ${call.originType} cannot be joined: the module that runs them is not running.`);
    return rules.admit(context, { type: call.originType, id: call.originId }, view(call));
  }

  async function join(context: ExecutionContext, callId: string, joining: JoinCall = {}): Promise<JoinAnswer> {
    const first = await repository.call(context.workspace, callId);
    if (!first) throw notFound();
    if (callOver(first.state)) throw ended();
    const decision = await decide(context, first);
    if (decision.outcome === "deny") throw new WorkspaceError("forbidden", decision.reason);
    const limits = await options.limits(context.workspace);
    const answer = await change(async (store, after) => {
      let call = await load(store, context.workspace, callId);
      if (callOver(call.state)) throw ended();
      const at = now();
      let participant = await store.participantOf(call.workspace, call.id, context.actor.id);
      const before = participant?.admission;
      let outcome = decision.outcome;
      // The one who started a call hosts it; a meeting's hosts are the meeting's, whoever opened its call first.
      let role: ParticipantRole = call.mode !== "meeting" && context.actor.id === call.createdBy ? "host" : decision.role;
      if (participant && hosts(participant.role) && !hosts(role)) role = participant.role;
      // The call's own state over the origin's rules: a host's earlier yes, a removal, a lock (RTC-012, RTC-022).
      if (outcome === "wait" && before === "admitted") outcome = "admit";
      if (outcome === "admit" && before === "removed" && !hosts(role)) outcome = "wait";
      if (outcome === "admit" && call.policy.locked && !hosts(role) && before !== "admitted" && before !== "invited") outcome = "wait";
      if (outcome === "admit" && before !== "admitted" && await admittedCount(store, call) >= limits.participants) {
        throw new WorkspaceError("unavailable", `This call is full: it has ${limits.participants} people, the most it takes.`);
      }
      const admission: AdmissionState = outcome === "admit" ? "admitted" : "waiting";
      if (!participant) {
        participant = {
          id: randomUUID(), workspace: call.workspace, call: call.id, user: context.actor.id, name: context.actor.name, role, admission, source: decision.source,
          reason: decision.reason, stopped: { audio: false, video: false, screen: false }, revision: 1,
        };
      } else {
        if (!moved(participant, admission)) throw new WorkspaceError("conflict", "Your place in this call changed. Try again.");
        participant = { ...participant, role, admission, source: decision.source, reason: decision.reason, revision: participant.revision + 1 };
      }
      if (admission === "waiting") {
        await store.putParticipant(participant);
        if (before !== "waiting") {
          await publish(context, "rtc.participant.waiting", { call: call.id, participant: participant.id, user: participant.user }, call.id);
          after(() => sessions.notify(call.id, "participant.changed", { participant: participant!.id }));
        }
        return { admission: { ...decision, outcome: "wait" as const }, call: view(call), participant: participant.id, media: await mediaState() };
      }

      // Admitted: one endpoint for this device, a seat if it publishes, the invitation answered by it.
      let endpoint: EndpointRecord | undefined;
      if (joining.endpoint) {
        endpoint = await store.endpoint(call.workspace, joining.endpoint);
        if (!endpoint || endpoint.call !== call.id || endpoint.participant !== participant.id) {
          throw new WorkspaceError("forbidden", "That device is not yours in this call.");
        }
        if (endpoint.state === "left") endpoint = undefined;
      }
      if (!endpoint) {
        const mode: EndpointMode = joining.mode ?? "publish";
        if (mode === "publish") {
          const seats = (await store.endpoints(call.workspace, call.id)).filter((entry) => entry.participant === participant!.id && live(entry) && entry.mode === "publish");
          if (seats.length >= limits.seatsPerAccount) {
            if (!joining.handover) {
              throw new WorkspaceError("conflict", "You are in this call on another device. Join here to listen, or move the call to this device.");
            }
            // The other device keeps listening and loses its seat: its tracks close, and a cached handle publishes nothing (RTC-034).
            for (const seat of seats) {
              await store.putEndpoint({ ...seat, mode: "listen" });
              for (const track of (await store.tracks(call.workspace, call.id)).filter((entry) => entry.endpoint === seat.id)) await closeTrack(store, call, track, after);
              after(() => sessions.notify(call.id, "endpoint.closed", { endpoint: seat.id, reason: "handover", mode: "listen" }, [seat.id]));
            }
          }
        }
        endpoint = { id: randomUUID(), workspace: call.workspace, call: call.id, participant: participant.id, user: participant.user, clientKind: joining.clientKind ?? "page", mode, state: "joining", connectionEpoch: 0, createdAt: at, seenAt: at };
      } else {
        endpoint = { ...endpoint, seenAt: at };
      }
      if (before !== "admitted") participant = { ...participant, joinedAt: participant.joinedAt ?? at };
      await store.putParticipant(participant);
      await store.putEndpoint(endpoint);
      const invitation = (await store.invitations(call.workspace, call.id)).find((entry) => entry.invitee === participant!.user);
      if (invitation?.state === "offered") {
        await store.putInvitation({ ...invitation, state: "accepted", answeredAt: at, answeredEndpoint: endpoint.id });
        await publish(context, "rtc.invitation.answered", { call: call.id, invitee: invitation.invitee, state: "accepted", endpoint: endpoint.id }, call.id);
      }
      if (before !== "admitted") {
        await publish(context, "rtc.participant.admitted", { call: call.id, participant: participant.id, user: participant.user, role: participant.role }, call.id);
        after(() => sessions.notify(call.id, "participant.changed", { participant: participant!.id }));
      }
      // Active once someone joined a meeting, or someone besides the caller joined a ringing call (RTC-017).
      const starts = call.state === "provisioning" ? call.mode === "meeting" || participant.user !== call.createdBy
        : call.state === "ringing" && participant.user !== call.createdBy;
      call = touched(call);
      if (starts) {
        call = { ...call, state: "active", startedAt: call.startedAt ?? at };
        await publish(context, "rtc.call.active", { call: call.id, startedAt: call.startedAt }, call.id);
      }
      await store.putCall(call);
      const grant = await grantFor(call, participant, endpoint, limits);
      return {
        admission: { ...decision, outcome: "admit" as const, role: participant.role }, call: view(call), participant: participant.id, endpoint: endpoint.id, grant,
        signaling: SIGNALING_ROUTE, iceServers: await options.iceServers(participant.user), media: await mediaState(),
      };
    });
    return answer;
  }

  async function snapshot(workspace: string, callId: string, participantId: string, endpointId?: string): Promise<CallSnapshot> {
    const call = await repository.call(workspace, callId);
    if (!call) throw notFound();
    const [participants, endpoints, invitations, tracks] = await Promise.all([
      repository.participants(workspace, callId), repository.endpoints(workspace, callId), repository.invitations(workspace, callId), repository.tracks(workspace, callId),
    ]);
    const you = participants.find((entry) => entry.id === participantId);
    if (!you) throw notFound();
    const people = new Map((await options.memberships?.people(workspace, participants.map((entry) => entry.user)).catch(() => []) ?? []).map((person) => [person.id, person]));
    const shown = participants.filter((entry) => entry.admission === "admitted" || entry.admission === "invited" || (entry.admission === "waiting" && hosts(you.role)) || entry.id === you.id);
    const producers: ProducerView[] = tracks.filter((track) => track.state !== "closed" && track.mediaEpoch === call.media.epoch && track.endpoint !== endpointId)
      .map((track) => ({ id: track.id, participant: track.participant, endpoint: track.endpoint, source: track.source, kind: track.kind, paused: track.state === "paused" }));
    return {
      call: view(call),
      participants: shown.map((entry) => participantView(entry, endpoints, people.get(entry.user)?.picture)),
      invitations: invitations.map(invitationView),
      producers: you.admission === "admitted" ? producers : [],
      you: { participant: you.id, ...(endpointId ? { endpoint: endpointId } : {}), role: you.role, actions: actions(call, you) },
    };
  }

  async function participantFor(store: RtcRepository, context: ExecutionContext, call: CallRecord) {
    return store.participantOf(call.workspace, call.id, context.actor.id);
  }

  /** What a participant who left their last device, or whose device dropped for good, leaves behind. */
  async function departed(store: RtcRepository, context: ExecutionContext, call: CallRecord, participant: ParticipantRecord, after: (effect: () => Promise<void> | void) => void) {
    const at = now();
    const endpoints = await store.endpoints(call.workspace, call.id);
    if (endpoints.some((entry) => entry.participant === participant.id && live(entry))) return call;
    if (participant.admission === "admitted" || participant.admission === "waiting") {
      await store.putParticipant({ ...participant, admission: "left", leftAt: at, hand: undefined, revision: participant.revision + 1 });
      await publish(context, "rtc.participant.left", { call: call.id, participant: participant.id, user: participant.user }, call.id);
      after(() => sessions.notify(call.id, "participant.changed", { participant: participant.id }));
    }
    for (const track of (await store.tracks(call.workspace, call.id)).filter((entry) => entry.participant === participant.id)) await closeTrack(store, call, track, after);
    const participants = await store.participants(call.workspace, call.id);
    const present = participants.filter((entry) => entry.admission === "admitted");
    // Hanging up a call that nobody answered cancels it; one of two leaving ends a direct call (RTC-007, RTC-008).
    if (call.state === "ringing" && participant.user === call.createdBy && !othersJoined(call, participants)) return finish(store, context, call, "cancelled", after);
    if (call.mode === "direct" && call.state === "active") return finish(store, context, call, "left", after);
    if (call.mode === "group" && call.policy.endsWithStarter && participant.user === call.createdBy) return finish(store, context, call, "left", after);
    if (!present.length || !endpoints.some((entry) => live(entry) && entry.state !== "joining")) {
      const quiet = { ...touched(call), emptySince: call.emptySince ?? at };
      await store.putCall(quiet);
      return quiet;
    }
    const next = touched(call);
    await store.putCall(next);
    return next;
  }

  async function leave(context: ExecutionContext, callId: string, endpointId?: string) {
    return view(await change(async (store, after) => {
      const call = await load(store, context.workspace, callId);
      const participant = await participantFor(store, context, call);
      if (!participant) throw notFound();
      if (callOver(call.state)) return call;
      const at = now();
      const mine = (await store.endpoints(call.workspace, call.id)).filter((entry) => entry.participant === participant.id && live(entry));
      if (endpointId && !mine.some((entry) => entry.id === endpointId)) throw new WorkspaceError("not_found", "That device is not in this call.");
      const leaving = endpointId ? mine.filter((entry) => entry.id === endpointId) : mine;
      for (const endpoint of leaving) await store.putEndpoint({ ...endpoint, state: "left", leftAt: at });
      for (const track of (await store.tracks(call.workspace, call.id)).filter((entry) => leaving.some((endpoint) => endpoint.id === entry.endpoint))) {
        await closeTrack(store, call, track, after);
      }
      after(async () => {
        await closeEndpoints(call, leaving.map((entry) => entry.id));
        sessions.close(call.id, leaving.map((entry) => entry.id), "left");
      });
      return departed(store, context, call, participant, after);
    }));
  }

  async function answer(context: ExecutionContext, callId: string, accept: boolean, joining: JoinCall = {}) {
    const invitation = (await repository.invitations(context.workspace, callId)).find((entry) => entry.invitee === context.actor.id);
    if (!invitation) throw notFound();
    if (invitation.state === "accepted" && accept && joining.mode !== "listen") {
      throw new WorkspaceError("conflict", "You answered this call on another device. Join here to listen, or move the call to this device.");
    }
    if (invitation.state !== "offered" && invitation.state !== "accepted") {
      throw new WorkspaceError("precondition_failed", `This call is no longer ringing: it was ${invitation.state}.`);
    }
    if (accept) return join(context, callId, joining);
    const call = await change(async (store, after) => {
      let call = await load(store, context.workspace, callId);
      const current = (await store.invitations(call.workspace, call.id)).find((entry) => entry.invitee === context.actor.id)!;
      if (current.state !== "offered") throw new WorkspaceError("conflict", "You answered this call on another device.");
      await store.putInvitation({ ...current, state: "declined", answeredAt: now() });
      await publish(context, "rtc.invitation.answered", { call: call.id, invitee: current.invitee, state: "declined" }, call.id);
      const participant = await participantFor(store, context, call);
      if (participant?.admission === "invited") await store.putParticipant({ ...participant, admission: "left", leftAt: now(), revision: participant.revision + 1 });
      after(() => sessions.notify(call.id, "participant.changed", { participant: participant?.id }));
      // Declining ends a direct call; in a group, only when nobody is left to answer and nobody joined (RAT-04).
      const invitations = await store.invitations(call.workspace, call.id);
      const participants = await store.participants(call.workspace, call.id);
      if (call.state === "ringing" && (call.mode === "direct" || (!invitations.some((entry) => entry.state === "offered") && !othersJoined(call, participants)))) {
        return finish(store, context, call, "declined", after);
      }
      call = touched(call);
      await store.putCall(call);
      return call;
    });
    return { declined: true as const, call: view(call) };
  }

  async function sweep(at = now()) {
    for (const found of await repository.unfinished(500)) {
      try {
        await change(async (store, after) => {
          let call = await store.call(found.workspace, found.id);
          if (!call || callOver(call.state)) return;
          const context = systemContext(call.workspace);
          const limits = await options.limits(call.workspace);
          // Ringing that ran out: each invitation expires once, and a call nobody answered is missed (RTC-007).
          let expired = false;
          for (const invitation of await store.invitations(call.workspace, call.id)) {
            if (invitation.state !== "offered" || invitation.expiresAt > at) continue;
            await store.putInvitation({ ...invitation, state: "expired", answeredAt: at });
            await publish(context, "rtc.invitation.closed", { call: call.id, invitee: invitation.invitee, state: "expired" }, call.id);
            const participant = await store.participantOf(call.workspace, call.id, invitation.invitee);
            if (participant?.admission === "invited") await store.putParticipant({ ...participant, admission: "left", revision: participant.revision + 1 });
            expired = true;
          }
          if (expired) {
            const invitations = await store.invitations(call.workspace, call.id);
            if (call.state === "ringing" && !invitations.some((entry) => entry.state === "offered") && !othersJoined(call, await store.participants(call.workspace, call.id))) {
              await finish(store, context, call, "missed", after);
              return;
            }
            call = touched(call);
            await store.putCall(call);
            const id = call.id;
            after(() => sessions.notify(id, "participant.changed", {}));
          }
          // Devices that lost their connection and did not come back within the grace, and ones that never connected.
          const endpoints = await store.endpoints(call.workspace, call.id);
          const gone = endpoints.filter((entry) => (entry.state === "reconnecting" && at - entry.seenAt >= limits.reconnectGraceSeconds * 1000)
            || (entry.state === "joining" && at - entry.seenAt >= (limits.joinGrantSeconds + limits.reconnectGraceSeconds) * 1000));
          for (const endpoint of gone) {
            await store.putEndpoint({ ...endpoint, state: "left", leftAt: at });
            const participant = await store.participant(call.workspace, endpoint.participant);
            const callNow = await store.call(call.workspace, call.id);
            if (participant && callNow && !callOver(callNow.state)) call = await departed(store, context, callNow, participant, after);
            const left = endpoint.id;
            const current = call;
            after(() => closeEndpoints(current, [left]));
          }
          if (callOver(call.state)) return;
          // A call left with nobody connected ends after its grace (section 9.1), decided by the server alone.
          const connected = (await store.endpoints(call.workspace, call.id)).some((entry) => entry.state === "connected" || entry.state === "reconnecting");
          if (connected && call.emptySince !== undefined) {
            const kept = { ...call };
            delete kept.emptySince;
            await store.putCall(kept);
          } else if (!connected && call.state !== "ringing") {
            if (call.emptySince === undefined) await store.putCall({ ...call, emptySince: at });
            else if (at - call.emptySince >= limits.emptyGraceSeconds * 1000) await finish(store, context, call, "empty", after);
          }
        });
      } catch (error) {
        log(error);
      }
    }
  }

  async function connected(workspace: string, callId: string, endpointId: string) {
    return change(async (store, after) => {
      let call = await load(store, workspace, callId);
      if (callOver(call.state)) throw ended();
      let endpoint = await store.endpoint(workspace, endpointId);
      if (!endpoint || endpoint.call !== callId || endpoint.state === "left") throw new WorkspaceError("not_found", "That device is not in this call. Join it again.");
      const participant = await store.participant(workspace, endpoint.participant);
      if (!participant || participant.admission !== "admitted") throw new WorkspaceError("forbidden", "You are no longer admitted to this call.");
      endpoint = { ...endpoint, state: "connected", connectionEpoch: endpoint.connectionEpoch + 1, seenAt: now() };
      await store.putEndpoint(endpoint);
      call = touched(call);
      delete call.emptySince;
      await store.putCall(call);
      const id = endpoint.id;
      after(() => sessions.notify(callId, "participant.changed", { participant: participant.id, endpoint: id }));
      return { call, endpoint, participant };
    });
  }

  async function disconnected(workspace: string, callId: string, endpointId: string, connectionEpoch: number) {
    await change(async (store, after) => {
      const endpoint = await store.endpoint(workspace, endpointId);
      // A newer session of the same endpoint took over: the old one's going changes nothing (RTC-034).
      if (!endpoint || endpoint.state !== "connected" || endpoint.connectionEpoch !== connectionEpoch) return;
      await store.putEndpoint({ ...endpoint, state: "reconnecting", seenAt: now() });
      after(() => sessions.notify(callId, "participant.changed", { participant: endpoint.participant, endpoint: endpoint.id }));
    });
  }

  async function rebuild(workspace: string, callId: string, reason: string) {
    const call = await repository.call(workspace, callId);
    if (!call || callOver(call.state)) return;
    const epoch = call.media.epoch + 1;
    const health = await media.health();
    const room = await media.call<{ room: string; node: string }>("room.ensure", { call: callId, epoch, operationId: `${callId}:room:${epoch}` });
    await change(async (store, after) => {
      const current = await load(store, workspace, callId);
      // Another rebuild got here first: its epoch stands.
      if (current.media.epoch >= epoch) return;
      for (const track of await store.tracks(workspace, callId)) if (track.state !== "closed") await store.putTrack({ ...track, state: "closed" });
      await store.putCall({ ...touched(current), state: current.state === "recovering" ? "active" : current.state, media: { provider: media.id, node: room.node ?? health.node, room: room.room, epoch } });
      after(() => sessions.notify(callId, "media.rebuild", { mediaEpoch: epoch, reason }));
    });
  }

  async function participantOrThrow(store: RtcRepository, call: CallRecord, id: string) {
    const target = await store.participant(call.workspace, id);
    if (!target || target.call !== call.id) throw new WorkspaceError("not_found", "There is no such participant in this call.");
    return target;
  }
  async function shown(store: RtcRepository, call: CallRecord, participant: ParticipantRecord) {
    return participantView(participant, await store.endpoints(call.workspace, call.id));
  }

  let timer: NodeJS.Timeout | undefined;
  const service: CallService = {
    sessions,
    origin(rules) {
      if (origins.has(rules.type)) throw new Error(`The rules of ${rules.type} are registered already.`);
      origins.set(rules.type, rules);
    },
    async start(context: ExecutionContext, input: StartCall) {
      if (!origins.has(input.origin.type)) throw new WorkspaceError("unsupported", `Calls cannot be started from ${input.origin.type}: no module registered its rules.`);
      const operationId = input.operationId ?? context.idempotencyKey;
      const limits = await options.limits(context.workspace);
      const invitees = [...new Set(input.invitees ?? [])].filter((user) => user !== context.actor.id);
      if (input.mode === "direct" && invitees.length !== 1) throw new WorkspaceError("invalid_input", "A direct call rings exactly one other person.");
      if (invitees.length + 1 > limits.participants) throw new WorkspaceError("invalid_input", `A call takes at most ${limits.participants} people.`);
      const people = invitees.length && options.memberships ? await options.memberships.people(context.workspace, invitees) : invitees.map((id) => ({ id, name: id }));
      const missing = invitees.filter((id) => !people.some((person) => person.id === id));
      // Nobody is rung by guessing an id: someone who is not a member is refused like someone who does not exist (RTC-007).
      if (missing.length) throw new WorkspaceError("not_found", "Some of the people to call are not members of your organization.");
      const title = input.title ?? await origins.get(input.origin.type)!.title?.(context.workspace, input.origin);
      return view(await change(async (store) => {
        if (operationId) {
          const again = await store.callByOperation(context.workspace, operationId);
          if (again) return again;
        }
        if (input.mode === "meeting") {
          const running = (await store.callsOf(context.workspace, input.origin.type, input.origin.id, 1))[0];
          if (running && !callOver(running.state)) return running;
        }
        const at = now();
        const ringing = invitees.length > 0 && input.mode !== "meeting";
        const call: CallRecord = {
          id: randomUUID(), workspace: context.workspace, originType: input.origin.type, originId: input.origin.id, mode: input.mode,
          state: ringing ? "ringing" : "provisioning", ...(title ? { title } : {}), createdBy: context.actor.id, createdAt: at,
          policy: { ...defaultCallPolicy, ...input.policy, publish: { ...defaultCallPolicy.publish, ...input.policy?.publish } }, policyRevision: 1, revision: 1,
          ...(operationId ? { operationId } : {}), media: { epoch: 0 },
        };
        await store.putCall(call);
        await publish(context, "rtc.call.created", { call: call.id, origin: call.originType, originId: call.originId, mode: call.mode }, call.id);
        if (input.mode !== "meeting") {
          await store.putParticipant({
            id: randomUUID(), workspace: call.workspace, call: call.id, user: context.actor.id, name: context.actor.name, role: "host", admission: "invited",
            source: "call.starter", reason: "Started the call", stopped: { audio: false, video: false, screen: false }, revision: 1,
          });
        }
        for (const person of people) {
          await store.putInvitation({ workspace: call.workspace, call: call.id, invitee: person.id, inviteeName: person.name, invitedBy: context.actor.id, state: "offered", offeredAt: at, expiresAt: at + limits.ringSeconds * 1000 });
          await store.putParticipant({
            id: randomUUID(), workspace: call.workspace, call: call.id, user: person.id, name: person.name, role: "participant", admission: "invited",
            source: "call.invitation", reason: "Invited to the call", stopped: { audio: false, video: false, screen: false }, revision: 1,
          });
          await publish(context, "rtc.invitation.offered", { call: call.id, invitee: person.id, expiresAt: at + limits.ringSeconds * 1000 }, call.id);
        }
        return call;
      }));
    },
    join,
    async running(workspace, origin: CallOrigin) {
      const call = (await repository.callsOf(workspace, origin.type, origin.id, 1))[0];
      return call && !callOver(call.state) ? view(call) : undefined;
    },
    async history(workspace, origin, limit = 20) {
      return (await repository.callsOf(workspace, origin.type, origin.id, limit)).map(view);
    },
    async get(context, callId) {
      const call = await repository.call(context.workspace, callId);
      if (!call) return undefined;
      const participant = await repository.participantOf(context.workspace, callId, context.actor.id);
      const invited = (await repository.invitations(context.workspace, callId)).some((entry) => entry.invitee === context.actor.id);
      return participant || invited ? view(call) : undefined;
    },
    async participant(context, callId) {
      const participant = await repository.participantOf(context.workspace, callId, context.actor.id);
      return participant && participantView(participant, await repository.endpoints(context.workspace, callId));
    },
    async invitations(context, callId) {
      if (!await service.get(context, callId)) throw notFound();
      return (await repository.invitations(context.workspace, callId)).map(invitationView);
    },
    async revisit(context, origin) {
      const call = (await repository.callsOf(context.workspace, origin.type, origin.id, 1))[0];
      if (!call || callOver(call.state)) return;
      const participants = (await repository.participants(call.workspace, call.id)).filter((entry) => entry.admission === "admitted" || entry.admission === "waiting");
      const roles = await options.memberships?.roles?.(call.workspace, participants.map((entry) => entry.user)) ?? new Map();
      for (const participant of participants) {
        const role = roles.get(participant.user);
        const asked: ExecutionContext = { ...context, ...(role ? { role } : {}), actor: { id: participant.user, name: participant.name, kind: "person" } };
        const decision = role ? await decide(asked, call) : { outcome: "deny" as const };
        if (decision.outcome !== "deny") continue;
        await change(async (store, after) => {
          const current = await store.participant(call.workspace, participant.id);
          if (!current || (current.admission !== "admitted" && current.admission !== "waiting")) return;
          const fresh = await load(store, call.workspace, call.id);
          await removeParticipant(store, context, fresh, current, after);
        });
      }
    },
    answer,
    leave,
    async end(context, callId) {
      return view(await change(async (store, after) => {
        const call = await load(store, context.workspace, callId);
        if (callOver(call.state)) return call;
        require(call, await participantFor(store, context, call), "call.end");
        return finish(store, context, call, "ended", after);
      }));
    },
    async invite(context, callId, users) {
      const people = options.memberships ? await options.memberships.people(context.workspace, users) : users.map((id) => ({ id, name: id }));
      if (people.length !== new Set(users).size) throw new WorkspaceError("not_found", "Some of the people to call are not members of your organization.");
      const limits = await options.limits(context.workspace);
      return change(async (store, after) => {
        const call = await load(store, context.workspace, callId);
        if (callOver(call.state)) throw ended();
        require(call, await participantFor(store, context, call), "call.invite");
        if (call.mode === "direct") throw new WorkspaceError("unsupported", "A direct call is between two people. Start a group call to bring in more.");
        const at = now();
        const made: InvitationView[] = [];
        for (const person of people) {
          const existing = await store.participantOf(call.workspace, call.id, person.id);
          if (existing?.admission === "admitted") continue;
          const invitation: InvitationRecord = { workspace: call.workspace, call: call.id, invitee: person.id, inviteeName: person.name, invitedBy: context.actor.id, state: "offered", offeredAt: at, expiresAt: at + limits.ringSeconds * 1000 };
          await store.putInvitation(invitation);
          if (!existing) {
            await store.putParticipant({ id: randomUUID(), workspace: call.workspace, call: call.id, user: person.id, name: person.name, role: "participant", admission: "invited", source: "call.invitation", reason: "Invited to the call", stopped: { audio: false, video: false, screen: false }, revision: 1 });
          } else if (existing.admission !== "invited" && existing.admission !== "waiting") {
            await store.putParticipant({ ...existing, admission: existing.admission === "removed" ? "removed" : "invited", revision: existing.revision + 1 });
          }
          await publish(context, "rtc.invitation.offered", { call: call.id, invitee: person.id, expiresAt: invitation.expiresAt }, call.id);
          made.push(invitationView(invitation));
        }
        await store.putCall(touched(call));
        after(() => sessions.notify(call.id, "participant.changed", {}));
        return made;
      });
    },
    async admit(context, callId, participantId, admit) {
      const limits = await options.limits(context.workspace);
      return change(async (store, after) => {
        const call = await load(store, context.workspace, callId);
        if (callOver(call.state)) throw ended();
        require(call, await participantFor(store, context, call), "call.admit");
        const target = await participantOrThrow(store, call, participantId);
        if (target.admission !== "waiting") throw new WorkspaceError("precondition_failed", `${target.name} is not asking to join.`);
        if (admit && await admittedCount(store, call) >= limits.participants) throw new WorkspaceError("unavailable", `This call is full: it has ${limits.participants} people.`);
        const next: ParticipantRecord = { ...target, admission: admit ? "admitted" : "denied", source: admit ? "host.admitted" : "host.denied",
          reason: admit ? `Let in by ${context.actor.name}` : `Not let in by ${context.actor.name}`, revision: target.revision + 1 };
        await store.putParticipant(next);
        await publish(context, admit ? "rtc.participant.admitted" : "rtc.participant.denied", { call: call.id, participant: target.id, user: target.user, ...(admit ? { role: target.role } : {}) }, call.id);
        await store.putCall(touched(call));
        after(() => sessions.notify(call.id, "participant.changed", { participant: target.id }));
        return shown(store, call, next);
      });
    },
    async remove(context, callId, participantId) {
      return change(async (store, after) => {
        const call = await load(store, context.workspace, callId);
        if (callOver(call.state)) throw ended();
        require(call, await participantFor(store, context, call), "call.remove");
        const target = await participantOrThrow(store, call, participantId);
        if (target.user === call.createdBy && target.role === "host") throw new WorkspaceError("forbidden", "The host cannot be removed from their call.");
        return removeParticipant(store, context, call, target, after);
      });
    },
    async restrict(context, callId, participantId, stop) {
      return change(async (store, after) => {
        const call = await load(store, context.workspace, callId);
        if (callOver(call.state)) throw ended();
        require(call, await participantFor(store, context, call), "call.mute");
        const target = await participantOrThrow(store, call, participantId);
        const stopped = { ...target.stopped };
        for (const kind of stop) stopped[kind] = true;
        const next = { ...target, stopped, revision: target.revision + 1 };
        await store.putParticipant(next);
        // The track is closed on the server: a client cannot resume it, and turning it on again is the participant's own act (RTC-012).
        const sources = stop.flatMap((kind) => publishOf[kind]);
        for (const track of (await store.tracks(call.workspace, call.id)).filter((entry) => entry.participant === target.id && sources.includes(entry.source))) {
          await closeTrack(store, call, track, after);
        }
        await store.putCall(touched(call));
        const endpoints = (await store.endpoints(call.workspace, call.id)).filter((entry) => entry.participant === target.id && live(entry)).map((entry) => entry.id);
        after(() => {
          sessions.notify(call.id, "stopped", { stop, by: context.actor.name }, endpoints);
          sessions.notify(call.id, "participant.changed", { participant: target.id });
        });
        return shown(store, call, next);
      });
    },
    async update(context, callId, changes) {
      return view(await change(async (store, after) => {
        const call = await load(store, context.workspace, callId);
        if (callOver(call.state)) throw ended();
        const actor = await participantFor(store, context, call);
        if (changes.locked !== undefined || changes.endsWithStarter !== undefined) require(call, actor, "call.lock");
        if (changes.publish) require(call, actor, "call.restrict");
        const policy: CallPolicy = {
          locked: changes.locked ?? call.policy.locked, endsWithStarter: changes.endsWithStarter ?? call.policy.endsWithStarter,
          publish: { ...call.policy.publish, ...changes.publish },
        };
        const next = { ...touched(call), policy, policyRevision: call.policyRevision + 1 };
        await store.putCall(next);
        // A rule narrowed reaches media already flowing: the tracks it no longer allows close (RTC-025).
        const narrowed = (Object.keys(policy.publish) as (keyof CallPolicy["publish"])[])
          .filter((kind) => policy.publish[kind] === "hosts" && call.policy.publish[kind] !== ("hosts" as PublishRule));
        if (narrowed.length) {
          const sources = narrowed.flatMap((kind) => publishOf[kind]);
          const participants = await store.participants(call.workspace, call.id);
          for (const track of await store.tracks(call.workspace, call.id)) {
            const owner = participants.find((entry) => entry.id === track.participant);
            if (sources.includes(track.source) && owner && !hosts(owner.role)) await closeTrack(store, next, track, after);
          }
        }
        await publish(context, "rtc.call.changed", { call: call.id, policyRevision: next.policyRevision }, call.id);
        after(() => sessions.notify(call.id, "call.changed", { policy, policyRevision: next.policyRevision }));
        return next;
      }));
    },
    async hand(context, callId, raised) {
      return change(async (store, after) => {
        const call = await load(store, context.workspace, callId);
        if (callOver(call.state)) throw ended();
        const participant = await participantFor(store, context, call);
        if (!participant || participant.admission !== "admitted") throw notFound();
        const next = { ...participant, hand: raised ? participant.hand ?? now() : undefined, revision: participant.revision + 1 };
        if (!raised) delete next.hand;
        await store.putParticipant(next);
        await store.putCall(touched(call));
        after(() => sessions.notify(call.id, "participant.changed", { participant: participant.id }));
        return shown(store, call, next);
      });
    },
    snapshot,
    async list(context, limit) {
      return (await repository.callsWith(context.workspace, context.actor.id, limit)).map(view);
    },
    async ringing(context) {
      const at = now();
      return (await repository.invitationsFor(context.workspace, context.actor.id, ["offered"])).filter((entry) => entry.expiresAt > at).map(invitationView);
    },
    sweep,
    timers(intervalMs = 1_000) {
      let running = false;
      timer = setInterval(() => {
        if (running) return;
        running = true;
        void sweep().catch(log).finally(() => { running = false; });
      }, intervalMs);
      timer.unref();
      return () => clearInterval(timer);
    },
    internals: {
      repository, media, now, view, change, actions, closeEndpoints, rebuild, publish, systemContext, limits: options.limits, connected, disconnected, closeTrack,
    },
  };

  async function removeParticipant(store: RtcRepository, context: ExecutionContext, call: CallRecord, target: ParticipantRecord, after: (effect: () => Promise<void> | void) => void) {
    const at = now();
    const next: ParticipantRecord = { ...target, admission: "removed", leftAt: at, source: "host.removed", reason: `Removed by ${context.actor.name}`, revision: target.revision + 1 };
    delete next.hand;
    await store.putParticipant(next);
    const endpoints = (await store.endpoints(call.workspace, call.id)).filter((entry) => entry.participant === target.id && live(entry));
    for (const endpoint of endpoints) await store.putEndpoint({ ...endpoint, state: "left", leftAt: at });
    for (const track of (await store.tracks(call.workspace, call.id)).filter((entry) => entry.participant === target.id)) await closeTrack(store, call, track, after);
    await publish(context, "rtc.participant.removed", { call: call.id, participant: target.id, user: target.user }, call.id);
    await store.putCall(touched(call));
    // Removing reaches media that is connected: its transports close, and its sessions end (RTC-025).
    after(async () => {
      sessions.notify(call.id, "endpoint.closed", { reason: "removed" }, endpoints.map((entry) => entry.id));
      sessions.close(call.id, endpoints.map((entry) => entry.id), "removed");
      await closeEndpoints(call, endpoints.map((entry) => entry.id));
      sessions.notify(call.id, "participant.changed", { participant: target.id });
    });
    return participantView(next, []);
  }

  return service;
}

export { kindOfSource };
