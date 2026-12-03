/*
 * Discord's addresses and the values its pages fix, each read from docs.discord.com (DESIGN.md names the pages).
 */

/** API version 10, the one the Gateway is opened with too. */
export const discordApi = "https://discord.com/api/v10";
export const gatewayVersion = "10";

/** "User-Agent: DiscordBot ($url, $versionNumber)"; requests without it may be blocked. */
export const userAgent = "DiscordBot (https://github.com/dream-num/open-workspace, 0.1.0)";

/** GUILDS (1 << 0), GUILD_MESSAGES (1 << 9) and DIRECT_MESSAGES (1 << 12). No privileged intent: a message that
 * mentions the bot and a direct message carry their content without MESSAGE_CONTENT (1 << 15). */
export const intents = { GUILDS: 1 << 0, GUILD_MESSAGES: 1 << 9, DIRECT_MESSAGES: 1 << 12 } as const;
export const intentValue = Object.values(intents).reduce((sum, bit) => sum | bit, 0);
export const messageContentIntent = 1 << 15;

/** VIEW_CHANNEL (1 << 10), SEND_MESSAGES (1 << 11), READ_MESSAGE_HISTORY (1 << 16), which a reply needs, and
 * SEND_MESSAGES_IN_THREADS (1 << 38). Permissions are strings since API v8, being wider than 32 bits. */
export const permissions = { VIEW_CHANNEL: 1n << 10n, SEND_MESSAGES: 1n << 11n, READ_MESSAGE_HISTORY: 1n << 16n, SEND_MESSAGES_IN_THREADS: 1n << 38n } as const;
export const permissionValue = String(Object.values(permissions).reduce((sum, bit) => sum | bit, 0n));

/** A message's content holds at most 2000 characters. */
export const contentLimit = 2000;

/** The Gateway's hosts: what `GET /gateway/bot` and READY's `resume_gateway_url` name. Nothing else is connected to. */
export function gatewayHost(url: string) {
  const parsed = URL.parse(url);
  return parsed?.protocol === "wss:" && !parsed.username && !parsed.password && (parsed.hostname === "discord.gg" || parsed.hostname.endsWith(".discord.gg"));
}
