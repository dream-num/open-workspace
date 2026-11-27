import type { PlatformManifestOptions } from "@open-workspace/core/chat-platform";

/** The newest app manifest version Microsoft documents (1.31). */
export const teamsManifestVersion = "1.31";
const schema = `https://developer.microsoft.com/json-schemas/teams/v${teamsManifestVersion}/MicrosoftTeams.schema.json`;

/**
 * What an administrator sets up, in two places (AGP-091). In the Azure portal: an Azure Bot of the type single
 * tenant, its messaging endpoint and the Microsoft Teams channel, and the three values it issues, under the portal's
 * names. In Teams: the app, whose `manifest.json` this writes once the App ID is known, since it is the bot's id; the
 * administrator puts it in a zip with the two icons it names and uploads it.
 */
export function teamsManifest({ appName, installation, requestUrl }: PlatformManifestOptions) {
  const url = requestUrl === undefined ? undefined : URL.parse(requestUrl);
  if (requestUrl !== undefined && (!url || url.protocol !== "https:" || url.username || url.password || url.hash)) {
    throw new Error("The Teams messaging endpoint must be HTTPS and contain no credentials or fragment.");
  }
  const app = installation === undefined || !url ? undefined : {
    $schema: schema, manifestVersion: teamsManifestVersion, version: "1.0.0", id: installation,
    // The workspace has no pages of its own for these, so its address stands for all three; the administrator may replace them.
    developer: { name: appName.slice(0, 32), websiteUrl: url.origin, privacyUrl: url.origin, termsOfUseUrl: url.origin },
    name: { short: appName.slice(0, 30), full: appName.slice(0, 100) },
    description: {
      short: "Your own Workspace Agent, in Teams",
      full: "Mention the bot in a channel or a group chat, or write to it directly, and your own Workspace Agent in Open Workspace answers in the conversation, with your own access. Link your account once when the bot asks.",
    },
    icons: { color: "color.png", outline: "outline.png" },
    accentColor: "#1A73E8",
    bots: [{ botId: installation, scopes: ["personal", "team", "groupChat"], supportsFiles: false, isNotificationOnly: false }],
    validDomains: [url.hostname],
  };
  return {
    azureBot: {
      portal: "https://portal.azure.com", resource: "Azure Bot", appType: "SingleTenant",
      ...(requestUrl === undefined ? {} : { messagingEndpoint: requestUrl }), channels: ["Microsoft Teams"],
    },
    credentials: { appId: "Microsoft App ID", appSecret: "Client secret", tenantId: "App Tenant ID" },
    ...(app ? { teamsApp: { "manifest.json": app, icons: { "color.png": "192 x 192, full color", "outline.png": "32 x 32, white on transparent" } } } : {}),
  };
}
