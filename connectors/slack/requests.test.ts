import assert from "node:assert/strict";
import { test } from "node:test";
import { slackAnswer, slackSent, slackState } from "./requests.ts";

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
  assert.deepEqual(slackSent({ status: 500, body: '{"ok":true,"ts":"1.234"}' }), { failed: "unknown" });
  assert.deepEqual(slackSent({ status: 401, body: '{"ok":false,"error":"invalid_auth"}' }), { failed: "unknown" });
});

test("a direct progress update produces only an unsupported result", () => {
  assert.deepEqual(slackState({ ...target, directMessage: true }, { state: "done", text: "Finished" }), { kind: "unsupported", feature: "directMessages" });
});
