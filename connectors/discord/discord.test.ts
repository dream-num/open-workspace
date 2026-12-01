import assert from "node:assert/strict";
import { test } from "node:test";
import { chatPlatformContract } from "@open-workspace/server-core/chat-platform/testing";
import { contentLimit, gatewayHost, intentValue, permissionValue } from "./api.ts";
import { applicationId, botUserId, channelId, dmChannelId, frame, messageCreate, now, sealed, speakerId, testCredentials } from "./fixtures.ts";
import { discordConnector } from "./index.ts";
import { guildsOf, sealDelivery } from "./receive.ts";
import { gatewayAnswer, literal, membership, publicBot } from "./requests.ts";

const content = (body: string) => JSON.parse(body).content as string;
/** The links of an answer as Discord shows them: each a line of its own after the text, the label written literally. */
const shownLinks = (body: string) => content(body).split("\n").slice(1).map(line => {
  const match = /^(.*): <(https:[^>]+)>$/.exec(line);
  if (!match) throw new Error("Not a link line: " + line);
  return { text: match[1].replace(/\\([!-/:-@[-`{-~])/g, "$1"), url: match[2] };
});

chatPlatformContract("Discord", () => {
  const signedAt = now - 301_000;
  return {
    connector: discordConnector(botUserId), credentials: testCredentials, now,
    mention: sealed({ id: "1400000000000000001" }),
    // The Gateway replays a message after a resume under the same id and a later sequence number.
    retry: sealed({ id: "1400000000000000001" }, now + 1_000, 9),
    otherMention: sealed({ id: "1400000000000000002" }),
    ignored: sealed({ id: "1400000000000000003", author: { id: "1400000000000000099", username: "other-bot", bot: true } }),
    wrongSignature: sealDelivery(frame(messageCreate({ id: "1400000000000000001" })), { ...testCredentials, botToken: "another-token" }, now),
    old: { delivery: sealed({ id: "1400000000000000001" }, signedAt), signedAt },
    identity: { response: { status: 200, body: JSON.stringify({ id: botUserId, username: "workspace", bot: true }) }, botUserId },
    privateRecipient: request => JSON.parse(request.body).recipient_id,
    // Create DM answers the conversation with the person, where the message waiting in `pending` is sent.
    created: { status: 200, body: JSON.stringify({ id: dmChannelId, type: 1 }) },
    success: { response: { status: 200, body: JSON.stringify({ id: "1400000000000000010", channel_id: channelId, content: "Answer" }) }, message: "1400000000000000010" },
    refusal: { status: 403, body: JSON.stringify({ message: "Missing Access", code: 50001 }) },
    renderedLinks: shownLinks,
    stateText: content,
  };
});

test("Discord states what this connector does, and asks for no privileged intent", () => {
  const connector = discordConnector(botUserId);
  assert.equal(connector.platform, "discord");
  assert.deepEqual(connector.credentials, [{ id: "applicationId", secret: false }, { id: "botToken", secret: true }, { id: "guildIds", secret: false }]);
  assert.deepEqual(connector.sendsWith, ["botToken"]);
  assert.equal(connector.installationFrom, "applicationId");
  assert.equal(connector.authorizationScheme, "Bot");
  assert.deepEqual(connector.supports, { identify: true, privateReplies: true, threads: true, editAnswer: true, states: true, directMessages: true, files: false, links: true });
  // GUILDS, GUILD_MESSAGES and DIRECT_MESSAGES; MESSAGE_CONTENT (1 << 15) is not among them.
  assert.equal(intentValue, 1 + 512 + 4096);
  assert.equal(intentValue & (1 << 15), 0);
  assert.equal(permissionValue, String(1024 + 2048 + 65536 + 2 ** 38));
  const manifest = connector.manifest({ appName: "Workspace" }) as { bot: { publicBot: boolean; privilegedIntents: Record<string, boolean> }; gateway: { value: number }; install: { url: string } };
  assert.equal(manifest.bot.publicBot, false);
  assert.deepEqual(Object.values(manifest.bot.privilegedIntents), [false, false, false]);
  assert.equal(manifest.gateway.value, intentValue);
  assert.ok(manifest.install.url.startsWith("https://discord.com/oauth2/authorize?client_id={applicationId}&scope=bot&permissions="));
});

test("Discord reads a mention, a direct message and what is not for the bot", () => {
  const connector = discordConnector(botUserId);
  const read = (message: Parameters<typeof sealed>[0]) => connector.read(sealed(message));
  const mention = read({ id: "1400000000000000001", content: `<@${botUserId}> ask <@!${speakerId}>`,
    mentions: [{ id: botUserId, username: "workspace", global_name: null }, { id: speakerId, username: "ada", global_name: "Ada" }] });
  assert.deepEqual(mention, { kind: "mention", mention: { installation: applicationId, speaker: { platform: "discord", workspace: "discord", user: speakerId },
    text: "@workspace ask @Ada", conversation: channelId, thread: "1400000000000000001", deliveryId: "1400000000000000001", sentAt: now } });
  const direct = read({ id: "1400000000000000002", guild: null, channel: dmChannelId, content: "what changed today?" });
  assert.equal(direct.kind === "mention" && direct.mention.directMessage, true);
  assert.equal(direct.kind === "mention" && direct.mention.conversation, dmChannelId);
  assert.equal(direct.kind === "mention" && direct.mention.text, "what changed today?");
  // In a server, a message that does not mention the bot is not asking it.
  assert.deepEqual(read({ id: "1400000000000000003", content: "hello all", mentions: [] }), { kind: "ignored", reason: "not_a_mention" });
  // The bot's own messages, other bots' and webhooks' are never a mention; nor a system message.
  assert.deepEqual(read({ id: "1400000000000000004", author: { id: botUserId, username: "workspace" } }), { kind: "ignored", reason: "from_a_bot" });
  assert.deepEqual(read({ id: "1400000000000000005", type: 7 }), { kind: "ignored", reason: "not_a_mention" });
  assert.deepEqual(connector.read(sealDelivery(frame({}, 3, "TYPING_START"), testCredentials, now)), { kind: "ignored", reason: "not_a_mention" });
  assert.deepEqual(connector.read(sealDelivery("not json", testCredentials, now)), { kind: "ignored", reason: "unreadable" });
  // A mention in a server that is not the installation's is outside it; a direct message from someone of none of its
  // servers is heard only from a linked speaker.
  assert.deepEqual(connector.read(sealed({ id: "1400000000000000007", guild: "1300000000000000007" }, now, 7, "outside")), { kind: "ignored", reason: "outside_installation" });
  const stranger = connector.read(sealed({ id: "1400000000000000008", guild: null, channel: dmChannelId, content: "hi" }, now, 7, "unknown"));
  assert.equal(stranger.kind === "mention" && stranger.mention.outside, true);
  assert.equal(direct.kind === "mention" && direct.mention.outside, undefined);
  // Without the bot's id nothing in a server reads as a mention of it.
  assert.deepEqual(discordConnector().read(sealed({ id: "1400000000000000006" })), { kind: "ignored", reason: "not_a_mention" });
});

test("Discord's seal names the application, and one sealed for another application does not verify", () => {
  const connector = discordConnector(botUserId);
  const delivery = sealed({ id: "1400000000000000001" });
  assert.equal(connector.verify(delivery, testCredentials, now), true);
  assert.equal(connector.verify(delivery, { ...testCredentials, applicationId: "1300000000000000999" }, now), false);
  assert.equal(connector.verify({ ...delivery, headers: { ...delivery.headers, "X-Discord-Gateway-Application": applicationId } }, testCredentials, now), false, "a header named twice");
  assert.equal(connector.verify({ headers: {}, rawBody: delivery.rawBody }, testCredentials, now), false);
  // The scope is sealed too: a message the connection placed outside cannot be passed off as inside.
  const outside = sealed({ id: "1400000000000000001" }, now, 7, "outside");
  assert.equal(connector.verify({ ...outside, headers: { ...outside.headers, "x-discord-gateway-scope": "inside" } }, testCredentials, now), false);
  assert.deepEqual(guildsOf({ guildIds: " 1300000000000000004, 1300000000000000007\nnot-an-id " }), ["1300000000000000004", "1300000000000000007"]);
});

test("Discord's requests: a reply where the message was, an edit, a private message in two steps, and its refusals", () => {
  const connector = discordConnector(botUserId);
  const reply = connector.answer({ conversation: channelId, thread: "1400000000000000001", text: "The plan has three steps." });
  assert.equal(reply.kind, "request");
  assert.equal(reply.method, "POST");
  assert.equal(reply.url, `https://discord.com/api/v10/channels/${channelId}/messages`);
  assert.deepEqual(JSON.parse(reply.body), { content: "The plan has three steps.", allowed_mentions: { parse: [], replied_user: false },
    message_reference: { message_id: "1400000000000000001", fail_if_not_exists: false } });
  assert.match(reply.headers["user-agent"], /^DiscordBot \(https:\/\/.+, .+\)$/);
  const edit = connector.state({ conversation: channelId }, { state: "running", text: "Working." }, "1400000000000000010");
  assert.equal(edit.kind === "request" && `${edit.method} ${edit.url}`, `PATCH https://discord.com/api/v10/channels/${channelId}/messages/1400000000000000010`);
  // A long answer is cut to Discord's limit, and its links are kept whole.
  const long = connector.answer({ conversation: channelId, text: "x".repeat(5000), links: [{ text: "Plan", url: "https://workspace.example.test/d/plan" }] });
  assert.equal(long.kind, "request");
  const text = content(long.body);
  assert.ok(text.length <= contentLimit);
  assert.ok(text.endsWith("\nPlan: <https://workspace.example.test/d/plan>"));
  assert.ok(text.includes("…"));
  assert.equal(literal("*a* <@1>\nb"), "\\*a\\* \\<\\@1\\> b");

  const opening = connector.private({ conversation: channelId }, { platform: "discord", workspace: "discord", user: speakerId }, "Link your account: https://workspace.example.test/x");
  const agent = { name: "Clover", image: "https://workspace.example.test/rocket.png" };
  const marked = connector.private({ conversation: channelId, personalAgent: agent }, { platform: "discord", workspace: "discord", user: speakerId }, "Done");
  assert.ok(marked.kind === "request" && marked.pending);
  assert.deepEqual(JSON.parse(marked.pending).embeds, [{ author: { name: agent.name, icon_url: agent.image } }]);
  assert.equal(opening.kind, "request");
  assert.equal(`${opening.method} ${opening.url}`, "POST https://discord.com/api/v10/users/@me/channels");
  assert.deepEqual(JSON.parse(opening.body), { recipient_id: speakerId });
  const following = connector.next!({ status: 200, body: JSON.stringify({ id: dmChannelId, type: 1 }) }, opening);
  assert.ok("kind" in following);
  assert.equal(following.url, `https://discord.com/api/v10/channels/${dmChannelId}/messages`);
  assert.equal(content(following.body), "Link your account: https://workspace.example.test/x");
  assert.equal(following.pending, undefined);
  assert.deepEqual(connector.next!({ status: 403, body: JSON.stringify({ code: 50007, message: "Cannot send messages to this user" }) }, opening), { failed: "not_in_conversation" });
  assert.deepEqual(connector.sent({ status: 401, body: JSON.stringify({ code: 0, message: "401: Unauthorized" }) }), { failed: "revoked" });
  assert.deepEqual(connector.sent({ status: 429, body: JSON.stringify({ message: "You are being rate limited.", retry_after: 1.5, global: false }) }), { failed: "rate_limited" });
  assert.deepEqual(connector.sent({ status: 404, body: JSON.stringify({ code: 10003, message: "Unknown Channel" }) }), { failed: "not_in_conversation" });
  assert.deepEqual(connector.identified({ status: 401, body: "{}" }), { failed: "revoked" });
});

test("Discord's Gateway is reached at Discord's own hosts alone", () => {
  assert.ok(gatewayHost("wss://gateway.discord.gg"));
  assert.ok(gatewayHost("wss://gateway-us-east1-b.discord.gg/?v=10"));
  for (const url of ["ws://gateway.discord.gg", "wss://discord.gg.example.test", "wss://user:pass@gateway.discord.gg", "https://gateway.discord.gg", "not a url"]) assert.equal(gatewayHost(url), false, url);
  assert.deepEqual(gatewayAnswer({ status: 200, body: JSON.stringify({ url: "wss://gateway.discord.gg", shards: 1,
    session_start_limit: { total: 1000, remaining: 999, reset_after: 14_400_000, max_concurrency: 1 } }) }), { url: "wss://gateway.discord.gg", remaining: 999, resetAfter: 14_400_000 });
  assert.deepEqual(gatewayAnswer({ status: 401, body: "{}" }), { failed: "revoked" });
});

test("Discord says whether anyone may add the bot, and whether a person is a member of a server", () => {
  assert.equal(publicBot({ status: 200, body: JSON.stringify({ id: applicationId, bot_public: true }) }), true);
  assert.equal(publicBot({ status: 200, body: JSON.stringify({ id: applicationId, bot_public: false }) }), false);
  assert.equal(publicBot({ status: 401, body: "{}" }), undefined);
  assert.equal(membership({ status: 200, body: "{}" }), true);
  assert.equal(membership({ status: 404, body: JSON.stringify({ code: 10007, message: "Unknown Member" }) }), false);
  assert.equal(membership({ status: 429, body: "{}" }), undefined);
});
