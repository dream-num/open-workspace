import type { ChatPlatformConnector } from "@open-workspace/core/chat-platform";
import { discordManifest } from "./manifest.ts";
import { discordDeliveryId, discordPrivateMessage, readDiscord, verifyDiscord } from "./receive.ts";
import { discordIdentified, discordNext, discordRequests, discordSent } from "./requests.ts";

export { discordGateway } from "./gateway.ts";
export { discordInstallation, guildsOf, sealDelivery, type DeliveryScope } from "./receive.ts";
export { buildDiscordStanceMessage, parseDiscordStanceAction } from "./stances.ts";

/**
 * What this connector does on Discord. A private message is the bot's direct message to the speaker. An answer is a
 * reply to the message that asked, in its channel or thread. Files are not built yet.
 */
export const discordSupport = { identify: true, privateReplies: true, threads: true, editAnswer: true, states: true, directMessages: true, files: false, links: true } as const;

/** The Application ID is public and is also the installation's id; the bot token is the bearer; `guildIds` names the
 * company's servers, the only ones the installation answers in. No public key is kept: it checks interactions sent to
 * an address, which this connector does not take. */
export const discordCredentials = [{ id: "applicationId", secret: false }, { id: "botToken", secret: true }, { id: "guildIds", secret: false }] as const;

export function discordConnector(botUserId?: string): ChatPlatformConnector {
  return {
    platform: "discord",
    supports: discordSupport,
    credentials: discordCredentials,
    sendsWith: ["botToken"],
    installationFrom: "applicationId",
    // Who spoke arrives over the Gateway connection the workspace opened with the bot token, not at an address anyone
    // may post to, so the statement comes with the message.
    speakerSigned: true,
    // "Authorization: Bot TOKEN": Bearer is for OAuth2 tokens.
    authorizationScheme: "Bot",
    verify: verifyDiscord,
    deliveryId: discordDeliveryId,
    read: delivery => readDiscord(delivery, botUserId),
    privateMessage: delivery => discordPrivateMessage(delivery, botUserId),
    ...discordRequests,
    identified: discordIdentified,
    sent: discordSent,
    next: discordNext,
    manifest: discordManifest,
  };
}
