import assert from "node:assert/strict";
import { test } from "node:test";
import { isPinnedAnchor, passageAnchorHref } from "@open-workspace/core/anchors";
import { buildChatMessageEvidenceTarget } from "./evidence-anchor.ts";

test("buildChatMessageEvidenceTarget constructs canonical message PinnedAnchor for timeline and threaded replies", () => {
  const target = buildChatMessageEvidenceTarget({
    workspace: "default",
    conversationId: "conv-sales",
    conversationName: "Deal Desk",
    message: {
      id: "msg-101",
      text: "  We approve the 12% discount for this order only.  ",
      thread: "msg-100",
      sentAt: 1733700001000,
    },
  });

  assert.equal(isPinnedAnchor(target.anchor), true);
  assert.equal(target.anchor.resource.type, "chat.message");
  assert.equal(target.anchor.resource.id, "msg-101");
  assert.equal(target.anchor.anchor.kind, "message");
  if (target.anchor.anchor.kind !== "message") throw new Error("Expected message anchor");
  assert.equal(target.anchor.anchor.conversation, "conv-sales");
  assert.equal(target.anchor.anchor.thread, "msg-100");
  assert.equal(target.anchor.anchor.quote?.exact, "We approve the 12% discount for this order only.");
  assert.equal(target.quote?.exact, "We approve the 12% discount for this order only.");
  assert.equal(target.title, "Deal Desk");
  assert.equal(target.sourceApp, "chat");
  assert.match(passageAnchorHref(target.anchor.resource, target.anchor.anchor) ?? "", /^#\/chat\/c\/conv-sales/);
});
