import type { ChannelWriteBinding, ChatConversations } from "@open-workspace/core/chat-platform-targets";
import type { PlatformRequest, PlatformResponse } from "@open-workspace/core/chat-platform";
import { textOfHtml } from "@open-workspace/core/html-text";
import { collectionGet, continuation, graphBody, graphChannel, graphFailure, graphGet, guid, messageId, unsupported } from "./channel-graph.ts";
import { teamsServiceUrl } from "./hosts.ts";
import { parsed, record } from "./json.ts";
import { readTeams } from "./receive.ts";

type Channel = NonNullable<ReturnType<typeof graphChannel>>;
// Microsoft's 80 kB delivery recommendation covers UTF-16 text and the activity envelope.
export const fitsTeamsPost = (text: string) => (JSON.stringify(text).length + 512) * 2 <= 80_000;
const appId = (id: unknown) => typeof id === "string" ? id.toLowerCase().replace(/^28:/, "") : "";
const markerLine = (marker: string) => "[OWS receipt " + marker + "]";
const own = (row: Record<string, unknown>, bot: string) => {
  if (!record(row.from) || row.from.user || !record(row.from.application)) return false;
  const app = row.from.application;
  return guid(appId(bot)) && appId(app.id) === appId(bot) && (!app.applicationIdentityType || app.applicationIdentityType === "bot");
};
function inThread(row: unknown, at: Channel, thread?: string): row is Record<string, unknown> & { id: string } {
  return record(row) && messageId(row.id) && row.messageType === "message" && (row.replyToId ?? undefined) === thread &&
    record(row.channelIdentity) && guid(row.channelIdentity.teamId) && row.channelIdentity.teamId.toLowerCase() === at.team && row.channelIdentity.channelId === at.channel;
}
function parts(outside: string) {
  const ids = outside.split("/");
  return ids.length <= 2 && ids.every(messageId) ? ids : undefined;
}
function current(conversation: string, outside: string) {
  const at = graphChannel(conversation), ids = parts(outside);
  return at && ids ? graphGet(at.url + "/messages/" + ids.join("/replies/")) : unsupported;
}
/** The signed Bot activity and the independently read Graph original must name the same command. */
export function channelSetupCommand(body: unknown, mentions: unknown, bot: string) {
  if (!Array.isArray(mentions) || mentions.length !== 1 || !record(body) || body.contentType !== "html" || typeof body.content !== "string") return;
  const tag = mentions[0];
  if (!record(tag) || !Number.isSafeInteger(tag.id) || !record(tag.mentioned) || !record(tag.mentioned.application) ||
    appId(tag.mentioned.application.id) !== appId(bot) || !guid(appId(bot))) return;
  let matches = 0;
  const text = textOfHtml(body.content.replace(/<at\b([^>]*)>[\s\S]*?<\/at\s*>/gi, (_tag, attributes: string) => {
    if (/(?:^|\s)id\s*=\s*["'](\d+)["']/i.exec(attributes)?.[1] !== String(tag.id)) return "[other mention]";
    matches++; return "";
  }));
  const command = text.trim(), words = command.split(" ");
  return matches === 1 && words.length === 4 && words[0] === "OWS" && words[1] === "pair" && guid(words[2]) && guid(words[3]) ? command : undefined;
}
const binding: ChannelWriteBinding = {
  activity(delivery, bot) {
    const read = readTeams(delivery, bot);
    if (read.kind !== "mention") return;
    const { mention } = read, body = parsed(delivery.rawBody), data = body?.channelData;
    const mentions = Array.isArray(body?.entities) ? body.entities.filter(entity => record(entity) && entity.type === "mention") : [];
    const tag = mentions.length === 1 ? mentions[0] : undefined;
    if (!tag || !record(tag.mentioned) || tag.mentioned.id !== bot || typeof tag.text !== "string" || !tag.text ||
        typeof body?.text !== "string" || !body.text.startsWith(tag.text)) return;
    const args = /^OWS pair ([\da-f-]+) ([\da-f-]+)$/.exec(body.text.slice(tag.text.length).trim());
    if (!args || !guid(args[1]) || !guid(args[2]) || !guid(mention.speaker.user)) return;
    if (!body || !record(data) || !record(data.team) || !record(data.channel) || !record(data.tenant) || !record(body.conversation) ||
        body.conversation.conversationType !== "channel" || !messageId(body.id) || body.replyToId || !guid(data.tenant.id) || typeof data.channel.id !== "string") return;
    const channel = data.channel.id;
    if (body.conversation.id !== channel && body.conversation.id !== channel + ";messageid=" + body.id) return;
    if (data.teamsChannelId !== undefined && data.teamsChannelId !== channel) return;
    const team = data.team.aadGroupId;
    const route = teamsServiceUrl(body.serviceUrl);
    if (!route || (team !== undefined && !guid(team))) return;
    return { target: args[1].toLowerCase(), nonce: args[2].toLowerCase(), route, message: body.id, at: mention.sentAt,
      channel, user: mention.speaker.user.toLowerCase(), tenant: data.tenant.id.toLowerCase(), ...(typeof team === "string" && { team: team.toLowerCase() }) };
  },
  matches(conversation, proof) {
    const at = graphChannel(conversation);
    return !!at && at.tenant === proof.tenant && at.channel === proof.channel && (!proof.team || at.team === proof.team) && teamsServiceUrl(proof.route) === proof.route;
  },
  get: current,
  accepted(response, conversation, thread) {
    const failure = graphFailure(response), at = graphChannel(conversation), data = graphBody(response);
    if (failure) return failure;
    if (!at || !data) return {};
    if (thread) return messageId(thread) && messageId(data.id) ? { id: thread + "/" + data.id } : {};
    if (typeof data.id !== "string") return {};
    const id = data.activityId, prefix = at.channel + ";messageid=";
    if (messageId(id) && (data.id === at.channel || data.id === prefix + id)) return { id };
    const root = data.id.startsWith(prefix) ? data.id.slice(prefix.length) : undefined;
    return id === undefined && messageId(root) ? { id: root } : {};
  },
  verifiesReceipt(response, conversation, outside, bot, marker) {
    const at = graphChannel(conversation), ids = parts(outside), row = graphBody(response);
    return !graphFailure(response) && !!at && !!ids && guid(marker) && inThread(row, at, ids.length === 2 ? ids[0] : undefined) &&
      row.id === ids.at(-1) && !row.deletedDateTime && own(row, bot) && asText(row.body)?.trimEnd().endsWith(markerLine(marker)) === true;
  },
  proved(response, conversation, proof, bot) {
    const at = graphChannel(conversation), row = graphBody(response);
    if (graphFailure(response) || !at || !inThread(row, at) || row.id !== proof.message || row.deletedDateTime || !record(row.from) ||
        row.from.application || !record(row.from.user) || appId(row.from.user.id) !== proof.user || (row.from.user.userIdentityType != null && row.from.user.userIdentityType !== "aadUser") ||
        (row.from.user.tenantId != null && appId(row.from.user.tenantId) !== at.tenant)) return false;
    return channelSetupCommand(row.body, row.mentions, bot) === "OWS pair " + proof.target + " " + proof.nonce;
  },
  owned(response, conversation, outside, bot) {
    const at = graphChannel(conversation), ids = parts(outside), row = graphBody(response);
    if (graphFailure(response) || !at || !ids || !inThread(row, at, ids.length === 2 ? ids[0] : undefined) || row.id !== ids.at(-1)) return;
    if (!own(row, bot)) return;
    return row.deletedDateTime ? "deleted" : "own";
  },
};
const json = (method: string, url: string, body?: object): PlatformRequest => ({ kind: "request", method, url, authorization: "bearer",
  headers: { "content-type": "application/json; charset=utf-8" }, body: body ? JSON.stringify(body) : "" });
const conversationUrl = (route: string, channel: string, root: string) =>
  route + "v3/conversations/" + encodeURIComponent(channel + ";messageid=" + root) + "/activities/";
function asText(body: unknown) {
  return record(body) && typeof body.content === "string" ? body.contentType === "html" ? textOfHtml(body.content) : body.contentType === "text" ? body.content : undefined : undefined;
}

export const teamsPairedText: NonNullable<ChatConversations["pairedText"]> = {
  binding,
  acceptsMessage: outside => Boolean(parts(outside)),
  post(conversation, text, marker, thread, service) {
    const at = graphChannel(conversation), route = teamsServiceUrl(service);
    if (!at || !route || !fitsTeamsPost(text) || !guid(marker) || (thread !== undefined && !messageId(thread))) return unsupported;
    const activity = { type: "message", textFormat: "plain", text: text + "\n\n" + markerLine(marker) };
    if (thread) return json("POST", conversationUrl(route, at.channel, thread) + thread, { ...activity, replyToId: thread });
    return json("POST", route + "v3/conversations", { isGroup: true, tenantId: at.tenant, channelData: { channel: { id: at.channel }, tenant: { id: at.tenant } }, activity });
  },
  revise(conversation, outside, text, service) {
    const at = graphChannel(conversation), ids = parts(outside), route = teamsServiceUrl(service);
    if (!at || !ids || !route || (text !== undefined && !fitsTeamsPost(text))) return unsupported;
    const url = conversationUrl(route, at.channel, ids[0]!) + ids.at(-1)!;
    return text === undefined ? json("DELETE", url) : json("PUT", url, { type: "message", textFormat: "plain", text, ...(ids.length === 2 && { replyToId: ids[0] }) });
  },
  revised(response, _conversation, _message, removed) {
    if (response.status === 404) return { sent: removed };
    const failure = graphFailure(response);
    return failure ?? { sent: true };
  },
  history(conversation, thread, cursor) {
    const at = graphChannel(conversation);
    if (!at || (thread !== undefined && !messageId(thread))) return unsupported;
    const collection = at.url + "/messages" + (thread ? "/" + thread + "/replies" : "");
    const token = cursor && continuation(cursor, collection);
    return cursor && !token ? unsupported : collectionGet(collection, { "$top": "50" }, token);
  },
  receipt(response: PlatformResponse, bot, marker, thread, conversation) {
    const at = conversation && graphChannel(conversation), rows = graphBody(response), failure = graphFailure(response);
    if (failure) return failure;
    if (!at || !guid(marker) || !Array.isArray(rows?.value)) return { failed: "unknown" };
    const matches = rows.value.filter(row => inThread(row, at, thread) && !row.deletedDateTime && own(row, bot) &&
      asText(row.body)?.trimEnd().endsWith(markerLine(marker)));
    if (matches.length > 1) return { failed: "unknown" };
    const message = matches.length === 1 ? (thread ? thread + "/" : "") + matches[0].id : undefined;
    const next = rows["@odata.nextLink"], collection = at.url + "/messages" + (thread ? "/" + thread + "/replies" : "");
    if (next !== undefined && (typeof next !== "string" || !continuation(next, collection))) return { failed: "unknown" };
    return { ...(message && { message }), ...(typeof next === "string" && { next }) };
  },
};
