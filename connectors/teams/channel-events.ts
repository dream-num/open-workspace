import type { PlatformFailure, PlatformPrivateMessage, PlatformResponse } from "@open-workspace/core/chat-platform";
import type { PrivateConversationEvents } from "@open-workspace/core/chat-platform-targets";
import { collectionGet, continuation, graphBody, graphChannel, graphFailure, graphGet, guid, messageId, unsupported } from "./channel-graph.ts";
import { record } from "./json.ts";
import { channelSetupCommand } from "./channel-writes.ts";
import { channelText } from "./channel-text.ts";
import { privateChannelScopes } from "./manifest.ts";

type Channel = NonNullable<ReturnType<typeof graphChannel>>;
interface SourceEvent { id: string; at: number; message: PlatformPrivateMessage }
interface Page { token: string; parent?: string }

/** Root ids and root/reply ids map to their exact Graph GET route for the lifetime of a pairing. */
function messageAt(outside: string, conversation: string) {
  const at = graphChannel(conversation), parts = outside.split("/");
  if (!at || parts.length > 2 || !parts.every(messageId)) return unsupported;
  return graphGet(at.url + "/messages/" + parts.join("/replies/"));
}

function instant(value: unknown) {
  if (typeof value !== "string" || !/Z$/i.test(value)) return;
  const ms = Date.parse(value);
  if (!Number.isSafeInteger(ms) || ms <= 0) return;
  const fraction = /\.(\d+)Z$/i.exec(value)?.[1] ?? "";
  return { ms, sequence: ms * 1000 + Number(fraction.slice(3, 6).padEnd(3, "0")) };
}

function snapshots(row: unknown, at: Channel, conversation: string, installation: string, parent?: string): SourceEvent[] {
  if (!record(row) || !messageId(row.id) || row.messageType !== "message" || (row.replyToId ?? undefined) !== parent ||
      !record(row.channelIdentity) || !guid(row.channelIdentity.teamId) || row.channelIdentity.teamId.toLowerCase() !== at.team || row.channelIdentity.channelId !== at.channel) return [];
  const created = instant(row.createdDateTime);
  if (!created) return [];
  const outside = parent ? parent + "/" + row.id : row.id;
  const common = { conversation, installation, message: outside, sentAt: created.ms, ...(parent ? { thread: parent } : {}) };
  if (row.deletedDateTime != null) {
    const removed = instant(row.deletedDateTime);
    return removed && removed.ms >= created.ms ? [{ id: outside + "/remove/" + removed.sequence, at: removed.ms,
      message: { ...common, change: "remove", text: "", sequence: removed.sequence } }] : [];
  }
  if (!record(row.from) || row.from.application || !record(row.from.user) || !guid(row.from.user.id) ||
      (row.from.user.userIdentityType != null && row.from.user.userIdentityType !== "aadUser") ||
      (row.from.user.tenantId != null && (!guid(row.from.user.tenantId) || row.from.user.tenantId.toLowerCase() !== at.tenant)) || !record(row.body) || typeof row.body.content !== "string") return [];
  if (channelSetupCommand(row.body, row.mentions, installation)) return [];
  const text = channelText(row.body, row.mentions, at.tenant);
  if (!text?.trim()) return [];
  const speaker = { platform: "teams", workspace: at.tenant, user: row.from.user.id.toLowerCase() };
  const events: SourceEvent[] = [{ id: outside + "/create", at: created.ms, message: { ...common, speaker, text } }];
  const edited = instant(row.lastEditedDateTime);
  if (edited && edited.ms >= created.ms) events.push({ id: outside + "/edit/" + edited.sequence, at: edited.ms,
    message: { ...common, change: "edit", sequence: edited.sequence, speaker, text } });
  return events;
}

/** A continuation records the still unread reply collections and the next root page. It contains no provider URL or text. */
function pending(cursor?: string): Page[] | undefined {
  if (cursor === undefined) return [];
  try {
    const value: unknown = JSON.parse(cursor);
    if (Array.isArray(value) && value.length > 0 && value.length <= 11 && value.every(item => record(item) &&
      typeof item.token === "string" && item.token.length > 0 && item.token.length <= 4096 && (item.parent === undefined || messageId(item.parent)))) return value;
  } catch { /* A stale cursor cannot choose a resource. */ }
}

function current(response: PlatformResponse, conversation: string, outside: string, installation: string): SourceEvent[] | PlatformFailure {
  const failure = graphFailure(response);
  if (failure) return failure; // A 403 or 404 alone does not prove that a post was deleted.
  const at = graphChannel(conversation), row = graphBody(response), ids = outside.split("/");
  if (!at || !row || !ids.every(messageId) || ids.length > 2 || row.id !== ids.at(-1)) return { failed: "unknown" };
  return snapshots(row, at, conversation, installation, ids.length === 2 ? ids[0] : undefined);
}

export const teamsPrivateEvents: PrivateConversationEvents = {
  scopes: privateChannelScopes,
  workspace: { setting: "tenantId", of: conversation => graphChannel(conversation)?.tenant, includes: (tenant, workspace) => guid(tenant) && tenant.toLowerCase() === workspace },
  verifyAllMembers: true,
  list(conversation, _start, _end, cursor) {
    const at = graphChannel(conversation), pages = pending(cursor);
    if (!at || !pages) return unsupported;
    const page = pages[0], collection = at.url + "/messages";
    return page?.parent ? collectionGet(collection + "/" + page.parent + "/replies", { "$top": "50" }, page.token) :
      collectionGet(collection, { "$top": "10", "$expand": "replies" }, page?.token);
  },
  read(response, conversation, installation, settings, window) {
    const failure = graphFailure(response);
    if (failure) return failure;
    const at = graphChannel(conversation), body = graphBody(response), pages = pending(window?.cursor);
    if (!at || !body || settings.tenantId?.toLowerCase() !== at.tenant || !Array.isArray(body.value) || !pages) return { failed: "unknown" };
    const page = pages.shift(), parent = page?.parent, path = at.url + "/messages";
    const events: SourceEvent[] = [], next: Page[] = [];
    let olderThread = false;
    for (const row of body.value) {
      events.push(...snapshots(row, at, conversation, installation, parent));
      if (parent || !record(row) || !messageId(row.id) || !Array.isArray(row.replies)) continue;
      let latest = instant(row.lastModifiedDateTime)?.ms;
      for (const reply of row.replies) {
        events.push(...snapshots(reply, at, conversation, installation, row.id));
        const changed = record(reply) && instant(reply.lastModifiedDateTime);
        latest = latest && changed ? Math.max(latest, changed.ms) : undefined;
      }
      if (row["replies@odata.nextLink"] !== undefined) {
        const token = continuation(row["replies@odata.nextLink"], path + "/" + row.id + "/replies");
        if (!token) return { failed: "unknown" };
        next.push({ parent: row.id, token });
      } else if (latest && window && latest <= window.start) {
        // Graph lists root threads by the last modification anywhere in the reply chain.
        olderThread = true;
      }
    }
    if (body["@odata.nextLink"] !== undefined && !olderThread) {
      const token = continuation(body["@odata.nextLink"], parent ? path + "/" + parent + "/replies" : path);
      if (!token) return { failed: "unknown" };
      next.push(parent ? { parent, token } : { token });
    }
    next.push(...pages);
    return { events: events.filter(event => !window || event.at > window.start && event.at <= window.end),
      ...(next.length ? { next: JSON.stringify(next) } : {}) };
  },
  currentText: {
    get: (conversation, outside) => messageAt(outside, conversation),
    read(response, conversation, outside, speaker, settings) {
      if (graphChannel(conversation)?.tenant !== settings.tenantId?.toLowerCase()) return { failed: "missing_permission" };
      const events = current(response, conversation, outside, settings.appId ?? "");
      if (!Array.isArray(events)) return events;
      const last = events.at(-1)?.message;
      return last && "speaker" in last && last.speaker.user === speaker ? { text: last.text } : {};
    },
  },
  current: {
    get: messageAt,
    read(response, original) {
      const events = current(response, original.conversation, original.message, original.installation);
      if (!Array.isArray(events)) return events;
      const last = events.at(-1)?.message;
      if (!last?.change || last.sentAt !== original.sentAt) return {};
      if (last.change === "edit" && (!("speaker" in original) || last.speaker.user !== original.speaker.user)) return {};
      return { change: last };
    },
  },
};
