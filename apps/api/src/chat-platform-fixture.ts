import type { PlatformRequest } from "@open-workspace/core/chat-platform";
import { slackConnector, slackSupport } from "@open-workspace/connector-slack";
import type { ChatPlatform } from "@open-workspace/server-core/chat-platforms";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";

const address = "https://chat-platform.invalid/api";
const request = (body: object = {}): PlatformRequest => ({ kind: "request", method: "POST", url: address, authorization: "bearer", headers: {}, body: JSON.stringify(body) });

/** The testing server verifies signed deliveries and keeps all fixture sends in process. */
export const browserChatPlatform: ChatPlatform = {
  platform: "test-chat", supports: slackSupport,
  installation(delivery) {
    const event = slackConnector("test-bot").read(delivery);
    return event.kind === "mention" ? event.mention.installation : undefined;
  },
  connect(bot) {
    const connector = slackConnector(bot);
    // Every fixture request goes to the stand-in's address, so that is the origin the sender holds them to.
    return { ...connector, platform: "test-chat", origin: new URL(address).origin, identify: request,
      answer(reply) {
        const built = connector.answer(reply);
        return built.kind === "unsupported" ? built : request(reply);
      },
      private: (target, speaker, text) => request({ ...target, speaker, text }), state: request,
      read(delivery) {
        const event = connector.read(delivery);
        if (event.kind === "mention") event.mention.speaker.platform = "test-chat";
        return event;
      },
      manifest: ({ appName, requestUrl }) => ({ appName, requestUrl }) };
  },
};

export function chatFixtureTransport(outside: GuardedOutsideTransport): GuardedOutsideTransport {
  return incoming => {
    if (incoming.url !== address) return outside(incoming);
    const body = incoming.headers.authorization === "Bearer test-revoked" ? { ok: false, error: "token_revoked" } :
      { ok: true, bot_id: "test-app-bot", user_id: "test-bot", ts: "123.45" };
    return Promise.resolve({ status: 200, body: JSON.stringify(body) });
  };
}
