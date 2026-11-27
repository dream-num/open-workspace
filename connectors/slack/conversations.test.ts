import assert from "node:assert/strict";
import { test } from "node:test";
import { slackConversations, slackLink } from "./conversations.ts";

test("a Slack channel's link names the channel and, from the browser's address, the team", () => {
  assert.deepEqual(slackLink("https://univer.slack.com/archives/C0123SALES"), { workspaceName: "univer", conversation: "C0123SALES" });
  assert.deepEqual(slackLink("https://univer.slack.com/archives/C0123SALES/p1700000000123456"), { workspaceName: "univer", conversation: "C0123SALES" });
  assert.deepEqual(slackLink("https://app.slack.com/client/T0TEAM/G0PRIVATE"), { workspace: "T0TEAM", conversation: "G0PRIVATE" });
  for (const refused of ["https://univer.slack.com/archives/D0DIRECT", "http://univer.slack.com/archives/C0123", "https://slack.com.evil.example/archives/C0123",
    "https://univer.slack.com/messages/C0123", "https://app.slack.com/client/T0TEAM", "C0123SALES", "https://user@univer.slack.com/archives/C0123"]) {
    assert.equal(slackLink(refused), undefined, refused);
  }
});

test("Slack's channels are read and listed by the app, without credentials in the request", () => {
  const described = slackConversations.describe!("C0123SALES");
  assert.ok(described.kind === "request" && described.url === "https://slack.com/api/conversations.info?channel=C0123SALES" && !("authorization" in described.headers));
  assert.deepEqual(slackConversations.described!({ status: 200, body: JSON.stringify({ ok: true, channel: { id: "C0123SALES", name: "sales" } }) }), { name: "#sales" });
  assert.deepEqual(slackConversations.described!({ status: 200, body: JSON.stringify({ ok: false, error: "channel_not_found" }) }), { failed: "not_in_conversation" });
  const listed = slackConversations.listed!({ status: 200, body: JSON.stringify({ ok: true,
    channels: [{ id: "C0001SALES", name: "sales" }, { id: "D0001", name: "x", is_im: true }, { id: "G0002BOARD", name: "board" }], response_metadata: { next_cursor: "next" } }) });
  assert.deepEqual(listed, { conversations: [{ id: "C0001SALES", name: "#sales" }, { id: "G0002BOARD", name: "#board" }], next: "next" });
  const next = slackConversations.list!("next");
  assert.ok(next.kind === "request" && new URL(next.url).searchParams.get("cursor") === "next");
  assert.equal(slackConversations.can.post, true);
  assert.equal(slackConversations.can.directMessages, false);
});
