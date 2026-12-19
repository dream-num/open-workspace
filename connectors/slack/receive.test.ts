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

test("only human one-to-one Slack messages in this team can receive a personal answer", () => {
  const event = { ...mention.event, type: "message", channel_type: "im", channel: "D1", text: "hello" };
  const read = (overrides: object) => readSlack(signed(JSON.stringify({ ...mention, event: { ...event, ...overrides } })), botUserId);
  const accepted = read({});
  assert.equal(accepted.kind, "mention");
  assert.equal(accepted.mention.directMessage, true);
  for (const invalid of [{ user: botUserId }, { team: "T2" }, { user_team: "T2" }, { bot_id: "B1" }, { channel: "C1" },
    { channel_type: "mpim" }, { subtype: "message_changed" }]) assert.equal(read(invalid).kind, "ignored");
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

test("reaction_added (+1/-1) and interactive ow_feedback block_actions parse as verified feedback events (BP69 X.3)", () => {
  const { read, deliveryId } = slackConnector("UBOT");
  const reactionBody = JSON.stringify({
    type: "event_callback",
    event_id: "EvReact1",
    team_id: "T1",
    event: {
      type: "reaction_added",
      user: "UADA",
      reaction: "-1",
      item: { type: "message", channel: "C1", ts: "1800000001.000100" },
    },
  });
  const reactionDelivery = { headers: {}, rawBody: reactionBody };
  assert.equal(slackInstallation(reactionDelivery), "T1");
  assert.equal(deliveryId(reactionDelivery), "EvReact1");
  assert.deepEqual(read(reactionDelivery), {
    kind: "feedback",
    feedback: {
      installation: "T1",
      deliveryId: "EvReact1",
      conversation: "C1",
      platformMessageId: "1800000001.000100",
      speaker: { platform: "slack", workspace: "T1", user: "UADA" },
      verdict: "bad",
      rawReaction: "-1",
    },
  });

  const blockPayload = JSON.stringify({
    type: "block_actions",
    trigger_id: "trig-fb-1",
    team: { id: "T1" },
    user: { id: "UADA", team_id: "T1" },
    channel: { id: "C1" },
    message: { ts: "1800000001.000100" },
    actions: [{ block_id: "ow_feedback", action_id: "ow_feedback_good", value: "good", action_ts: "1800000002.000001" }],
  });
  const interactiveDelivery = {
    headers: { "content-type": "application/x-www-form-urlencoded" },
    rawBody: `payload=${encodeURIComponent(blockPayload)}`,
  };
  assert.equal(slackInstallation(interactiveDelivery), "T1");
  assert.equal(deliveryId(interactiveDelivery), "block_actions:trig-fb-1");
  assert.deepEqual(read(interactiveDelivery), {
    kind: "feedback",
    feedback: {
      installation: "T1",
      deliveryId: "block_actions:trig-fb-1",
      conversation: "C1",
      platformMessageId: "1800000001.000100",
      speaker: { platform: "slack", workspace: "T1", user: "UADA" },
      verdict: "good",
      rawReaction: "ow_feedback_good",
    },
  });

  // Externally shared channels must be ignored on block_actions (matching reaction_added & app_mention).
  const sharedChannelPayload = JSON.stringify({
    ...JSON.parse(blockPayload),
    channel: { id: "CEXT", is_ext_shared: true },
  });
  assert.deepEqual(
    read({ headers: { "content-type": "application/x-www-form-urlencoded" }, rawBody: `payload=${encodeURIComponent(sharedChannelPayload)}` }),
    { kind: "ignored", reason: "outside_installation" },
  );
  const sharedEnvelopePayload = JSON.stringify({
    ...JSON.parse(blockPayload),
    is_ext_shared_channel: true,
  });
  assert.deepEqual(
    read({ headers: { "content-type": "application/x-www-form-urlencoded" }, rawBody: `payload=${encodeURIComponent(sharedEnvelopePayload)}` }),
    { kind: "ignored", reason: "outside_installation" },
  );
});
