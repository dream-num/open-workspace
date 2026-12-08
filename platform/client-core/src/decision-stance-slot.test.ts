import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DecisionStanceSlot,
  getDecisionStanceRenderer,
  registerDecisionStanceRenderer,
  subscribeDecisionStanceRenderer,
  type DecisionStanceProposalTarget,
  type DecisionStanceRenderer,
} from "./decision-stance-store.ts";

const sampleTarget: DecisionStanceProposalTarget = {
  decisionId: "dec-1",
  optionId: "opt-b",
  optionVersion: 2,
  proposalEvidenceId: "ev-10",
  anchor: {
    resource: { workspace: "acme", type: "chat.message", id: "msg-1" },
    anchor: { kind: "message", conversation: "conv-1" },
  },
  sourceKind: "chat",
};

test("DecisionStanceSlot renders null when unregistered, notifies on changes, avoids spurious notifies, and protects stale disposers", () => {
  assert.equal(getDecisionStanceRenderer(), undefined);
  assert.equal(renderToStaticMarkup(createElement(DecisionStanceSlot, { target: sampleTarget })), "");

  let notifications = 0;
  const unsubscribe = subscribeDecisionStanceRenderer(() => { notifications += 1; });

  // Setting undefined while already undefined does not trigger a spurious notification.
  const noopDispose = registerDecisionStanceRenderer(undefined);
  assert.equal(notifications, 0);
  noopDispose();
  assert.equal(notifications, 0);

  const rendererA: DecisionStanceRenderer = ({ target }) =>
    createElement("div", { "data-slot": "A", "data-decision": target.decisionId, "data-version": target.optionVersion });
  const rendererB: DecisionStanceRenderer = ({ target }) =>
    createElement("div", { "data-slot": "B", "data-decision": target.decisionId });

  const disposeA = registerDecisionStanceRenderer(rendererA);
  assert.equal(notifications, 1);
  assert.equal(getDecisionStanceRenderer(), rendererA);
  assert.equal(
    renderToStaticMarkup(createElement(DecisionStanceSlot, { target: sampleTarget })),
    '<div data-slot="A" data-decision="dec-1" data-version="2"></div>',
  );

  // Re-registering the same renderer emits no duplicate notification.
  const disposeA2 = registerDecisionStanceRenderer(rendererA);
  assert.equal(notifications, 1);

  // Replacing with rendererB notifies once; stale disposeA must NOT clear rendererB.
  const disposeB = registerDecisionStanceRenderer(rendererB);
  assert.equal(notifications, 2);
  disposeA();
  disposeA2();
  assert.equal(getDecisionStanceRenderer(), rendererB);
  assert.equal(notifications, 2);
  assert.equal(
    renderToStaticMarkup(createElement(DecisionStanceSlot, { target: sampleTarget })),
    '<div data-slot="B" data-decision="dec-1"></div>',
  );

  // Disposing active rendererB returns slot to null and notifies once.
  disposeB();
  assert.equal(getDecisionStanceRenderer(), undefined);
  assert.equal(notifications, 3);
  assert.equal(renderToStaticMarkup(createElement(DecisionStanceSlot, { target: sampleTarget })), "");

  unsubscribe();
});
