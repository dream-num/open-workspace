import type { PlatformCredentials, PlatformFailure, PlatformPrivateMessage, PlatformRequest, PlatformResponse } from "@open-workspace/core/chat-platform";
import type { PrivateConversationEvents } from "@open-workspace/core/chat-platform-targets";
import { chatApi, privateSpaceScopes } from "./hosts.ts";
import { parsed, record, spaceName, userName, within } from "./json.ts";

export const get = (name: string, parameters: Record<string, string> = {}): PlatformRequest => {
  const query = new URLSearchParams(parameters).toString();
  return { kind: "request", method: "GET", url: chatApi + "/v1/" + name + (query ? "?" + query : ""), authorization: "bearer", headers: {}, body: "" };
};

export function responseData(response: PlatformResponse): { data: Record<string, unknown> } | PlatformFailure {
  if (response.status === 429) return { failed: "rate_limited" };
  if (response.status >= 500) return { failed: "unavailable" };
  if (response.status === 401) return { failed: "revoked" };
  if (response.status === 403) return { failed: "missing_permission" };
  if (response.status === 404) return { failed: "not_in_conversation" };
  const data = parsed(response.body);
  return response.status >= 200 && response.status < 300 && data ? { data } : { failed: "unknown" };
}

const prefix = "google.workspace.chat.message.v1.";
const filter = ["created", "updated", "deleted"].map(change => `eventTypes:"${prefix}${change}"`).join(" OR ");
const records = { created: "messageCreatedEventData", updated: "messageUpdatedEventData", deleted: "messageDeletedEventData" } as const;
type Change = keyof typeof records;
type Found = { id: string; at: number; message: PlatformPrivateMessage; threadName?: string };

function timestamp(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value)) return;
  const ms = Date.parse(value);
  return Number.isSafeInteger(ms) ? ms : undefined;
}
function sequence(at: string) {
  const micros = /\.(\d+)Z$/.exec(at)?.[1].padEnd(6, "0").slice(3, 6);
  return Date.parse(at) * 1000 + Number(micros ?? 0);
}

function messageOf(change: Change, item: unknown, space: string, installation: string, settings: PlatformCredentials,
  eventId: string, at: number, rawTime: string): Found | undefined {
  if (!record(item) || !within(space, "messages", item.name) || item.privateMessageViewer !== undefined ||
      item.space !== undefined && (!record(item.space) || item.space.name !== space)) return;
  const id = eventId + ":" + item.name;
  if (change === "deleted") return { id, at, message: { change: "remove", sequence: sequence(rawTime), installation, conversation: space,
    message: item.name, sentAt: at, text: "" } };
  if (item.deleteTime || !record(item.sender) || item.sender.type !== "HUMAN" || typeof item.sender.name !== "string" ||
      !userName.test(item.sender.name) || item.sender.domainId !== undefined && item.sender.domainId !== settings.domainId ||
      typeof item.text !== "string" || !item.text.trim() || !record(item.thread) || !within(space, "threads", item.thread.name)) return;
  const created = timestamp(item.createTime);
  if (created === undefined || created > at) return;
  const speaker = { platform: "googlechat", workspace: settings.domainId, user: item.sender.name };
  const base = { installation, conversation: space, message: item.name, text: item.text, speaker };
  const edited = timestamp(item.lastUpdateTime);
  if (change === "updated" && edited === undefined) return;
  const message: PlatformPrivateMessage = change === "updated" ? { ...base, change: "edit", sentAt: at, sequence: sequence(String(item.lastUpdateTime)) }
    : { ...base, sentAt: created };
  return { id, at, message, ...(!message.change && item.threadReply === true && { threadName: item.thread.name }) };
}

export const googleSpaceEvents: PrivateConversationEvents = {
  scopes: privateSpaceScopes,
  list(space, start, end, cursor) {
    if (!spaceName.test(space)) return { kind: "unsupported", feature: "threads" };
    return get(space + "/spaceEvents", { filter: `startTime="${new Date(start).toISOString()}" AND endTime="${new Date(end).toISOString()}" AND (${filter})`,
      pageSize: "25", ...(cursor && { pageToken: cursor }) });
  },
  read(response, space, installation, settings) {
    const result = responseData(response);
    if ("failed" in result) return result;
    const { spaceEvents = [], nextPageToken } = result.data;
    if (!Array.isArray(spaceEvents) || nextPageToken !== undefined && (typeof nextPageToken !== "string" || nextPageToken.length > 2000)) return { failed: "unknown" };
    const events: Found[] = [];
    for (const entry of spaceEvents) {
      if (!record(entry) || typeof entry.name !== "string" || !entry.name.startsWith(space + "/spaceEvents/") ||
          !/^[A-Za-z0-9_.~-]+$/.test(entry.name.slice((space + "/spaceEvents/").length)) || typeof entry.eventType !== "string") continue;
      const at = timestamp(entry.eventTime);
      if (at === undefined) continue;
      for (const change of ["created", "updated", "deleted"] as const) {
        const suffix = change[0]!.toUpperCase() + change.slice(1);
        const batch = entry.eventType === prefix + "batch" + suffix;
        if (!batch && entry.eventType !== prefix + change) continue;
        const payload = entry[batch ? "messageBatch" + suffix + "EventData" : records[change]];
        if (!record(payload)) continue;
        const entries = batch ? payload.messages : [payload];
        if (!Array.isArray(entries)) continue;
        for (const item of entries) {
          const found = record(item) && messageOf(change, item.message, space, installation, settings, entry.name, at, String(entry.eventTime));
          if (found) events.push(found);
        }
      }
    }
    return { events, ...(nextPageToken && { next: nextPageToken }) };
  },
  currentText: {
    get: (space, message) => within(space, "messages", message) ? get(message) : { kind: "unsupported", feature: "threads" },
    read(response, space, message, speaker, settings) {
      const result = responseData(response); if ("failed" in result) return result;
      const m = result.data;
      return m.name === message && within(space, "messages", m.name) && !m.privateMessageViewer && !m.deleteTime &&
        record(m.space) && m.space.name === space && record(m.sender) && m.sender.type === "HUMAN" && m.sender.name === speaker &&
        (m.sender.domainId === undefined || m.sender.domainId === settings.domainId) && typeof m.text === "string" && m.text.trim() ? { text: m.text } : {};
    },
  },
  root(space, thread) {
    return within(space, "threads", thread) ? get(space + "/messages", { filter: `thread.name="${thread}"`, orderBy: "createTime ASC", pageSize: "1", showDeleted: "true" })
      : { kind: "unsupported", feature: "threads" };
  },
  rootOf(response, space, thread) {
    const result = responseData(response);
    if ("failed" in result) return result;
    const root = Array.isArray(result.data.messages) && result.data.messages[0];
    return record(root) && within(space, "messages", root.name) && record(root.thread) && root.thread.name === thread &&
      root.threadReply !== true && !root.deleteTime && !root.privateMessageViewer ? { message: root.name } : {};
  },
};
