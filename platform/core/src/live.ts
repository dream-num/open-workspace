import { API } from "./api.ts";
import type { JsonSchema } from "./capability.ts";
import { errorCodes, type ErrorCode } from "./errors.ts";
import { EVENT_TYPE, type EventEnvelope } from "./event.ts";

/*
 * The live channel (K2; architecture.md, sections 16 and 24; docs/design/clients.md, section 2): one WebSocket per
 * client, on which the server sends the organization's events as their changes are committed. Each event goes only
 * to a caller who may read what it is about, asked again for every event, and a client that lost its connection
 * says the last event it received and is sent what it missed, once and oldest first.
 *
 * A protocol for every client, published and versioned with the others (decision 0013): within a version messages
 * and fields are only added, and a client ignores a message or a field it does not know.
 *
 * - The client opens `LIVE_ROUTE` with the session cookie of the workspace's own page, or an app's OAuth bearer
 *   token in `Authorization`, and may offer `LIVE_PROTOCOL` as its subprotocol. Every refusal comes after the
 *   upgrade, as an `error` message, after which the server closes the connection: a browser cannot read why an
 *   upgrade was refused.
 * - It subscribes to types of event, and may unsubscribe again. `after` is the id of the last event it received
 *   before it reconnected: the server sends what it missed of those types first, then what happens next. When the
 *   server keeps no longer what came after `after`, it answers `reset`: the client reloads what it shows.
 * - The server pings every `LIVE_PING_SECONDS` and closes a connection that does not answer by the next ping. A
 *   connection that falls too far behind is sent `reset` and closed; so is one whose organization changed. The
 *   client reconnects, waiting longer after each failure.
 * - Delivery is best effort and at least once: a client drops an event whose id it has seen.
 */

/** GET, upgraded to a WebSocket: the live channel. */
export const LIVE_ROUTE = `${API}/live`;

/** The version of the messages below, as a WebSocket subprotocol a client may offer. */
export const LIVE_PROTOCOL = "open-workspace.live.v1";

/** How often the server pings each connection, in seconds. */
export const LIVE_PING_SECONDS = 30;

/** The most a client message may hold: types in one message, and bytes in all. */
export const LIVE_LIMITS = { types: 64, bytes: 16 * 1024 } as const;

/**
 * A pattern of event types: a type such as `files.file.changed`, every type under a prefix such as `files.file.*` or
 * `files.*`, or `*` for every type the caller may read.
 */
export const LIVE_TYPE_PATTERN = /^(\*|[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)*\.\*|[a-z][a-z0-9]*(\.[a-z][a-z0-9]*){2,})$/;

/** Client to server: start receiving events of these types; after a reconnection, from the event after `after`. */
export interface LiveSubscribe { type: "subscribe"; types: string[]; after?: string }
/** Client to server: stop receiving events of these types. */
export interface LiveUnsubscribe { type: "unsubscribe"; types: string[] }
/** An optional view of one visible resource. This hint never subscribes to events or grants access. */
export interface LiveFocus { type: string; subject: string; after: number }
/** Application-level liveness, independent of the WebSocket control frames hidden by browsers. */
export interface LivePing { type: "ping"; sequence: number }
export interface LivePong { type: "pong"; sequence: number }
export type LiveClientMessage = LiveSubscribe | LiveUnsubscribe | LivePing | { type: "focus"; view: LiveFocus | null };

/** Server to client: an event, in the envelope every subscriber gets (event.ts). */
export interface LiveEvent { type: "event"; event: EventEnvelope; view?: unknown }
/** Server to client: what was missed cannot be sent. The client reloads what it shows and resumes from the next event. */
export interface LiveReset { type: "reset"; reason: string }
/** Server to client: a refusal, with one of the standard codes (errors.ts). A refusal of the connection ends it. */
export interface LiveError { type: "error"; code: ErrorCode; message: string }
export type LiveServerMessage = LiveEvent | LiveReset | LiveError | LivePong;

export const LIVE_IDLE_MS = 5_000;
export const LIVE_REPLY_MS = 4_000;
const sequence = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;

/** Whether an event's type is one the patterns name. */
export const typeMatches = (patterns: Iterable<string>, type: string) => {
  for (const pattern of patterns) {
    if (pattern === "*" || pattern === type || (pattern.endsWith(".*") && type.startsWith(pattern.slice(0, -1)))) return true;
  }
  return false;
};

const types = {
  type: "array", minItems: 1, maxItems: LIVE_LIMITS.types,
  items: { type: "string", pattern: LIVE_TYPE_PATTERN.source },
} as const;

/** The messages a client sends, as JSON Schema. */
export const liveClientMessageSchema: JsonSchema = {
  oneOf: [
    { type: "object", required: ["type", "sequence"], additionalProperties: false, properties: { type: { const: "ping" }, sequence } },
    {
      type: "object", required: ["type", "types"], additionalProperties: false,
      properties: { type: { const: "subscribe" }, types, after: { type: "string", minLength: 1, maxLength: 128 } },
    },
    { type: "object", required: ["type", "types"], additionalProperties: false, properties: { type: { const: "unsubscribe" }, types } },
    { type: "object", required: ["type", "view"], additionalProperties: false, properties: {
      type: { const: "focus" },
      view: { oneOf: [{ type: "null" }, {
        type: "object", required: ["type", "subject", "after"], additionalProperties: false,
        properties: { type: { type: "string", pattern: EVENT_TYPE.source }, subject: { type: "string", minLength: 1, maxLength: 256 },
          after: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } },
      }] },
    } },
  ],
};

/** The messages the server sends, as JSON Schema. A client accepts fields and messages beyond these. */
export const liveServerMessageSchema: JsonSchema = {
  oneOf: [
    { type: "object", required: ["type", "sequence"], properties: { type: { const: "pong" }, sequence } },
    {
      type: "object", required: ["type", "event"],
      properties: {
        type: { const: "event" }, view: { description: "A private view for this connection only, outside the event envelope." },
        event: {
          type: "object", description: "The CloudEvents 1.0 envelope of platform/core/src/event.ts.",
          required: ["specversion", "id", "source", "type", "time", "datacontenttype", "data", "typeversion", "workspace", "module", "actorid", "actorkind", "requestid", "correlationid"],
          properties: { specversion: { const: "1.0" }, id: { type: "string" }, type: { type: "string", pattern: EVENT_TYPE.source }, subject: { type: "string" } },
        },
      },
    },
    { type: "object", required: ["type", "reason"], properties: { type: { const: "reset" }, reason: { type: "string" } } },
    { type: "object", required: ["type", "code", "message"], properties: { type: { const: "error" }, code: { enum: [...errorCodes] }, message: { type: "string" } } },
  ],
};

/**
 * Reads a message a client sent, by the schema above: the message, or what is wrong with it in words. Written out
 * rather than run through a validator, because every client and the server read it the same way and this package
 * depends on nothing.
 */
export function readLiveClientMessage(text: string): { message: LiveClientMessage } | { problem: string } {
  if (text.length > LIVE_LIMITS.bytes) return { problem: `A message holds at most ${LIVE_LIMITS.bytes} bytes.` };
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { problem: "A message is a JSON object." }; }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { problem: "A message is a JSON object." };
  const { type, types: named, after, ...rest } = value as Record<string, unknown>;
  if (type === "ping") {
    const sequence = rest.sequence;
    if (Object.keys(value).length !== 2 || typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 0) {
      return { problem: "A ping needs a non-negative integer sequence." };
    }
    return { message: { type, sequence } };
  }
  if (type === "focus") {
    const view = rest.view;
    if (Object.keys(value).length === 2 && Object.hasOwn(rest, "view")) {
      if (view === null) return { message: { type, view } };
      if (typeof view === "object" && !Array.isArray(view) && Object.keys(view).length === 3) {
        const item = view as Record<string, unknown>;
        if (typeof item.type === "string" && EVENT_TYPE.test(item.type) &&
            typeof item.subject === "string" && item.subject.length && item.subject.length <= 256 &&
            typeof item.after === "number" && Number.isSafeInteger(item.after) && item.after >= 0) {
          return { message: { type, view: { type: item.type, subject: item.subject, after: item.after } } };
        }
      }
    }
    return { problem: "Invalid focus." };
  }
  if (type !== "subscribe" && type !== "unsubscribe") return { problem: "`type` is subscribe, unsubscribe, focus or ping." };
  const unknown = Object.keys(rest);
  if (unknown.length) return { problem: `A ${type} message has no ${unknown.join(", ")}.` };
  if (!Array.isArray(named) || !named.length || named.length > LIVE_LIMITS.types) return { problem: `\`types\` lists from 1 to ${LIVE_LIMITS.types} types of event.` };
  const wrong = named.find((entry) => typeof entry !== "string" || !LIVE_TYPE_PATTERN.test(entry));
  if (wrong !== undefined) return { problem: `${JSON.stringify(wrong)} is not a type of event: name one such as files.file.changed, a prefix such as files.file.*, or *.` };
  const listed = [...new Set(named as string[])];
  if (type === "unsubscribe") {
    if (after !== undefined) return { problem: "An unsubscribe message has no `after`." };
    return { message: { type, types: listed } };
  }
  if (after !== undefined && (typeof after !== "string" || !after.length || after.length > 128)) return { problem: "`after` is the id of an event." };
  return { message: { type, types: listed, ...(after === undefined ? {} : { after }) } };
}
