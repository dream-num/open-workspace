import assert from "node:assert/strict";
import { test } from "node:test";
import {
  hasDecisionEvidencePicker,
  openDecisionEvidencePicker,
  registerDecisionEvidencePicker,
  subscribeDecisionEvidencePicker,
  type DecisionEvidenceMenuTarget,
} from "./decision-evidence-menu.ts";

test("decision-evidence-menu registers, notifies subscribers, dispatches, and cleans up safely", () => {
  assert.equal(hasDecisionEvidencePicker(), false);

  const target: DecisionEvidenceMenuTarget = {
    anchor: {
      resource: { workspace: "acme", type: "chat.message", id: "msg-1" },
      anchor: { kind: "message", conversation: "conv-1", quote: { exact: "Ship Option B" } },
    },
    title: "Chat message",
    suggestedKind: "position",
    sourceApp: "chat",
  };
  assert.equal(openDecisionEvidencePicker(target), false);

  let notifications = 0;
  const unsubscribe = subscribeDecisionEvidencePicker(() => { notifications += 1; });

  const received: DecisionEvidenceMenuTarget[] = [];
  const dispose = registerDecisionEvidencePicker((t) => { received.push(t); });

  assert.equal(hasDecisionEvidencePicker(), true);
  assert.equal(notifications, 1);
  assert.equal(openDecisionEvidencePicker(target), true);
  assert.deepEqual(received, [target]);

  dispose();
  assert.equal(hasDecisionEvidencePicker(), false);
  assert.equal(notifications, 2);
  unsubscribe();
});
