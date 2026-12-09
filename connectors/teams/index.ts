import type { ChatPlatformConnector } from "@open-workspace/core/chat-platform";
import { teamsSigningKeys } from "./keys.ts";
import { teamsManifest } from "./manifest.ts";
import { readTeams, teamsDeliveryId } from "./receive.ts";
import { teamsAuthorized, teamsBot, teamsNext, teamsIdentified, teamsMember, teamsRequests, teamsSent } from "./requests.ts";
import { teamsKeyKnown, validTeamsDelivery } from "./token.ts";
import { entraLogin, graphOrigin, teamsServiceHosts } from "./hosts.ts";

export { conversationAt, teamsConversation } from "./conversation.ts";
export { globalServiceUrl, teamsServiceHosts } from "./hosts.ts";
export { buildTeamsStanceAdaptiveCard, parseTeamsStanceAction } from "./stances.ts";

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
    // The token binds the bot, its time and the service address, not the body: a captured one can carry a message
    // naming someone else, so changes wait for the person's own yes, and the speaker must be in the conversation.
    speakerSigned: false,
    origins: teamsServiceHosts.map(host => "https://" + host),
    privateOrigins: [graphOrigin],
    exchangeOrigin: entraLogin,
    signingKeys: teamsSigningKeys,
    keyKnown: teamsKeyKnown,
    verify: validTeamsDelivery,
    deliveryId: teamsDeliveryId,
    read: delivery => readTeams(delivery, botUserId),
    ...teamsRequests(botUserId),
    identified: teamsIdentified,
    member: teamsMember,
    next: teamsNext,
    bot: teamsBot,
    authorized: teamsAuthorized,
    sent: teamsSent,
    manifest: teamsManifest,
  };
}
