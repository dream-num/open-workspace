import type { PlatformRequest } from "@open-workspace/core/chat-platform";
import { slackConnector, slackSupport } from "@open-workspace/connector-slack";
import type { ChatPlatform } from "@open-workspace/server-core/chat-platforms";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";

const address = "https://chat-platform.invalid/api";
const request = (): PlatformRequest => ({ kind: "request", method: "POST", url: address, authorization: "bearer", headers: {}, body: "{}" });

/** The shared browser server accepts signed challenges and keeps all fixture sends in process. */
export const browserChatPlatform: ChatPlatform = {
  platform: "test-chat", supports: slackSupport, installation: () => undefined,
  connect: () => ({ ...slackConnector(), platform: "test-chat", identify: request, answer: request, private: request, state: request,
    manifest: ({ appName, requestUrl }) => ({ appName, requestUrl }) }),
};

export function chatFixtureTransport(outside: GuardedOutsideTransport): GuardedOutsideTransport {
  return incoming => {
    if (incoming.url !== address) return outside(incoming);
    const body = incoming.headers.authorization === "Bearer test-revoked" ? { ok: false, error: "token_revoked" } :
      { ok: true, bot_id: "test-app-bot", user_id: "test-bot", ts: "123.45" };
    return Promise.resolve({ status: 200, body: JSON.stringify(body) });
  };
}
