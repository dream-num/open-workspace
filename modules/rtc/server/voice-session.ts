import { randomUUID } from "node:crypto";
import { CALL_RESOURCE, callOver } from "@open-workspace/core/call";
import { CALL_AGENT_BOUNDS } from "@open-workspace/core/call-agent";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import type { CallAgentLoop, CallHearing, CallPromptSource, CallVoiceNeed, CallVoiceSessions } from "@open-workspace/server-core/call-agents";
import type { Events } from "@open-workspace/server-core/events";
import { keptConnectionAborts, type KeptConnectionEnd, type KeptConnections, type KeptConnectionSource } from "@open-workspace/server-core/kept-connections";
import { putTimedEndpoint } from "./attendance.ts";
import type { RtcCallAgents } from "./agent.ts";
import type { CallAgentRecord, RtcRepository } from "./repository.ts";

/*
 * A call's voice session and who holds it (MA1; requirements-agent-host, AGH-104, AGH-302, AGH-305;
 * docs/design/agent-host.md, sections 4 and 8). A call an agent is in has one session, held by one worker process
 * under a lease of the cluster's, taken through the keeper of kept connections with a lease of this source's own
 * length (`rtc.voiceLeaseSeconds`, 6, renewed three times a lease).
 *
 * - The holder is what makes the agent's endpoint `connected`. A holder that stops or dies loses its lease; every
 *   process sees that on its sweep and shows the endpoint as `reconnecting`; the next process takes the lease within a
 *   lease and a renewal, 8 seconds at the default, and the endpoint is `connected` again. The participant, the
 *   endpoint and the appointment are the same rows throughout: nobody joins twice, and no second tile appears (HAT-27).
 * - What a holder writes names its fence, the lease's own: a holder that was paused past its lease finds a later fence
 *   on the session's row and writes nothing.
 * - At every renewal the holder reads the session, the call and the appointments again (section 8): an appointment
 *   that ended without its notice arriving still makes the agent leave within a renewal.
 * - The holder renews the media lease of the agents' endpoints every second, for three seconds, beside the call's own
 *   renewal: with the holder dead and nobody else acting, the media service ends the endpoint within its three
 *   seconds and the check after them.
 * - A session is kept while anything needs it (`CallVoiceNeed`): the agents in the call are one need, RTC's own, and
 *   captions a person turned on are another (MA2). It ends when none says yes, asked outside any transaction: at each
 *   renewal, when an agent leaves and on the sweep. A need that became true asks for the session with `wake`; a
 *   session that ends at the same moment sees that it was asked for, by its row's time, and does not end.
 * - The session carries no audio yet. Its stream to the call voice service, what is heard and the agent's loop are
 *   MA2's and MA3's, which register their parts here and are handed the session by the holding.
 */

export const VOICE_SESSIONS = "rtc.voice";
/** A session's key among the keeper's: a call's id holds no colon, an organization's may. */
export const voiceSessionKey = (workspace: string, call: string) => `${call}:${workspace}`;
const ofKey = (key: string) => { const at = key.indexOf(":"); return { call: key.slice(0, at), workspace: key.slice(at + 1) }; };

const system = (workspace: string): ExecutionContext => ({ workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "page", requestId: randomUUID() });

export interface VoiceSessionOptions {
  repository: RtcRepository;
  events: Pick<Events, "publish">;
  agents: Pick<RtcCallAgents, "left">;
  media: { renewAgents(workspace: string, call: string, endpoints: string[]): Promise<boolean>; poke(workspace: string, call: string): void };
  /** The delegations, where a module provides them: read again at every renewal. */
  delegations(): Pick<AgentDelegations, "inForce"> | undefined;
  /** The keeper of this process, absent where the deployment has none: sessions then wait for a process that has one. */
  keeper?: Pick<KeptConnections, "leaseOf" | "holder">;
  leaseMs: number;
  log(error: unknown, message: string): void;
  now?: () => number;
  /** What the holding carries beside its renewals, from when it takes the session until `signal` aborts: the audio (MA2). */
  carry?(held: { workspace: string; call: string; fence: number; signal: AbortSignal }): Promise<void>;
}

export function createVoiceSessions({ repository, events, agents, media, delegations, keeper, leaseMs, log, now = Date.now, carry }: VoiceSessionOptions) {
  const renewMs = Math.floor(leaseMs / 3);
  // A holding that found its session over is asked again a round later: the keeper has let it go by then, unless an
  // agent joined the call anew meanwhile, in which case the same holding takes the session again.
  const OVER_MS = renewMs;
  const mediaRenewMs = CALL_AGENT_BOUNDS.agentMediaRenewSeconds * 1000;
  let hearing: CallHearing | undefined, loop: CallAgentLoop | undefined;
  const prompts: CallPromptSource[] = [];
  const open = async (store: RtcRepository, workspace: string, call: string) => (await store.callAgents(workspace, call)).filter((agent) => agent.leftAt === undefined);
  // The agents in the call are RTC's own need of the session.
  const needs: CallVoiceNeed[] = [{ name: "rtc.agents", wanted: async (workspace, call) => (await open(repository, workspace, call)).length > 0 }];
  /** Whether any need wants the call's session now. One that fails is taken as yes: a failing reader ends nothing. */
  async function wanted(workspace: string, call: string) {
    for (const need of needs) {
      try { if (await need.wanted(workspace, call)) return true; } catch (error) { log(error, `Asking whether ${need.name} needs a call's voice session failed`); return true; }
    }
    return false;
  }
  const emit = (workspace: string, call: string, agent: CallAgentRecord, state: "connected" | "reconnecting", reason: string) =>
    events.publish(system(workspace), "rtc.endpoint.changed", { call, participant: agent.participant, endpoint: agent.endpoint, state, reason }, { subject: call });
  /** A holding takes the session under its fence: the agents' endpoints are connected from then on. */
  async function take(workspace: string, call: string, fence: number): Promise<"held" | "stale" | "ended"> {
    const taken = await repository.atomically(async (store) => {
      const session = await store.voiceSession(workspace, call), c = await store.call(workspace, call);
      if (!session || session.state === "ended" || !c || callOver(c.state)) return "ended" as const;
      if (session.fence > fence) return "stale" as const;
      const at = now();
      await store.putVoiceSession({ ...session, state: "held", fence, takenAt: at, updatedAt: at, ...(keeper ? { holder: keeper.holder } : {}) });
      let shown = false;
      for (const agent of await open(store, workspace, call)) {
        const endpoint = await store.endpoint(workspace, agent.endpoint);
        if (!endpoint || endpoint.state === "left" || endpoint.state === "connected") continue;
        await putTimedEndpoint(store, c, { ...endpoint, state: "connected", seenAt: at });
        await emit(workspace, call, agent, "connected", "held");
        shown = true;
      }
      if (shown) await store.putCall({ ...c, revision: c.revision + 1 });
      return "held" as const;
    });
    if (taken === "held") media.poke(workspace, call);
    return taken;
  }

  /** The holder of this fence is gone: the agents' endpoints are reconnecting until another holds the session. */
  async function lost(workspace: string, call: string, fence: number) {
    const changed = await repository.atomically(async (store) => {
      const session = await store.voiceSession(workspace, call), c = await store.call(workspace, call);
      if (!session || session.state !== "held" || session.fence !== fence || !c || callOver(c.state)) return false;
      const at = now();
      await store.putVoiceSession({ ...session, state: "lost", updatedAt: at });
      for (const agent of await open(store, workspace, call)) {
        const endpoint = await store.endpoint(workspace, agent.endpoint);
        if (endpoint?.state !== "connected") continue;
        await putTimedEndpoint(store, c, { ...endpoint, state: "reconnecting", seenAt: at });
        await emit(workspace, call, agent, "reconnecting", "holder_lost");
      }
      await store.putCall({ ...c, revision: c.revision + 1 });
      return true;
    });
    if (changed) media.poke(workspace, call);
  }

  /** Makes every agent of a call leave, as when the call is over. */
  async function over(workspace: string, call: string) {
    for (const agent of await open(repository, workspace, call)) await agents.left(workspace, call, agent.delegation);
    await repository.atomically(async (store) => {
      const session = await store.voiceSession(workspace, call);
      if (session && session.state !== "ended") await store.putVoiceSession({ ...session, state: "ended", updatedAt: now() });
    });
  }

  /**
   * Ends the call's session if nothing needs it, and answers whether it has ended. The needs are asked outside any
   * transaction; the session ends only if its row is as it was read then, so a `wake` in between keeps it.
   */
  async function settle(workspace: string, call: string): Promise<boolean> {
    const session = await repository.voiceSession(workspace, call);
    if (!session || session.state === "ended") return true;
    const c = await repository.call(workspace, call);
    if (!c || callOver(c.state)) { await over(workspace, call); return true; }
    if (await wanted(workspace, call)) return false;
    return repository.atomically(async (store) => {
      const current = await store.voiceSession(workspace, call);
      if (!current || current.state === "ended") return true;
      if (current.updatedAt !== session.updatedAt || current.fence !== session.fence || (await open(store, workspace, call)).length) return false;
      await store.putVoiceSession({ ...current, state: "ended", updatedAt: now() });
      return true;
    });
  }

  /** A need became true: the session is wanted again, or its row is touched so that an ending in flight keeps it. */
  async function wake(workspace: string, call: string) {
    await repository.atomically(async (store) => {
      const c = await store.call(workspace, call);
      if (!c || callOver(c.state)) throw new WorkspaceError("conflict", "This call has ended.");
      const session = await store.voiceSession(workspace, call), at = Math.max(now(), (session?.updatedAt ?? 0) + 1);
      await store.putVoiceSession(!session || session.state === "ended"
        ? { workspace, call, state: "waiting", fence: session?.fence ?? 0, updatedAt: at } : { ...session, updatedAt: at });
    });
  }

  /**
   * What a holder reads again at each renewal: whether the session is still its own and still needed, and which
   * agents are still appointed. An agent whose appointment is no longer in force leaves here, lost notice or not.
   */
  async function stands(workspace: string, call: string, fence: number): Promise<{ state: "held"; endpoints: string[] } | { state: "stale" | "ended" }> {
    const session = await repository.voiceSession(workspace, call);
    if (!session || session.fence !== fence) return { state: "stale" };
    const c = await repository.call(workspace, call);
    if (session.state === "ended" || !c || callOver(c.state)) { await over(workspace, call); return { state: "ended" }; }
    // A sweep that could not see this holding's lease for a moment said it was lost: it is not, and says so again.
    if (session.state !== "held") { const again = await take(workspace, call, fence); if (again !== "held") return { state: again }; }
    let present = await open(repository, workspace, call);
    const port = delegations();
    if (port && present.length) {
      const inForce = new Set((await port.inForce(workspace, { type: CALL_RESOURCE, id: call })).map((delegation) => delegation.id));
      for (const agent of present) if (!inForce.has(agent.delegation)) await agents.left(workspace, call, agent.delegation);
      present = await open(repository, workspace, call);
    }
    // Without an agent the session is held for as long as another need wants it, renewing no endpoint.
    if (!present.length && await settle(workspace, call)) return { state: "ended" };
    return { state: "held", endpoints: present.map((agent) => agent.endpoint) };
  }

  const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    timer.unref();
    function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done, { once: true });
  });

  const source: KeptConnectionSource = {
    name: VOICE_SESSIONS,
    lease: { leaseMs, intervalMs: renewMs },
    wanted: async () => (await repository.openVoiceSessions(1000)).map((session) => voiceSessionKey(session.workspace, session.call)),
    async hold(key, { signal, fence, report }): Promise<KeptConnectionEnd> {
      const { workspace, call } = ofKey(key);
      const taken = await take(workspace, call, fence);
      if (taken === "stale") return { reason: "stale", stale: true };
      if (taken === "ended") return { reason: "ended", afterMs: OVER_MS };
      await report({ state: "connected" });
      // What the holding carries ends with it: the audio is this fence's to hear and no later holder's.
      const carried = new AbortController();
      const carrying = carry?.({ workspace, call, fence, signal: AbortSignal.any([signal, carried.signal]) })
        .catch((error) => log(error, "Hearing a call's voice session failed"));
      let read = 0, endpoints: string[] = [];
      try {
        while (!signal.aborted) {
          if (now() - read >= renewMs) {
            read = now();
            const standing = await stands(workspace, call, fence);
            if (standing.state !== "held") return standing.state === "stale" ? { reason: "stale", stale: true } : { reason: "ended", afterMs: OVER_MS };
            endpoints = standing.endpoints;
          }
          await media.renewAgents(workspace, call, endpoints).catch((error) => log(error, "Renewing an agent's media lease failed"));
          await pause(Math.min(mediaRenewMs, renewMs), signal);
        }
      } finally {
        carried.abort();
        await carrying;
      }
      // A clean stop says so at once, so that nobody waits for the lease to run out to see the agent as reconnecting.
      // A holding that lost its lease writes nothing: its fence is no longer the session's to speak for.
      if (signal.reason === keptConnectionAborts.stopping) await lost(workspace, call, fence).catch((error) => log(error, "Giving a call's voice session back failed"));
      return { reason: String(signal.reason ?? "aborted") };
    },
  };

  const registry: CallVoiceSessions = {
    need(part) {
      if (needs.some((other) => other.name === part.name)) throw new Error(`The need ${part.name} of a call's voice session is already registered.`);
      needs.push(part);
    },
    wake,
    hearing(part) { if (hearing) throw new Error("A call's hearing is already registered."); hearing = part; },
    loop(part) { if (loop) throw new Error("The loop agents are run by is already registered."); loop = part; },
    prompt(part) {
      if (prompts.some((other) => other.name === part.name)) throw new Error(`The prompt source ${part.name} is already registered.`);
      prompts.push(part);
    },
    prompts: () => [...prompts],
  };

  return {
    source, registry, take, lost, settle,
    /** The parts registered, for the holding that hands them a session once it carries audio (MA2, MA3). */
    parts: () => ({ hearing, loop }),
    /**
     * Every process looks, since the one that should have written may be the one that died: a session whose holder's
     * lease ran out shows its agents as reconnecting, and the agents of a call that is over leave.
     */
    async sweep() {
      for (const session of await repository.openVoiceSessions(500)) {
        try {
          const c = await repository.call(session.workspace, session.call);
          if (!c || callOver(c.state)) { await over(session.workspace, session.call); continue; }
          // One that nobody holds and nothing needs ends here; a held one is its holder's to end at its renewal.
          if (session.state !== "held") { await settle(session.workspace, session.call); continue; }
          if (!keeper) continue;
          const lease = await keeper.leaseOf(VOICE_SESSIONS, voiceSessionKey(session.workspace, session.call));
          // A lease that stands is its holder's to speak for: the one that took this fence, or a later one about to write.
          if (!lease) await lost(session.workspace, session.call, session.fence);
        } catch (error) { log(error, "Looking at a call's voice session failed"); }
      }
    },
  };
}
export type VoiceSessions = ReturnType<typeof createVoiceSessions>;
