import type { PlatformFailure, PlatformRequest, PlatformResponse } from "@open-workspace/core/chat-platform";
import type { ChatConversations, ConversationLink, PlatformConversation, PlatformConversations } from "@open-workspace/core/chat-platform-targets";
import { slackSupport } from "./index.ts";
import { responseData } from "./requests.ts";

/*
 * A Slack channel as a target (BRG-002, BRG-003). Slack's "Copy link" on a channel gives
 * `https://<workspace>.slack.com/archives/<channel>`, and the browser's address `https://app.slack.com/client/<team>/<channel>`;
 * either names the channel, and the second also the team, which must be the installation's. A public channel's id
 * starts with C, a private one's with G or C; a direct message's (D) is not a target here, since the connector does
 * not send direct messages yet. The app reads a channel's name with `conversations.info` and lists the channels it may
 * see with `conversations.list`, which need the `channels:read` and `groups:read` scopes its manifest asks for.
 */

const channel = /^[CG][A-Z0-9]{2,}$/;
const team = /^[TE][A-Z0-9]{2,}$/;

export function slackLink(address: string): ConversationLink | undefined {
  const url = URL.parse(address.trim());
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port) return undefined;
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split("/").filter(Boolean);
  if (host === "app.slack.com" && parts[0] === "client" && team.test(parts[1] ?? "") && channel.test(parts[2] ?? "")) {
    return { workspace: parts[1], conversation: parts[2] };
  }
  const name = /^([a-z0-9][a-z0-9-]*)(\.enterprise)?\.slack\.com$/.exec(host)?.[1];
  if (name && name !== "app" && parts[0] === "archives" && channel.test(parts[1] ?? "") && parts.length <= 3) {
    return { workspaceName: name, conversation: parts[1] };
  }
  return undefined;
}

const get = (method: string, query: Record<string, string>): PlatformRequest => ({
  kind: "request", method: "GET", url: `https://slack.com/api/${method}?${new URLSearchParams(query)}`, authorization: "bearer", headers: {}, body: "",
});

function conversationOf(value: unknown): PlatformConversation | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { id, name, is_im: direct } = value as Record<string, unknown>;
  return typeof id === "string" && channel.test(id) && typeof name === "string" && name.trim() && direct !== true ? { id, name: "#" + name } : undefined;
}

export const slackConversations: ChatConversations = {
  name: "Slack",
  // What the connector builds and was verified against Slack's stand-in: posts, thread replies, edits and mentions.
  can: { post: true, threadReply: slackSupport.threads, edit: slackSupport.editAnswer, mentions: true, ordinaryMessages: false, directMessages: slackSupport.directMessages, files: slackSupport.files },
  link: slackLink,
  describe: conversation => get("conversations.info", { channel: conversation }),
  described(response: PlatformResponse) {
    const result = responseData(response);
    if ("failed" in result) return result;
    const found = conversationOf(result.data.channel);
    return found ? { name: found.name } : { failed: "unknown" };
  },
  list: cursor => get("conversations.list", { types: "public_channel,private_channel", exclude_archived: "true", limit: "200", ...(cursor ? { cursor } : {}) }),
  listed(response: PlatformResponse): PlatformConversations | PlatformFailure {
    const result = responseData(response);
    if ("failed" in result) return result;
    const { channels, response_metadata: meta } = result.data as { channels?: unknown; response_metadata?: { next_cursor?: unknown } };
    if (!Array.isArray(channels)) return { failed: "unknown" };
    const next = typeof meta?.next_cursor === "string" && meta.next_cursor ? meta.next_cursor : undefined;
    return { conversations: channels.map(conversationOf).filter(item => item !== undefined), ...(next ? { next } : {}) };
  },
};
