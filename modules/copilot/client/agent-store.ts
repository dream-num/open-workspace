import { useEffect, useSyncExternalStore } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import type { AgentChange, AgentView, RunView } from "@open-workspace/copilot-contracts";
import type { FaceState } from "./face";

/*
 * The person's agent as the page shows it everywhere at once (WA1): read once, by its first use, and replaced by what
 * each change answers, so the panel's face and the settings agree.
 */

let agent: AgentView | undefined;
let error = "";
let loading: Promise<void> | undefined;
const listeners = new Set<() => void>();
const set = (next: AgentView | undefined, failure = "") => { agent = next; error = failure; for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); };
let snapshot = { agent, error };
const read = () => { if (snapshot.agent !== agent || snapshot.error !== error) snapshot = { agent, error }; return snapshot; };

export function loadAgent(force = false) {
  if (loading && !force) return loading;
  loading = callCapability<AgentView>("copilot.agent.get").then((found) => set(found), (failure: unknown) => set(undefined, failure instanceof Error ? failure.message : String(failure)));
  return loading;
}

export function useAgent() {
  const current = useSyncExternalStore(subscribe, read);
  useEffect(() => { void loadAgent(); }, []);
  return current;
}

export async function changeAgent(change: Omit<AgentChange, "expectedVersion">, expectedVersion = agent?.version) {
  if (expectedVersion === undefined) throw new Error("The agent is not read yet.");
  const next = await callCapability<AgentView>("copilot.agent.update", { ...change, expectedVersion });
  set(next);
  return next;
}

/** The face's state from the run the conversation is in (decision 0061): thinking, working, waiting, blocked, done. */
export function faceState(run: RunView | undefined, answering: boolean): FaceState {
  if (!run) return "idle";
  if (run.state === "waiting") return "waiting";
  if (run.state === "failed") return "blocked";
  if (run.state === "done") return "done";
  if (run.state === "running") return run.steps.some((step) => step.outcome === "running") || answering ? "working" : "thinking";
  return "idle";
}
