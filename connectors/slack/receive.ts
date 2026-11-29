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

const messageStamp = (value: unknown): value is string => typeof value === "string" && /^\d{1,12}\.\d{6}$/.test(value);

/** Only signed human private posts, their own edits, and Slack's tombstones enter a paired channel. */
export function readSlackPrivateMessage(delivery: PlatformDelivery, botUserId?: string): PlatformPrivateMessage | undefined {
  const body = envelope(delivery);
  if (!botUserId || body?.type !== "event_callback" || body.is_ext_shared_channel !== false || !id(body.event_id)) return;
  const team = body.team_id, event = body.event;
  if (!id(team) || !/^T[A-Z0-9]+$/.test(team) || !record(event) || event.type !== "message" || !id(event.channel) || !/^[CG][A-Z0-9]+$/.test(event.channel)) return;
  const changing = event.subtype === "message_changed" || event.subtype === "message_deleted";
  // Slack's hidden revision events may omit channel_type. The saved private target is checked live for every write.
  if (event.channel_type !== "group" && !(changing && event.channel_type === undefined)) return;
  if (event.team !== undefined && event.team !== team || event.user_team !== undefined && event.user_team !== team) return;
  const address = { installation: team, conversation: event.channel };
  if (event.subtype === "message_deleted") {
    const original = event.deleted_ts, revision = event.event_ts ?? event.ts;
    if (!messageStamp(original) || !messageStamp(revision) || !id(event.channel)) return;
    const sequence = Number(revision.replace(".", ""));
    if (!Number.isSafeInteger(sequence) || sequence <= Number(original.replace(".", ""))) return;
    return { ...address, message: original, change: "remove", sequence, sentAt: Math.floor(sequence / 1000), text: "" };
  }
  const post = changing ? event.message : event;
  if (!record(post) || ["subtype", "bot_id", "app_id", "hidden", "files", "attachments"].some(key => key in post)) return;
  if (post.user_team !== undefined && post.user_team !== team || post.team !== undefined && post.team !== team) return;
  if (!id(post.user) || !/^[UW][A-Z0-9]+$/.test(post.user) || post.user === botUserId) return;
  if (typeof post.text !== "string" || !post.text.trim() || !messageStamp(post.ts)) return;
  const thread = post.thread_ts;
  if (thread !== undefined && (!messageStamp(thread) || BigInt(thread.replace(".", "")) > BigInt(post.ts.replace(".", "")))) return;
  const common = { ...address, message: post.ts, ...(thread && thread !== post.ts && { thread }),
    speaker: { platform: "slack", workspace: team, user: post.user }, text: post.text };
  if (!changing) {
    const time = sentAt(post.ts);
    if (time !== undefined && !("edited" in post)) return { ...common, sentAt: time };
    return;
  }
  const edited = post.edited;
  if (!record(edited) || edited.user !== post.user || !messageStamp(edited.ts)) return;
  const sequence = Number(edited.ts.replace(".", ""));
  if (!Number.isSafeInteger(sequence) || sequence <= Number(post.ts.replace(".", ""))) return;
  return { ...common, change: "edit", sequence, sentAt: Math.floor(sequence / 1000) };
}
