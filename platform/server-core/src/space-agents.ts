import { createHash } from "node:crypto";
import type { AgentDelegation, DelegatedAgent } from "@open-workspace/core/agent-delegation";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { SpaceAgentDuty, SpaceAgentMode, SpaceAgentSource } from "@open-workspace/core/space-agent";
import { token } from "./module.ts";

/*
 * The run of a space's agent (CA1, CA2; requirements-agent-host, AGH-200 to AGH-212; docs/design/agent-host.md,
 * section 10). Chat owns the space and decides when its agent is woken: by a member's message that mentions it, and
 * in managed mode by the rules of `managedSkip`, which come before any model (AGH-306). The module that runs agents
 * provides this port and does the run. Neither imports the other.
 *
 * - Chat starts the run for the appointment: it reads the delegation as in force, marks the run's context with it
 *   (`withAppointment`) and binds the run's id, which `started` tells it before the run's first call. The runner
 *   carries the mark onto that run's own calls (`carryAppointment`) and onto no other run's.
 * - The run's id is the runner's own, made for this run and for no other: never the request's correlation id, nor
 *   anything the context it was handed carries. Events and tasks copy a correlation id onto whatever they cause, so
 *   a binding made with one would put work the run never did under the appointment. The calls the run makes name it
 *   as the keeper of appointments reads it (AX1, `appointmentOf`).
 * - The run acts through capabilities, as every agent does: it answers by `chat.message.send`, which Chat posts as
 *   the agent's while the call is under the appointment. Nothing here posts.
 * - What members wrote, and what the space's files hold, is data for the run: only the space's managers tell the
 *   agent to change its duties (AGH-013).
 * - Without a provider, or where the provider says the agent cannot run, appointing is refused with the reason
 *   (AGH-034): a space has no agent that cannot act.
 */

/** Chat and Identity independently derive the same principal. No client id, secret or membership is issued. */
export function spaceAgentId(workspace: string, conversation: string): string {
  return "space-agent-" + createHash("sha256").update(JSON.stringify([workspace, conversation])).digest("hex").slice(0, 48);
}

/** Why Chat wakes the agent: a member's message mentions it, or managed mode's rules let it act by itself. */
export const spaceAgentWakeReasons = ["mentioned", "managed"] as const;
export type SpaceAgentWakeReason = (typeof spaceAgentWakeReasons)[number];

export interface SpaceAgentWake {
  /** The appointment the run is under, read as in force just before. */
  delegation: AgentDelegation;
  /** What the space keeps for its agent. A source is named by type and id: the run reads it through the audience check, or not at all (AGH-010). */
  space: { conversation: string; mode: SpaceAgentMode; duties: SpaceAgentDuty[]; sources: Pick<SpaceAgentSource, "type" | "id">[]; tone?: string; skill?: string; instructions?: string };
  reason: SpaceAgentWakeReason;
  /** The message that woke it, and the root of the thread its answer belongs in: the message itself when it is in the main timeline (CHAT-100). */
  message: string;
  thread: string;
  /** The member who wrote the message. */
  author: string;
}

export interface SpaceAgentRuns {
  /**
   * Whether an agent of this kind can run in the organization now: a model serves its use and the AI feature that
   * holds the use is turned on (AGH-034, decision 0054). The reason is shown to the manager who would appoint.
   */
  available(workspace: string, kind: DelegatedAgent["kind"]): Promise<Availability>;
  /**
   * Runs the agent once for a message that woke it. `context` is the run's own: the agent's person with the agent
   * named on the actor, or the organization's service account, marked with the appointment. `started` is told the
   * run's id before its first call: an id the runner made for this run, not `context.correlationId`, which is the
   * chain of the message that woke it. Answers once the run is taken, not when it ended: what takes long waits in the
   * runner's queue (decision 0016), and a failure is the runner's to record. Chat asks once per message: it wakes
   * nothing for a message the agent already answered in its thread.
   */
  wake(context: ExecutionContext, wake: SpaceAgentWake, started: (run: string) => Promise<void>, signal?: AbortSignal): Promise<void>;
  /**
   * Cancels what runs under an appointment: all of it when the appointment ended, the unprompted runs alone when
   * managed mode was turned off (AGH-004, AGH-202). The pipeline refuses the run's next call either way; this ends
   * the model's work too.
   */
  cancel?(workspace: string, delegation: string, only?: "managed"): Promise<void>;
}

/** Looked up when used: the module that runs agents starts after Chat. */
export const SPACE_AGENT_RUNS = token<SpaceAgentRuns>("workspace.space-agent-runs", "the run of the agent appointed to a Chat space", "on-use");
