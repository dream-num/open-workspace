import type { PlatformManifestOptions } from "@open-workspace/core/chat-platform";

/** The administrator supplies the full public Events API request URL (AGP-091). */
export function slackManifest({ appName, requestUrl, privateChannelMessages }: PlatformManifestOptions) {
  // Slack's installation is named when it is created, so its address is always known here.
  const url = requestUrl === undefined ? undefined : URL.parse(requestUrl);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error("The Slack events URL must be HTTPS and contain no credentials or fragment.");
  }
  const scopes = ["app_mentions:read", "chat:write", "channels:read", "groups:read", "files:write", "reactions:read"];
  const events = ["app_mention", "reaction_added"];
  if (privateChannelMessages) {
    scopes.push("groups:history", "users:read");
    events.push("message.groups");
  }
  return {
    display_information: { name: appName },
    features: { bot_user: { display_name: appName } },
    oauth_config: { scopes: { bot: scopes } },
    settings: {
      event_subscriptions: { request_url: requestUrl, bot_events: events },
      // Interactivity can point at the same verified requestUrl so ow_feedback button clicks are handled alongside reaction_added events.
    },
  };
}
