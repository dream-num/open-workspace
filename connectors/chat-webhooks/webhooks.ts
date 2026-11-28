import { createHmac } from "node:crypto";
import type { PlatformResponse } from "@open-workspace/core/chat-platform";
import { slackText, slackTextLength, slackTextLimit, type ChatWebhook, type TargetFailure, type TargetSent } from "@open-workspace/core/chat-platform-targets";
import { byStatus, checkAddress, failed, json, parsed, within, type AddressRule } from "./address.ts";

/*
 * Each platform's incoming webhook, from its documentation as of 2026-11-28 (requirements-chat-bridges.md, section 7).
 * A webhook posts to the one conversation it was made for and nothing else, so a target reached through one can only
 * post (BRG-003). What each platform answers is read here and said as a target's reason (BRG-004); its own words
 * never leave.
 */

function webhook(platform: string, name: string, rule: AddressRule, parts: Omit<ChatWebhook, "platform" | "name" | "check">): ChatWebhook {
  return { platform, name, fits: text => within(text, parts.limits.text, parts.limits.bytes) === text, check: address => checkAddress(address, rule, name), ...parts };
}

/**
 * Slack's incoming webhook (docs.slack.dev, "Sending messages using incoming webhooks"): a POST of `text` to
 * `https://hooks.slack.com/services/T…/B…/…`, answered `ok`, or an error word with 400, 403, 404 or 410. Slack takes
 * one message a second per webhook with short bursts (docs.slack.dev, rate limits) and cuts a text at 40,000
 * characters. `&`, `<` and `>` are escaped, so that a text cannot mention everyone or format itself as a link.
 */
const slackRefusals: Record<string, TargetFailure> = {
  action_prohibited: "may_not_post", posting_to_general_channel_denied: "may_not_post",
  channel_not_found: "removed", channel_is_archived: "removed", no_service: "removed", no_service_id: "removed", no_active_hooks: "removed",
  no_team: "removed", team_disabled: "removed", user_not_found: "removed", invalid_token: "credentials_refused",
};
export const slackWebhook = webhook("slack", "Slack", { hosts: ["hooks.slack.com"], path: /^\/services\/[TE][A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]+$/ }, {
  secrets: [],
  fits: text => slackTextLength(text) <= slackTextLimit,
  limits: { text: slackTextLimit, windows: [{ posts: 1, seconds: 1 }] },
  post: (address, text) => ({ url: address, headers: json, body: JSON.stringify({
    text: slackText(within(text, slackTextLimit, slackTextLimit, slackTextLength)), unfurl_links: false, unfurl_media: false,
  }) }),
  posted(response) {
    if (response.status === 200 && response.body.trim() === "ok") return { sent: true };
    const word = response.body.trim();
    if (response.status !== 429 && Object.hasOwn(slackRefusals, word)) return failed(slackRefusals[word]);
    return response.status === 200 ? failed("unknown") : byStatus(response);
  },
});

/**
 * A Microsoft Teams "Workflows" webhook (learn.microsoft.com, "Create incoming webhooks with Workflows for Microsoft
 * Teams"): Office 365 connectors were retired in May 2026, and a workflow made from the "Post to a channel when a
 * webhook request is received" template takes a message whose attachment is an Adaptive Card. Its address is a Power
 * Automate trigger, on a Logic Apps host of a region (`prod-NN.<region>.logic.azure.com`) or on an environment's
 * Power Platform host (`<environment>.environment.api.powerplatform.com`), and is signed by its `sig` parameter. Only
 * Microsoft's commercial cloud is accepted: the government clouds' hosts (GCC High and DoD, `logic.azure.us`, and
 * their Power Platform hosts) and 21Vianet's are refused until someone verifies them. Teams takes four requests a
 * second and 28 KB a message; the card's text is kept within 27 KB, leaving room for the card around it. A text is
 * not read for mentions: an Adaptive Card mentions someone only through `msteams.entities`, which is never sent. The
 * post shows as "Workflows", without the sender's name.
 */
export const teamsWebhook = webhook("teams", "Microsoft Teams", {
  hosts: [/^prod-\d+\.[a-z0-9]+\.logic\.azure\.com$/, /^[a-z0-9]+\.[a-z0-9]+\.environment\.api\.powerplatform\.com$/],
  path: /^(\/workflows\/[a-f0-9]+|\/powerautomate\/automations\/direct\/workflows\/[a-f0-9]+)\/triggers\/manual\/paths\/invoke$/,
  query: { required: ["api-version", "sig"], others: "allowed" },
}, {
  secrets: [],
  limits: { text: 28_000, bytes: 27_000, windows: [{ posts: 4, seconds: 1 }] },
  post: (address, text) => ({ url: address, headers: json, body: JSON.stringify({
    type: "message",
    attachments: [{
      contentType: "application/vnd.microsoft.card.adaptive", contentUrl: null,
      content: { $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.2",
        body: [{ type: "TextBlock", text: within(text, 28_000, 27_000), wrap: true }] },
    }],
  }) }),
  // The trigger answers 202 Accepted; a removed or turned off flow 404; a wrong signature 401 or 403.
  posted: (response) => response.status === 403 ? failed("credentials_refused") : byStatus(response),
});

/**
 * A Google Chat space's incoming webhook (developers.google.com, "Build a Google Chat app as a webhook"): a POST of
 * `text` to `https://chat.googleapis.com/v1/spaces/<space>/messages?key=…&token=…`, answered by the message, or by a
 * `google.rpc.Status` with its HTTP code. Every webhook of a space shares one message a second, so the rate is
 * counted on the space.
 *
 * In Chat's own markup, which a webhook's text is read in (developers.google.com, "Format messages": `markupSyntax`,
 * MARKUP_SYNTAX_CHAT by default for webhooks, sent here so that it stays so), `<users/all>` mentions everyone in the
 * space and `<users/…>` one person. A zero-width space after each `<` that opens such a name keeps the text as people
 * wrote it and mentions nobody; Markdown's `<chat-user …>` is not read in this markup.
 */
const googleChatSpace = /^\/v1\/spaces\/([A-Za-z0-9_-]+)\/messages$/;
export const googleChatText = (text: string) => text.replace(/<(?=\s*users\/)/gi, "<\u200b");
export const googleChatWebhook = webhook("googlechat", "Google Chat", {
  hosts: ["chat.googleapis.com"], path: googleChatSpace, query: { required: ["key", "token"], others: "refused" },
}, {
  secrets: [],
  limits: { text: 4_096, windows: [{ posts: 1, seconds: 1 }] },
  fits: text => {
    const rendered = googleChatText(text);
    return within(rendered, 4_096) === rendered;
  },
  unit: address => "space:" + (googleChatSpace.exec(new URL(address).pathname)?.[1] ?? address),
  post: (address, text) => ({ url: address, headers: json, body: JSON.stringify({ text: within(googleChatText(text), 4_096), markupSyntax: "MARKUP_SYNTAX_CHAT" }) }),
  posted: byStatus,
});

/**
 * A Discord channel webhook (docs.discord.com, "Webhook resource", Execute Webhook): a POST of `content`, up to 2,000
 * characters, to `https://discord.com/api/webhooks/<id>/<token>`. With `wait=true` Discord confirms the message, so a
 * refusal is not lost. `allowed_mentions` with no kinds keeps a text from mentioning anyone. A removed webhook answers
 * 404 (Unknown Webhook) and a wrong token 401; Discord limits a webhook to five posts in two seconds and a channel's
 * webhooks to thirty a minute.
 */
export const discordWebhook = webhook("discord", "Discord", {
  hosts: ["discord.com", "discordapp.com", "ptb.discord.com", "canary.discord.com"], path: /^\/api(\/v\d+)?\/webhooks\/\d{15,22}\/[A-Za-z0-9_-]+$/,
}, {
  secrets: [],
  limits: { text: 2_000, windows: [{ posts: 5, seconds: 2 }, { posts: 30, seconds: 60 }] },
  post: (address, text) => ({ url: address + "?wait=true", headers: json, body: JSON.stringify({ content: within(text, 2_000), allowed_mentions: { parse: [] } }) }),
  posted: byStatus,
});

/**
 * A Feishu or Lark group's custom bot (open.feishu.cn, "Custom bot usage guide"): a POST of a message to
 * `/open-apis/bot/v2/hook/<token>` on the service's own host. Where the bot checks signatures, the body carries the
 * time in seconds and `sign`: HMAC-SHA256 keyed with "<time>\n<secret>" over nothing, in Base64; Feishu refuses a time
 * more than an hour away. It answers 200 with a code: 0 when sent. A custom bot takes 100 messages a minute and 5 a
 * second, and a body of 20 KB; the text is kept within 19 KB, leaving room for the rest of the body.
 *
 * A text message reads `<at user_id="all">` in its text as a mention of everyone, so the text goes as a rich text
 * ("post") of `text` elements, one a line, which mention nobody: a mention there is an element of its own, never sent.
 */
const feishuRefusals: Record<number, TargetFailure> = {
  19001: "removed", 19002: "removed", 19021: "credentials_refused", 19022: "may_not_post", 19024: "may_not_post", 11232: "rate_limited", 9499: "unknown",
};
export function feishuSign(secret: string, seconds: number): string {
  return createHmac("sha256", `${seconds}\n${secret}`).digest("base64");
}
function feishuPosted(response: PlatformResponse): TargetSent {
  if (response.status === 429) return failed("rate_limited");
  const answer = parsed(response.body);
  // The older answer carries `StatusCode`, the current one `code`.
  const code = typeof answer?.code === "number" ? answer.code : typeof answer?.StatusCode === "number" ? answer.StatusCode : undefined;
  if (code === undefined) return response.status === 200 ? failed("unknown") : byStatus(response);
  if (code === 0) return response.status === 200 ? { sent: true } : failed("unknown");
  return failed(Object.hasOwn(feishuRefusals, code) ? feishuRefusals[code] : "unknown");
}
/** A text as a rich text's paragraphs: one `text` element a line. */
export const feishuLines = (text: string) => text.split("\n").map(line => [{ tag: "text", text: line }]);
/** The bytes those paragraphs take in the body. */
const feishuBytes = (text: string) => Buffer.byteLength(JSON.stringify(feishuLines(text)), "utf8");
function feishuWebhook(platform: "feishu" | "lark", name: string, host: string): ChatWebhook {
  return webhook(platform, name, { hosts: [host], path: /^\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]+$/ }, {
    secrets: [{ id: "signingSecret", required: false }],
    fits: text => within(text, 20_000, 19_000, feishuBytes) === text,
    limits: { text: 20_000, bytes: 19_000, windows: [{ posts: 5, seconds: 1 }, { posts: 100, seconds: 60 }] },
    post(address, text, secrets, now) {
      const message = { msg_type: "post", content: { post: { [platform === "feishu" ? "zh_cn" : "en_us"]: { title: "", content: feishuLines(within(text, 20_000, 19_000, feishuBytes)) } } } };
      const secret = secrets.signingSecret;
      if (!secret) return { url: address, headers: json, body: JSON.stringify(message) };
      const seconds = Math.floor(now / 1000);
      return { url: address, headers: json, body: JSON.stringify({ timestamp: String(seconds), sign: feishuSign(secret, seconds), ...message }) };
    },
    posted: feishuPosted,
  });
}
export const feishuWebhooks = [feishuWebhook("feishu", "Feishu", "open.feishu.cn"), feishuWebhook("lark", "Lark", "open.larksuite.com")];

/** Every platform's webhook this connector offers, in the order an administrator chooses from. */
export const chatWebhooks: readonly ChatWebhook[] = [slackWebhook, teamsWebhook, googleChatWebhook, discordWebhook, ...feishuWebhooks];
