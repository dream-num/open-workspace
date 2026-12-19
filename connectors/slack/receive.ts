import type { PlatformDelivery, PlatformEvent, PlatformPrivateMessage } from "@open-workspace/core/chat-platform";
import { parseSlackStanceAction } from "./stances.ts";

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const id = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

export const directChannel = (value: unknown) => typeof value === "string" && /^D[A-Z0-9]+$/.test(value);

function envelope(delivery: PlatformDelivery) {
  try {
    const value: unknown = JSON.parse(delivery.rawBody);
    if (record(value)) return value;
  } catch {
    // Also support Slack Interactive `block_actions` delivered as `application/x-www-form-urlencoded` (`payload=<JSON>`).
    if (delivery.rawBody.startsWith("payload=") || delivery.rawBody.includes("&payload=")) {
      try {
        const params = new URLSearchParams(delivery.rawBody);
        const rawPayload = params.get("payload");
        if (rawPayload) {
          const parsed: unknown = JSON.parse(rawPayload);
          if (record(parsed)) return parsed;
        }
      } catch {
        // Unreadable form payload.
      }
    }
  }
  return undefined;
}

function blockActionFeedbackDeliveryId(value: Record<string, unknown>): string | undefined {
  if (value.type !== "block_actions") return undefined;
  if (id(value.trigger_id)) return `block_actions:${value.trigger_id}`;
  const team = record(value.team) ? value.team.id : undefined;
  const channel = record(value.channel) ? value.channel.id : undefined;
  const msg = record(value.message) ? value.message.ts : undefined;
  const user = record(value.user) ? value.user.id : undefined;
  const action = Array.isArray(value.actions) && record(value.actions[0]) ? value.actions[0] : undefined;
  const actionId = action?.action_id;
  const actionTs = action?.action_ts;
  if (id(team) && id(channel) && id(msg) && id(user) && id(actionId)) {
    return `block_actions:${team}:${channel}:${msg}:${user}:${actionId}:${id(actionTs) ? actionTs : ""}`;
  }
  return undefined;
}

export function slackInstallation(delivery: PlatformDelivery): string | undefined {
  const value = envelope(delivery);
  if (value?.type === "event_callback" && id(value.team_id)) return value.team_id;
  if (value?.type === "block_actions" && record(value.team) && id(value.team.id)) return value.team.id;
  return undefined;
}

export function slackDeliveryId(delivery: PlatformDelivery): string | undefined {
  const value = envelope(delivery);
  if (value?.type === "event_callback" && id(value.event_id)) return value.event_id;
  return value ? blockActionFeedbackDeliveryId(value) : undefined;
}

function reactionVerdict(reaction: unknown): "good" | "bad" | undefined {
  if (typeof reaction !== "string") return undefined;
  const normalized = reaction.trim().toLowerCase();
  if (normalized === "+1" || normalized === "thumbsup" || normalized === "white_check_mark") return "good";
  if (normalized === "-1" || normalized === "thumbsdown") return "bad";
  return undefined;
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
  if (value.type === "block_actions") {
    if (!botUserId) return { kind: "ignored", reason: "incomplete" };
    const team = record(value.team) ? value.team : undefined;
    const user = record(value.user) ? value.user : undefined;
    const channel = record(value.channel) ? value.channel : undefined;
    const msg = record(value.message) ? value.message : undefined;
    if (value.is_ext_shared_channel === true || channel?.is_ext_shared === true) {
      return { kind: "ignored", reason: "outside_installation" };
    }
    const installation = team?.id;
    const userTeam = user?.team_id === undefined ? installation : user.team_id;
    if (!id(installation) || !id(userTeam)) return { kind: "ignored", reason: "incomplete" };
    if (userTeam !== installation) return { kind: "ignored", reason: "outside_installation" };
    if (!user || !id(user.id)) return { kind: "ignored", reason: "incomplete" };
    if (user.id === botUserId) return { kind: "ignored", reason: "from_a_bot" };
    const deliveryId = blockActionFeedbackDeliveryId(value);
    if (!deliveryId || !channel || !id(channel.id) || !msg || !id(msg.ts)) return { kind: "ignored", reason: "incomplete" };
    const actions = Array.isArray(value.actions) ? value.actions.filter(record) : [];
    const parsedStance = parseSlackStanceAction(value, botUserId);
    if (parsedStance) {
      return { kind: "stance", stance: parsedStance };
    }
    const feedbackAction = actions.find((a) => a.block_id === "ow_feedback" || a.action_id === "ow_feedback_good" || a.action_id === "ow_feedback_bad");
    if (!feedbackAction) return { kind: "ignored", reason: "not_a_mention" };
    const verdict = feedbackAction.action_id === "ow_feedback_good" || feedbackAction.value === "good"
      ? "good"
      : (feedbackAction.action_id === "ow_feedback_bad" || feedbackAction.value === "bad" ? "bad" : undefined);
    if (!verdict) return { kind: "ignored", reason: "not_a_mention" };
    return {
      kind: "feedback",
      feedback: {
        installation,
        deliveryId,
        conversation: channel.id,
        platformMessageId: msg.ts,
        speaker: { platform: "slack", workspace: userTeam, user: user.id },
        verdict,
        ...(id(feedbackAction.action_id) ? { rawReaction: feedbackAction.action_id } : {}),
      },
    };
  }
  const { event, event_id: deliveryId, team_id: installation } = value;
  if (value.type !== "event_callback") return { kind: "ignored", reason: "not_a_mention" };
  if (!record(event)) return { kind: "ignored", reason: "incomplete" };
  if (event.type === "message" && event.subtype === "message_changed") return { kind: "ignored", reason: "edited" };
  if (event.type === "reaction_added") {
    const verdict = reactionVerdict(event.reaction);
    if (!verdict) return { kind: "ignored", reason: "not_a_mention" };
    if (!botUserId) return { kind: "ignored", reason: "incomplete" };
    if (value.is_ext_shared_channel === true) return { kind: "ignored", reason: "outside_installation" };
    if (event.user === botUserId) return { kind: "ignored", reason: "from_a_bot" };
    if (!id(event.user)) return { kind: "ignored", reason: "incomplete" };
    const workspace = event.user_team === undefined ? installation : event.user_team;
    if (!id(installation) || !id(workspace)) return { kind: "ignored", reason: "incomplete" };
    if (workspace !== installation || (event.team !== undefined && event.team !== installation)) return { kind: "ignored", reason: "outside_installation" };
    const item = record(event.item) ? event.item : undefined;
    if (!item || item.type !== "message" || !id(item.channel) || !id(item.ts) || !id(deliveryId)) {
      return { kind: "ignored", reason: "incomplete" };
    }
    return {
      kind: "feedback",
      feedback: {
        installation,
        deliveryId,
        conversation: item.channel,
        platformMessageId: item.ts,
        speaker: { platform: "slack", workspace, user: event.user },
        verdict,
        rawReaction: String(event.reaction),
      },
    };
  }
  const direct = event.type === "message" && event.channel_type === "im" && directChannel(event.channel) && event.subtype === undefined;
  if (!direct && event.type !== "app_mention") return { kind: "ignored", reason: "not_a_mention" };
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
  if (workspace !== installation || (event.team !== undefined && event.team !== installation)) return { kind: "ignored", reason: "outside_installation" };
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
    conversation: event.channel, thread, deliveryId, sentAt: time, ...(direct && { directMessage: true }),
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
