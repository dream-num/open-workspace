import assert from "node:assert/strict";
import { test } from "node:test";
import { teamsChannels as channels } from "./channel.ts";
import { channelText, personReferences } from "./channel-text.ts";
import { teamsConnector } from "./index.ts";
import { tenantId, testCredentials } from "./fixtures.ts";

const team = "11111111-2222-4222-8222-333333333333", user = "99999999-2222-4222-8222-333333333333";
const channel = "19:private-board@thread.tacv2", place = [tenantId, team, channel].join("/");
const root = "1693000000010", reply = "1693000000011";
const link = `https://teams.microsoft.com/l/channel/${encodeURIComponent(channel)}/Board?groupId=${team}&tenantId=${tenantId}`;
const collection = `https://graph.microsoft.com/v1.0/teams/${team}/channels/${encodeURIComponent(channel)}/messages`;
const api = channels.privateEvents!, response = (value: unknown) => ({ body: JSON.stringify(value), status: 200 });
const at = Date.parse("2026-01-02T10:00:00Z"), window = { start: at - 60_000, end: at + 60_000 };
function message(id: string, parent?: string) {
  return { id, replyToId: parent ?? null, messageType: "message", createdDateTime: new Date(at).toISOString(),
    lastModifiedDateTime: new Date(at).toISOString(), channelIdentity: { teamId: team, channelId: channel },
    from: { user: { id: user } }, body: { contentType: "html", content: "<p>A &amp; B</p><img src='https://example.test/img'><p>Follow-up</p>" } };
}

test("only an exact channel in the configured tenant and team receives an application Graph read token", () => {
  assert.deepEqual(channels.link(link), { workspace: tenantId, conversation: place });
  for (const other of [link.replace("teams.microsoft.com", "example.test"), link.replace("https://", "https://user@"), link + "&tenantId=" + user]) assert.equal(channels.link(other), undefined);
  const raw = { id: channel, displayName: "Board", membershipType: "private", webUrl: link };
  assert.ok("privateChannel" in channels.described(response(raw), place));
  for (const fields of [{ webUrl: link.replace(team, user) }, { tenantId: user }, { membershipType: "shared" }, { isArchived: true }])
    assert.deepEqual(channels.described(response({ ...raw, ...fields }), place), { failed: "not_in_conversation" });
  const bot = teamsConnector();
  const grant = bot.authorize!(testCredentials, "privateChannel");
  assert.ok("body" in grant); assert.equal(new URLSearchParams(grant.body).get("scope"), "https://graph.microsoft.com/.default");
  assert.equal(bot.speakerSigned, false); assert.ok(!bot.origins?.includes("https://graph.microsoft.com"));
  assert.ok(channels.pairedText?.binding); assert.equal(channels.can.post, false);
});

test("only a provider-declared user mention can ask the roster for a current name", () => {
  const seen = [{ id: 0, mentioned: { user: { id: user } } }, { id: 2, mentioned: { user: { id: team, tenantId: team } } }];
  const marked = '<p>Ask <at id="0">Old name</at> and <at id="2">A guest</at> and <at id="3">All</at>.</p>';
  const shown = channelText({ contentType: "html", content: marked }, seen, tenantId)!;
  const [span] = personReferences(shown);
  assert.equal(span?.user, user); assert.equal(shown.slice(span!.end), " and @… and @….");
  assert.deepEqual(personReferences(channelText({ contentType: "html", content: marked + "&#xfff9;" + user + "&#xfffb;" }, seen, tenantId)!), []);
  assert.deepEqual(personReferences(channelText({ contentType: "text", content: "\uFFF9" + user + "\uFFFB" }, seen, tenantId)!), []);
});

test("expanded replies, reply continuations and later root pages retain their exact routes and change identities", () => {
  const nextRoot = collection + "?$skiptoken=root-2", nextReply = collection + "/" + root + "/replies?$skiptoken=reply-2";
  const original = message(root);
  const first = api.read(response({ value: [{ ...original, replies: [message(reply, root)], "replies@odata.nextLink": nextReply }], "@odata.nextLink": nextRoot }),
    place, "app", { tenantId }, window);
  assert.ok("events" in first && first.next);
  assert.deepEqual(first.events.map(e => [e.message.message, e.message.thread, e.message.text]), [
    [root, undefined, "A & B\nFollow-up"], [root + "/" + reply, root, "A & B\nFollow-up"],
  ]);
  const next = api.list(place, window.start, window.end, first.next);
  assert.ok(next.kind === "request"); assert.equal(new URL(next.url).pathname, new URL(nextReply).pathname);
  assert.equal(new URL(next.url).searchParams.get("$skiptoken"), "reply-2");
  const atRevision = "2026-01-02T10:00:02.123456Z";
  const edit = { ...message(reply, root), lastEditedDateTime: atRevision };
  const second = api.read(response({ value: [edit] }), place, "app", { tenantId }, { ...window, cursor: first.next });
  assert.ok("events" in second && second.next);
  assert.equal(second.events.at(-1)?.message.change, "edit");
  const last = api.list(place, window.start, window.end, second.next);
  assert.ok(last.kind === "request"); assert.equal(new URL(last.url).pathname, new URL(collection).pathname);
  assert.equal(new URL(last.url).searchParams.get("$skiptoken"), "root-2");
  for (const bad of [nextReply.replace(team, user), nextReply.replace("graph.microsoft.com", "example.test")]) {
    assert.deepEqual(api.read(response({ value: [{ ...original, replies: [], "replies@odata.nextLink": bad }] }), place, "app", { tenantId }, window), { failed: "unknown" });
  }
  const removed = { ...edit, deletedDateTime: atRevision };
  const updated = api.current!.read(response(removed), first.events[1]!.message);
  assert.ok("change" in updated); assert.equal(updated.change?.change, "remove");
  assert.deepEqual(api.current!.read({ status: 404, body: "{}" }, first.events[1]!.message), { failed: "not_in_conversation" });
  assert.deepEqual(api.currentText!.read(response(removed), place, root + "/" + reply, user, { tenantId }), {});
  assert.deepEqual(api.currentText!.read(response(edit), place, root + "/" + reply, user, { tenantId }), { text: "A & B\nFollow-up" });
  assert.deepEqual(api.currentText!.read(response(edit), place, root + "/" + reply, team, { tenantId }), {});
  assert.deepEqual(api.currentText!.read(response({ ...edit, replyToId: "999" }), place, root + "/" + reply, user, { tenantId }), {});
  const other = api.read(response({ value: [
    { ...original, from: { application: { id: user } } }, { ...original, from: { user: { id: user, tenantId: user } } },
    { ...original, channelIdentity: { teamId: user, channelId: channel } }, { ...original, messageType: "systemEventMessage" },
  ] }), place, "app", { tenantId }, window);
  assert.deepEqual(other, { events: [] });
});

test("a Teams write needs a supported route, verified issuer, exact authored marker and its private root or reply", () => {
  const write = channels.pairedText!, binding = write.binding!, bot = "28:" + team, marker = user;
  assert.ok(channels.fits!("x".repeat(4096))); assert.ok(!channels.fits!("😀".repeat(25_000)));
  assert.equal(write.post(place, "hello", marker, undefined, "https://example.test/").kind, "unsupported");
  assert.deepEqual(binding.accepted(response({ id: channel + ";messageid=" + root, activityId: root }), place), { id: root });
  assert.deepEqual(binding.accepted(response({ id: channel + ";messageid=" + reply, activityId: root }), place), {});
  assert.deepEqual(binding.accepted(response({ id: reply }), place, root), { id: root + "/" + reply });
  const posted = { ...message(reply, root), from: { application: { id: team, applicationIdentityType: "bot" } },
    body: { contentType: "text", content: "A reply\n\n[OWS receipt " + marker + "]" } };
  assert.ok(binding.verifiesReceipt(response(posted), place, root + "/" + reply, bot, marker));
  for (const change of [{ replyToId: null }, { body: { contentType: "text", content: "[OWS receipt " + marker + "] more" } },
    { from: { application: { id: tenantId } } }, { channelIdentity: { teamId: tenantId, channelId: channel } }]) {
    assert.ok(!binding.verifiesReceipt(response({ ...posted, ...change }), place, root + "/" + reply, bot, marker));
  }
  const proof = { ...message(root), body: { contentType: "html", content: '<p><at id="0">Review bot</at> OWS pair ' + user + " " + team + "</p>" },
    mentions: [{ id: 0, mentioned: { application: { id: team } } }] };
  assert.deepEqual(api.read(response({ value: [proof] }), place, team, { tenantId }, window), { events: [] });
  assert.deepEqual(api.currentText!.read(response(proof), place, root, user, { tenantId, appId: team }), {});
  assert.ok("events" in api.read(response({ value: [proof] }), place, user, { tenantId }, window));
});
