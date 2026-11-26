import assert from "node:assert/strict";
import { test } from "node:test";
import { botUserId, mention, signed } from "./fixtures.ts";
import { readSlack, slackDeliveryId, slackInstallation } from "./receive.ts";

test("a URL challenge carries no delivery id", () => {
  const delivery = signed(JSON.stringify({ type: "url_verification", challenge: "test-challenge" }));
  assert.deepEqual(readSlack(delivery), { kind: "challenge", challenge: "test-challenge" });
  assert.equal(slackDeliveryId(delivery), undefined);
  assert.equal(slackInstallation(delivery), undefined);
});

test("a connector awaiting its bot user id cannot read a mention", () => {
  assert.deepEqual(readSlack(signed(JSON.stringify(mention))), { kind: "ignored", reason: "incomplete" });
});

test("a Slack mention carries its installation, speaker and original message time even in an older thread", () => {
  for (const thread of [undefined, "1799999000.000007"]) {
    const event = { ...mention.event, thread_ts: thread, role: "owner", accountId: "claimed-account" };
    const delivery = signed(JSON.stringify({ ...mention, event, event_time: 1800000002 }));
    assert.deepEqual(readSlack(delivery, botUserId), { kind: "mention", mention: {
      installation: "test-team", speaker: { platform: "slack", workspace: "test-team", user: "test-speaker" }, text: mention.event.text,
      conversation: "test-channel", thread: thread ?? mention.event.ts, deliveryId: "test-delivery", sentAt: 1800000000123,
    } });
    assert.equal(slackDeliveryId(delivery), "test-delivery");
    assert.equal(slackInstallation(delivery), mention.team_id);
  }
});

test("a mention without the speaker's team, in a channel that is not shared, is the installing team's", () => {
  const { user_team: _team, ...event } = mention.event;
  const result = readSlack(signed(JSON.stringify({ ...mention, event })), botUserId);
  assert.equal(result.kind, "mention");
  if (result.kind === "mention") assert.deepEqual(result.mention.speaker, { platform: "slack", workspace: mention.team_id, user: "test-speaker" });
});

test("Slack ignores other teams and externally shared channels, including a local speaker in a shared channel", () => {
  for (const payload of [
    { ...mention, event: { ...mention.event, user_team: "other-team", team: mention.team_id } },
    { ...mention, is_ext_shared_channel: true },
    { ...mention, is_ext_shared_channel: true, event: { ...mention.event, user_team: undefined } },
  ]) {
    assert.deepEqual(readSlack(signed(JSON.stringify(payload)), botUserId), { kind: "ignored", reason: "outside_installation" });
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
    [{ ...mention.event, user_team: "" }, "incomplete"],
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
  for (const payload of [{ ...mention, team_id: undefined }, { ...mention, is_ext_shared_channel: "true" }]) {
    assert.deepEqual(readSlack(signed(JSON.stringify(payload)), botUserId), { kind: "ignored", reason: "incomplete" });
  }
});
