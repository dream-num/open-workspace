import { useCallback, useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLiveEvents } from "@open-workspace/client-core/live";
import type { ActivityView, AgentStatus, ProposalView } from "@open-workspace/copilot-contracts";

/*
 * The agent's work on its own as the page shows it (WA2): its status, the proposals waiting and the activity, read by
 * their capabilities and read again when the live channel brings an event about the agent, or every half minute while
 * it works, so the Agent page and the panel's line about background work follow it.
 */

/**
 * The events that change what the page shows: Copilot's, which the live channel brings only to the person whose agent
 * or conversation they are about (the agent's acts, proposals, undoing, stop and failures, and the end of its runs).
 */
export const workEvents = ["copilot.*"];

/** The agent's status, read again on its events; `undefined` until read, `null` for a person with no agent yet. */
export function useWorkStatus() {
  const [status, setStatus] = useState<AgentStatus | null>();
  const [error, setError] = useState("");
  const load = useCallback(() => callCapability<AgentStatus>("copilot.agent.status").then((found) => { setStatus(found); setError(""); }, (failure: unknown) => {
    setStatus(null);
    setError(failure instanceof Error ? failure.message : String(failure));
  }), []);
  useEffect(() => { void load(); }, [load]);
  useLiveEvents(workEvents, () => void load(), () => void load());
  const working = status?.state === "working";
  useEffect(() => {
    if (!working) return;
    const timer = setInterval(() => void load(), 30_000);
    return () => clearInterval(timer);
  }, [working, load]);
  return { status, error, load };
}

export function useProposals() {
  const [proposals, setProposals] = useState<ProposalView[]>();
  const load = useCallback(() => callCapability<ProposalView[]>("copilot.proposal.list", { limit: 50 }).then(setProposals, () => setProposals([])), []);
  useEffect(() => { void load(); }, [load]);
  useLiveEvents(workEvents, () => void load(), () => void load());
  return { proposals, load };
}

export function useActivity() {
  const [activity, setActivity] = useState<ActivityView[]>();
  const load = useCallback(() => callCapability<ActivityView[]>("copilot.activity.list", { limit: 50 }).then(setActivity, () => setActivity([])), []);
  useEffect(() => { void load(); }, [load]);
  useLiveEvents(workEvents, () => void load(), () => void load());
  return { activity, load };
}

/** The person's agent's name and whether proactive mode is on, kept for the launcher's entry (WAT-19). */
export const launcherAgent: { name?: string; on?: boolean } = {};
export async function agentOffered(): Promise<boolean> {
  const status = await callCapability<AgentStatus>("copilot.agent.status");
  launcherAgent.name = status.agent.name;
  launcherAgent.on = status.proactive.on;
  return status.proactive.on;
}
