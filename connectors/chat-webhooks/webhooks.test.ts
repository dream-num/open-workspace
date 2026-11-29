import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { targetFailures } from "@open-workspace/core/chat-platform-targets";
import { encodedBytes, within } from "./address.ts";
import { webhookAddresses } from "./fixtures.ts";
import { chatWebhooks, discordWebhook, feishuWebhooks, googleChatWebhook, slackWebhook, teamsWebhook } from "./webhooks.ts";

const now = 1_800_000_000_000;
const byPlatform = Object.fromEntries(chatWebhooks.map(webhook => [webhook.platform, webhook]));

test("each platform takes its own webhook address and refuses every other", () => {
  assert.deepEqual(Object.keys(byPlatform), ["slack", "teams", "googlechat", "discord", "feishu", "lark"]);
  for (const [platform, address] of Object.entries(webhookAddresses)) {
    assert.equal(byPlatform[platform].check(address), undefined, platform);
    for (const [other, foreign] of Object.entries(webhookAddresses)) {
      if (other !== platform) assert.ok(byPlatform[platform].check(foreign), `${platform} took ${other}'s address`);
    }
  }
  const refused = [
    "http://hooks.slack.com/services/T0TEST0001/B0TEST0001/token",
    "https://hooks.slack.com.evil.example/services/T0TEST0001/B0TEST0001/token",
    "https://user:pass@hooks.slack.com/services/T0TEST0001/B0TEST0001/token",
    "https://hooks.slack.com:8443/services/T0TEST0001/B0TEST0001/token",
    "https://hooks.slack.com/services/T0TEST0001/B0TEST0001/token?redirect=https://example.com",
    "https://hooks.slack.com/services/../../api/chat.postMessage",
    "https://127.0.0.1/services/T0TEST0001/B0TEST0001/token",
    "not an address",
  ];
  for (const address of refused) assert.ok(slackWebhook.check(address), address);
  assert.ok(googleChatWebhook.check("https://chat.googleapis.com/v1/spaces/AAAA/messages?key=k"));
  assert.ok(googleChatWebhook.check("https://chat.googleapis.com/v1/spaces/AAAA/messages?key=k&token=t&threadKey=x"));
  assert.ok(teamsWebhook.check("https://prod-27.westus.logic.azure.com/workflows/0123/triggers/manual/paths/invoke?api-version=1"));
  assert.ok(teamsWebhook.check("https://example.logic.azure.com/workflows/0123/triggers/manual/paths/invoke?api-version=1&sig=s"));
  assert.equal(teamsWebhook.check("https://default0123abcd.06.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/0123abcd/triggers/manual/paths/invoke?api-version=1&sp=%2Ftriggers&sv=1.0&sig=s"), undefined);
  assert.ok(discordWebhook.check("https://discord.com/api/webhooks/123/token"));
  // A key given twice is read either way by whoever reads it, so it is refused.
  assert.ok(googleChatWebhook.check(webhookAddresses["googlechat"] + "&token=other"));
  assert.ok(teamsWebhook.check(webhookAddresses.teams + "&sig=other"));
  // Only Microsoft's commercial cloud: a government cloud's host is refused.
  assert.ok(teamsWebhook.check("https://prod-27.usgovvirginia.logic.azure.us/workflows/0123/triggers/manual/paths/invoke?api-version=1&sig=s"));
  // A refusal never repeats the address, which is a secret.
  for (const webhook of chatWebhooks) assert.ok(!webhook.check(webhookAddresses.slack + "x?secret-token")?.includes("secret-token"));
});

test("each platform posts its own payload, within its length, mentioning nobody", () => {
  const slack = JSON.parse(slackWebhook.post(webhookAddresses.slack, "<!channel> & hi", {}, now).body);
  assert.deepEqual(slack, { text: "&lt;!channel&gt; &amp; hi", unfurl_links: false, unfurl_media: false });
  const teams = JSON.parse(teamsWebhook.post(webhookAddresses.teams, "Hello", {}, now).body);
  assert.equal(teams.type, "message");
  assert.equal(teams.attachments[0].contentType, "application/vnd.microsoft.card.adaptive");
  assert.deepEqual(teams.attachments[0].content.body, [{ type: "TextBlock", text: "Hello", wrap: true }]);
  assert.deepEqual(JSON.parse(googleChatWebhook.post(webhookAddresses["googlechat"], "Hello", {}, now).body), { text: "Hello", markupSyntax: "MARKUP_SYNTAX_CHAT" });
  // Google Chat reads <users/all> as everyone in the space: a zero-width space keeps the words and mentions nobody.
  const everyone = JSON.parse(googleChatWebhook.post(webhookAddresses["googlechat"], "Hi <users/all> and <USERS/123>", {}, now).body);
  assert.equal(everyone.text, "Hi <\u200busers/all> and <\u200bUSERS/123>");
  assert.ok(!/<\s*users\//i.test(everyone.text));
  const discord = discordWebhook.post(webhookAddresses.discord, "x".repeat(2_500), {}, now);
  assert.equal(discord.url, webhookAddresses.discord + "?wait=true");
  const content = JSON.parse(discord.body);
  assert.equal([...content.content].length, 2_000);
  assert.ok(content.content.endsWith("…"));
  assert.deepEqual(content.allowed_mentions, { parse: [] });
  for (const webhook of chatWebhooks) assert.equal(webhook.post(webhookAddresses.slack, "a", {}, now).headers["content-type"], "application/json; charset=utf-8");
});

test("a Feishu custom bot's post is signed when it has a signing secret, and mentions nobody", () => {
  const [feishu, lark] = feishuWebhooks;
  assert.deepEqual(feishu.secrets, [{ id: "signingSecret", required: false }]);
  const plain = { msg_type: "post", content: { post: { zh_cn: { title: "", content: [[{ tag: "text", text: "Hello" }]] } } } };
  assert.deepEqual(JSON.parse(feishu.post(webhookAddresses.feishu, "Hello", {}, now).body), plain);
  const signed = JSON.parse(feishu.post(webhookAddresses.feishu, "Hello", { signingSecret: "test-signing" }, now).body);
  assert.equal(signed.timestamp, "1800000000");
  assert.equal(signed.sign, createHmac("sha256", "1800000000\ntest-signing").digest("base64"));
  assert.deepEqual(signed.content, plain.content);
  // A text message would read <at user_id="all"> as everyone; in a rich text's text element it is only words.
  const everyone = JSON.parse(lark.post(webhookAddresses.lark, '<at user_id="all">All</at> look\nhere', {}, now).body);
  assert.equal(everyone.msg_type, "post");
  assert.deepEqual(everyone.content.post.en_us.content, [[{ tag: "text", text: '<at user_id="all">All</at> look' }], [{ tag: "text", text: "here" }]]);
  assert.ok(!JSON.stringify(everyone.content).includes('"tag":"at"'));
});

test("a text is cut to what the platform takes, in UTF-8 bytes where it counts bytes (BRG-053)", () => {
  // Three bytes each: 7,000 of them are 21 KB, over Feishu's 20 KB body, though far under any count of characters.
  const wide = "\u4e2d".repeat(7_000);
  const [feishu] = feishuWebhooks;
  assert.equal(feishu.fits?.("Ready"), true);
  assert.equal(feishu.fits?.("x\n".repeat(1_000)), false, "each line adds a JSON paragraph to the byte count");
  const overSlackLimit = "&".repeat(8_192) + " https://workspace.example/files/private";
  assert.equal(slackWebhook.fits?.(overSlackLimit), false);
  const rendered = JSON.parse(slackWebhook.post(webhookAddresses.slack, overSlackLimit, {}, now).body).text as string;
  assert.ok(rendered.length <= 40_000 && rendered.endsWith("&amp;…"));
  const almostFull = "<users/all>" + "x".repeat(4_096 - "<users/all>".length);
  assert.equal(googleChatWebhook.fits?.(almostFull), false, "escaping a mention must leave room for the full reviewed text");
  const body = feishu.post(webhookAddresses.feishu, wide, { signingSecret: "test-signing" }, now).body;
  assert.ok(Buffer.byteLength(body, "utf8") <= 20 * 1024, `${Buffer.byteLength(body, "utf8")} bytes`);
  assert.ok(JSON.parse(body).content.post.zh_cn.content[0][0].text.endsWith("…"));
  const teams = teamsWebhook.post(webhookAddresses.teams, "\u{1F600}".repeat(9_000), {}, now).body;
  assert.ok(Buffer.byteLength(teams, "utf8") <= 28 * 1024, `${Buffer.byteLength(teams, "utf8")} bytes`);
  const card = JSON.parse(teams).attachments[0].content.body[0].text as string;
  assert.ok(card.endsWith("…") && !card.includes("\ufffd"), "cut at a whole character");
  // What fits is kept as it is; a cut is the most whole characters that fit with the ellipsis.
  assert.equal(within("short", 10, 100), "short");
  const cut = within("\u4e2d".repeat(10), 100, 10);
  assert.equal(cut, "\u4e2d\u4e2d…");
  assert.ok(encodedBytes(cut) <= 10);
});

test("the rate is counted on the platform's own unit: a Google Chat space's webhooks share one", () => {
  const space = googleChatWebhook.unit!(webhookAddresses["googlechat"]);
  assert.equal(space, googleChatWebhook.unit!("https://chat.googleapis.com/v1/spaces/AAAATESTSPACE/messages?key=other&token=other"));
  assert.notEqual(space, googleChatWebhook.unit!("https://chat.googleapis.com/v1/spaces/OTHERSPACE/messages?key=k&token=t"));
  assert.equal(slackWebhook.unit, undefined, "a Slack webhook is its own unit");
});

test("each platform's answer is read as a target's reason", () => {
  const answer = (status: number, body = "") => ({ status, body });
  assert.deepEqual(slackWebhook.posted(answer(200, "ok")), { sent: true });
  const why = (sent: ReturnType<typeof slackWebhook.posted>) => sent.sent ? "sent" : sent.why;
  assert.equal(why(slackWebhook.posted(answer(404, "no_service"))), "removed");
  assert.equal(why(slackWebhook.posted(answer(410, "channel_is_archived"))), "removed");
  assert.equal(why(slackWebhook.posted(answer(403, "action_prohibited"))), "may_not_post");
  assert.equal(why(slackWebhook.posted(answer(403, "invalid_token"))), "credentials_refused");
  assert.equal(why(slackWebhook.posted(answer(429, "rate_limited"))), "rate_limited");
  assert.equal(why(teamsWebhook.posted(answer(202))), "sent");
  assert.equal(why(teamsWebhook.posted(answer(404))), "removed");
  assert.equal(why(teamsWebhook.posted(answer(403))), "credentials_refused");
  assert.equal(why(googleChatWebhook.posted(answer(200, "{\"name\":\"spaces/A/messages/B\"}"))), "sent");
  assert.equal(why(googleChatWebhook.posted(answer(403))), "may_not_post");
  assert.equal(why(googleChatWebhook.posted(answer(404))), "removed");
  assert.equal(why(discordWebhook.posted(answer(200, "{}"))), "sent");
  assert.equal(why(discordWebhook.posted(answer(404, "{\"code\":10015}"))), "removed");
  assert.equal(why(discordWebhook.posted(answer(429))), "rate_limited");
  const [feishu] = feishuWebhooks;
  assert.equal(why(feishu.posted(answer(200, "{\"code\":0,\"msg\":\"success\",\"data\":{}}"))), "sent");
  assert.equal(why(feishu.posted(answer(200, "{\"StatusCode\":0}"))), "sent");
  assert.equal(why(feishu.posted(answer(200, "{\"code\":19021,\"msg\":\"sign match fail\"}"))), "credentials_refused");
  assert.equal(why(feishu.posted(answer(200, "{\"code\":19024}"))), "may_not_post");
  assert.equal(why(feishu.posted(answer(200, "{\"code\":11232}"))), "rate_limited");
  assert.equal(why(feishu.posted(answer(200, "{\"code\":19001}"))), "removed");
  for (const webhook of chatWebhooks) {
    for (const status of [500, 502, 400]) {
      const result = webhook.posted(answer(status, "<html>platform words</html>"));
      assert.equal(result.sent, false);
      assert.ok(!result.sent && targetFailures.includes(result.why) && !result.reason.includes("platform words"));
    }
    assert.ok(webhook.limits.text > 0 && webhook.limits.windows.length > 0);
  }
});
