import { createHmac, timingSafeEqual } from "node:crypto";
import type { PlatformCredentials, PlatformDelivery, PlatformEvent } from "@open-workspace/core/chat-platform";

/*
 * What Discord delivers comes over the Gateway, a WebSocket the workspace opened with the bot token, and not to an
 * address of the workspace. The connection seals each message it hands on with the installation's credentials, so
 * that the receiver takes it as it takes any platform's delivery: it verifies the seal, reads, claims once by the
 * message's id. Nothing that did not come over a connection opened with this installation's token verifies.
 */

export const sealHeaders = { application: "x-discord-gateway-application", time: "x-discord-gateway-time", scope: "x-discord-gateway-scope", seal: "x-discord-gateway-seal" } as const;
/**
 * Where the connection placed a message: `inside` one of the installation's servers, or a direct message from a member
 * of one; `outside`, in another server; `unknown`, a direct message from someone it found in none of them.
 */
export type DeliveryScope = "inside" | "outside" | "unknown";
const scopes: readonly string[] = ["inside", "outside", "unknown"];

/** The servers an installation answers in: the ids of its `guildIds` credential, separated by commas or spaces. */
export const guildsOf = (credentials: { guildIds?: string }) => (credentials.guildIds ?? "").split(/[\s,]+/).filter(id => /^\d{1,20}$/.test(id));
/** Five minutes either way, the window of the workspace's other signed deliveries (Slack's). */
const windowMs = 5 * 60_000;

const digest = (token: string, time: string, application: string, scope: string, rawBody: string) =>
  createHmac("sha256", token).update(`v1:${time}:${application}:${scope}:`).update(rawBody).digest();

function header(delivery: PlatformDelivery, name: string) {
  const found = Object.entries(delivery.headers).filter(([key]) => key.toLowerCase() === name);
  if (found.length !== 1) return undefined;
  const value = found[0][1];
  return typeof value === "string" ? value : undefined;
}

/** What the connection hands on: the frame as it came, sealed for this application at the time it was received. */
export function sealDelivery(rawBody: string, credentials: PlatformCredentials, at: number, scope: DeliveryScope = "inside"): PlatformDelivery {
  const application = credentials.applicationId, token = credentials.botToken;
  if (!application || !token) throw new Error("A Discord connection needs the application id and the bot token.");
  const time = String(at);
  return { headers: { [sealHeaders.application]: application, [sealHeaders.time]: time, [sealHeaders.scope]: scope,
    [sealHeaders.seal]: digest(token, time, application, scope, rawBody).toString("hex") }, rawBody };
}

export function verifyDiscord(delivery: PlatformDelivery, credentials: PlatformCredentials, now: number) {
  const application = credentials.applicationId, token = credentials.botToken;
  if (!application || !token) return false;
  const named = header(delivery, sealHeaders.application), time = header(delivery, sealHeaders.time), seal = header(delivery, sealHeaders.seal);
  const scope = header(delivery, sealHeaders.scope);
  if (named !== application || !time || !/^\d{1,16}$/.test(time) || !seal || !/^[0-9a-f]{64}$/i.test(seal) || !scope || !scopes.includes(scope)) return false;
  if (Math.abs(now - Number(time)) > windowMs) return false;
  return timingSafeEqual(Buffer.from(seal, "hex"), digest(token, time, application, scope, delivery.rawBody));
}

/** After verification: the application the connection was opened for, which is the installation. */
export const discordInstallation = (delivery: PlatformDelivery) => header(delivery, sealHeaders.application);

interface DiscordUser { id?: unknown; username?: unknown; global_name?: unknown; bot?: unknown }
interface MessageCreate {
  id?: unknown; channel_id?: unknown; guild_id?: unknown; author?: DiscordUser; content?: unknown; timestamp?: unknown;
  edited_timestamp?: unknown; type?: unknown; webhook_id?: unknown; mentions?: unknown;
}
interface Frame { op?: unknown; t?: unknown; d?: MessageCreate }

function frame(delivery: PlatformDelivery): Frame | undefined {
  try {
    const parsed = JSON.parse(delivery.rawBody) as Frame;
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch { return undefined; }
}
const isId = (value: unknown): value is string => typeof value === "string" && /^\d{1,20}$/.test(value);

/** A message is taken once by its id: the Gateway replays it on a resume, under the same id. */
export function discordDeliveryId(delivery: PlatformDelivery) {
  const read = frame(delivery);
  return read?.op === 0 && read.t === "MESSAGE_CREATE" && isId(read.d?.id) ? read.d.id : undefined;
}

/** A user's name as a mention shows it: the display name where one is set, otherwise the username. */
const nameOf = (user: DiscordUser) => typeof user.global_name === "string" && user.global_name ? user.global_name : typeof user.username === "string" ? user.username : "";

export function readDiscord(delivery: PlatformDelivery, botUserId?: string): PlatformEvent {
  const read = frame(delivery);
  if (!read) return { kind: "ignored", reason: "unreadable" };
  if (read.op !== 0 || read.t !== "MESSAGE_CREATE") return { kind: "ignored", reason: "not_a_mention" };
  const message = read.d;
  const installation = discordInstallation(delivery);
  if (!message || !installation || !isId(message.id) || !isId(message.channel_id) || !message.author || !isId(message.author.id) || typeof message.timestamp !== "string") {
    return { kind: "ignored", reason: "incomplete" };
  }
  // Messages of bots and of webhooks, the workspace's own bot among them, are never asking.
  if (message.author.bot === true || message.webhook_id !== undefined || message.author.id === botUserId) return { kind: "ignored", reason: "from_a_bot" };
  // DEFAULT (0) and REPLY (19) are what a person writes; the other types are the system's.
  if (message.type !== 0 && message.type !== 19) return { kind: "ignored", reason: "not_a_mention" };
  const mentions = Array.isArray(message.mentions) ? message.mentions.filter((user): user is DiscordUser => !!user && typeof user === "object" && isId((user as DiscordUser).id)) : [];
  // A message without a server is a direct message to the bot, which needs no mention.
  const direct = message.guild_id === undefined || message.guild_id === null;
  if (!direct && (!botUserId || !mentions.some(user => user.id === botUserId))) return { kind: "ignored", reason: "not_a_mention" };
  // A server that is not one of the installation's is outside it.
  const scope = header(delivery, sealHeaders.scope);
  if (scope === "outside") return { kind: "ignored", reason: "outside_installation" };
  const sentAt = Date.parse(message.timestamp);
  if (!Number.isFinite(sentAt)) return { kind: "ignored", reason: "incomplete" };
  let text = typeof message.content === "string" ? message.content : "";
  // A mention is <@id>, or <@!id> as older clients wrote it: shown by the name it stands for.
  for (const user of mentions) {
    const name = nameOf(user);
    if (name) text = text.replaceAll(`<@${user.id as string}>`, "@" + name).replaceAll(`<@!${user.id as string}>`, "@" + name);
  }
  return { kind: "mention", mention: {
    installation,
    // A Discord account is one across all of Discord and belongs to no team of its own (DESIGN.md).
    speaker: { platform: "discord", workspace: "discord", user: message.author.id },
    text, conversation: message.channel_id, thread: message.id, deliveryId: message.id, sentAt,
    ...(direct ? { directMessage: true } : {}),
    // A direct message from someone found in none of the installation's servers is heard only from a linked speaker.
    ...(scope === "unknown" ? { outside: true } : {}),
  } };
}
