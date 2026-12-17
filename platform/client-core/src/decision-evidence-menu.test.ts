import assert from "node:assert/strict";
import { test } from "node:test";
import { createEvidencePicker, type DecisionEvidenceMenuTarget } from "./decision-evidence-menu.ts";

test("decision-evidence-menu registers, avoids spurious notifications, guards stale disposers and async rejections", async () => {
  let active = false;
  const { hasDecisionEvidencePicker, openDecisionEvidencePicker, registerDecisionEvidencePicker, subscribeDecisionEvidencePicker } = createEvidencePicker(() => active);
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

  // Setting undefined while already undefined emits no spurious notification.
  const noopDispose = registerDecisionEvidencePicker(undefined);
  assert.equal(notifications, 0);
  noopDispose();
  assert.equal(notifications, 0);

  const received: DecisionEvidenceMenuTarget[] = [];
  const disposeA = registerDecisionEvidencePicker((t) => { received.push(t); });

  assert.equal(hasDecisionEvidencePicker(), false);
  assert.equal(openDecisionEvidencePicker(target), false);
  active = true;
  assert.equal(hasDecisionEvidencePicker(), true);
  assert.equal(notifications, 1);
  assert.equal(openDecisionEvidencePicker(target), true);
  assert.deepEqual(received, [target]);

  // Replacing with an async rejecting handler: stale disposeA must NOT clear handlerB, and rejection must not go unhandled.
  const disposeB = registerDecisionEvidencePicker(async () => {
    throw new Error("picker closed");
  });
  assert.equal(notifications, 2);
  disposeA();
  assert.equal(hasDecisionEvidencePicker(), true);
  assert.equal(openDecisionEvidencePicker(target), true);
  await new Promise((resolve) => setTimeout(resolve, 10));

  disposeB();
  assert.equal(hasDecisionEvidencePicker(), false);
  assert.equal(notifications, 3);
  unsubscribe();
});
