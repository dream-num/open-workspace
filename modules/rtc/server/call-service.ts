import { createHash, randomUUID } from "node:crypto";
import {
  CALL_DEFAULTS, actionsOf, callAllows, callOver, clientKinds, defaultCallPolicy, hosts,
  type AdmissionDecision, type CallPolicy, type CallSnapshot, type CallView, type EndpointView, type InvitationView, type JoinAnswer, type ListeningState, type ParticipantRole, type ParticipantView,
} from "@open-workspace/core/call";
import type { CallPresentation } from "@open-workspace/core/call-presentation";
import type { JoinCall, RaisedHand } from "@open-workspace/core/call-invitations";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { CallAuthority } from "@open-workspace/server-core/call-permissions";
import { appointmentMark } from "@open-workspace/server-core/agent-delegations";
import type { CallOriginRules, CallRestrictionNotice, Calls, StartCall } from "@open-workspace/server-core/calls";
import type { Events } from "@open-workspace/server-core/events";
import type { MemberDisplayInfo, Memberships } from "@open-workspace/server-core/memberships";
import { putTimedEndpoint } from "./attendance.ts";
import type { CallRecord, EndpointRecord, InvitationRecord, ParticipantRecord, RtcRepository } from "./repository.ts";

const hidden = () => new WorkspaceError("not_found", "This call is unavailable to you.");
const conflict = (message: string) => new WorkspaceError("conflict", message);
const live = (e: EndpointRecord) => e.state !== "left";
/** The endpoint the server holds for an agent: it has no signaling connection, and its presence is its voice session's lease (AGH-104). */
const agents = (e: EndpointRecord) => e.clientKind === "agent";
/** An agent is in a call by its appointment, which its place's module checked: the call's origin is not asked about it (AGH-100). */
const appointed = (p: ParticipantRecord): AdmissionDecision => ({ outcome: "admit", role: p.role, source: "agent.delegation", reason: "Appointed to the call" });
const media: JoinAnswer["media"] = { state: "not_configured", reason: "Audio and video require a connected media service." };
const currentRole = (c: CallRecord, user: string, role: ParticipantRole): ParticipantRole =>
  c.mode !== "meeting" && c.createdBy === user ? "host" : role;
const stopped = () => ({ audio: false, video: false, screen: false });

export function callView(c: CallRecord, listening?: ListeningState[]): CallView {
  return { id: c.id, workspace: c.workspace, origin: { type: c.originType, id: c.originId }, mode: c.mode, state: c.state,
    createdBy: c.createdBy, createdAt: c.createdAt, policy: c.policy, policyRevision: c.policyRevision, revision: c.revision,
    mediaEpoch: c.mediaEpoch, ...(c.title !== undefined && { title: c.title }), ...(c.startedAt !== undefined && { startedAt: c.startedAt }),
    ...(c.endedAt !== undefined && { endedAt: c.endedAt }), ...(listening?.length ? { listening } : {}) };
}
/** The agents currently hearing a call, with each agent's name and face so lobby and late joiners see who listens (AGH-111). */
export async function listeningViews(store: RtcRepository, workspace: string, call: string): Promise<ListeningState[]> {
  const rows = await store.listening(workspace, call);
  if (!rows.length) return [];
  const active = new Set((await store.callAgents(workspace, call)).filter(agent => agent.leftAt === undefined).map(agent => agent.participant));
  if (!active.size) return [];
  const participants = new Map((await store.participants(workspace, call)).map(p => [p.id, p]));
  const result: ListeningState[] = [];
  for (const row of rows) {
    if (!active.has(row.participant)) continue;
    const participant = participants.get(row.participant);
    result.push({
      participant: row.participant, by: row.by, since: row.since, notes: row.notes,
      ...(participant?.name ? { name: participant.name } : {}),
      ...(participant?.agent?.face ? { face: participant.agent.face } : {}),
    });
  }
  return result.sort((a, b) => a.since - b.since || a.participant.localeCompare(b.participant));
}
function invitationView(i: InvitationRecord): InvitationView {
  return { call: i.call, invitee: { id: i.invitee, name: i.inviteeName }, invitedBy: i.invitedBy, state: i.state, offeredAt: i.offeredAt,
    expiresAt: i.expiresAt, ...(i.answeredAt !== undefined && { answeredAt: i.answeredAt }), ...(i.answeredEndpoint && { answeredEndpoint: i.answeredEndpoint }) };
}
/** Group devices once per roster, preserving the database order within each person's list. */
function roster(rows: ParticipantRecord[], endpoints: EndpointRecord[]) {
  const devices = new Map<string, EndpointRecord[]>();
  for (const endpoint of endpoints) {
    const group = devices.get(endpoint.participant);
    if (group) group.push(endpoint);
    else devices.set(endpoint.participant, [endpoint]);
  }
  return rows.map(row => participantView(row, devices.get(row.id) ?? []));
}
export function participantView(p: ParticipantRecord, endpoints: EndpointRecord[]): ParticipantView {
  return { id: p.id, user: { id: p.user, name: p.name }, role: p.role, admission: p.admission, stopped: p.stopped,
    ...(p.kind === "agent" && p.agent && {
      kind: "agent" as const,
      agent: {
        of: p.agent.of,
        ...(p.agent.forName ? { forName: p.agent.forName } : {}),
        hosting: p.agent.role === "host" && p.admission === "admitted",
        role: p.agent.role === "host" ? "host" as const : "attending" as const,
        appointedBy: p.agent.of,
        ...(p.agent.face && { face: p.agent.face }),
        ...(p.agent.organizationAgent ? { organizationAgent: true } : {}),
      },
    }),
    ...(p.joinedAt !== undefined && { joinedAt: p.joinedAt }), ...(p.hand !== undefined && { hand: p.hand, handRevision: p.revision }),
    endpoints: endpoints.filter(e => e.participant === p.id && live(e)).map(({ id, clientKind, mode, state }): EndpointView => ({ id, clientKind, mode, state })) };
}

/**
 * Resolves participant pictures and agent owner badges in one directory batch outside write transactions.
 */
export async function enrichParticipantViews(
  workspace: string,
  views: ParticipantView[],
  directory?: Pick<Memberships, "people" | "memberDisplay">,
): Promise<ParticipantView[]> {
  if (!directory || !views.length) return views;
  const userIds = [...new Set(views.flatMap(view => {
    if (view.kind !== "agent") return [view.user.id];
    return view.agent?.of && !view.agent.organizationAgent ? [view.agent.of] : [];
  }))];
  if (!userIds.length) return views;
  const displays = directory.memberDisplay
    ? await directory.memberDisplay(workspace, userIds).catch(() => new Map<string, MemberDisplayInfo>())
    : new Map<string, MemberDisplayInfo>();
  const missing = userIds.filter((id) => !displays.has(id));
  const peopleList = missing.length ? await directory.people(workspace, missing).catch(() => []) : [];
  const people = new Map(peopleList.map((person) => [person.id, person]));
  return views.map((view) => {
    if (view.kind !== "agent") {
      const member = displays.get(view.user.id);
      const picture = member ? member.state === "active" && member.picture : people.get(view.user.id)?.picture;
      return picture ? { ...view, user: { ...view.user, picture } } : view;
    }
    if (!view.agent || view.agent.organizationAgent) return view;
    const display = displays.get(view.agent.of);
    if (display) {
      return {
        ...view,
        agent: {
          ...view.agent,
          ...(display.picture ? { ownerPicture: display.picture } : {}),
          ...(display.state !== "active" ? { ownerState: display.state } : {}),
          ...(!view.agent.forName && display.state !== "erased" && display.name ? { forName: display.name } : {}),
        },
      };
    }
    const person = people.get(view.agent.of);
    if (person) {
      return {
        ...view,
        agent: {
          ...view.agent,
          ...(person.picture ? { ownerPicture: person.picture } : {}),
          ...(!view.agent.forName && person.name ? { forName: person.name } : {}),
        },
      };
    }
    return view;
  });
}

export interface RtcCallService extends Calls {
  authority: CallAuthority;
  list(ctx: ExecutionContext, limit: number): Promise<CallView[]>;
  snapshot(ctx: ExecutionContext, id: string, stage?: boolean): Promise<Omit<CallSnapshot, "producers">>;
  leave(ctx: ExecutionContext, id: string, endpoint?: string): Promise<CallView>;
  end(ctx: ExecutionContext, id: string): Promise<CallView>;
  hand(ctx: ExecutionContext, id: string, raised: boolean): Promise<ParticipantView>;
  lowerHands(ctx: ExecutionContext, id: string, hands: RaisedHand[]): Promise<{ lowered: number }>;
  admit(ctx: ExecutionContext, id: string, participant: string, admit: boolean): Promise<ParticipantView>;
  remove(ctx: ExecutionContext, id: string, participant: string): Promise<ParticipantView>;
  restrict(ctx: ExecutionContext, id: string, participant: string, stop: ("audio" | "video" | "screen")[], reason?: string): Promise<ParticipantView>;
  update(ctx: ExecutionContext, id: string, policy: { locked?: boolean; endsWithStarter?: boolean; publish?: Partial<CallPolicy["publish"]> }): Promise<CallView>;
  /**
   * Clears what a host stopped for the caller, as the caller's own act (RTC-012): only where the call's rules let
   * their role publish that kind. Nothing to clear is nothing done. Not a capability: it is part of publishing a
   * track from the person's own device, on the signaling channel, and nobody does it for them.
   */
  unstop(ctx: ExecutionContext, id: string, kind: "audio" | "video" | "screen"): Promise<void>;
  sweep(): Promise<void>;
  /**
   * The endpoints of a call whose media may go on now (R4; RTC-022, RTC-025): asked again of the call's origin and,
   * where the organization module is installed, of the person's membership, as the media lease is renewed. Whoever
   * the origin no longer admits, or who is no longer an active member, is removed from the call here, so that a
   * revocation whose notice was lost still reaches the media.
   */
  authorize(workspace: string, id: string): Promise<string[]>;
  /**
   * A device's signaling connection dropped without its leaving (RTC-034): it is `reconnecting` and keeps its place
   * for the grace period. Nothing is done when a newer connection of the device took over meanwhile.
   */
  dropped(workspace: string, id: string, endpoint: string, connectionEpoch: number): Promise<void>;
  /** Devices that stayed away longer than the grace period leave the call, as leaving would (RTC-034). */
  expireReconnecting(workspace: string, id: string, graceMs: number): Promise<number>;
}
/** What a join answers once its media is ready: the grant and the way to signaling (media.ts). */
export type AttachMedia = (ctx: ExecutionContext, answer: JoinAnswer) => Promise<JoinAnswer>;

export function createCallService(repository: RtcRepository, directory: Pick<Memberships, "of" | "people" | "memberDisplay">,
  events: Pick<Events, "publish">, now = Date.now, attach: AttachMedia = async (_ctx, answer) => answer,
  options: { membership?: boolean; meetingLimit?(): Promise<number>; maxDurationMinutes?(workspace: string): Promise<number>; presenting?(workspace: string, call: string): CallPresentation | undefined } = {}): RtcCallService {
  const rules = new Map<string, CallOriginRules>();
  const restrictListeners = new Set<(notice: CallRestrictionNotice) => void | Promise<void>>();
  const emit = (ctx: ExecutionContext, type: string, id: string, data: Record<string, unknown>) =>
    events.publish(ctx, type, { call: id, ...data }, { subject: id });
  const agentMeta = (ctx: ExecutionContext) => ctx.actor.agent
    ? { id: ctx.actor.agent.id, name: ctx.actor.agent.name, of: ctx.actor.id, ofName: ctx.actor.name, ...(appointmentMark(ctx) ? { delegation: appointmentMark(ctx) } : {}) }
    : undefined;
  const maxMinutesFor = async (store: RtcRepository, workspace: string) => {
    const raw = await store.readRules(() => options.maxDurationMinutes?.(workspace) ?? Promise.resolve(CALL_DEFAULTS.maxDurationMinutes));
    return Math.max(1, Math.min(CALL_DEFAULTS.maxDurationMinutes, Math.floor(raw || CALL_DEFAULTS.maxDurationMinutes)));
  };
  const durationExceeded = (c: CallRecord, limitMinutes: number) =>
    !callOver(c.state) && c.startedAt !== undefined && now() - c.startedAt >= limitMinutes * 60_000;
  const viewOf = (c: CallRecord, listening?: ListeningState[], maxDurationMinutes?: number): CallView => {
    const base = { ...callView(c, listening), ...(maxDurationMinutes !== undefined ? { maxDurationMinutes } : {}) };
    if (callOver(c.state)) return base;
    const presenting = options.presenting?.(c.workspace, c.id);
    return presenting ? { ...base, presenting } : base;
  };

  async function decide(store: RtcRepository, ctx: ExecutionContext, c: CallRecord, admission?: ParticipantView["admission"]) {
    const source = rules.get(c.originType);
    if (!source) throw new WorkspaceError("unavailable", "The app that controls admission to this call is unavailable.");
    return store.readRules(() => source.admit(ctx, { type: c.originType, id: c.originId }, callView(c), admission));
  }
  async function participantDecision(store: RtcRepository, ctx: ExecutionContext, c: CallRecord, p: ParticipantRecord) {
    if (p.kind === "agent") return appointed(p);
    const member = await store.readRules(async () => (await directory.of(p.user)).find(w => w.id === ctx.workspace));
    const target: ExecutionContext = { workspace: ctx.workspace, actor: { id: p.user, name: p.name, kind: "person" },
      role: member?.role, scopes: [], requestId: ctx.requestId, channel: "page" };
    return decide(store, target, c, p.admission);
  }
  const maySeeRoster = (c: CallRecord, p: ParticipantRecord) => p.admission === "admitted" ||
    (callOver(c.state) && (p.joinedAt !== undefined || (c.mode !== "meeting" && c.createdBy === p.user)));
  /**
   * The caller's participant. With `acting`, a call made by a person's agent is answered by the agent's own
   * participant where it is in this call by an appointment and is its actor's: the person need not be in the call
   * (docs/design/agent-host.md, section 2). In any other call the agent's call is its person's, as it was.
   */
  async function visibleParticipant(store: RtcRepository, ctx: ExecutionContext, c: CallRecord, acting = false) {
    // A run its place's module started under an appointment acts through that appointment's own participant, in its
    // own call, and through no other: never as its person, and never in another call, though the person hosts it
    // (AGH-103, HAT-28). The pipeline refuses such a call too (AX1); this holds where it is not asked.
    const appointment = appointmentMark(ctx);
    if (appointment !== undefined || (acting && ctx.actor.agent)) {
      const own = ctx.actor.agent && await store.participantOf(ctx.workspace, c.id, ctx.actor.agent.id);
      const mine = own?.kind === "agent" && own.agent?.of === ctx.actor.id && own.admission === "admitted" ? own : undefined;
      // A marked run has no other way in: not as its person, and not by what only a person does, leaving or a hand.
      if (appointment !== undefined) return acting && mine?.agent?.delegation === appointment ? mine : undefined;
      if (mine) return mine;
    }
    const p = await store.participantOf(ctx.workspace, c.id, ctx.actor.id);
    // An agent's participant is answered for its person's acting run alone: a caller in its account's own name, or
    // anyone else, never leaves, raises a hand or reads the call as it.
    if (!p || p.kind === "agent" || p.admission === "removed" || p.admission === "denied") return undefined;
    const decision = await decide(store, ctx, c, p.admission);
    if (decision.outcome === "deny") return undefined;
    return { ...p, role: currentRole(c, p.user, decision.role) };
  }
  async function current(store: RtcRepository, ctx: ExecutionContext, id: string, acting = false) {
    const c = await store.call(ctx.workspace, id);
    if (!c) throw hidden();
    const p = await visibleParticipant(store, ctx, c, acting);
    if (!p) throw hidden();
    return { c, p };
  }
  async function closeInvitation(store: RtcRepository, ctx: ExecutionContext, i: InvitationRecord, state: "accepted" | "declined" | "expired" | "cancelled", endpoint?: string) {
    await store.putInvitation({ ...i, state, answeredAt: now(), revision: i.revision + 1, ...(endpoint && { answeredEndpoint: endpoint }) });
    await emit(ctx, state === "accepted" || state === "declined" ? "rtc.invitation.answered" : "rtc.invitation.closed", i.call, { invitee: i.invitee, state, ...(endpoint && { endpoint }) });
  }
  const systemContext = (workspace: string): ExecutionContext => ({ workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "page", requestId: randomUUID() });
  /** One endpoint leaves, and its participant with it when it was their last; a direct call ends with them. */
  async function endpointLeaves(store: RtcRepository, ctx: ExecutionContext, c: CallRecord, e: EndpointRecord, reason: string) {
    const at = now();
    await putTimedEndpoint(store, c, { ...e, state: "left", leftAt: at });
    await emit(ctx, "rtc.endpoint.changed", c.id, { participant: e.participant, endpoint: e.id, state: "left", reason });
    const p = await store.participant(c.workspace, e.participant);
    const others = (await store.endpoints(c.workspace, c.id)).filter(other => other.participant === e.participant && other.id !== e.id && live(other));
    if (p && !others.length && p.admission === "admitted") {
      await store.putParticipant({ ...p, admission: "left", leftAt: at, revision: p.revision + 1 });
      await emit(ctx, "rtc.participant.left", c.id, { participant: p.id, user: p.user });
      if (c.mode === "direct" || (c.policy.endsWithStarter && p.user === c.createdBy)) return finish(store, ctx, c, "left");
    }
    const changed = { ...c, revision: c.revision + 1 };
    await trackEmptyRoom(store, changed);
    await store.putCall(changed);
    return changed;
  }
  async function finish(store: RtcRepository, ctx: ExecutionContext, c: CallRecord, reason: string) {
    if (callOver(c.state)) return c;
    const at = now();
    const done: CallRecord = { ...c, state: "ended", endedAt: at, endReason: reason, revision: c.revision + 1 };
    await store.putCall(done);
    for (const i of await store.invitations(c.workspace, c.id)) {
      if (i.state === "offered") await closeInvitation(store, ctx, i, reason === "missed" ? "expired" : "cancelled");
    }
    for (const e of (await store.endpoints(c.workspace, c.id)).filter(live)) await putTimedEndpoint(store, c, { ...e, state: "left", leftAt: at });
    for (const p of await store.participants(c.workspace, c.id)) {
      if (["admitted", "waiting", "invited"].includes(p.admission)) await store.putParticipant({ ...p, admission: "left", leftAt: at, revision: p.revision + 1 });
    }
    const byAgent = agentMeta(ctx);
    await emit(ctx, "rtc.call.ended", c.id, { reason, endedAt: at, ...(byAgent ? { byAgent } : {}) });
    return done;
  }
  async function start(ctx: ExecutionContext, input: StartCall) {
    const ids = [...new Set(input.invitees ?? [])].filter(id => id !== ctx.actor.id);
    if (input.mode === "direct" && ids.length !== 1) throw new WorkspaceError("invalid_input", "A direct call needs exactly one other person.");
    // Display names can be fetched ahead of the transaction. Membership itself is checked again under the write lock.
    const people = new Map((await directory.people(ctx.workspace, ids)).map(p => [p.id, p.name]));
    return repository.atomically(ctx.workspace, async store => {
      const at = now(), id = randomUUID();
      const key = input.operationId ?? ctx.idempotencyKey;
      const operationId = key && createHash("sha256").update(JSON.stringify([ctx.actor.id, ctx.delegation?.client, ctx.delegation?.grant, input.origin, key])).digest("hex");
      const candidate: CallRecord = { id, workspace: ctx.workspace, mode: input.mode, originId: input.origin.id, originType: input.origin.type,
        state: ids.length ? "ringing" : "provisioning", createdAt: at, createdBy: ctx.actor.id, ...(input.title && { title: input.title }),
        policy: { ...defaultCallPolicy, ...input.policy, publish: { ...defaultCallPolicy.publish, ...input.policy?.publish } },
        policyRevision: 1, revision: 1, mediaEpoch: 0, ...(operationId && { operationId }) };
      const decision = await decide(store, ctx, candidate);
      if (decision.outcome === "deny" || (input.mode !== "meeting" && decision.outcome !== "admit")) throw hidden();
      if (operationId) {
        const previous = await store.callByOperation(ctx.workspace, operationId);
        if (previous) {
          const originalInvitees = (await store.invitations(ctx.workspace, previous.id)).map(i => i.invitee).sort();
          if (previous.mode !== input.mode || previous.title !== candidate.title || JSON.stringify(originalInvitees) !== JSON.stringify(ids.toSorted())) throw conflict("That start key already belongs to a different call request.");
          return callView(previous);
        }
      }
      const [previous] = await store.callsOf(ctx.workspace, input.origin.type, input.origin.id, 1);
      if (input.mode === "meeting" && previous && !callOver(previous.state)) return callView(previous);
      if (previous && candidate.createdAt <= previous.createdAt) candidate.createdAt = previous.createdAt + 1;
      for (const person of ids) {
        const membership = await store.readRules(async () => (await directory.of(person)).find(w => w.id === ctx.workspace));
        if (!people.has(person) || !membership) throw hidden();
        const invitee: ExecutionContext = { workspace: ctx.workspace, actor: { id: person, name: people.get(person)!, kind: "person" },
          role: membership.role, requestId: ctx.requestId, channel: "page", scopes: [] };
        if ((await decide(store, invitee, candidate, "invited")).outcome === "deny") throw hidden();
      }
      // The starter can close Chat before joining. An instant room must still expire if nobody enters.
      if (input.openImmediately && input.mode === "meeting" && !ids.length) {
        candidate.state = "active";
        candidate.startedAt = candidate.createdAt;
        candidate.emptySince = at;
      }
      await store.putCall(candidate);
      await emit(ctx, "rtc.call.created", id, { origin: input.origin.type, originId: input.origin.id, mode: input.mode });
      if (candidate.state === "active") await emit(ctx, "rtc.call.active", id, { startedAt: candidate.startedAt });
      if (input.mode !== "meeting") {
        await store.putParticipant({ id: randomUUID(), workspace: ctx.workspace, call: id, user: ctx.actor.id, name: ctx.actor.name,
          role: "host", admission: "invited", source: decision.source, reason: decision.reason, stopped: stopped(), revision: 1 });
      }
      for (const user of ids) {
        const expiresAt = at + CALL_DEFAULTS.ringSeconds * 1000;
        await store.putInvitation({ workspace: ctx.workspace, call: id, invitee: user, inviteeName: people.get(user)!, invitedBy: ctx.actor.id,
          state: "offered", offeredAt: at, expiresAt, revision: 1 });
        await store.putParticipant({ id: randomUUID(), workspace: ctx.workspace, call: id, user, name: people.get(user)!, role: "participant",
          admission: "invited", source: "call.invitation", reason: "Invited to the call", stopped: stopped(), revision: 1 });
        await emit(ctx, "rtc.invitation.offered", id, { invitee: user, expiresAt });
      }
      return callView(candidate);
    });
  }

  async function checkMeetingCapacity(store: RtcRepository, c: CallRecord, participant: string, endpoints: EndpointRecord[]) {
    if (c.mode !== "meeting") return;
    if (endpoints.some(e => e.participant === participant && live(e))) return;
    const limit = await store.readRules(() => options.meetingLimit?.() ?? Promise.resolve(CALL_DEFAULTS.participants));
    if (await store.occupiedSeats(c.workspace, c.id) >= limit) throw conflict("The meeting is full. A place must open before another person can join.");
  }

  async function takeSeat(store: RtcRepository, ctx: ExecutionContext, c: CallRecord, p: ParticipantRecord, options: JoinCall) {
    const at = now();
    // The kind `agent` is the server's own: no device and no program joins as one, whichever way the request came (AGH-100).
    if (options.clientKind !== undefined && !(clientKinds as readonly string[]).includes(options.clientKind)) {
      throw new WorkspaceError("invalid_input", "A device joins as page, phone-page, ios or android.");
    }
    let endpoint = options.endpoint ? await store.endpoint(c.workspace, options.endpoint) : undefined;
    if (options.endpoint && (!endpoint || endpoint.call !== c.id || endpoint.participant !== p.id || !live(endpoint) || agents(endpoint))) throw hidden();
    const mode = options.mode ?? endpoint?.mode ?? "publish";
    const endpoints = await store.endpoints(c.workspace, c.id, p.id);
    await checkMeetingCapacity(store, c, p.id, endpoints);
    if (mode === "publish") {
      for (const seat of endpoints.filter(e => e.id !== endpoint?.id && e.participant === p.id && e.mode === "publish" && live(e))) {
        if (!options.handover) throw conflict("Another device publishes for you. Join to listen or hand the call over.");
        await putTimedEndpoint(store, c, { ...seat, mode: "listen", connectionEpoch: seat.connectionEpoch + 1 });
      }
    }
    // Issuing a fresh grant is not a signaling connection. A dropped endpoint keeps its original grace deadline.
    if (endpoint) endpoint = { ...endpoint, mode, ...(endpoint.state !== "reconnecting" && { state: "connected" as const, seenAt: at }),
      connectionEpoch: endpoint.connectionEpoch + 1 };
    else endpoint = { id: randomUUID(), workspace: c.workspace, call: c.id, participant: p.id, user: ctx.actor.id,
      deviceRef: randomUUID(), clientKind: options.clientKind ?? "page", mode, state: "connected", createdAt: at, seenAt: at, connectionEpoch: 1, protocolVersion: 1 };
    await putTimedEndpoint(store, c, endpoint);
    return endpoint;
  }

  async function enter(store: RtcRepository, ctx: ExecutionContext, c: CallRecord, options: JoinCall, answer: boolean): Promise<JoinAnswer> {
    const old = await store.participantOf(c.workspace, c.id, ctx.actor.id);
    // An agent's participant is made by its appointment alone, never by a join in its account's name.
    if (old?.kind === "agent") throw hidden();
    const decision = await decide(store, ctx, c, old?.admission);
    if (decision.outcome === "deny") throw hidden();
    // A direct call has its two people and nobody else. A group call admits whoever its origin admits now, rung or not:
    // a conversation's members (RTC-008, RTC-022). An origin that admits only the people called refuses the others itself.
    if (c.mode === "direct" && !old) throw hidden();
    const invite = (await store.invitations(c.workspace, c.id)).find(i => i.invitee === ctx.actor.id);
    if (answer && !invite) throw hidden();
    if (c.emptySince !== undefined && c.emptySince <= now() - CALL_DEFAULTS.emptyGraceSeconds * 1000) throw conflict("This call has ended.");
    const limitMinutes = await maxMinutesFor(store, c.workspace);
    if (durationExceeded(c, limitMinutes)) {
      await finish(store, systemContext(c.workspace), c, "max_duration");
      throw conflict("This call reached its maximum duration.");
    }
    if (callOver(c.state) || (answer && (invite!.state !== "offered" || invite!.expiresAt <= now()))) throw conflict("This invitation is no longer open.");
    if (c.mode === "direct" && invite?.state === "offered" && invite.expiresAt <= now()) throw conflict("This invitation expired.");
    const role = currentRole(c, ctx.actor.id, decision.role);
    const waiting = old?.admission === "removed" || old?.admission === "denied" ||
      (decision.outcome === "wait" && old?.admission !== "admitted") ||
      (c.policy.locked && !hosts(role) && old?.admission !== "admitted" && old?.admission !== "invited");
    const at = now(), admission = waiting ? "waiting" : "admitted";
    const p: ParticipantRecord = { id: old?.id ?? randomUUID(), workspace: c.workspace, call: c.id, user: ctx.actor.id, name: ctx.actor.name,
      role, admission, source: decision.source, reason: decision.reason, stopped: old?.stopped ?? stopped(), revision: (old?.revision ?? 0) + 1,
      ...(old?.admission === "admitted" && !waiting && old.hand !== undefined && { hand: old.hand }),
      ...(!waiting && { joinedAt: old?.joinedAt ?? at }) };
    await store.putParticipant(p);
    const endpoint = waiting ? undefined : await takeSeat(store, ctx, c, p, options);
    if (endpoint && invite?.state === "offered" && invite.expiresAt > at) await closeInvitation(store, ctx, invite, "accepted", endpoint.id);
    if (old?.admission !== admission) await emit(ctx, waiting ? "rtc.participant.waiting" : "rtc.participant.admitted", c.id, { participant: p.id, user: p.user, role });
    const active = !waiting && (c.mode === "meeting" || ctx.actor.id !== c.createdBy);
    const changed = { ...c, ...(active && { state: "active" as const, startedAt: c.startedAt ?? at }), revision: c.revision + 1 };
    if (endpoint) delete changed.emptySince;
    await store.putCall(changed);
    if (active && c.state !== "active") await emit(ctx, "rtc.call.active", c.id, { startedAt: changed.startedAt });
    return { call: viewOf(changed, await listeningViews(store, changed.workspace, changed.id), limitMinutes), admission: { ...decision, role, outcome: waiting ? "wait" : "admit" }, participant: p.id, ...(endpoint && { endpoint: endpoint.id }), media };
  }

  async function readCall(store: RtcRepository, ctx: ExecutionContext, id: string) {
    const call = await store.call(ctx.workspace, id);
    if (!call) throw hidden();
    return call;
  }
  async function trackEmptyRoom(store: RtcRepository, c: CallRecord) {
    if (c.state !== "active") return;
    // People keep a call open. An agent alone does not: it leaves with the call once the empty time has passed (section 2).
    if ((await store.endpoints(c.workspace, c.id)).some(e => live(e) && !agents(e))) delete c.emptySince;
    else c.emptySince ??= now();
  }
  async function leave(ctx: ExecutionContext, id: string, endpointId?: string) {
    return repository.atomically(ctx.workspace, async store => {
      const { c, p } = await current(store, ctx, id);
      if (callOver(c.state)) return callView(c);
      const endpoints = await store.endpoints(ctx.workspace, id);
      const mine = endpoints.filter(e => e.participant === p.id && live(e));
      if (endpointId && !mine.some(e => e.id === endpointId)) throw hidden();
      const removed = mine.filter(e => !endpointId || e.id === endpointId);
      for (const endpoint of removed) await putTimedEndpoint(store, c, { ...endpoint, state: "left", leftAt: now() });
      if (removed.length === mine.length && p.admission !== "left") {
        await store.putParticipant({ ...p, admission: "left", leftAt: now(), revision: p.revision + 1 });
        await emit(ctx, "rtc.participant.left", id, { participant: p.id, user: p.user });
        if (c.mode === "direct" || (c.policy.endsWithStarter && p.user === c.createdBy)) {
          return callView(await finish(store, ctx, c, c.state === "ringing" && p.user === c.createdBy ? "cancelled" : "left"));
        }
      }
      if (!removed.length && p.admission === "left") return callView(c);
      const changed = { ...c, revision: c.revision + 1 };
      await trackEmptyRoom(store, changed);
      await store.putCall(changed);
      return callView(changed);
    });
  }
  async function host(store: RtcRepository, ctx: ExecutionContext, id: string) {
    const { c, p } = await current(store, ctx, id, true);
    if (callOver(c.state)) throw conflict("This call has ended.");
    if (!hosts(p.role) || p.admission !== "admitted") throw new WorkspaceError("forbidden", "An admitted host can manage this call.");
    if (p.kind === "agent" && p.agent) {
      const place = await store.callAgent(ctx.workspace, id, p.agent.delegation);
      if (!place || place.leftAt !== undefined || place.held) throw new WorkspaceError("forbidden", "A host took over from the agent: it cannot act while held.");
    }
    return c;
  }
  async function moderate(ctx: ExecutionContext, id: string, participantId: string, action: "admit" | "deny" | "remove" | "restrict", stop: ("audio" | "video" | "screen")[] = [], reason?: string) {
    let restrictionNotice: CallRestrictionNotice | undefined;
    const view = await repository.atomically(ctx.workspace, async store => {
      const c = await host(store, ctx, id);
      const p = await store.participant(ctx.workspace, participantId);
      if (!p || p.call !== id) throw hidden();
      const decision = await participantDecision(store, ctx, c, p);
      if (action === "admit" && decision.outcome === "deny") throw hidden();
      const role = currentRole(c, p.user, decision.role);
      // An agent is a co-host by its appointment and still a host's to stop or remove: removing it is its stop (AGH-004).
      // It never moderates itself, and nobody admits or denies it: its appointment did.
      const agent = p.kind === "agent";
      if (agent && (ctx.actor.agent?.id === p.user || action === "admit" || action === "deny")) throw new WorkspaceError("forbidden", "This participant cannot be moderated by this control.");
      // Hard invariant (AGH-172): an appointed agent never turns anyone away from the waiting room.
      if (action === "deny" && ctx.actor.agent) throw new WorkspaceError("forbidden", "An agent never denies someone in the waiting room; only a host does.");
      if (p.user === ctx.actor.id || (!agent && decision.outcome !== "deny" && hosts(role))) throw new WorkspaceError("forbidden", "This participant cannot be moderated by this control.");
      const endpoints = await store.endpoints(ctx.workspace, id);
      const next = { ...p, role, stopped: { ...p.stopped }, revision: p.revision + 1 };
      if (action === "admit" || action === "deny") {
        if (p.admission !== "waiting") throw conflict("This participant is no longer in the waiting room.");
        if (action === "admit") await checkMeetingCapacity(store, c, p.id, endpoints);
        next.admission = action === "admit" ? "admitted" : "denied";
      } else if (action === "remove") {
        if (p.admission === "removed") return participantView(p, endpoints);
        next.admission = "removed";
        for (const e of endpoints.filter(e => e.participant === p.id && live(e))) await putTimedEndpoint(store, c, { ...e, state: "left", leftAt: now() });
      } else {
        if (p.admission !== "admitted") throw conflict("The participant is not admitted to this call.");
        if (stop.every(source => p.stopped[source])) return participantView(p, endpoints);
        for (const source of stop) next.stopped[source] = true;
      }
      await store.putParticipant(next);
      const changed = { ...c, policyRevision: c.policyRevision + 1, revision: c.revision + 1 };
      if (action === "remove") await trackEmptyRoom(store, changed);
      await store.putCall(changed);
      const byAgent = agentMeta(ctx);
      if (action === "restrict") {
        const trimmedReason = reason?.trim() ? reason.trim().slice(0, 300) : undefined;
        // Never leak private mute explanations or target user identity on the call-wide SSE stream (AGH-173, HAT-57).
        await emit(ctx, "rtc.call.changed", c.id, {
          policyRevision: changed.policyRevision, target: p.id, stopped: stop,
        });
        restrictionNotice = {
          workspace: ctx.workspace, call: c.id, target: p.id, targetUser: p.user, targetName: p.name, stopped: stop,
          ...(trimmedReason ? { reason: trimmedReason } : {}), ...(byAgent ? { byAgent } : {}),
        };
      } else {
        await emit(ctx, action === "remove" ? "rtc.participant.removed" : action === "admit" ? "rtc.participant.admitted" : "rtc.participant.denied", id,
          { participant: p.id, user: p.user, name: p.name, ...(action === "admit" && { role: next.role }), ...(byAgent ? { byAgent } : {}) });
      }
      return participantView(next, await store.endpoints(ctx.workspace, id));
    });
    if (restrictionNotice) {
      for (const listener of restrictListeners) {
        await Promise.resolve(listener(restrictionNotice)).catch(() => undefined);
      }
    }
    return view;
  }
  const answerInvitation = (ctx: ExecutionContext, id: string, accept: boolean, options: JoinCall) => repository.atomically(ctx.workspace, async store => {
    const c = await readCall(store, ctx, id);
    if (accept) return enter(store, ctx, c, options, true);
    if (!await visibleParticipant(store, ctx, c)) throw hidden();
    const invite = (await store.invitations(ctx.workspace, id)).find(i => i.invitee === ctx.actor.id);
    if (!invite) throw hidden();
    if (invite.state === "declined") return { declined: true as const, call: callView(c) };
    if (callOver(c.state) || invite.state !== "offered" || invite.expiresAt <= now()) throw conflict("This invitation is no longer open.");
    await closeInvitation(store, ctx, invite, "declined");
    const p = await store.participantOf(ctx.workspace, id, ctx.actor.id);
    if (p?.admission === "invited") await store.putParticipant({ ...p, admission: "left", leftAt: now(), revision: p.revision + 1 });
    if (c.mode === "direct") return { declined: true as const, call: callView(await finish(store, ctx, c, "declined")) };
    const changed = { ...c, revision: c.revision + 1 };
    await store.putCall(changed);
    return { declined: true as const, call: callView(changed) };
  });
  const service: RtcCallService = {
    origin(source) {
      if (rules.has(source.type)) throw new Error(`Call admission rules already exist for ${source.type}.`);
      rules.set(source.type, source);
    },
    onRestrict(listener) {
      restrictListeners.add(listener);
      return () => { restrictListeners.delete(listener); };
    },
    start, leave,
    admit: (ctx, id, participant, admit) => moderate(ctx, id, participant, admit ? "admit" : "deny"),
    remove: (ctx, id, participant) => moderate(ctx, id, participant, "remove"),
    restrict: (ctx, id, participant, stop, reason) => moderate(ctx, id, participant, "restrict", stop, reason),
    update: (ctx, id, changes) => repository.atomically(ctx.workspace, async store => {
      const c = await host(store, ctx, id);
      const policy = { ...c.policy, ...changes, publish: { ...c.policy.publish, ...changes.publish } };
      if (JSON.stringify(policy) === JSON.stringify(c.policy)) return callView(c);
      const changed = { ...c, policy, policyRevision: c.policyRevision + 1, revision: c.revision + 1 };
      await store.putCall(changed);
      const byAgent = agentMeta(ctx);
      await emit(ctx, "rtc.call.changed", id, { policyRevision: changed.policyRevision, ...(changes.locked !== undefined ? { locked: changes.locked } : {}), ...(byAgent ? { byAgent } : {}) });
      return callView(changed);
    }),
    // The room is placed and the grant made after the join is committed: no request to the media service holds the database.
    join: async (ctx, id, options = {}) => attach(ctx, await repository.atomically(ctx.workspace, async store => enter(store, ctx, await readCall(store, ctx, id), options, false))),
    answer: async (ctx, id, accept, options = {}) => {
      const answer = await answerInvitation(ctx, id, accept, options);
      return "declined" in answer ? answer : attach(ctx, answer);
    },
    unstop: (ctx, id, kind) => repository.atomically(ctx.workspace, async store => {
      const { c, p } = await current(store, ctx, id);
      if (callOver(c.state) || p.admission !== "admitted") throw new WorkspaceError("forbidden", "Join the call first.");
      if (!p.stopped[kind]) return;
      const action = kind === "audio" ? "media.publishAudio" : kind === "video" ? "media.publishVideo" : "media.publishScreen";
      if (!callAllows(p.role, action, c.policy)) throw new WorkspaceError("forbidden", "A host stopped this, and the call's rules do not let you turn it on again.");
      await store.putParticipant({ ...p, stopped: { ...p.stopped, [kind]: false }, revision: p.revision + 1 });
      const changed = { ...c, policyRevision: c.policyRevision + 1, revision: c.revision + 1 };
      await store.putCall(changed);
      await emit(ctx, "rtc.call.changed", id, { policyRevision: changed.policyRevision });
    }),
    hand: (ctx, id, raised) => repository.atomically(ctx.workspace, async store => {
      const { c, p } = await current(store, ctx, id);
      if (callOver(c.state) || p.admission !== "admitted") throw new WorkspaceError("forbidden", "Join the call before raising your hand.");
      if ((p.hand !== undefined) !== raised) {
        if (raised) {
          const highest = (await store.participants(ctx.workspace, id)).reduce((max, x) => Math.max(max, x.hand ?? 0), 0);
          p.hand = Math.max(now(), highest + 1);
        } else delete p.hand;
        p.revision += 1;
        await store.putParticipant(p);
        await store.putCall({ ...c, revision: c.revision + 1 });
        await emit(ctx, "rtc.participant.hand", id, { participant: p.id, raised });
      }
      return participantView(p, await store.endpoints(ctx.workspace, id, p.id));
    }),
    lowerHands: (ctx, id, hands) => repository.atomically(ctx.workspace, async store => {
      const c = await host(store, ctx, id);
      const participants = new Map((await store.participants(ctx.workspace, id)).map(p => [p.user, p]));
      const selected = new Set<string>();
      const raised: ParticipantRecord[] = [];
      for (const hand of hands) {
        if (selected.has(hand.user)) throw new WorkspaceError("invalid_input", "List each participant once.");
        selected.add(hand.user);
        const p = participants.get(hand.user);
        if (!p) throw hidden();
        if (p.admission !== "admitted" || p.hand === undefined) continue;
        if (p.revision !== hand.revision) throw conflict("A raised hand changed. Refresh the roster before lowering it.");
        raised.push(p);
      }
      const byAgent = agentMeta(ctx);
      for (const p of raised) {
        await store.putParticipant({ ...p, hand: undefined, revision: p.revision + 1 });
        await emit(ctx, "rtc.participant.hand", id, { participant: p.id, user: p.user, name: p.name, raised: false, ...(byAgent ? { byAgent } : {}) });
      }
      if (raised.length) await store.putCall({ ...c, revision: c.revision + 1 });
      return { lowered: raised.length };
    }),
    // Ending a call for everyone is a host's act, which an appointed agent may be given in its own call.
    end: (ctx, id) => repository.atomically(ctx.workspace, async store => {
      const { c, p } = await current(store, ctx, id, true);
      if (!hosts(p.role) || (p.admission !== "admitted" && ctx.actor.id !== c.createdBy)) throw new WorkspaceError("forbidden", "A host can end this call for everyone.");
      if (p.kind === "agent" && p.agent) {
        const place = await store.callAgent(ctx.workspace, id, p.agent.delegation);
        if (!place || place.leftAt !== undefined || place.held) throw new WorkspaceError("forbidden", "A host took over from the agent: it cannot act while held.");
      }
      return callView(await finish(store, ctx, c, "ended"));
    }),
    running: async (workspace, origin) => {
      const [c] = await repository.callsOf(workspace, origin.type, origin.id, 1);
      if (!c || callOver(c.state)) return undefined;
      const limitMinutes = await repository.atomically(workspace, (store) => maxMinutesFor(store, workspace));
      if (durationExceeded(c, limitMinutes)) {
        await repository.atomically(workspace, async (store) => {
          const latest = await store.call(workspace, c.id);
          if (latest && durationExceeded(latest, limitMinutes)) await finish(store, systemContext(workspace), latest, "max_duration");
        });
        return undefined;
      }
      return viewOf(c, await listeningViews(repository, workspace, c.id), limitMinutes);
    },
    history: async (workspace, origin, limit = 20) => (await repository.callsOf(workspace, origin.type, origin.id, limit)).map(c => viewOf(c)),
    get: (ctx, id) => repository.atomically(ctx.workspace, async store => {
      let c = await store.call(ctx.workspace, id);
      if (!c) return undefined;
      const limitMinutes = await maxMinutesFor(store, ctx.workspace);
      if (durationExceeded(c, limitMinutes)) c = await finish(store, systemContext(ctx.workspace), c, "max_duration");
      return await visibleParticipant(store, ctx, c, true) ? viewOf(c, callOver(c.state) ? undefined : await listeningViews(store, ctx.workspace, c.id), limitMinutes) : undefined;
    }),
    list: (ctx, limit) => repository.atomically(ctx.workspace, async store => {
      const result: CallView[] = [];
      for (const c of await store.callsWith(ctx.workspace, ctx.actor.id, limit)) if (await visibleParticipant(store, ctx, c)) result.push(viewOf(c, callOver(c.state) ? undefined : await listeningViews(store, ctx.workspace, c.id)));
      return result;
    }),
    ringing: async (ctx) => {
      const invitations = await repository.atomically(ctx.workspace, async store => {
        const result: InvitationView[] = [];
        for (const i of await store.invitationsFor(ctx.workspace, ctx.actor.id, ["offered"])) {
          if (i.expiresAt <= now()) continue;
          const c = await store.call(ctx.workspace, i.call);
          if (c && !callOver(c.state) && await visibleParticipant(store, ctx, c)) result.push(invitationView(i));
        }
        return result;
      });
      if (!invitations.length) return invitations;
      const callers = [...new Set(invitations.map(i => i.invitedBy))];
      const people = new Map((await directory.people(ctx.workspace, callers).catch(() => [])).map(p => [p.id, p]));
      return invitations.map(invitation => {
        const caller = people.get(invitation.invitedBy);
        return { ...invitation, invitedByName: caller?.name, invitedByPicture: caller?.picture };
      });
    },
    participant: async (ctx, id) => {
      const found = await repository.atomically(ctx.workspace, async store => {
        const c = await store.call(ctx.workspace, id);
        const p = c && await visibleParticipant(store, ctx, c, true);
        return p && participantView(p, await store.endpoints(ctx.workspace, id, p.id));
      });
      if (!found) return undefined;
      return (await enrichParticipantViews(ctx.workspace, [found], directory))[0];
    },
    participants: async (workspaceOrCtx, id) => {
      if (typeof workspaceOrCtx === "string") {
        const views = await repository.atomically(workspaceOrCtx, async store => {
          const [rows, endpoints] = await Promise.all([store.participants(workspaceOrCtx, id), store.endpoints(workspaceOrCtx, id)]);
          return roster(rows, endpoints);
        });
        return enrichParticipantViews(workspaceOrCtx, views, directory);
      }
      const views = await repository.atomically(workspaceOrCtx.workspace, async store => {
        const { c, p } = await current(store, workspaceOrCtx, id, true);
        const endpoints = await store.endpoints(workspaceOrCtx.workspace, id);
        const participants = maySeeRoster(c, p) ? await store.participants(workspaceOrCtx.workspace, id) : [p];
        return roster(participants.filter(x => x.admission !== "waiting" || x.id === p.id || hosts(p.role)).map(x => x.id === p.id ? p : x), endpoints);
      });
      return enrichParticipantViews(workspaceOrCtx.workspace, views, directory);
    },
    closeCall: (workspace, id, reason = "ended") => repository.atomically(workspace, async store => {
      const c = await store.call(workspace, id);
      if (!c || callOver(c.state)) return;
      await finish(store, systemContext(workspace), c, reason);
    }),
    invitations: (ctx, id) => repository.atomically(ctx.workspace, async store => {
      const { c, p } = await current(store, ctx, id);
      const invitations = await store.invitations(ctx.workspace, id);
      return invitations.filter(i => maySeeRoster(c, p) || i.invitee === p.user).map(invitationView);
    }),
    snapshot: async (ctx, id, stage) => {
      const snap = await repository.atomically(ctx.workspace, async store => {
        const existing = await store.call(ctx.workspace, id);
        if (!existing) throw hidden();
        const limitMinutes = await maxMinutesFor(store, ctx.workspace);
        const c = durationExceeded(existing, limitMinutes) ? await finish(store, systemContext(ctx.workspace), existing, "max_duration") : existing;
        const p = await visibleParticipant(store, ctx, c, true);
        if (!p) throw hidden();
        const visible = maySeeRoster(c, p);
        // The extra row distinguishes a large live room from a small room for the polling fallback.
        const subset = stage && visible && p.admission === "admitted" && c.mode === "meeting" && !callOver(c.state)
          ? await store.stageRoster(ctx.workspace, id, p.id, CALL_DEFAULTS.participants + 1) : undefined;
        const endpoints = subset?.endpoints ?? await store.endpoints(ctx.workspace, id, visible ? undefined : p.id);
        const participants = subset?.participants ?? (visible ? await store.participants(ctx.workspace, id) : [p]);
        const invitations = await store.invitations(ctx.workspace, id);
        const listening = callOver(c.state) ? undefined : await listeningViews(store, ctx.workspace, id);
        return { call: viewOf(c, listening, limitMinutes), participants: roster(participants.filter(x => x.admission !== "waiting" || x.id === p.id || hosts(p.role)).map(x => x.id === p.id ? p : x), endpoints),
          invitations: invitations.filter(i => maySeeRoster(c, p) || i.invitee === p.user).map(invitationView),
          you: { participant: p.id, role: p.role, actions: p.admission === "admitted" ? actionsOf(p.role, c.policy) : [] } };
      });
      return { ...snap, participants: await enrichParticipantViews(ctx.workspace, snap.participants, directory) };
    },
    async revisit(ctx, origin) {
      await repository.atomically(ctx.workspace, async store => {
        const [c] = await store.callsOf(ctx.workspace, origin.type, origin.id, 1);
        if (!c || callOver(c.state)) return;
        let policyChanged = false;
        for (const p of await store.participants(ctx.workspace, c.id)) {
          // An agent stands by its appointment, which its place's module ends: the origin's rules say nothing of it.
          if (p.admission === "removed" || p.kind === "agent") continue;
          const decision = await participantDecision(store, ctx, c, p);
          if (decision.outcome !== "deny") {
            const role = currentRole(c, p.user, decision.role);
            if (role !== p.role) {
              await store.putParticipant({ ...p, role, revision: p.revision + 1 });
              policyChanged = true;
            }
            continue;
          }
          policyChanged = true;
          await store.putParticipant({ ...p, admission: "removed", revision: p.revision + 1 });
          for (const e of (await store.endpoints(ctx.workspace, c.id)).filter(e => e.participant === p.id && live(e))) {
            await putTimedEndpoint(store, c, { ...e, state: "left", leftAt: now() });
          }
          const i = (await store.invitations(ctx.workspace, c.id)).find(i => i.invitee === p.user && i.state === "offered");
          if (i) await closeInvitation(store, ctx, i, "cancelled");
          await emit(ctx, "rtc.participant.removed", c.id, { participant: p.id, user: p.user });
        }
        const previous = c.emptySince;
        await trackEmptyRoom(store, c);
        if (policyChanged || c.emptySince !== previous) {
          const policyRevision = c.policyRevision + (policyChanged ? 1 : 0);
          await store.putCall({ ...c, policyRevision, revision: c.revision + 1 });
          if (policyChanged) await emit(ctx, "rtc.call.changed", c.id, { policyRevision });
        }
      });
    },
    async sweep() {
      await repository.atomically(async store => {
        for (const c of await store.emptyCalls(now() - CALL_DEFAULTS.emptyGraceSeconds * 1000, 100)) {
          const ctx: ExecutionContext = { workspace: c.workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "page", requestId: randomUUID() };
          await finish(store, ctx, c, "empty");
        }
        for (const i of await store.expiring(now(), 100)) {
          const ctx: ExecutionContext = { workspace: i.workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "page", requestId: randomUUID() };
          const c = await store.call(i.workspace, i.call);
          if (!c || callOver(c.state)) continue;
          await closeInvitation(store, ctx, i, "expired");
          if (c.mode === "direct") await finish(store, ctx, c, "missed");
          else await store.putCall({ ...c, revision: c.revision + 1 });
        }
      });
    },
    authorize: (workspace, id) => repository.atomically(workspace, async store => {
      const c = await store.call(workspace, id);
      if (!c || callOver(c.state)) return [];
      const limitMinutes = await maxMinutesFor(store, workspace);
      if (durationExceeded(c, limitMinutes)) {
        await finish(store, systemContext(workspace), c, "max_duration");
        return [];
      }
      const ctx = systemContext(workspace);
      const endpoints = await store.endpoints(workspace, id);
      const keep = new Set<string>();
      let removed = false;
      for (const p of await store.participants(workspace, id)) {
        // An agent's endpoint is not renewed with the call's: it has a short lease of its own, renewed by whoever holds its session (AGH-302).
        if (p.admission !== "admitted" || p.kind === "agent") continue;
        const member = await store.readRules(async () => (await directory.of(p.user)).find(w => w.id === workspace));
        const decision = options.membership && !member ? undefined : await participantDecision(store, ctx, c, p);
        if (decision && decision.outcome !== "deny") { keep.add(p.id); continue; }
        // The notice of this change never came, or came to nobody: the lease's look finds it all the same (RAT-11).
        removed = true;
        await store.putParticipant({ ...p, admission: "removed", revision: p.revision + 1 });
        for (const e of endpoints.filter(e => e.participant === p.id && live(e))) await putTimedEndpoint(store, c, { ...e, state: "left", leftAt: now() });
        await emit(ctx, "rtc.participant.removed", id, { participant: p.id, user: p.user });
      }
      if (removed) {
        const changed = { ...c, policyRevision: c.policyRevision + 1, revision: c.revision + 1 };
        await trackEmptyRoom(store, changed);
        await store.putCall(changed);
      }
      return endpoints.filter(e => live(e) && keep.has(e.participant)).map(e => e.id);
    }),
    dropped: (workspace, id, endpointId, connectionEpoch) => repository.atomically(async store => {
      const c = await store.call(workspace, id), e = await store.endpoint(workspace, endpointId);
      if (!c || callOver(c.state) || !e || e.call !== id || e.state !== "connected" || e.connectionEpoch !== connectionEpoch) return;
      await putTimedEndpoint(store, c, { ...e, state: "reconnecting", seenAt: now() });
      await store.putCall({ ...c, revision: c.revision + 1 });
      await emit(systemContext(workspace), "rtc.endpoint.changed", id, { participant: e.participant, endpoint: e.id, state: "reconnecting", reason: "connection_lost" });
    }),
    expireReconnecting: (workspace, id, graceMs) => repository.atomically(async store => {
      let c = await store.call(workspace, id);
      if (!c || callOver(c.state)) return 0;
      let gone = 0;
      for (const e of await store.endpoints(workspace, id)) {
        // An agent's endpoint has no signaling connection to come back: it is reconnecting until a worker holds its session again (AGH-104).
        if (e.state !== "reconnecting" || agents(e) || e.seenAt > now() - graceMs || callOver(c.state)) continue;
        c = await endpointLeaves(store, systemContext(workspace), c, e, "grace_ended");
        gone++;
      }
      return gone;
    }),
    authority: {
      membership: (workspace, id, user, context) => repository.atomically(workspace, async store => {
        const c = await store.call(workspace, id);
        if (!c || callOver(c.state)) return undefined;
        // When an agent acts (or a call carries an appointment mark), strictly resolve only the active, non-held
        // appointed agent participant for that exact user and appointment — NEVER fall through to the human row.
        const appointment = context ? appointmentMark(context) : undefined;
        if (context && (appointment !== undefined || context.actor.agent)) {
          if (appointment === undefined || context.actor.id !== user || !context.actor.agent) return undefined;
          const own = await store.participantOf(workspace, id, context.actor.agent.id);
          const mine = own?.kind === "agent" && own.agent?.of === user && own.agent.delegation === appointment && own.admission === "admitted" ? own : undefined;
          if (!mine) return undefined;
          const place = await store.callAgent(workspace, id, appointment);
          if (!place || place.leftAt !== undefined || place.held) return undefined;
          return { workspace, call: id, user, participant: mine.id, role: mine.role, stopped: mine.stopped, admission: mine.admission, policy: c.policy, policyRevision: c.policyRevision, mediaEpoch: c.mediaEpoch };
        }
        const p = await store.participantOf(workspace, id, user);
        if (!p || p.admission !== "admitted") return undefined;
        const ctx: ExecutionContext = context ?? { workspace, actor: { id: user, name: p.name, kind: "person" }, scopes: [], channel: "page", requestId: randomUUID() };
        const d = await decide(store, ctx, c, p.admission);
        if (d.outcome === "deny") return undefined;
        return { workspace, call: id, user, participant: p.id, role: currentRole(c, p.user, d.role), stopped: p.stopped, admission: p.admission, policy: c.policy, policyRevision: c.policyRevision, mediaEpoch: c.mediaEpoch };
      }),
      async endpoint(workspace, call, endpoint) {
        const e = await repository.endpoint(workspace, endpoint);
        return e?.call === call ? { participant: e.participant, active: live(e), publishes: e.mode === "publish", connectionEpoch: e.connectionEpoch } : undefined;
      },
      mediaObject: async () => undefined,
    },
  };
  return service;
}
