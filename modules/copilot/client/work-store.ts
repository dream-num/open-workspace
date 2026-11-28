import { useCallback, useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLiveEvents } from "@open-workspace/client-core/live";
import type { AgentStatus } from "@open-workspace/copilot-contracts";
import { requestOperations, type WorkspaceRequest } from "@open-workspace/core/request";

/*
 * The agent's work on its own as the page shows it (WA2): its status and the requests its agent asked of the person
 * that wait for their decision (AP3), read by
 * their capabilities and read again when the live channel brings an event about the agent, or every half minute while
 * it works, so the Agent page and the panel's line about background work follow it.
 */

/**
 * The events that change what the page shows: Copilot's, which the live channel brings only to the person whose agent
 * or conversation they are about (the agent's acts, proposals, stop and failures, and the end of its runs).
 */
export const workEvents = ["copilot.*", "workspace.request.*"];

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

/** What the person's agent asked them that waits for their decision: its proposals and what its runs ask (AP3). */
export function useAsked(agent: string | undefined) {
  const [asked, setAsked] = useState<WorkspaceRequest[]>();
  const load = useCallback(() => agent === undefined ? Promise.resolve(setAsked([]))
    : callCapability<WorkspaceRequest[]>(requestOperations.list.id, { role: "decider", limit: 50 })
      .then((found) => setAsked(found.filter((request) => request.app?.client === `agent:${agent}`)), () => setAsked([])), [agent]);
  useEffect(() => { void load(); }, [load]);
  useLiveEvents(workEvents, () => void load(), () => void load());
  return { asked, load };
}

/** The person's agent's name and whether proactive mode is on, kept for the launcher's entry (WAT-19). */
export const launcherAgent: { name?: string; on?: boolean } = {};
export async function agentOffered(): Promise<boolean> {
  const status = await callCapability<AgentStatus>("copilot.agent.status");
  launcherAgent.name = status.agent.name;
  launcherAgent.on = status.proactive.on;
  return status.proactive.on;
}
