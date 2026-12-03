import type { PlatformRequest } from "@open-workspace/core/chat-platform";
import { botToken, botUserId, channelId, guildId, speakerId } from "@open-workspace/connector-discord/testing";
import { slackConnector, slackSupport } from "@open-workspace/connector-slack";
import type { ChatPlatform } from "@open-workspace/server-core/chat-platforms";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";

import { teamsGraphFixture } from "./testing-teams-channel.ts";

const address = "https://chat-platform.invalid/api";
const request = (body: object = {}): PlatformRequest => ({ kind: "request", method: "POST", url: address, authorization: "bearer", headers: {}, body: JSON.stringify(body) });

/** The testing server verifies signed deliveries and keeps all fixture sends in process. */
export const browserChatPlatform: ChatPlatform = {
  platform: "test-chat", supports: slackSupport,
  conversations: {
    name: "Fixture Chat", can: { post: true, threadReply: false, edit: false, mentions: true, ordinaryMessages: false, directMessages: false, files: false },
    members: {
      list: (conversation, cursor) => request({ members: conversation, cursor }),
      read: response => response.status === 200 ? JSON.parse(response.body) : { failed: "missing_permission" },
    },
    link: () => undefined, accepts: conversation => conversation === "fixture-orders",
    describe: conversation => request({ describe: conversation }),
    described: response => response.status === 200 && JSON.parse(response.body).name === "Orders" ? { name: "Orders", internalRoster: true } : { failed: "not_in_conversation" },
  },
  installation(delivery) {
    const event = slackConnector("test-bot").read(delivery);
    return event.kind === "mention" ? event.mention.installation : undefined;
  },
  connect(bot) {
    const connector = slackConnector(bot);
    // Every fixture request goes to the stand-in's address, so that is the origin the sender holds them to.
    return { ...connector, platform: "test-chat", origins: [new URL(address).origin], identify: request,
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

/**
 * Discord-shaped webhook addresses the testing server answers itself, for the page's tests of chat targets (BR2): one
 * that takes a post, and one whose webhook was removed. No other webhook is answered here.
 */
export const fixtureWebhooks = {
  accepting: "https://discord.com/api/webhooks/100000000000000001/test-fixture-accepting",
  removed: "https://discord.com/api/webhooks/100000000000000002/test-fixture-removed",
};

export function chatFixtureTransport(outside: GuardedOutsideTransport): GuardedOutsideTransport {
  const privatePosts = new Set<string>(), teams = teamsGraphFixture();
  return incoming => {
    const graph = teams.transport(incoming);
    if (graph) return Promise.resolve(graph);
    // Only the synthetic Discord installation can reach these read-only fixture endpoints.
    if (incoming.headers.authorization === "Bot " + botToken && incoming.url.startsWith("https://discord.com/api/v10/")) {
      const path = new URL(incoming.url).pathname.slice("/api/v10".length);
      const bodies: Record<string, object> = {
        "/users/@me": { id: botUserId, bot: true },
        ["/channels/" + channelId]: { id: channelId, guild_id: guildId, type: 0, name: "sales" },
        [`/channels/${channelId}/permissions/member/${speakerId}`]: { permissions: "1024" },
      };
      const body = incoming.method === "GET" && bodies[path];
      return Promise.resolve(body ? { status: 200, body: JSON.stringify(body) } : { status: 404, body: "{}" });
    }
    const webhook = incoming.url.split("?")[0];
    // The browser uses the real Slack connector and its signed callback. Its synthetic bearer can only reach these fixtures.
    if (incoming.headers.authorization === "Bearer test-private-channel-browser") {
      const url = new URL(incoming.url);
      let body: object = { ok: false, error: "channel_not_found" };
      if (url.origin === "https://slack.com" && url.pathname === "/api/auth.test") body = { ok: true, user_id: "UBR9BOT", bot_id: "BBR9BOT" };
      if (url.origin === "https://slack.com" && url.pathname === "/api/conversations.info" && url.searchParams.get("channel") === "GBR9BOARD")
        body = { ok: true, channel: { id: "GBR9BOARD", name: "review-board", context_team_id: "TBR9TEAM", is_private: true,
          is_im: false, is_mpim: false, is_archived: false, is_member: true, is_shared: false, is_ext_shared: false } };
      if (url.origin === "https://slack.com" && url.pathname === "/api/conversations.members" && url.searchParams.get("channel") === "GBR9BOARD")
        body = { ok: true, members: ["UBR9VISITOR", "UBR9PEER"] };
      if (url.origin === "https://slack.com" && url.pathname === "/api/chat.postMessage" && incoming.method === "POST") {
        const sent = JSON.parse(incoming.body);
        if (sent.channel === "GBR9BOARD" && /^\d+\.\d{6}$/.test(sent.thread_ts)) {
          const ts = (Date.now() / 1000).toFixed(6);
          privatePosts.add(ts); body = { ok: true, ts };
        }
      }
      if (url.origin === "https://slack.com" && ["/api/chat.update", "/api/chat.delete"].includes(url.pathname) && incoming.method === "POST") {
        const { channel, ts } = JSON.parse(incoming.body);
        if (channel === "GBR9BOARD" && privatePosts.has(ts)) {
          if (url.pathname === "/api/chat.delete") privatePosts.delete(ts);
          body = { ok: true, channel, ts };
        }
      }
      if (url.origin === "https://slack.com" && url.pathname === "/api/users.info" && ["UBR9VISITOR", "UBR9PEER"].includes(url.searchParams.get("user") ?? "")) {
        const user = url.searchParams.get("user");
        body = { ok: true, user: { id: user, team_id: "TBR9TEAM", is_bot: false, deleted: false,
          profile: { display_name: user === "UBR9PEER" ? "Robin Lane" : "Alex Stone" } } };
      }
      return Promise.resolve({ status: 200, body: JSON.stringify(body) });
    }
    if (webhook === fixtureWebhooks.accepting) return Promise.resolve({ status: 200, body: JSON.stringify({ id: "1" }) });
    if (webhook === fixtureWebhooks.removed) return Promise.resolve({ status: 404, body: JSON.stringify({ message: "Unknown Webhook", code: 10015 }) });
    if (incoming.url !== address) return outside(incoming);
    const query = JSON.parse(incoming.body);
    if ((query.members || query.describe) && incoming.headers.authorization === "Bearer test-revoked") return Promise.resolve({ status: 403, body: "{}" });
    if (query.members === "fixture-orders") {
      const page = query.cursor === "second" ? { members: ["Grace"] } : { members: ["Ada"], next: "second" };
      return Promise.resolve({ status: 200, body: JSON.stringify(page) });
    }
    if (query.describe === "fixture-orders") return Promise.resolve({ status: 200, body: JSON.stringify({ name: "Orders" }) });
    const body = incoming.headers.authorization === "Bearer test-revoked" ? { ok: false, error: "token_revoked" } :
      { ok: true, bot_id: "test-app-bot", user_id: "test-bot", ts: "123.45" };
    return Promise.resolve({ status: 200, body: JSON.stringify(body) });
  };
}
