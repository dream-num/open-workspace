// Replace this lane-local port with the server-core AGENT_RUNS import when #454 step 2b lands.
import type { Delegation } from "@open-workspace/core/api";
import type { PlatformState } from "@open-workspace/core/chat-platform";
import type { ExecutionContext } from "@open-workspace/core/context";
import { token } from "@open-workspace/server-core/module";

export interface PlatformAgentRuns {
  /** Only the named operations are available. A missing model returns no_model before reporting anything. */
  start(context: ExecutionContext & { delegation: Delegation }, request: {
    text: string; connector: string; operations: readonly string[];
  }, report: (update:
    | { kind: "state"; state: Exclude<PlatformState["state"], "retrying"> }
    | { kind: "answer"; text: string }) => Promise<void>): Promise<"finished" | "no_model">;
}

export const AGENT_RUNS = token<PlatformAgentRuns>("workspace.agent-runs", "a person's Workspace Agent with one connector's allowed operations");
