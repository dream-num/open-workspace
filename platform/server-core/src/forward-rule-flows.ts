import type { ExecutionContext } from "@open-workspace/core/context";
import type { RuleRecipient } from "@open-workspace/core/recipient";
import { token } from "./module.ts";

/** Chat owns the cursor and source policy. Automation owns the private file, revisions and each run receipt. */
export interface ForwardRuleFlows {
  prepare(context: ExecutionContext, input: { flow: string; rule: string; conversation: string; recipient: RuleRecipient; name: string; enabled: boolean; enabledRevision?: number }, reserve: () => Promise<void>): Promise<"ready" | "needsActivation">;
  active(workspace: string, file: string, inRuleTransaction?: true): Promise<{ revision: number; actor: string; personalActivation?: string } | undefined>;
  dispatch(workspace: string, flow: string, event: string): Promise<"waiting" | "done" | "failed">;
}
export const FORWARD_RULE_FLOWS = token<ForwardRuleFlows>("workspace.forwardRuleFlows", "the editable Flow and ordered run receipts for a Chat forwarding rule");
