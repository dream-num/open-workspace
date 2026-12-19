import { holdChatSocket, type KeptChatConnection } from "@open-workspace/server-core/chat-platforms";
import { responseData, slackOrigin } from "./requests.ts";

/** Socket Mode authenticates the connection with the app-level token. Only Web API calls use the bot token. */
export const slackSocket: KeptChatConnection = {
  async hold(session) {
    const { appToken } = session.credentials;
    if (!appToken || !session.bootstrap) return { reason: "rejected" };
    const response = await session.bootstrap({
      method: "POST", url: slackOrigin + "/api/apps.connections.open",
      headers: { authorization: "Bearer " + appToken, "content-type": "application/x-www-form-urlencoded" }, body: "",
    });
    if (response.status === 429) return { reason: "rate_limited" };
    if (response.status !== 200) return { reason: "unreachable" };
    const answer = responseData(response);
    if ("failed" in answer || typeof answer.data.url !== "string") return { reason: "rejected" };
    return holdChatSocket(session, answer.data.url, ["slack.com"], ({ send, end, timeout }) => {
      let app: string | undefined;
      return {
        async frame(data) {
          if (typeof data !== "string") return end("rejected");
          const message = JSON.parse(data);
          if (message.type === "disconnect") return end("dropped");
          if (message.type === "hello") {
            app = message.connection_info?.app_id;
            if (typeof app !== "string" || !app) return end("rejected");
            // Slack rotates sockets periodically. Reopen a silent connection even if a disconnect was lost.
            const seconds = Number(message.debug_info?.approximate_connection_time);
            timeout((seconds > 0 && seconds < 86400 ? seconds + 60 : 3600) * 1000, () => end("dropped"));
            await session.connected("");
            return;
          }
          if (!app || typeof message.envelope_id !== "string") return end("rejected");
          const acknowledge = () => send(JSON.stringify({ envelope_id: message.envelope_id }));
          const payload = message.payload;
          if (message.type !== "events_api" && message.type !== "interactive") return acknowledge();
          const team = payload?.team_id ?? payload?.team?.id;
          if (team !== session.installation || payload?.api_app_id !== app) return end("another_application");
          // App-level and bot tokens can belong to two different apps in the same workspace.
          if (session.botUserId && Array.isArray(payload.authorizations) && !payload.authorizations.some(
            (entry: { is_bot?: boolean; user_id?: string }) => entry?.is_bot === true && entry.user_id === session.botUserId,
          )) return end("another_application");
          await session.deliver({ rawBody: JSON.stringify(payload), headers: {} }, "", acknowledge);
        },
      };
    });
  },
};
