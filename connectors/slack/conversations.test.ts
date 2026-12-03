import assert from "node:assert/strict";
import { test } from "node:test";
import { slackConversations, slackLink } from "./conversations.ts";

test("private text identifies literal Slack person references outside code and escaped text", () => {
  const text = "`<@UCODE>` &lt;@UESCAPED&gt; <@WKNOWN|ignored>\n```\n<@UBLOCK>\n``` <@UEND>";
  const refs = slackConversations.privateSpeaker!.personReferences!(text);
  assert.deepEqual(refs.map(ref => [ref.user, text.slice(ref.start, ref.end)]), [["WKNOWN", "<@WKNOWN|ignored>"], ["UEND", "<@UEND>"]]);
});

test("a Slack channel's link names the channel and, from the browser's address, the team; never a name to show", () => {
  assert.deepEqual(slackLink("https://univer.slack.com/archives/C0123SALES"), { conversation: "C0123SALES" });
  assert.deepEqual(slackLink("https://univer.slack.com/archives/C0123SALES/p1700000000123456"), { conversation: "C0123SALES" });
  assert.deepEqual(slackLink("https://app.slack.com/client/T0TEAM/G0PRIVATE"), { workspace: "T0TEAM", conversation: "G0PRIVATE" });
  // An Enterprise Grid organization's id is no team: the team is the one Slack answers for the channel.
  assert.deepEqual(slackLink("https://app.slack.com/client/E0GRID/C0123SALES"), { conversation: "C0123SALES" });
  assert.equal(slackLink("https://app.slack.com/client/T0TEAM/D0DIRECT"), undefined);
  assert.equal(slackLink("https://app.slack.com/client/T0TEAM/U0PERSON"), undefined);
  // Only a channel's id is a conversation a target may name.
  assert.equal(slackConversations.accepts("C0123SALES"), true);
  assert.equal(slackConversations.accepts("G0PRIVATE"), true);
  for (const id of ["D0DIRECT", "U0PERSON", "W0PERSON", "c0123sales", "C0123SALES?x"]) assert.equal(slackConversations.accepts(id), false, id);
  for (const refused of ["https://univer.slack.com/archives/D0DIRECT", "http://univer.slack.com/archives/C0123", "https://slack.com.evil.example/archives/C0123",
    "https://univer.slack.com/messages/C0123", "https://app.slack.com/client/T0TEAM", "C0123SALES", "https://user@univer.slack.com/archives/C0123"]) {
    assert.equal(slackLink(refused), undefined, refused);
  }
});

test("Slack's channels are read and listed by the app, without credentials in the request", () => {
  const described = slackConversations.describe("C0123SALES");
  assert.ok(described.kind === "request" && described.url === "https://slack.com/api/conversations.info?channel=C0123SALES" && !("authorization" in described.headers));
  const read = (channel: object) => slackConversations.described({ status: 200, body: JSON.stringify({ ok: true, channel }) });
  assert.deepEqual(read({ id: "C0123SALES", name: "sales" }), { name: "#sales", sharedOutside: false });
  assert.deepEqual(read({ id: "C0123SALES", name: "sales", context_team_id: "T0TEAM", is_ext_shared: false }), { name: "#sales", workspace: "T0TEAM", sharedOutside: false, internalRoster: true });
  assert.deepEqual(read({ id: "C0123SALES", name: "partners", context_team_id: "T0TEAM", is_ext_shared: true }), { name: "#partners", workspace: "T0TEAM", sharedOutside: true });
  assert.deepEqual(slackConversations.described({ status: 200, body: JSON.stringify({ ok: false, error: "channel_not_found" }) }), { failed: "not_in_conversation" });
  // An installation made before the manifest asked for channels:read is told it lacks a permission.
  assert.deepEqual(slackConversations.described({ status: 200, body: JSON.stringify({ ok: false, error: "missing_scope", needed: "channels:read" }) }), { failed: "missing_permission" });
  const listed = slackConversations.listed!({ status: 200, body: JSON.stringify({ ok: true,
    channels: [{ id: "C0001SALES", name: "sales" }, { id: "D0001", name: "x", is_im: true }, { id: "G0002BOARD", name: "board" }, { id: "C0003SHARE", name: "partners", is_ext_shared: true }],
    response_metadata: { next_cursor: "next" } }) });
  assert.deepEqual(listed, { conversations: [{ id: "C0001SALES", name: "#sales" }, { id: "G0002BOARD", name: "#board" }], next: "next" });
  const next = slackConversations.list!("next");
  assert.ok(next.kind === "request" && new URL(next.url).searchParams.get("cursor") === "next");
  assert.equal(slackConversations.can.post, true);
  assert.equal(slackConversations.can.directMessages, false);
});

test("a channel roster returns only Slack IDs with the existing channel scope", () => {
  const roster = slackConversations.members!;
  const req = roster.list("C0SALES", "page+2");
  assert.ok(req.kind === "request");
  const url = new URL(req.url);
  assert.equal(url.origin + url.pathname, "https://slack.com/api/conversations.members");
  assert.equal(url.searchParams.get("channel"), "C0SALES");
  assert.equal(url.searchParams.get("cursor"), "page+2");
  const read = (value: object) => roster.read({ status: 200, body: JSON.stringify(value) });
  assert.deepEqual(read({ ok: true, members: ["U0ADA", "W0GRACE"], response_metadata: { next_cursor: "second" } }), { members: ["U0ADA", "W0GRACE"], next: "second" });
  assert.deepEqual(read({ ok: true, members: [] }), { members: [] });
  assert.deepEqual(read({ ok: false, error: "missing_scope" }), { failed: "missing_permission" });
  assert.deepEqual(read({ ok: true, members: [{ token: "fixture" }] }), { failed: "unknown" });
});

test("a temporary directory outage can retry without exposing Slack's response", () => {
  const failure = { status: 503, body: '{"ok":true,"private":"detail"}' };
  assert.deepEqual(slackConversations.described(failure), { failed: "unavailable" });
  assert.deepEqual(slackConversations.listed!(failure), { failed: "unavailable" });
  assert.deepEqual(slackConversations.members!.read(failure), { failed: "unavailable" });
  assert.deepEqual(slackConversations.privateSpeaker!.read(failure, "U123", "T123"), { failed: "unavailable" });
});

test("a paired receipt belongs to the marked bot post in the requested thread", () => {
  const { receipt } = slackConversations.pairedText!;
  assert.ok(receipt);
  const parent = "1700000000.000001", ts = "1700000000.000002", marker = "one-post";
  const post = { type: "message", ts, user: "UBOT", blocks: [{ type: "rich_text", block_id: marker }] };
  const read = (item: object, thread?: string) => receipt({ status: 200, body: JSON.stringify({ ok: true, messages: [item] }) }, "UBOT", marker, thread);
  assert.deepEqual(read(post), { message: ts });
  assert.deepEqual(read({ ...post, thread_ts: parent }, parent), { message: ts });
  assert.deepEqual(read({ ...post, user: "UOTHER" }), {});
  assert.deepEqual(read({ ...post, blocks: [{ type: "rich_text", block_id: "another" }] }), {});
  assert.deepEqual(read({ ...post, thread_ts: parent }), {});
  assert.deepEqual(read({ ...post, thread_ts: ts }, ts), {});
  assert.deepEqual(read(post, parent), {});
});


test("a private revision addresses only the paired timestamp and treats repeated removal as complete", () => {
  const api = slackConversations.pairedText!;
  const ts = "1700000000.123456", channel = "GBOARD";
  const edit = api.revise(channel, ts, "literal <@UOTHER>");
  assert.ok(edit.kind === "request" && edit.url.endsWith("/chat.update"));
  assert.deepEqual(JSON.parse(edit.body), { channel, ts, text: "literal &lt;@UOTHER&gt;", parse: "none", link_names: false,
    blocks: [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "literal <@UOTHER>" }] }] }] });
  const remove = api.revise(channel, ts);
  assert.ok(remove.kind === "request" && remove.url.endsWith("/chat.delete"));
  assert.deepEqual(JSON.parse(remove.body), { channel, ts });
  const ack = (body: object) => ({ status: 200, body: JSON.stringify(body) });
  assert.deepEqual(api.revised(ack({ ok: true, channel, ts }), channel, ts, false), { sent: true });
  assert.deepEqual(api.revised(ack({ ok: true, channel: "GOTHER", ts }), channel, ts, false), { failed: "unknown" });
  const gone = ack({ ok: false, error: "message_not_found" });
  assert.deepEqual(api.revised(gone, channel, ts, true), { sent: true });
  assert.deepEqual(api.revised(gone, channel, ts, false), { sent: false });
});
