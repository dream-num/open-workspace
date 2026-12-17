import { WorkspaceError } from "@open-workspace/core/errors";

// Stable reasons cross HTTP and MCP. Never echo lookup results, private IDs or generated expressions.
const guidance = {
  history: "Give one valid day and one optional knowledge cutoff for a read-only workspace history query. Check current records separately before acting.",
  effects: "Describe which actions may change data and which results should only be displayed.",
  schedule: "Give a supported daily, weekly or monthly schedule with one valid local time.",
  source: "Specify one published record type with an enabled connection you can access.",
  target: "Choose one accessible resource by its unique name or ID.",
  state: "Use one equality with a state declared on the published record type.",
  action: "Specify an action available to this flow, or ask an administrator to enable it.",
  binding: "Specify which input or previous result the next action should use.",
  starter: "Specify whether to start manually, on a schedule or on one available event.",
};

export function clarify(reason: keyof typeof guidance, message = guidance[reason]): never {
  throw new WorkspaceError("precondition_failed", message, {
    detail: { draftNeeds: reason }, hint: guidance[reason], retryable: false,
  });
}
