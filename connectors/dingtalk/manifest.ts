import type { PlatformManifestOptions } from "@open-workspace/core/chat-platform";

/**
 * The permissions the app asks for, by the names DingTalk's pages give them: sending as the robot, to groups and to
 * people; the robot query that identifies it, which reads and changes nothing else; and reading a group's basic
 * information, for the query of its members that asks whether a speaker is in it.
 */
export const dingtalkPermissions = ["Permission to send messages from an internal bot", "Robot.SingleChat.ReadWrite", "qyapi_chat_read"] as const;

/**
 * DingTalk's developer console takes no file for a whole app, so this is what an administrator enters there, in the
 * console's own order, and under which name the console shows each credential the installation asks for (AGP-091).
 */
export function dingtalkManifest({ appName, requestUrl }: PlatformManifestOptions) {
  // The address is known once the robot code is entered. Until then the rest of the configuration still applies.
  const url = requestUrl === undefined ? undefined : URL.parse(requestUrl);
  if (requestUrl !== undefined && (!url || url.protocol !== "https:" || url.username || url.password || url.hash)) {
    throw new Error("The DingTalk message receiving address must be HTTPS and contain no credentials or fragment.");
  }
  return {
    console: "https://open-dev.dingtalk.com",
    app: { type: "internal", name: appName },
    robot: {
      name: appName,
      // DingTalk posts each message to the address and signs its time with the app's Client Secret.
      receiving: { mode: "http", ...(requestUrl === undefined ? {} : { address: requestUrl }) },
      publish: "required",
    },
    permissions: [...dingtalkPermissions],
    release: "required",
    credentials: { clientId: "Client ID", clientSecret: "Client Secret", robotCode: "RobotCode" },
  };
}
