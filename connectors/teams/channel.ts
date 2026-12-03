import type { ChatConversations } from "@open-workspace/core/chat-platform-targets";
import { channelLink, collectionGet, continuation, graphBody, graphChannel, graphFailure, guid, unsupported } from "./channel-graph.ts";
import { personReferences } from "./channel-text.ts";
import { fitsTeamsPost, teamsPairedText } from "./channel-writes.ts";
import { teamsPrivateEvents } from "./channel-events.ts";
import { id, record } from "./json.ts";

/** Graph application RSC permits reads in an installed team. Each OWS target is one verified named private channel. */
export const teamsChannels: ChatConversations = {
  name: "Microsoft Teams",
  can: { post: false, threadReply: false, edit: false, mentions: false, ordinaryMessages: false, directMessages: false, files: false },
  privateEvents: teamsPrivateEvents, pairedText: teamsPairedText,
  privateRosterNames: true,
  fits: fitsTeamsPost,
  link: channelLink,
  accepts: conversation => Boolean(graphChannel(conversation)),
  describe(conversation) {
    const at = graphChannel(conversation);
    return at ? collectionGet(at.url, { "$select": "id,displayName,tenantId,webUrl,membershipType,isArchived" }) : unsupported;
  },
  described(response, requested) {
    const failure = graphFailure(response);
    if (failure) return failure;
    const at = requested && graphChannel(requested), body = graphBody(response);
    const published = body && id(body.webUrl) ? channelLink(body.webUrl) : undefined;
    if (!at || body?.id !== at.channel || !id(body.displayName) || body.membershipType !== "private" || body.isArchived === true ||
        (body.tenantId !== undefined && (!guid(body.tenantId) || body.tenantId.toLowerCase() !== at.tenant)) ||
        (published && published.conversation !== requested) || (!body.tenantId && !published)) return { failed: "not_in_conversation" };
    return { name: body.displayName, workspace: at.tenant, internalRoster: true, privateChannel: requested };
  },
  members: {
    personReferences,
    list(conversation, cursor) {
      const at = graphChannel(conversation);
      if (!at) return unsupported;
      const collection = at.url + "/members";
      const token = cursor && continuation(cursor, collection);
      if (cursor && !token) return unsupported;
      return collectionGet(collection, { "$top": "100" }, token);
    },
    read(response, settings) {
      const failure = graphFailure(response);
      if (failure) return failure;
      const body = graphBody(response), tenant = settings?.tenantId?.toLowerCase();
      if (!guid(tenant) || !Array.isArray(body?.value)) return { failed: "unknown" };
      const people = [];
      for (const row of body.value) {
        // An unknown or guest member makes the group's company-only status unproven.
        if (!record(row) || row["@odata.type"] !== "#microsoft.graph.aadUserConversationMember" || !guid(row.tenantId) ||
            row.tenantId.toLowerCase() !== tenant || !guid(row.userId) || !id(row.displayName) ||
            !Array.isArray(row.roles) || row.roles.some(role => role !== "owner" && role !== "member")) return { failed: "missing_permission" };
        people.push({ id: row.userId.toLowerCase(), name: row.displayName });
      }
      const next = body["@odata.nextLink"];
      if (next !== undefined && !id(next)) return { failed: "unknown" };
      return { members: people.map(person => person.id), people, ...(next ? { next } : {}) };
    },
  },
};
