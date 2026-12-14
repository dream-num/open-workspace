import { useEffect, useSyncExternalStore } from "react";
import { session, sessionScope, useSession } from "@open-workspace/client-core/account";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { agentArtworkSrc } from "@open-workspace/core/agent-face";
import { agentProfileChanged, type AgentChange, type AgentView, type RunView } from "@open-workspace/copilot-contracts";
import type { FaceState } from "./face";

/*
 * The person's agent as the page shows it everywhere at once (WA1): read once, by its first use, and replaced by what
 * each change answers, so the panel's face and the settings agree.
 */

const empty: { agent?: AgentView; error: string } = { error: "" };
let current = empty;
let scope: string | undefined;
let loading: Promise<void> | undefined;
const listeners = new Set<() => void>();
const set = (next: typeof empty) => {
  // Warm the immutable menu picture on first read or a saved appearance change, never for unsaved previews.
  const src = next.agent && agentArtworkSrc(next.agent.face, "idle");
  if (src && (!current.agent || agentArtworkSrc(current.agent.face, "idle") !== src)) {
    const image = new Image();
    image.src = src;
  }
  current = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); };
const read = () => current;

export async function loadAgent(force = false) {
  const who = await session(), key = sessionScope(who);
  if (key !== scope) { scope = key; loading = undefined; set(empty); }
  if (!key) return;
  if (loading && !force) return loading;
  const request = callCapability<AgentView>("copilot.agent.get").then(found => {
    if (loading === request && found.person === who?.principal?.user.id && (!current.agent || found.version >= current.agent.version)) set({ agent: found, error: "" });
  }, (failure: unknown) => {
    if (loading === request) { loading = undefined; set({ error: failure instanceof Error ? failure.message : String(failure) }); }
  });
  loading = request;
  return request;
}

// Several faces can hear the same change on the shared live channel.
let scheduled = false;
function refresh() {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => { scheduled = false; void loadAgent(true); });
}
export function useAgent() {
  const key = sessionScope(useSession());
  const snapshot = useSyncExternalStore(subscribe, read);
  useEffect(() => { void loadAgent(); }, [key]);
  useLiveEvents(key ? [agentProfileChanged] : [], refresh, refresh);
  return key && key === scope ? snapshot : empty;
}

export async function changeAgent(change: Omit<AgentChange, "expectedVersion">, expectedVersion = current.agent?.version) {
  const key = sessionScope(await session());
  if (!key || key !== scope || expectedVersion === undefined) throw new Error("The agent is not read yet.");
  const next = await callCapability<AgentView>("copilot.agent.update", { ...change, expectedVersion });
  if (key === scope && (!current.agent || next.version >= current.agent.version)) {
    loading = Promise.resolve();
    set({ agent: next, error: "" });
  }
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
