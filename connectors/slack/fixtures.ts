import { createHmac } from "node:crypto";
import type { PlatformDelivery } from "@open-workspace/core/chat-platform";

export const testSecret = "test-signing-secret";
/** A value for each credential the connector declares. */
export const testCredentials = { signingSecret: testSecret, botToken: "test-bot-token" };
export const now = 1_800_000_000_000;

export function signed(rawBody: string, timestamp = String(now / 1000), secret = testSecret): PlatformDelivery {
  const digest = createHmac("sha256", secret).update(`v0:${timestamp}:`).update(rawBody).digest("hex");
  return { headers: { "X-Slack-Signature": `v0=${digest}`, "X-Slack-Request-Timestamp": timestamp }, rawBody };
}

export const botUserId = "test-bot-user";
export const mention = {
  type: "event_callback", team_id: "test-team", event_id: "test-delivery", is_ext_shared_channel: false,
  event: { type: "app_mention", user: "test-speaker", user_team: "test-team", channel: "test-channel", ts: "1800000000.123999", text: "<@test-bot-user> hello" },
};
