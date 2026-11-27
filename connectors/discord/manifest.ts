import type { PlatformManifestOptions } from "@open-workspace/core/chat-platform";
import { intents, intentValue, permissions, permissionValue } from "./api.ts";

/**
 * Discord's Developer Portal takes no file for an application, so this is what an administrator sets there, in the
 * portal's order (AGP-091): the application and its bot, no privileged intent, the bot kept private, and the address
 * that adds it to the company's server with the permissions it needs. Discord delivers over the Gateway, which the
 * workspace opens, so there is no request address to enter.
 */
export function discordManifest({ appName }: PlatformManifestOptions): Record<string, unknown> {
  return {
    portal: "https://discord.com/developers/applications",
    application: { name: appName },
    bot: {
      // Only the application's owner adds it to a server.
      publicBot: false,
      // Mentions and direct messages carry their content without any privileged intent.
      privilegedIntents: { presence: false, serverMembers: false, messageContent: false },
    },
    gateway: { intents: Object.keys(intents), value: intentValue },
    install: {
      scopes: ["bot"], permissions: Object.keys(permissions), value: permissionValue,
      url: `https://discord.com/oauth2/authorize?client_id={applicationId}&scope=bot&permissions=${permissionValue}`,
    },
    credentials: { applicationId: "General Information › Application ID", botToken: "Bot › Token", guildIds: "The company's servers: Developer Mode, then Copy Server ID" },
  };
}
