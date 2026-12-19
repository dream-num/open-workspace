import type { PlatformManifestOptions } from "@open-workspace/core/chat-platform";

/** Only callback installations publish an Events API request URL (AGP-091). */
export function slackManifest({ appName, requestUrl, privateChannelMessages }: PlatformManifestOptions, socketMode = false) {
  const url = requestUrl === undefined ? undefined : URL.parse(requestUrl);
  if (!socketMode && (!url || url.protocol !== "https:" || url.username || url.password || url.hash)) {
    throw new Error("The Slack events URL must be HTTPS and contain no credentials or fragment.");
  }
  const scopes = ["app_mentions:read", "chat:write", "channels:read", "groups:read", "files:write", "reactions:read", "im:history"];
  const events = ["app_mention", "reaction_added", "message.im"];
  if (privateChannelMessages) {
    scopes.push("groups:history", "users:read");
    events.push("message.groups");
  }
  return {
    display_information: { name: appName },
    features: { bot_user: { display_name: appName }, app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false } },
    oauth_config: { scopes: { bot: scopes } },
    settings: {
      ...(socketMode && { socket_mode_enabled: true }),
      event_subscriptions: { ...(!socketMode && { request_url: requestUrl }), bot_events: events },
      // Interactivity can point at the same verified requestUrl so ow_feedback button clicks are handled alongside reaction_added events.
    },
  };
}
