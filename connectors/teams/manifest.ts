import type { PlatformManifestOptions } from "@open-workspace/core/chat-platform";

/** The newest app manifest version Microsoft documents (1.31). */
export const teamsManifestVersion = "1.31";
const schema = `https://developer.microsoft.com/json-schemas/teams/v${teamsManifestVersion}/MicrosoftTeams.schema.json`;
const localizationSchema = `https://developer.microsoft.com/json-schemas/teams/v${teamsManifestVersion}/MicrosoftTeams.Localization.schema.json`;
/** Raised whenever what this file writes changes, so that the app's version rises with it. */
const templateRevision = 3;
export const privateChannelScopes = ["ChannelSettings.Read.Group", "ChannelMember.Read.Group", "ChannelMessage.Read.Group"] as const;

const description = {
  short: "Your own Workspace Agent, in Teams",
  full: "Mention the bot in a channel or a group chat, or write to it directly, and your own Workspace Agent in Open Workspace answers in the conversation, with your own access. Link your account once when the bot asks. Changes it would make wait for your yes in Open Workspace.",
};
/** The app's texts in Chinese, a translation of `description` (Teams' localization file, language tag `zh`). */
const chinese = {
  short: "你自己的 Workspace Agent，就在 Teams 里",
  full: "在频道或群聊中提及机器人，或直接给它发消息，你在 Open Workspace 中的 Workspace Agent 会在对话中以你自己的权限回答。机器人第一次询问时关联一次你的账号即可。它要做的更改会先在 Open Workspace 中等待你的确认。",
};

/**
 * What an administrator sets up, in two places (AGP-091). In the Azure portal: an Azure Bot of the type single
 * tenant, its messaging endpoint and the Microsoft Teams channel, and the three values it issues, under the portal's
 * names. In Teams: the app, whose `manifest.json` this writes once the App ID is known, since it is the bot's id; the
 * administrator puts it in a zip with the two icons it names and uploads it.
 */
export function teamsManifest({ appName, installation, revision, requestUrl, privateChannelMessages }: PlatformManifestOptions) {
  const url = requestUrl === undefined ? undefined : URL.parse(requestUrl);
  if (requestUrl !== undefined && (!url || url.protocol !== "https:" || url.username || url.password || url.hash)) {
    throw new Error("The Teams messaging endpoint must be HTTPS and contain no credentials or fragment.");
  }
  const app = installation === undefined || !url ? undefined : {
    // Teams takes an upload as an update only when the version rose: it follows this file and the installation's last change.
    $schema: schema, manifestVersion: teamsManifestVersion, version: `1.${templateRevision}.${Math.max(0, Math.floor((revision ?? 0) / 1000))}`, id: installation,
    // The workspace has no pages of its own for these, so its address stands for all three; the administrator may replace them.
    developer: { name: appName.slice(0, 32), websiteUrl: url.origin, privacyUrl: url.origin, termsOfUseUrl: url.origin },
    name: { short: appName.slice(0, 30), full: appName.slice(0, 100) },
    description,
    localizationInfo: { defaultLanguageTag: "en", additionalLanguages: [{ languageTag: "zh", file: "zh.json" }] },
    icons: { color: "color.png", outline: "outline.png" },
    accentColor: "#1A73E8",
    bots: [{ botId: installation, scopes: ["personal", "team", "groupChat"], supportsFiles: false, isNotificationOnly: false }],
    ...(privateChannelMessages ? { supportsChannelFeatures: "tier1", webApplicationInfo: { id: installation }, authorization: { permissions: {
      resourceSpecific: privateChannelScopes.map(name => ({ name, type: "Application" })),
    } } } : {}),
    validDomains: [url.hostname],
  };
  return {
    azureBot: {
      portal: "https://portal.azure.com", resource: "Azure Bot", appType: "SingleTenant",
      ...(requestUrl === undefined ? {} : { messagingEndpoint: requestUrl }), channels: ["Microsoft Teams"],
    },
    credentials: { appId: "Microsoft App ID", appSecret: "Client secret", tenantId: "App Tenant ID" },
    ...(app ? { teamsApp: { "manifest.json": app,
      "zh.json": { $schema: localizationSchema, "name.short": app.name.short, "name.full": app.name.full, "description.short": chinese.short, "description.full": chinese.full },
      icons: { "color.png": "192 x 192, full color", "outline.png": "32 x 32, white on transparent" } } } : {}),
  };
}
