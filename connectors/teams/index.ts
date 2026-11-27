import type { ChatPlatformConnector } from "@open-workspace/core/chat-platform";
import { teamsSigningKeys } from "./keys.ts";
import { teamsManifest } from "./manifest.ts";
import { readTeams, teamsDeliveryId } from "./receive.ts";
import { teamsAuthorized, teamsBot, teamsIdentified, teamsRequests, teamsSent } from "./requests.ts";
import { validTeamsDelivery } from "./token.ts";

export { conversationAt, teamsConversation } from "./conversation.ts";
export { globalServiceUrl, teamsServiceHosts } from "./hosts.ts";

/** Teams sends files to a bot that declares them in its app, through a consent card. This connector does not. */
export const teamsSupport = { identify: true, privateReplies: true, threads: true, editAnswer: true, states: true, directMessages: true, files: false, links: true } as const;

/** What the Azure Bot's Configuration page shows, and the client secret made for its app. The App ID is also the installation's id. */
export const teamsCredentials = [{ id: "appId", secret: false }, { id: "appSecret", secret: true }, { id: "tenantId", secret: false }] as const;

export function teamsConnector(botUserId?: string): ChatPlatformConnector {
  return {
    platform: "teams",
    supports: teamsSupport,
    credentials: teamsCredentials,
    // The token for the Bot Connector service is issued by the app's own tenant for its id and secret.
    sendsWith: ["appId", "appSecret", "tenantId"],
    // Every token the Bot Connector service sends names the app as its audience, and the Azure portal shows the same App ID.
    installationFrom: "appId",
    signingKeys: teamsSigningKeys,
    verify: validTeamsDelivery,
    deliveryId: teamsDeliveryId,
    read: delivery => readTeams(delivery, botUserId),
    ...teamsRequests(botUserId),
    identified: teamsIdentified,
    bot: teamsBot,
    authorized: teamsAuthorized,
    sent: teamsSent,
    manifest: teamsManifest,
  };
}
