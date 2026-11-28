import type { PlatformDelivery, PlatformEvent } from "@open-workspace/core/chat-platform";
import { id, projectNumber, record, spaceName, userName, within } from "./json.ts";
import { bearerToken, eventOf, eventTime } from "./token.ts";

export const googleChatPlatform = "googlechat";

/** The project the token was issued for, which `verify` checked against the installation's project number. */
export function googleChatInstallation(delivery: PlatformDelivery): string | undefined {
  const audience = bearerToken(delivery)?.claims.aud;
  return typeof audience === "string" && projectNumber.test(audience) ? audience : undefined;
}

/**
 * A message is taken once by its resource name, `spaces/…/messages/…`, which names it in Google Chat for good. An
 * event without a message (the app added to or removed from a space) is taken once by its type, its space and its
 * time; a line break occurs in none of them.
 */
export function googleChatDeliveryId(delivery: PlatformDelivery): string | undefined {
  const event = eventOf(delivery);
  if (!event) return undefined;
  const message = record(event.message) ? event.message : undefined;
  if (message && id(message.name) && !/\s/.test(message.name)) return message.name;
  const space = record(event.space) ? event.space.name : undefined;
  return id(event.type) && id(space) && typeof event.eventTime === "string" && ![event.type, space, event.eventTime].some(part => /\n/.test(part))
    ? event.type + "\n" + space + "\n" + event.eventTime : undefined;
}

/** A direct message between one person and the app: `spaceType`, or the deprecated `type` that older events carry. */
export function directMessage(space: Record<string, unknown>): boolean {
  return space.spaceType === "DIRECT_MESSAGE" || space.type === "DM" || space.singleUserBotDm === true;
}

/** A space or group chat that admits people of other companies (Google Chat's external spaces), as Slack Connect is refused. */
const external = (space: Record<string, unknown>) => space.externalUserAllowed === true;

/** A named space, the only kind where a reply may name its thread (`messageReplyOption`: "Supported only in named spaces"). */
function named(space: Record<string, unknown>): boolean {
  if (space.spaceType !== undefined) return space.spaceType === "SPACE";
  return space.type === "ROOM" && space.singleUserBotDm !== true;
}

/** Whether the message mentions a Chat app: a `USER_MENTION` annotation of a user of type `BOT`. */
function mentionsApp(message: Record<string, unknown>): boolean {
  if (!Array.isArray(message.annotations)) return false;
  return message.annotations.some(annotation => record(annotation) && annotation.type === "USER_MENTION" && record(annotation.userMention)
    && record(annotation.userMention.user) && annotation.userMention.user.type === "BOT");
}

/**
 * A Chat app that is not a Google Workspace add-on receives `MESSAGE` when someone mentions it in a space or writes
 * to it in a direct message, and `ADDED_TO_SPACE` with the message when the mention added it to the space ("Receive
 * and respond to interaction events"). Either is read as a mention; everything else is ignored with its reason.
 */
export function readGoogleChat(delivery: PlatformDelivery): PlatformEvent {
  const event = eventOf(delivery);
  if (!event) return { kind: "ignored", reason: "unreadable" };
  const message = record(event.message) ? event.message : undefined;
  if (event.type !== "MESSAGE" && !(event.type === "ADDED_TO_SPACE" && message)) return { kind: "ignored", reason: "not_a_mention" };
  const installation = googleChatInstallation(delivery);
  const { user, space } = event;
  if (!message || !record(user) || !record(space) || !installation) return { kind: "ignored", reason: "incomplete" };
  const sender = record(message.sender) ? message.sender : undefined;
  if (user.type === "BOT" || sender?.type === "BOT") return { kind: "ignored", reason: "from_a_bot" };
  if (user.type !== "HUMAN" || !id(user.name) || !userName.test(user.name) || (sender && sender.name !== user.name)) return { kind: "ignored", reason: "incomplete" };
  // A person is of a company by their Google Workspace domain, which `verify` held to the installation's. A space that
  // admits other companies' people is refused whole, as Slack Connect is: who may read the answer there is not the company's to say.
  if (!id(user.domainId) || external(space) || (record(message.space) && external(message.space))) return { kind: "ignored", reason: "outside_installation" };
  if (!id(space.name) || !spaceName.test(space.name) || !within(space.name, "messages", message.name)) return { kind: "ignored", reason: "incomplete" };
  // A slash command is the app's own command, which this one does not declare.
  if (message.slashCommand !== undefined) return { kind: "ignored", reason: "not_a_mention" };
  const direct = directMessage(space);
  // In a direct message everything is written to the app. In a space or a group chat it is sent only a mention of it.
  if (!direct && !mentionsApp(message)) return { kind: "ignored", reason: "not_a_mention" };
  const threadName = record(message.thread) && message.thread.name !== undefined ? message.thread.name : undefined;
  if (threadName !== undefined && !within(space.name, "threads", threadName)) return { kind: "ignored", reason: "incomplete" };
  // Outside a named space an answer is a message of its own: the Chat API takes a thread there only in named spaces.
  const thread = named(space) ? threadName : undefined;
  // `argumentText` is the text with the app's mentions taken out; a message without it is read from its text.
  const text = typeof message.argumentText === "string" ? message.argumentText : message.text;
  const sentAt = typeof message.createTime === "string" ? Date.parse(message.createTime) : eventTime(event);
  if (typeof text !== "string" || sentAt === undefined || !Number.isSafeInteger(sentAt)) return { kind: "ignored", reason: "incomplete" };
  // The speaker is their Google user id in their domain. Their name and address are not read (AGP-060).
  return { kind: "mention", mention: {
    installation, speaker: { platform: googleChatPlatform, workspace: user.domainId, user: user.name },
    text: text.trim(), conversation: space.name, ...(thread === undefined ? {} : { thread }), deliveryId: message.name, sentAt,
  } };
}
