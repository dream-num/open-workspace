import { slackTextLength, slackTextLimit } from "@open-workspace/core/chat-platform-targets";
import type { PlatformFailure, PlatformRequest, PlatformResponse } from "@open-workspace/core/chat-platform";
import type { ChatConversations, ConversationLink, DescribedConversation, PlatformConversation, PlatformConversations } from "@open-workspace/core/chat-platform-targets";
import { slackSupport } from "./index.ts";
import { slackFiles } from "./files.ts";
import { slackPairedPost, slackPairedRevision, responseData } from "./requests.ts";

/*
 * A Slack channel as a target (BRG-002, BRG-003). Slack's "Copy link" on a channel gives
 * `https://<workspace>.slack.com/archives/<channel>`, and the browser's address `https://app.slack.com/client/<team>/<channel>`;
 * either names the channel, and the second also the team, which must be the installation's. A public channel's id
 * starts with C, a private one's with G or C. Direct conversations (D) are reserved for replies to the bot's
 * own incoming messages. Neither those nor a person's id (U, W) can be added as a channel target.
 *
 * Nothing a link says is believed: the channel is always read with `conversations.info` before it becomes a target,
 * and Slack's answer says the team it belongs to (`context_team_id`), which must be the installation's, and whether it
 * is shared with another company (`is_ext_shared`, Slack Connect), which section 7 of the requirements refuses. The
 * address name in `<workspace>.slack.com` is not shown either: it is the workspace's to change, and a link can be made
 * with any. In an Enterprise Grid organization the browser's address names the organization (`E…`) where a team would
 * be; that id is no workspace of the installation's, so the check rests on Slack's answer alone. The channels the app
 * may see are listed with `conversations.list`, Slack Connect ones left out. Both need the `channels:read` and
 * `groups:read` scopes the manifest asks for; an installation made before they were asked answers `missing_scope`,
 * said as "the app lacks a permission".
 */

const channel = /^[CG][A-Z0-9]{2,}$/;
const team = /^T[A-Z0-9]{2,}$/;
const enterprise = /^E[A-Z0-9]{2,}$/;

export function slackLink(address: string): ConversationLink | undefined {
  const url = URL.parse(address.trim());
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port) return undefined;
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split("/").filter(Boolean);
  if (host === "app.slack.com" && parts[0] === "client" && (team.test(parts[1] ?? "") || enterprise.test(parts[1] ?? "")) && channel.test(parts[2] ?? "")) {
    return { ...(team.test(parts[1]) ? { workspace: parts[1] } : {}), conversation: parts[2] };
  }
  const name = /^([a-z0-9][a-z0-9-]*)(\.enterprise)?\.slack\.com$/.exec(host)?.[1];
  if (name && name !== "app" && parts[0] === "archives" && channel.test(parts[1] ?? "") && parts.length <= 3) {
    return { conversation: parts[1] };
  }
  return undefined;
}

const get = (method: string, query: Record<string, string>): PlatformRequest => ({
  kind: "request", method: "GET", url: `https://slack.com/api/${method}?${new URLSearchParams(query)}`, authorization: "bearer", headers: {}, body: "",
});

function conversationOf(value: unknown): (PlatformConversation & { shared?: boolean; team?: string }) | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { id, name, is_im: direct, is_ext_shared: shared, context_team_id: team } = value as Record<string, unknown>;
  if (typeof id !== "string" || !channel.test(id) || typeof name !== "string" || !name.trim() || direct === true) return undefined;
  return { id, name: "#" + name, ...(typeof shared === "boolean" && { shared }), ...(typeof team === "string" && team ? { team } : {}) };
}

function lookupData(response: PlatformResponse) {
  // Directory lookups can be repeated after an outage. A post without an acknowledgement may already have arrived.
  if (response.status >= 500 && response.status <= 599) return { failed: "unavailable" } as const;
  return responseData(response);
}

export const slackConversations: ChatConversations = {
  name: "Slack",
  files: slackFiles,
  pairedText: {
    acceptsMessage: id => /^\d{1,12}\.\d{6}$/.test(id),
    post: slackPairedPost,
    revise: slackPairedRevision,
    revised(response, conversation, message, removed) {
      const result = lookupData(response);
      if ("failed" in result) {
        if (result.failed === "unknown" && response.status === 200) {
          try {
            const error = JSON.parse(response.body);
            if (error?.ok === false && error.error === "message_not_found") return { sent: removed };
          } catch { /* Keep malformed acknowledgements as unknown. */ }
        }
        return result;
      }
      return result.data.channel === conversation && result.data.ts === message ? { sent: true } : { failed: "unknown" };
    },
    history: (channel, thread, cursor) => get(thread ? "conversations.replies" : "conversations.history", {
      channel, limit: "100", ...(thread && { ts: thread }), ...(cursor && { cursor }),
    }),
    receipt(response, bot, marker, thread) {
      const result = lookupData(response);
      if ("failed" in result) return result;
      const messages = result.data.messages;
      if (!Array.isArray(messages)) return { failed: "unknown" };
      for (const post of messages) {
        if (post?.type !== "message" || post.user !== bot || typeof post.ts !== "string" || !/^\d{1,12}\.\d{6}$/.test(post.ts)) continue;
        if (thread ? post.thread_ts !== thread || post.ts === thread : post.thread_ts && post.thread_ts !== post.ts) continue;
        if (Array.isArray(post.blocks) && post.blocks.some((block: { type?: string; block_id?: string } | null) =>
          block?.type === "rich_text" && block.block_id === marker)) return { message: post.ts };
      }
      const next = (result.data.response_metadata as { next_cursor?: unknown } | undefined)?.next_cursor;
      return typeof next === "string" && next ? { next } : {};
    },
  },
  privateSpeaker: {
    personReferences(text) {
      // An optional legacy label belongs to the message author. Only the checked profile supplies a display name.
      const references: { user: string; start: number; end: number }[] = [];
      const tokens = /```[\s\S]*?(?:```|$)|`[^`\r\n]*`|<@([UW][A-Z0-9]+)(?:\|[^<>\r\n]*)?>/g;
      for (const match of text.matchAll(tokens)) {
        if (match[1]) references.push({ user: match[1], start: match.index, end: match.index + match[0].length });
      }
      return references;
    },
    get: user => get("users.info", { user }),
    read(response, user, team) {
      const result = lookupData(response);
      if ("failed" in result) return result;
      const item = result.data.user as { id?: string; team_id?: string; deleted?: boolean; is_bot?: boolean; is_app_user?: boolean; profile?: { display_name?: string; real_name?: string } } | undefined;
      if (item?.id !== user || item.team_id !== team || item.deleted !== false || item.is_bot !== false || item.is_app_user === true) return { failed: "not_in_conversation" };
      const name = [item.profile?.display_name, item.profile?.real_name].find(value => typeof value === "string" && value.trim())?.trim();
      return name && name.length <= 200 && !/[\u0000-\u001f\u007f]/.test(name) ? { name } : { failed: "not_in_conversation" };
    },
  },
  members: {
    list: (conversation, cursor) => get("conversations.members", { channel: conversation, limit: "200", ...(cursor && { cursor }) }),
    read(response) {
      const result = lookupData(response);
      if ("failed" in result) return result;
      const { members, response_metadata: meta } = result.data as { members?: unknown; response_metadata?: { next_cursor?: unknown } };
      if (!Array.isArray(members) || !members.every(id => typeof id === "string" && /^[UW][A-Z0-9]+$/.test(id))) return { failed: "unknown" };
      if (meta?.next_cursor !== undefined && typeof meta.next_cursor !== "string") return { failed: "unknown" };
      // The channel grants return user IDs. Profile names would require a separate people-directory permission.
      return { members, ...(meta?.next_cursor && { next: meta.next_cursor }) };
    },
  },
  fits: text => slackTextLength(text) <= slackTextLimit,
  // What the connector builds and was verified against Slack's stand-in: posts, thread replies, edits and mentions.
  can: { post: true, threadReply: slackSupport.threads, edit: slackSupport.editAnswer, mentions: true, ordinaryMessages: false, directMessages: false, files: true },
  link: slackLink,
  accepts: conversation => channel.test(conversation),
  describe: conversation => get("conversations.info", { channel: conversation }),
  described(response: PlatformResponse): DescribedConversation | PlatformFailure {
    const result = lookupData(response);
    if ("failed" in result) return result;
    const found = conversationOf(result.data.channel);
    const channel = result.data.channel as Record<string, unknown> | undefined;
    const privateChannel = found && channel?.is_private === true && channel.is_im === false && channel.is_mpim === false &&
      channel.is_member === true && channel.is_archived === false && channel.is_ext_shared === false && channel.is_shared === false &&
      channel.is_pending_ext_shared !== true && found.team ? found.id : undefined;
    return found ? { name: found.name, ...(privateChannel && { privateChannel }), ...(found.team ? { workspace: found.team } : {}), sharedOutside: found.shared === true, ...(found.shared === false && { internalRoster: true }) } : { failed: "unknown" };
  },
  list: cursor => get("conversations.list", { types: "public_channel,private_channel", exclude_archived: "true", limit: "200", ...(cursor ? { cursor } : {}) }),
  listed(response: PlatformResponse): PlatformConversations | PlatformFailure {
    const result = lookupData(response);
    if ("failed" in result) return result;
    const { channels, response_metadata: meta } = result.data as { channels?: unknown; response_metadata?: { next_cursor?: unknown } };
    if (!Array.isArray(channels)) return { failed: "unknown" };
    const next = typeof meta?.next_cursor === "string" && meta.next_cursor ? meta.next_cursor : undefined;
    const conversations = channels.map(conversationOf).filter(item => item !== undefined && !item.shared).map(item => ({ id: item!.id, name: item!.name }));
    return { conversations, ...(next ? { next } : {}) };
  },
};
