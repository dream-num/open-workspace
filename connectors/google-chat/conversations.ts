import type { PlatformRequest, PlatformResponse } from "@open-workspace/core/chat-platform";
import type { ChatConversations } from "@open-workspace/core/chat-platform-targets";
import { chatApi } from "./hosts.ts";
import { customerId, record, spaceName, userName, within } from "./json.ts";
import { chatSyntax, plain } from "./requests.ts";
import { get, googleSpaceEvents, responseData } from "./space-events.ts";

const unsupported = { kind: "unsupported", feature: "threads" } as const;
const write = (method: string, path: string, body?: object): PlatformRequest => ({ kind: "request", method, url: chatApi + "/v1/" + path,
  authorization: "bearer", headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : "" });
function knownMember(response: PlatformResponse) {
  const result = responseData(response);
  if ("failed" in result) return result;
  return { visible: result.data.state === "JOINED" && record(result.data.member) && result.data.member.type === "HUMAN" };
}

export const googleChatSpaces: ChatConversations = {
  name: "Google Chat", can: { post: true, threadReply: true, edit: true, mentions: false, ordinaryMessages: false, directMessages: false, files: false },
  accepts: space => spaceName.test(space),
  link(value) {
    const url = URL.parse(value.trim());
    if (!url || url.protocol !== "https:" || url.port || url.username || url.password) return;
    const id = url.hostname === "chat.google.com" ? /^\/(?:room|space)\/([A-Za-z0-9_-]+)\/?$/.exec(url.pathname)?.[1]
      : url.hostname === "mail.google.com" ? /^#chat\/space\/([A-Za-z0-9_-]+)\/?$/.exec(url.hash)?.[1] : undefined;
    return id ? { conversation: "spaces/" + id } : undefined;
  },
  describe: space => spaceName.test(space) ? get(space, { fields: "name,displayName,spaceType,customer,externalUserAllowed,accessSettings/accessState" }) : unsupported,
  described(response, requested) {
    const result = responseData(response); if ("failed" in result) return result;
    const s = result.data;
    if (!spaceName.test(String(s.name)) || s.name !== requested || s.spaceType !== "SPACE" || typeof s.displayName !== "string" || !s.displayName.trim() ||
        typeof s.customer !== "string" || !s.customer.startsWith("customers/") || !customerId.test(s.customer.slice(10))) return { failed: "not_in_conversation" };
    // Protobuf JSON omits a default false boolean. An explicit PRIVATE state and the owning customer are still required.
    const privateSpace = (s.externalUserAllowed === false || s.externalUserAllowed === undefined) && record(s.accessSettings) && s.accessSettings.accessState === "PRIVATE";
    return { name: s.displayName, workspace: s.customer.slice(10), sharedOutside: s.externalUserAllowed === true,
      ...(privateSpace && { internalRoster: true, privateChannel: requested }) };
  },
  mentionAccess: {
    workspaceSetting: "customerId", includes: (configured, actual) => customerId.test(configured) && configured === actual,
    member: (space, user) => spaceName.test(space) && userName.test(user) ? get(space + "/members/" + user.slice(6)) : unsupported,
    checked: knownMember,
  },
  privateRosterNames: true,
  members: {
    usesAppBearer: true,
    personReferences(text) {
      return [...text.matchAll(/<(users\/(?:[0-9]{1,40}|all))>/g)].map(found => ({ user: found[1], start: found.index, end: found.index + found[0].length }));
    },
    list: (space, cursor) => spaceName.test(space) ? get(space + "/members", { pageSize: "100", ...(cursor && { pageToken: cursor }) }) : unsupported,
    read(response, settings) {
      const result = responseData(response); if ("failed" in result) return result;
      const { memberships = [], nextPageToken } = result.data;
      if (!Array.isArray(memberships) || nextPageToken !== undefined && (typeof nextPageToken !== "string" || nextPageToken.length > 2000)) return { failed: "unknown" };
      const people: { id: string; name: string }[] = [];
      for (const member of memberships) {
        if (!record(member) || member.state !== "JOINED" || !record(member.member)) continue;
        const who = member.member; if (who.type !== "HUMAN" || typeof who.name !== "string" || !userName.test(who.name) ||
            who.domainId !== undefined && who.domainId !== settings?.domainId) continue;
        // Some app-authenticated membership views omit the display name. Its stable non-personal resource ID is safe to show.
        people.push({ id: who.name, name: typeof who.displayName === "string" && who.displayName.trim() ? who.displayName.trim() : who.name });
      }
      return { members: people.map(person => person.id), people, ...(nextPageToken && { next: nextPageToken }) };
    },
  },
  privateEvents: googleSpaceEvents,
  pairedText: {
    acceptsMessage: (name, space) => within(space ?? name.split("/").slice(0, 2).join("/"), "messages", name),
    thread: {
      get: (space, message) => within(space, "messages", message) ? get(message) : unsupported,
      read(response, space, message) {
        const result = responseData(response); if ("failed" in result) return result;
        const data = result.data;
        return data.name === message && !data.deleteTime && !data.privateMessageViewer && record(data.thread) && within(space, "threads", data.thread.name) ? { thread: data.thread.name } : {};
      },
    },
    post(space, text, marker, thread) {
      if (!spaceName.test(space) || !/^[a-f0-9-]{36}$/.test(marker) || thread && !within(space, "threads", thread)) return unsupported;
      const query = new URLSearchParams({ requestId: marker, messageId: "client-" + marker, ...(thread && { messageReplyOption: "REPLY_MESSAGE_OR_FAIL" }) });
      return write("POST", space + "/messages?" + query, { text: plain(text), ...chatSyntax, ...(thread && { thread: { name: thread } }) });
    },
    revise(space, message, text) {
      return !within(space, "messages", message) ? unsupported : text === undefined ? write("DELETE", message)
        : write("PATCH", message + "?updateMask=text", { text: plain(text), ...chatSyntax });
    },
    revised(response, space, message, removed) {
      if (removed && (response.status === 204 || response.status === 200 || response.status === 404)) return { sent: true };
      const result = responseData(response); if ("failed" in result) return result;
      return { sent: !removed && within(space, "messages", message) && result.data.name === message };
    },
    history: (space, _thread, _cursor, marker) => spaceName.test(space) && marker && /^[a-f0-9-]{36}$/.test(marker) ? get(space + "/messages/client-" + marker) : unsupported,
    receipt(response, _bot, marker) {
      if (response.status === 404) return {};
      const result = responseData(response); if ("failed" in result) return result;
      const s = result.data;
      return s.clientAssignedMessageId === "client-" + marker && typeof s.name === "string" && record(s.sender) && s.sender.type === "BOT" ? { message: s.name } : {};
    },
  },
};