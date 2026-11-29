import type { PlatformDelivery, PlatformEvent, PlatformPrivateMessage } from "@open-workspace/core/chat-platform";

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

export function slackInstallation(delivery: PlatformDelivery): string | undefined {
  const value = envelope(delivery);
  return value?.type === "event_callback" && id(value.team_id) ? value.team_id : undefined;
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

export function readSlack(delivery: PlatformDelivery, botUserId?: string): PlatformEvent {
  const value = envelope(delivery);
  if (!value) return { kind: "ignored", reason: "unreadable" };
  if (value.type === "url_verification") {
    return id(value.challenge) ? { kind: "challenge", challenge: value.challenge } : { kind: "ignored", reason: "incomplete" };
  }
  const { event, event_id: deliveryId, team_id: installation } = value;
  if (value.type !== "event_callback") return { kind: "ignored", reason: "not_a_mention" };
  if (!record(event)) return { kind: "ignored", reason: "incomplete" };
  if (event.type === "message" && event.subtype === "message_changed") return { kind: "ignored", reason: "edited" };
  if (event.type !== "app_mention") return { kind: "ignored", reason: "not_a_mention" };
  if (!botUserId) return { kind: "ignored", reason: "incomplete" };
  if (value.is_ext_shared_channel === true) return { kind: "ignored", reason: "outside_installation" };
  if ("bot_id" in event || event.user === botUserId || event.subtype === "bot_message") {
    return { kind: "ignored", reason: "from_a_bot" };
  }
  if ("edited" in event || event.subtype === "message_changed") return { kind: "ignored", reason: "edited" };
  // Slack leaves `user_team` out of an ordinary mention. A channel that is not shared with another organization
  // holds only the installing team's people, and a shared one was refused above, so absence means the installation.
  const workspace = event.user_team === undefined ? installation : event.user_team;
  if (!id(installation) || !id(workspace)) return { kind: "ignored", reason: "incomplete" };
  if (workspace !== installation) return { kind: "ignored", reason: "outside_installation" };
  if (value.is_ext_shared_channel !== undefined && typeof value.is_ext_shared_channel !== "boolean") {
    return { kind: "ignored", reason: "incomplete" };
  }
  const thread = event.thread_ts === undefined ? event.ts : event.thread_ts;
  const time = sentAt(event.ts);
  if (!id(deliveryId) || !id(event.user) || !id(event.channel) || !id(thread) || time === undefined || typeof event.text !== "string") {
    return { kind: "ignored", reason: "incomplete" };
  }
  return { kind: "mention", mention: {
    installation, speaker: { platform: "slack", workspace, user: event.user }, text: event.text,
    conversation: event.channel, thread, deliveryId, sentAt: time,
  } };
}

/** Ordinary private-channel text is separate from bot mentions, edits and file events. */
export function readSlackPrivateMessage(delivery: PlatformDelivery, botUserId?: string): PlatformPrivateMessage | undefined {
  const body = envelope(delivery);
  if (!botUserId || body?.type !== "event_callback" || body.is_ext_shared_channel !== false || !id(body.event_id)) return;
  const team = body.team_id;
  const event = body.event;
  if (!id(team) || !/^T[A-Z0-9]+$/.test(team) || !record(event) || event.type !== "message" || event.channel_type !== "group") return;
  if (["subtype", "edited", "bot_id", "app_id", "hidden", "files", "attachments"].some(key => key in event)) return;
  if (event.user_team !== undefined && event.user_team !== team || event.team !== undefined && event.team !== team) return;
  if (!id(event.user) || !/^[UW][A-Z0-9]+$/.test(event.user) || event.user === botUserId || !id(event.channel) || !/^[CG][A-Z0-9]+$/.test(event.channel)) return;
  if (typeof event.text !== "string" || !event.text.trim() || !id(event.ts) || !/^\d{1,12}\.\d{6}$/.test(event.ts)) return;
  const time = sentAt(event.ts);
  if (time === undefined) return;
  const thread = event.thread_ts;
  if (thread !== undefined && (typeof thread !== "string" || !/^\d{1,12}\.\d{6}$/.test(thread) || BigInt(thread.replace(".", "")) > BigInt(event.ts.replace(".", "")))) return;
  return { installation: team, conversation: event.channel, message: event.ts, ...(thread && thread !== event.ts && { thread }),
    speaker: { platform: "slack", workspace: team, user: event.user }, text: event.text, sentAt: time };
}
