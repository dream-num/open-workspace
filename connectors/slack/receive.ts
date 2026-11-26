import type { PlatformDelivery, PlatformEvent } from "@open-workspace/core/chat-platform";

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const id = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

function envelope(delivery: PlatformDelivery) {
  try {
    const value: unknown = JSON.parse(delivery.rawBody);
    if (record(value)) return value;
  } catch {
    // A signed delivery may still have an unreadable body.
  }
  return undefined;
}

export function slackDeliveryId(delivery: PlatformDelivery): string | undefined {
  const value = envelope(delivery);
  return value?.type === "event_callback" && id(value.event_id) ? value.event_id : undefined;
}

function sentAt(ts: unknown): number | undefined {
  if (typeof ts !== "string") return undefined;
  const parts = /^(\d+)\.(\d+)$/.exec(ts);
  if (!parts) return undefined;
  const milliseconds = Number(parts[1]) * 1000 + Number(parts[2].slice(0, 3).padEnd(3, "0"));
  return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
}

export function readSlack(delivery: PlatformDelivery, botUserId: string): PlatformEvent {
  const value = envelope(delivery);
  if (!value) return { kind: "ignored", reason: "Invalid Slack envelope." };
  if (value.type === "url_verification" && id(value.challenge)) return { kind: "challenge", challenge: value.challenge };
  const { event, event_id: deliveryId, team_id: workspace } = value;
  if (value.type !== "event_callback" || !record(event) || event.type !== "app_mention") {
    return { kind: "ignored", reason: "Not an app mention." };
  }
  if ("bot_id" in event || event.user === botUserId || event.subtype === "bot_message") return { kind: "ignored", reason: "Bot mention." };
  if ("edited" in event || event.subtype === "message_changed") return { kind: "ignored", reason: "Edited message." };
  const thread = event.thread_ts === undefined ? event.ts : event.thread_ts;
  const time = sentAt(event.ts);
  if (!id(deliveryId) || !id(workspace) || !id(event.user) || !id(event.channel) || !id(thread) || time === undefined || typeof event.text !== "string") {
    return { kind: "ignored", reason: "Incomplete Slack mention." };
  }
  return { kind: "mention", mention: {
    speaker: { platform: "slack", workspace, user: event.user }, text: event.text,
    conversation: event.channel, thread, deliveryId, sentAt: time,
  } };
}
