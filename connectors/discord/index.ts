import type { ChatPlatformConnector } from "@open-workspace/core/chat-platform";
import { discordManifest } from "./manifest.ts";
import { discordDeliveryId, readDiscord, verifyDiscord } from "./receive.ts";
import { discordIdentified, discordNext, discordRequests, discordSent } from "./requests.ts";

export { discordGateway } from "./gateway.ts";
export { discordInstallation, sealDelivery } from "./receive.ts";

/**
 * What this connector does on Discord. A private message is the bot's direct message to the speaker. An answer is a
 * reply to the message that asked, in its channel or thread. Files are not built yet.
 */
export const discordSupport = { identify: true, privateReplies: true, threads: true, editAnswer: true, states: true, directMessages: true, files: false, links: true } as const;

/** The Application ID is public and is also the installation's id; the bot token is the bearer. No public key is kept:
 * it checks interactions sent to an address, which this connector does not take. */
export const discordCredentials = [{ id: "applicationId", secret: false }, { id: "botToken", secret: true }] as const;

export function discordConnector(botUserId?: string): ChatPlatformConnector {
  return {
    platform: "discord",
    supports: discordSupport,
    credentials: discordCredentials,
    sendsWith: ["botToken"],
    installationFrom: "applicationId",
    // "Authorization: Bot TOKEN": Bearer is for OAuth2 tokens.
    authorizationScheme: "Bot",
    verify: verifyDiscord,
    deliveryId: discordDeliveryId,
    read: delivery => readDiscord(delivery, botUserId),
    ...discordRequests,
    identified: discordIdentified,
    sent: discordSent,
    next: discordNext,
    manifest: discordManifest,
  };
}
