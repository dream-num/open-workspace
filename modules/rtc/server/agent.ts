import { randomUUID } from "node:crypto";
import { delegationInForce, type AgentDelegation } from "@open-workspace/core/agent-delegation";
import { CALL_RESOURCE, callOver, mayMove, type AgentParticipant, type ParticipantView } from "@open-workspace/core/call";
import { agentTransitions, type AgentBlock, type AgentState } from "@open-workspace/core/call-agent";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { CallAgentEntry, CallAgentPlace, CallAgents } from "@open-workspace/server-core/call-agents";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { putTimedEndpoint } from "./attendance.ts";
import { enrichParticipantViews, participantView } from "./call-service.ts";
import type { CallAgentRecord, EndpointRecord, ParticipantRecord, RtcRepository, VoiceSessionRecord } from "./repository.ts";

/*
 * The agent in a call (MA1; requirements-agent-host, AGH-100 to AGH-105, AGH-302; docs/design/agent-host.md,
 * sections 2 and 8): a participant of its own whose user is the agent's account, with an endpoint of the kind `agent`
 * that no device opened. Meet asks for it through CALL_AGENTS once it has checked who appoints whom.
 *
 * - Nothing of the agent lives in a page or in this process: its participant, its endpoint, its place by appointment
 *   and its voice session are rows. Its endpoint is `joining` until a worker holds the call's voice session,
 *   `connected` while one does and `reconnecting` when that holder was lost (voice-session.ts).
 * - A stop and a hold are done by the process that was asked, at once (AGH-302): the rows are written, and for a stop
 *   the endpoint is closed at the media service by this process's own request. No worker is waited for, alive or not.
 * - The agent is a co-host of this call for its appointment's time (AGH-103). Its standing is its appointment's: the
 *   call's origin is never asked about it, and no join in its account's name makes or revives its participant.
 * - It carries no audio yet: hearing is MA2's and its voice MA3's, which need the call voice service. What needs that
 *   service is refused here with the reason until then.
 */

/** What an agent needs of the call's media: whether there is any, and its endpoint closed there at once. */
export interface AgentMedia {
  configured(): Promise<boolean>;
  closeEndpoint(workspace: string, call: string, endpoint: string): Promise<boolean>;
  /** Tells the signaling sessions of the call, in this process, to look at it now. */
  poke(workspace: string, call: string): void;
}

export const noMediaForAgents = "This workspace has no media service, so an agent cannot join a call: it would neither hear nor be heard. An administrator connects one in Admin › Apps › Calls.";
const noVoiceService = "This workspace has no call voice service yet, so an agent neither hears the room nor speaks in it.";
const gone = () => new WorkspaceError("not_found", "This agent is not in the call.");
const live = (endpoint: EndpointRecord) => endpoint.state !== "left";
const system = (workspace: string): ExecutionContext => ({ workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "page", requestId: randomUUID() });
/** What a tile shows: held while a host took over, whatever the agent was doing, unless it is blocked. */
export const shownState = (agent: Pick<CallAgentRecord, "state" | "held">): AgentState => agent.held && agent.state !== "blocked" ? "held" : agent.state;

export interface RtcCallAgents extends CallAgents {
  /**
   * Ends an agent's part in a call and says why its endpoint left. The same as `leave`, for RTC's own callers: a
   * removal by a host, a call that ended, an appointment the holder found ended.
   */
  left(workspace: string, call: string, delegation: string): Promise<CallAgentRecord | undefined>;
}

export function createCallAgents(options: {
  repository: RtcRepository;
  events: Pick<Events, "publish">;
  media: AgentMedia;
  directory?: Pick<Memberships, "people" | "memberDisplay">;
  /** How many distinct participants a meeting's call holds: the agent takes one of the places (AGH-100, RTC-032). */
  meetingLimit(): Promise<number>;
  log(error: unknown, message: string): void;
  /** Ends the call's voice session where nothing wants it any more, once an agent left (voice-session.ts). */
  settle?(workspace: string, call: string): Promise<unknown>;
  /** Clears an agent's active voice at the call voice service immediately from this process (AGH-004, AGH-175, AGH-302). */
  clearVoice?(workspace: string, call: string, delegation: string, hold?: boolean): Promise<unknown>;
  /** Releases any speaking floor grant held by an agent when it leaves or is held (AGH-025). */
  releaseFloor?(workspace: string, call: string, delegation: string): Promise<unknown>;
  now?: () => number;
}): RtcCallAgents {
  const { repository, events, media, log, now = Date.now } = options;
  const emit = (workspace: string, type: string, call: string, data: Record<string, unknown>) =>
    events.publish(system(workspace), type, { call, ...data }, { subject: call });

  // Leaving twice leaves once, and whoever asks second waits for the first: a stop has answered only once the endpoint
  // was closed at the media service, also when a notice of the same end made this process begin a moment earlier.
  const leaving = new Map<string, Promise<CallAgentRecord | undefined>>();
  function left(workspace: string, call: string, delegation: string) {
    const key = JSON.stringify([workspace, call, delegation]), running = leaving.get(key);
    if (running) return running.then(() => undefined);
    const work = leave(workspace, call, delegation).finally(() => leaving.delete(key));
    leaving.set(key, work);
    return work;
  }
  async function leave(workspace: string, call: string, delegation: string) {
    const ended = await repository.atomically(async (store) => {
      const agent = await store.callAgent(workspace, call, delegation);
      if (!agent || agent.leftAt !== undefined) return undefined;
      const at = now();
      const done: CallAgentRecord = { ...agent, leftAt: at, held: false, state: "idle", revision: agent.revision + 1 };
      delete done.blocked;
      delete done.utterance;
      await store.putCallAgent(done);
      // Leaving ends any room hearing held by this agent immediately (AGH-111).
      await store.removeListening(workspace, call, agent.participant);
      const c = await store.call(workspace, call);
      const endpoint = await store.endpoint(workspace, agent.endpoint);
      if (c && endpoint && live(endpoint)) {
        await putTimedEndpoint(store, c, { ...endpoint, state: "left", leftAt: at });
        if (!callOver(c.state)) await emit(workspace, "rtc.endpoint.changed", call, { participant: agent.participant, endpoint: endpoint.id, state: "left", reason: "agent_left" });
      }
      const participant = await store.participant(workspace, agent.participant);
      // A host's removal marked it removed already, and a call that ended marked everyone left.
      if (participant?.admission === "admitted") {
        await store.putParticipant({ ...participant, admission: "left", leftAt: at, revision: participant.revision + 1 });
        await emit(workspace, "rtc.participant.left", call, { participant: participant.id, user: participant.user });
      }
      if (c && !callOver(c.state)) await store.putCall({ ...c, revision: c.revision + 1 });
      return done;
    });
    if (!ended) return undefined;
    media.poke(workspace, call);
    // Closed at the media service and cleared at the call voice service by this process, now and first (AGH-302):
    // nothing else this does may delay it. Out of reach, the endpoint's own three seconds end it.
    await Promise.all([
      options.releaseFloor?.(workspace, call, delegation).catch((error) => log(error, "Releasing an agent's floor on leave failed")),
      options.clearVoice?.(workspace, call, delegation, true).catch((error) => log(error, "Clearing an agent's voice at the call voice service failed")),
      media.closeEndpoint(workspace, call, ended.endpoint).catch((error) => log(error, "Closing an agent's endpoint at the media service failed")),
    ]);
    // The call's voice session ends with what needed it, its last agent or anything else that registered a need: no
    // worker holds what nobody needs. Asked after the commit, outside it, as the needs are.
    await options.settle?.(workspace, call).catch((error) => log(error, "Ending a call's voice session nobody needs failed"));
    return ended;
  }

  const unbuilt = () => { throw new WorkspaceError("not_configured", noVoiceService); };

  return {
    left,
    async join(context: ExecutionContext, call: string, delegation: AgentDelegation, agent: AgentParticipant & { id: string; name: string }): Promise<ParticipantView> {
      if (delegation.workspace !== context.workspace || delegation.place.type !== CALL_RESOURCE || delegation.place.id !== call || delegation.agent.id !== agent.id) {
        throw new WorkspaceError("invalid_input", "The appointment is not this agent's for this call.");
      }
      if (delegation.role !== "host" && delegation.role !== "attendee") throw new WorkspaceError("invalid_input", "An agent is in a call as its host or as an attendee.");
      const role = delegation.role;
      if (!delegationInForce(delegation, now())) throw new WorkspaceError("conflict", "The appointment has ended.");
      if (!await media.configured()) throw new WorkspaceError("not_configured", noMediaForAgents);
      const limit = await options.meetingLimit();
      const joined = await repository.atomically(async (store) => {
        const c = await store.call(context.workspace, call);
        if (!c) throw new WorkspaceError("not_found", "This call is unavailable to you.");
        if (callOver(c.state)) throw new WorkspaceError("conflict", "This call has ended.");
        const all = await store.callAgents(context.workspace, call);
        const mine = all.find((other) => other.delegation === delegation.id);
        const endpoints = await store.endpoints(context.workspace, call);
        if (mine && mine.leftAt === undefined) {
          // Joining twice joins once: the appointment's participant is answered as it is.
          return { participant: (await store.participant(context.workspace, mine.participant))!, endpoints, fresh: false };
        }
        // One agent hosts a call; a second is refused, whoever appointed it (AGH-025).
        if (role === "host" && all.some((other) => other.leftAt === undefined && other.role === "host")) {
          throw new WorkspaceError("conflict", "Another agent hosts this call.");
        }
        // The same agent account cannot occupy two roles in the same call simultaneously (AGH-025).
        if (all.some((other) => other.leftAt === undefined && other.agent === agent.id && other.delegation !== delegation.id)) {
          throw new WorkspaceError("conflict", "This agent is already in this call under another role.");
        }
        const old = await store.participantOf(context.workspace, call, agent.id);
        if (old && old.kind !== "agent") throw new WorkspaceError("conflict", "That account is in the call as a person.");
        // The agent takes one of the meeting's places, as a person does (AGH-100, RTC-032).
        const present = new Set(endpoints.filter(live).map((endpoint) => endpoint.participant));
        if (c.mode === "meeting" && !present.has(old?.id ?? "") && present.size >= limit) {
          throw new WorkspaceError("conflict", "The meeting is full. A place must open before the agent can join.");
        }
        const at = now();
        const participant: ParticipantRecord = {
          id: old?.id ?? randomUUID(), workspace: context.workspace, call, user: agent.id, name: agent.name,
          // A hosting agent is a co-host for this call and its appointment's time, never the host (AGH-103).
          role: role === "host" ? "cohost" : "participant", admission: "admitted", source: "agent.delegation",
          reason: role === "host" ? "Appointed to host the call" : "Attends for its person", stopped: { audio: false, video: false, screen: false },
          revision: (old?.revision ?? 0) + 1, joinedAt: old?.joinedAt ?? at, kind: "agent",
          agent: { of: agent.of, ...(agent.forName ? { forName: agent.forName } : {}), delegation: delegation.id, role, ...(agent.face && { face: agent.face }), ...(agent.organizationAgent ? { organizationAgent: true } : {}) },
        };
        await store.putParticipant(participant);
        // The endpoint the server holds. It will publish the agent's voice (MA3), so it has the participant's seat;
        // it is `joining` until a worker holds the call's voice session.
        const endpoint: EndpointRecord = { id: randomUUID(), workspace: context.workspace, call, participant: participant.id, user: agent.id, deviceRef: randomUUID(),
          clientKind: "agent", mode: "publish", state: "joining", createdAt: at, seenAt: at, connectionEpoch: 1, protocolVersion: 1 };
        await putTimedEndpoint(store, c, endpoint);
        await store.putCallAgent({ workspace: context.workspace, call, delegation: delegation.id, participant: participant.id, endpoint: endpoint.id, agent: agent.id,
          person: agent.of, role, state: "idle", held: false, joinedAt: at, revision: (mine?.revision ?? 0) + 1 });
        const session = await store.voiceSession(context.workspace, call);
        // A session that ended is wanted again, under whatever fence its next holder takes; one that is held goes on.
        const wanted: VoiceSessionRecord = !session || session.state === "ended"
          ? { workspace: context.workspace, call, state: "waiting", fence: session?.fence ?? 0, updatedAt: at } : { ...session, updatedAt: at };
        await store.putVoiceSession(wanted);
        // A worker that holds the session already holds this agent too.
        if (wanted.state === "held") await putTimedEndpoint(store, c, { ...endpoint, state: "connected" });
        await store.putCall({ ...c, revision: c.revision + 1 });
        await events.publish(context, "rtc.participant.admitted", { call, participant: participant.id, user: participant.user, role: participant.role }, { subject: call });
        return { participant, endpoints: await store.endpoints(context.workspace, call), fresh: true };
      });
      if (joined.fresh) media.poke(context.workspace, call);
      return (await enrichParticipantViews(context.workspace, [participantView(joined.participant, joined.endpoints)], options.directory))[0]!;
    },

    async ready() { return await media.configured() ? { ready: true } : { ready: false, reason: noMediaForAgents }; },

    async leave(workspace, call, delegation) { await left(workspace, call, delegation); },

    async get(workspace, call, delegation): Promise<CallAgentPlace | undefined> {
      const found = await repository.atomically(async (store) => {
        const agent = await store.callAgent(workspace, call, delegation);
        if (!agent || agent.leftAt !== undefined) return undefined;
        const participant = await store.participant(workspace, agent.participant);
        if (!participant) return undefined;
        return { participant: participantView(participant, await store.endpoints(workspace, call)), state: shownState(agent), held: agent.held, ...(agent.blocked !== undefined && { blocked: agent.blocked }) };
      });
      if (!found) return undefined;
      const [enriched] = await enrichParticipantViews(workspace, [found.participant], options.directory);
      return { ...found, participant: enriched! };
    },

    async list(workspace, call): Promise<CallAgentEntry[]> {
      const entries = await repository.atomically(async (store) => {
        const active = (await store.callAgents(workspace, call)).filter((agent) => agent.leftAt === undefined);
        if (!active.length) return [];
        const [participants, endpoints] = await Promise.all([store.participants(workspace, call), store.endpoints(workspace, call)]);
        const byId = new Map(participants.map((p) => [p.id, p]));
        return active
          .sort((a, b) => (a.role === "host" ? -1 : b.role === "host" ? 1 : a.joinedAt - b.joinedAt))
          .flatMap((agent): CallAgentEntry[] => {
            const participant = byId.get(agent.participant);
            if (!participant) return [];
            return [{
              delegation: agent.delegation,
              role: agent.role === "host" ? "host" : "attending",
              appointedBy: agent.person,
              participant: participantView(participant, endpoints),
              state: shownState(agent),
              held: agent.held,
              ...(agent.blocked !== undefined && { blocked: agent.blocked }),
            }];
          });
      });
      if (!entries.length) return entries;
      const enriched = await enrichParticipantViews(workspace, entries.map((e) => e.participant), options.directory);
      return entries.map((entry, idx) => ({ ...entry, participant: enriched[idx]! }));
    },

    async hold(workspace, call, delegation, held) {
      const changed = await repository.atomically(async (store) => {
        const agent = await store.callAgent(workspace, call, delegation);
        if (!agent || agent.leftAt !== undefined) throw gone();
        if (agent.held === held) return false;
        const at = now();
        const next: CallAgentRecord = { ...agent, held, revision: agent.revision + 1, ...(held ? { heldAt: at } : {}) };
        // What it was saying is dropped with the hold; resumed, it returns to listening if hearing is on, else idle (AGH-175).
        if (agent.state !== "blocked") {
          const listens = !held && (await store.listening(workspace, call)).some((row) => row.participant === agent.participant);
          next.state = listens ? "listening" : "idle";
          delete next.utterance;
        }
        if (!held) delete next.heldAt;
        await store.putCallAgent(next);
        const c = await store.call(workspace, call);
        if (c && !callOver(c.state)) await store.putCall({ ...c, revision: c.revision + 1 });
        return true;
      });
      // The row is the hold, and the calling process clears (or unholds) the voice at the call voice service immediately (AGH-175, AGH-302).
      if (changed) {
        if (held) await options.releaseFloor?.(workspace, call, delegation).catch((error) => log(error, "Releasing an agent's floor on hold failed"));
        await options.clearVoice?.(workspace, call, delegation, held).catch((error) => log(error, "Clearing an agent's voice for hold failed"));
        media.poke(workspace, call);
      }
    },

    async state(workspace, call, delegation, state: AgentState, detail?: { utterance?: string; blocked?: AgentBlock }) {
      // `held` is the hold's own state, made by `hold` and by nothing else.
      if (state === "held") throw new WorkspaceError("invalid_input", "An agent is held by a host, through hold.");
      const changed = await repository.atomically(async (store) => {
        const agent = await store.callAgent(workspace, call, delegation);
        if (!agent || agent.leftAt !== undefined) throw gone();
        // Held, it shows as held: only that it is blocked, or no longer, changes what is kept (AGH-175).
        if (agent.held && state !== "blocked" && agent.state !== "blocked") return false;
        if (agent.state === state && agent.utterance === detail?.utterance && agent.blocked === (state === "blocked" ? detail?.blocked ?? "failed" : undefined)) return false;
        if (agent.state !== state && !mayMove(agentTransitions, agent.state, state)) throw new WorkspaceError("conflict", `An agent does not go from ${agent.state} to ${state}.`);
        const next: CallAgentRecord = { ...agent, state, revision: agent.revision + 1 };
        delete next.utterance;
        delete next.blocked;
        if (detail?.utterance !== undefined) next.utterance = detail.utterance;
        if (state === "blocked") next.blocked = detail?.blocked ?? "failed";
        await store.putCallAgent(next);
        return true;
      });
      if (changed) media.poke(workspace, call);
    },

    listening: unbuilt, captions: unbuilt, say: unbuilt, clear: unbuilt, captionsAfter: unbuilt,
  };
}
