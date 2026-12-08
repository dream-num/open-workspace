import type { PlatformFailure, PlatformRequest, PlatformResponse } from "@open-workspace/core/chat-platform";
import type { ChatConversations, ConversationLink, DescribedConversation, PlatformConversation, PlatformConversations } from "@open-workspace/core/chat-platform-targets";
import { feishuHosts, type FeishuPlatform } from "./hosts.ts";
import { feishuSupport } from "./index.ts";
import { answered, sendRefusals } from "./requests.ts";
import { feishuPrivateRevision } from "./receive.ts";

/*
 * A Feishu or Lark group as a target (BRG-002, BRG-003). A group's link that opens it, an AppLink of the form
 * `https://applink.feishu.cn/client/chat/open?openChatId=oc_…` (`applink.larksuite.com` for Lark), names the group by
 * its chat id. The share link that invites people to join (`…/client/chat/chatter/add_by_link?link_token=…`) carries
 * only a token that no open API turns into a chat id, so it is not read: the group is found by its name instead, from
 * the groups the bot is in (`GET /open-apis/im/v1/chats`), and its name is read with `GET /open-apis/im/v1/chats/:id`.
 * Both need the `im:chat:readonly` scope the manifest asks for; an app without it is answered 99991672, said as "the
 * app lacks a permission". A group is read before it becomes a target. A group with people of other tenants
 * (`external`) is not refused: section 7 of the requirements refuses Slack Connect alone.
 */

const chat = /^oc_[A-Za-z0-9]+$/;
// A text node displays typed <at ...> markup literally. It cannot become an outside notification.
const literalPost = (text: string) => ({ msg_type: "post", content: JSON.stringify({ zh_cn: { content: [[{ tag: "text", text }]] } }) });
const links: Record<FeishuPlatform, string> = { feishu: "applink.feishu.cn", lark: "applink.larksuite.com" };

export function feishuLink(platform: FeishuPlatform) {
  return (address: string): ConversationLink | undefined => {
    const url = URL.parse(address.trim());
    if (!url || url.protocol !== "https:" || url.username || url.password || url.port || url.hostname.toLowerCase() !== links[platform]) return undefined;
    const id = url.searchParams.get("openChatId") ?? url.searchParams.get("open_chat_id") ?? "";
    return url.pathname === "/client/chat/open" && chat.test(id) ? { conversation: id } : undefined;
  };
}

function conversationOf(value: unknown): PlatformConversation | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { chat_id: id, name } = value as Record<string, unknown>;
  return typeof id === "string" && chat.test(id) && typeof name === "string" && name.trim() ? { id, name } : undefined;
}

export function feishuConversations(platform: FeishuPlatform): ChatConversations {
  const host = feishuHosts[platform];
  const get = (path: string, query: Record<string, string> = {}): PlatformRequest => {
    const search = new URLSearchParams(query).toString();
    return { kind: "request", method: "GET", url: host + path + (search ? "?" + search : ""), authorization: "bearer", headers: {}, body: "" };
  };
  return {
    name: platform === "feishu" ? "Feishu" : "Lark",
    privateRosterNames: true,
    pairedText: {
      acceptsMessage: id => /^om_[A-Za-z0-9]+$/.test(id),
      deduplicationMs: 3_600_000,
      current: {
        get: message => get("/open-apis/im/v1/messages/" + encodeURIComponent(message), { user_id_type: "open_id" }),
        read(response, original) {
          const result = answered(response, sendRefusals);
          return "failed" in result ? result : feishuPrivateRevision(result.data.data, original);
        },
      },
      post(conversation, text, uuid, thread) {
        const url = host + "/open-apis/im/v1/messages" + (thread ? "/" + encodeURIComponent(thread) + "/reply" : "?receive_id_type=chat_id");
        return { kind: "request", method: "POST", url, authorization: "bearer", headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...literalPost(text), uuid, ...(thread ? { reply_in_thread: true } : { receive_id: conversation }) }) };
      },
      revise(_conversation, message, text) {
        return { kind: "request", method: text === undefined ? "DELETE" : "PUT", url: host + "/open-apis/im/v1/messages/" + encodeURIComponent(message),
          authorization: "bearer", headers: { "content-type": "application/json" }, body: text === undefined ? "" : JSON.stringify(literalPost(text)) };
      },
      revised(response, _conversation, _message, removed) {
        const result = answered(response, sendRefusals);
        if ("failed" in result && (response.status === 400 || response.status === 200)) {
          try {
            const body = JSON.parse(response.body) as { code?: unknown; msg?: unknown };
            const code = body.code;
            if (code === 230011 || code === 230110) return { sent: removed };
            if (removed && typeof code === "number" && code !== 0 && result.failed === "unknown") {
              const msg = typeof body.msg === "string" && body.msg.trim() ? body.msg.trim() : `${platform === "lark" ? "Lark" : "Feishu"} error ${code}`;
              return { sent: false, reason: msg };
            }
          } catch { /* Use the connector's original failure. */ }
        }
        return "failed" in result ? result : { sent: true };
      },
    },
    can: { post: true, threadReply: feishuSupport.threads, edit: feishuSupport.editAnswer, mentions: true, ordinaryMessages: false, directMessages: false, files: feishuSupport.files },
    members: {
      list: (conversation, cursor) => get(`/open-apis/im/v1/chats/${encodeURIComponent(conversation)}/members`, {
        member_id_type: "open_id", page_size: "100", ...(cursor && { page_token: cursor }),
      }),
      read(response) {
        const result = answered(response, sendRefusals);
        if ("failed" in result) return result;
        const data = result.data.data as { items?: unknown; has_more?: unknown; page_token?: unknown } | undefined;
        if (!Array.isArray(data?.items) || typeof data.has_more !== "boolean") return { failed: "unknown" };
        const members: string[] = [], people: { id: string; name: string }[] = [];
        for (const item of data.items) {
          if (!item || typeof item.member_id !== "string" || !/^ou_[A-Za-z0-9]+$/.test(item.member_id) ||
              item.member_id_type !== "open_id") return { failed: "unknown" };
          const name = typeof item.name === "string" ? item.name.trim() : "";
          members.push(name ? `${name} (${item.member_id})` : item.member_id);
          if (name) people.push({ id: item.member_id, name });
        }
        if (!data.has_more) return { members, people };
        return typeof data.page_token === "string" && data.page_token ? { members, people, next: data.page_token } : { failed: "unknown" };
      },
    },
    link: feishuLink(platform),
    accepts: conversation => chat.test(conversation),
    describe: conversation => get(`/open-apis/im/v1/chats/${encodeURIComponent(conversation)}`),
    described(response: PlatformResponse, requested?: string): DescribedConversation | PlatformFailure {
      const result = answered(response, sendRefusals);
      if ("failed" in result) return result;
      const data = result.data.data as Record<string, unknown> | undefined;
      const name = data?.name;
      // No workspace is said: the installation is the app (its App ID), and the bearer it reads with is its tenant's.
      if (typeof name !== "string" || !name.trim()) return { failed: "unknown" };
      const privateGroup = requested && chat.test(requested) && data?.external === false && data.chat_type === "private" &&
        (data.chat_mode === "group" || data.chat_mode === "topic") && typeof data.tenant_key === "string" && data.tenant_key;
      return { name, ...(data?.external === false && { internalRoster: true }), ...(privateGroup && { privateChannel: requested, privateTenant: String(data!.tenant_key) }) };
    },
    list: cursor => get("/open-apis/im/v1/chats", { page_size: "100", ...(cursor ? { page_token: cursor } : {}) }),
    listed(response: PlatformResponse): PlatformConversations | PlatformFailure {
      const result = answered(response, sendRefusals);
      if ("failed" in result) return result;
      const data = result.data.data as { items?: unknown; page_token?: unknown; has_more?: unknown } | undefined;
      if (!Array.isArray(data?.items)) return { failed: "unknown" };
      const next = data.has_more === true && typeof data.page_token === "string" && data.page_token ? data.page_token : undefined;
      return { conversations: data.items.map(conversationOf).filter(item => item !== undefined), ...(next ? { next } : {}) };
    },
  };
}
