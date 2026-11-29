import assert from "node:assert/strict";
import { test } from "node:test";
import { slackConnector } from "./index.ts";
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

test("only original same-team private text qualifies for an opted-in channel (BRG-052)", () => {
  const connector = slackConnector("UBOT");
  const original = { type: "message", channel_type: "group", channel: "CPRIVATE", user: "UADA", ts: "100.000234", text: "A signed message" };
  const delivered = (changed = {}, envelope = {}) => ({ headers: {}, rawBody: JSON.stringify({
    type: "event_callback", team_id: "TLOCAL", event_id: "Ev1", is_ext_shared_channel: false, event: { ...original, ...changed }, ...envelope,
  }) });
  assert.deepEqual(connector.privateMessage?.(delivered()), { installation: "TLOCAL", conversation: "CPRIVATE", message: "100.000234",
    speaker: { platform: "slack", workspace: "TLOCAL", user: "UADA" }, text: "A signed message", sentAt: 100000 });
  assert.equal(connector.read(delivered()).kind, "ignored");
  assert.equal(connector.privateMessage?.(delivered({ thread_ts: "99.111111" }))?.thread, "99.111111");
  assert.equal(connector.privateMessage?.(delivered({ thread_ts: "100.000234" }))?.thread, undefined);
  for (const changed of [{ channel_type: "channel" }, { channel_type: "im" }, { channel_type: "mpim" }, { user: "UBOT" },
    { user_team: "TOTHER" }, { thread_ts: "100.000235" }, { thread_ts: "invalid" }, { subtype: "thread_broadcast" }, { bot_id: "B001" }, { subtype: "message_changed" }, { subtype: "message_deleted" },
    { files: [{}] }, { type: "app_mention" }]) assert.equal(connector.privateMessage?.(delivered(changed)), undefined);
  for (const shared of [undefined, true]) assert.equal(connector.privateMessage?.(delivered({}, { is_ext_shared_channel: shared })), undefined);
});


test("signed private revisions identify the original and preserve Slack's microsecond ordering (BRG-052)", () => {
  const connector = slackConnector("UBOT");
  const read = (event: object) => connector.privateMessage?.({ headers: {}, rawBody: JSON.stringify({
    type: "event_callback", event_id: "EvEdit", team_id: "TLOCAL", is_ext_shared_channel: false,
    event: { type: "message", channel: "GPRIVATE", ...event },
  }) });
  const original = { type: "message", user: "UADA", text: "Revised", ts: "100.000005", thread_ts: "99.000001", edited: { user: "UADA", ts: "101.123459" } };
  const event = { hidden: true, subtype: "message_changed", message: original, ts: "101.123461" };
  assert.deepEqual(read(event), { installation: "TLOCAL", conversation: "GPRIVATE", message: original.ts, thread: original.thread_ts,
    change: "edit", sequence: 101123459, sentAt: 101123, speaker: { platform: "slack", workspace: "TLOCAL", user: "UADA" }, text: "Revised" });
  for (const message of [{ ...original, edited: { ...original.edited, user: "UOTHER" } }, { ...original, bot_id: "BOT" },
    { ...original, team: "TOTHER" }, { ...original, edited: { user: "UADA", ts: original.ts } }]) assert.equal(read({ ...event, message }), undefined);
  const deleted = { hidden: true, subtype: "message_deleted", deleted_ts: original.ts, event_ts: "101.123460" };
  assert.deepEqual(read(deleted), { installation: "TLOCAL", conversation: "GPRIVATE", message: original.ts,
    change: "remove", sequence: 101123460, sentAt: 101123, text: "" });
  for (const patch of [{ channel_type: "channel" }, { event_ts: original.ts }, { deleted_ts: "oops" }]) assert.equal(read({ ...deleted, ...patch }), undefined);
});
