import type { PlatformManifestOptions } from "@open-workspace/core/chat-platform";

/** The administrator supplies the full public Events API request URL (AGP-091). */
export function slackManifest({ appName, requestUrl }: PlatformManifestOptions) {
  const url = URL.parse(requestUrl);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error("The Slack events URL must be HTTPS and contain no credentials or fragment.");
  }
  return {
    display_information: { name: appName },
    features: { bot_user: { display_name: appName } },
    oauth_config: { scopes: { bot: ["app_mentions:read", "chat:write"] } },
    settings: { event_subscriptions: { request_url: requestUrl, bot_events: ["app_mention"] } },
  };
}
