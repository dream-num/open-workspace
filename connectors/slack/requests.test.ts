import assert from "node:assert/strict";
import { test } from "node:test";
import { slackAnswer, slackIdentify, slackIdentified, slackPrivate, slackSent, slackState } from "./requests.ts";

const target = { conversation: "test-channel", thread: "1800000000.123999" };
const headers = { "content-type": "application/json" };
const answer = "@channel @here @everyone #general *literal* <!channel> <@U123> & https://example.test/";
const fallback = "@channel @here @everyone #general *literal* &lt;!channel&gt; &lt;@U123&gt; &amp; https://example.test/";

function expectedContent(text: string, fallbackText: string) {
  return {
    channel: target.conversation, text: fallbackText,
    blocks: [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text }] }] }],
    parse: "none", link_names: false,
  };
}

test("an answer and a first state build credential-free JSON requests for the thread", () => {
  for (const [content, request] of [
    [expectedContent(answer, fallback), slackAnswer({ ...target, text: answer })],
    [expectedContent("Waiting for A & B", "Waiting for A &amp; B"), slackState(target, { state: "queued", text: "Waiting for A & B" })],
  ] as const) {
    assert.deepEqual(request, {
      kind: "request", method: "POST", url: "https://slack.com/api/chat.postMessage", authorization: "bearer", headers,
      body: JSON.stringify({ ...content, thread_ts: target.thread, unfurl_links: false, unfurl_media: false }),
    });
  }
});

test("edits use the earlier message id and preserve its thread", () => {
  const sent = slackSent({ status: 200, body: '{"ok":true,"ts":"1800000001.000001","channel":"test-channel"}' });
  assert.ok("message" in sent);
  const previous = sent.message;
  for (const [content, request] of [
    [expectedContent(answer, fallback), slackAnswer({ ...target, text: answer }, previous)],
    [expectedContent("Processing <report>", "Processing &lt;report&gt;"), slackState(target, { state: "running", text: "Processing <report>" }, previous)],
  ] as const) {
    assert.deepEqual(request, {
      kind: "request", method: "POST", url: "https://slack.com/api/chat.update", authorization: "bearer", headers,
      body: JSON.stringify({ ...content, ts: previous }),
    });
  }
});

test("posts and edits append native links with literal labels and an escaped fallback", () => {
  const links = [{ text: "<@U123> & *literal*", url: "https://workspace.example.test/d/1" },
    { text: "Second", url: "https://workspace.example.test/d/2" }];
  for (const previous of [undefined, "1800000001.000001"]) {
    const request = slackAnswer({ ...target, text: answer, links }, previous);
    assert.equal(request.kind, "request");
    const body = JSON.parse(request.body);
    assert.deepEqual(body.blocks, [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [
      { type: "text", text: answer }, { type: "text", text: "\n" }, { type: "link", ...links[0] },
      { type: "text", text: "\n" }, { type: "link", ...links[1] },
    ] }] }]);
    assert.equal(body.text, fallback + "\n&lt;@U123&gt; &amp; *literal*\nSecond");
    assert.equal(body.parse, "none");
    assert.equal(body.link_names, false);
  }
});

test("Slack maps refusals to fixed reasons and keeps error text private", () => {
  assert.deepEqual(slackSent({ status: 429, body: "" }), { failed: "rate_limited" });
  for (const [failed, errors] of [
    ["rate_limited", ["ratelimited", "rate_limited"]],
    ["not_in_conversation", ["not_in_channel", "channel_not_found"]],
    ["revoked", ["token_revoked", "invalid_auth", "account_inactive", "not_authed", "token_expired"]],
    ["unknown", ["cant_update_message", "private upstream error", "__proto__", "constructor", "toString"]],
  ] as const) {
    for (const error of errors) {
      const body = JSON.stringify({ ok: false, error, response_metadata: { messages: ["private upstream detail"] } });
      assert.deepEqual(slackSent({ status: 200, body }), { failed });
    }
  }
  for (const body of [
    "null", "not JSON", "{}", '{"ok":false,"error":["invalid_auth"]}', '{"ok":true}', '{"ok":true,"ts":"not a timestamp"}',
  ]) {
    assert.deepEqual(slackSent({ status: 200, body }), { failed: "unknown" });
  }
  for (const status of [500, 502, 599]) {
    assert.deepEqual(slackSent({ status, body: '{"ok":true,"ts":"1.234"}' }), { failed: "unknown" });
  }
  assert.deepEqual(slackSent({ status: 400, body: "private rejection" }), { failed: "unknown" });
  assert.deepEqual(slackSent({ status: 401, body: '{"ok":false,"error":"invalid_auth"}' }), { failed: "unknown" });
});

test("a channel cannot receive a direct answer or a private invitation marked as a direct message", () => {
  const room = { conversation: "C123", directMessage: true };
  const refused = { kind: "unsupported", feature: "directMessages" };
  assert.deepEqual(slackPrivate(room, { platform: "slack", workspace: "T1", user: "U2" }, "link"), refused);
  assert.deepEqual(slackAnswer({ ...room, text: answer }), refused);
});

test("direct progress stays in the bot conversation without starting a thread", () => {
  const request = slackState({ ...target, directMessage: true, conversation: "D01" }, { state: "done", text: "Finished" });
  assert.equal(request.kind, "request");
  assert.equal(JSON.parse(request.body).channel, "D01");
  assert.equal(JSON.parse(request.body).thread_ts, undefined);
});

test("identity uses the bot user id, and private replies address one speaker in the channel", () => {
  assert.deepEqual(slackIdentify(), { kind: "request", method: "POST", url: "https://slack.com/api/auth.test", authorization: "bearer", headers, body: "{}" });
  assert.deepEqual(slackIdentified({ status: 200, body: '{"ok":true,"user_id":"U","bot_id":"B"}' }), { botUserId: "U" });
  assert.deepEqual(slackIdentified({ status: 200, body: '{"ok":true,"user_id":"U"}' }), { failed: "unknown" });
  assert.deepEqual(slackIdentified({ status: 200, body: '{"ok":false,"error":"invalid_auth"}' }), { failed: "revoked" });
  const speaker = { platform: "slack", workspace: "team", user: "recipient" };
  const request = slackPrivate(target, speaker, answer);
  assert.deepEqual(request, { kind: "request", method: "POST", url: "https://slack.com/api/chat.postEphemeral", authorization: "bearer", headers,
    body: JSON.stringify({ ...expectedContent(answer, fallback), user: speaker.user }) });
  assert.deepEqual(slackSent({ status: 200, body: '{"ok":true,"message_ts":"123.4"}' }), { message: "123.4" });
});

test("AI answers with aiDisclosure include low-emphasis Good/Bad feedback action buttons (BP69 X.3)", () => {
  const request = slackAnswer({
    ...target,
    text: "Quarterly summary ready.",
    aiDisclosure: { label: "AI-generated", agentName: "Ada's agent", locale: "en-US" },
  });
  assert.equal(request.kind, "request");
  const body = JSON.parse(request.body) as { blocks: Array<{ type: string; block_id?: string; elements?: Array<{ action_id?: string; value?: string }> }> };
  const actions = body.blocks.find((b) => b.type === "actions" && b.block_id === "ow_feedback");
  assert.ok(actions, "Expected ow_feedback actions block on AI answer");
  assert.deepEqual(
    actions.elements?.map((e) => [e.action_id, e.value]),
    [["ow_feedback_good", "good"], ["ow_feedback_bad", "bad"]],
  );
});
