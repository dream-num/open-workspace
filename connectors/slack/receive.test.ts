import assert from "node:assert/strict";
import { test } from "node:test";
import { botUserId, mention, signed } from "./fixtures.ts";
import { readSlack, slackDeliveryId } from "./receive.ts";

test("a URL challenge carries no delivery id", () => {
  const delivery = signed(JSON.stringify({ type: "url_verification", challenge: "test-challenge" }));
  assert.deepEqual(readSlack(delivery, botUserId), { kind: "challenge", challenge: "test-challenge" });
  assert.equal(slackDeliveryId(delivery), undefined);
});

test("a Slack mention carries the signed speaker and the original message time even in an older thread", () => {
  for (const thread of [undefined, "1799999000.000007"]) {
    const event = { ...mention.event, thread_ts: thread, role: "owner", accountId: "claimed-account" };
    const delivery = signed(JSON.stringify({ ...mention, event, event_time: 1800000002 }));
    assert.deepEqual(readSlack(delivery, botUserId), { kind: "mention", mention: {
      speaker: { platform: "slack", workspace: "test-team", user: "test-speaker" }, text: mention.event.text,
      conversation: "test-channel", thread: thread ?? mention.event.ts, deliveryId: "test-delivery", sentAt: 1800000000123,
    } });
    assert.equal(slackDeliveryId(delivery), "test-delivery");
  }
});

test("bots, edits, unrelated events and incomplete mentions are ignored with a reason", () => {
  for (const [event, reason] of [
    [{ ...mention.event, user: botUserId }, "from_a_bot"],
    [{ ...mention.event, bot_id: "other-bot" }, "from_a_bot"],
    [{ ...mention.event, subtype: "bot_message" }, "from_a_bot"],
    [{ ...mention.event, edited: { user: "test-speaker", ts: "1800000001.000001" } }, "edited"],
    [{ type: "message", subtype: "message_changed", message: mention.event }, "edited"],
    [{ ...mention.event, subtype: "message_changed" }, "edited"],
    [{ type: "reaction_added" }, "not_a_mention"],
    [{ ...mention.event, thread_ts: 123 }, "incomplete"],
    [{ ...mention.event, ts: "not-a-time" }, "incomplete"],
  ] as const) {
    const result = readSlack(signed(JSON.stringify({ ...mention, event })), botUserId);
    assert.deepEqual(result, { kind: "ignored", reason });
  }
  for (const [body, reason] of [
    ["{", "unreadable"], ["null", "unreadable"], ["[]", "unreadable"],
    ['{"type":"url_verification"}', "incomplete"], [JSON.stringify({ ...mention, event_id: "" }), "incomplete"],
  ] as const) {
    const delivery = signed(body);
    assert.deepEqual(readSlack(delivery, botUserId), { kind: "ignored", reason });
    assert.equal(slackDeliveryId(delivery), undefined);
  }
});
