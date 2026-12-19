import assert from "node:assert/strict";
import { test } from "node:test";
import { isPinnedAnchor, passageAnchorHref } from "@open-workspace/core/anchors";
import { buildChatMessageEvidenceTarget } from "./evidence-anchor.ts";

test("buildChatMessageEvidenceTarget constructs canonical message PinnedAnchor for timeline and threaded replies", () => {
  const target = buildChatMessageEvidenceTarget({
    workspace: "default",
    conversationId: "conv-sales",
    message: {
      id: "msg-101",
      text: "  We approve the 12% discount for this order only.  ",
      thread: "msg-100",
      sentAt: 1733700001000,
    },
  });

  assert.equal(isPinnedAnchor(target), true);
  assert.equal(target.resource.type, "chat.message");
  assert.equal(target.resource.id, "msg-101");
  assert.equal(target.anchor.kind, "message");
  if (target.anchor.kind !== "message") throw new Error("Expected message anchor");
  assert.equal(target.anchor.conversation, "conv-sales");
  assert.equal(target.anchor.thread, "msg-100");
  assert.equal(target.anchor.quote?.exact, "We approve the 12% discount for this order only.");
  assert.match(passageAnchorHref(target.resource, target.anchor) ?? "", /^#\/chat\/c\/conv-sales/);
});
