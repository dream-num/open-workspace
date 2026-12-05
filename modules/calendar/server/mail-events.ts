import { createHash, randomUUID } from "node:crypto";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { instantSchema, timeZoneSchema, type TimeZoneId } from "@open-workspace/core/localization";
import { importICalendar } from "@open-workspace/intl/icalendar";
import type { EventSeries, EventTime } from "@open-workspace/intl/recurrence";
import { addDays, epochMilliseconds, icalendarDstPolicy, isInstant, isLocalDateTime, isPlainDate, localDateTime, parseLocalDateTime, parsePlainDate, plainDate, type ITimeService } from "@open-workspace/intl/time";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { CalendarAccess } from "./access.ts";
import { primaryId } from "./access.ts";
import { calendarEvents } from "./definitions.ts";
import type { CalendarRepository, EventMailSource, EventRecord, MailEventCategory } from "./repository.ts";
import { seriesBounds } from "./service.ts";

/*
 * Events automatically from Mail (BP34; CAL-BP-005).
 * Reads the caller's own readable Mail messages through the CAPABILITIES registry (ZERO direct
 * import of modules/mail!), extracts structured events from iCalendar/ICS invitations, Schema.org
 * JSON-LD reservations (FlightReservation, LodgingReservation, EventReservation, RestaurantReservation),
 * and structured flight/hotel/reservation confirmation emails, respects the organization and personal
 * `calendar.eventsFromMail` setting, stores provenance back to the source email, and enforces strict
 * idempotency so rescanning never duplicates events.
 */

export interface ExtractedMailEvent {
  sourceKey: string;
  title: string;
  time: EventTime;
  description?: string;
  location?: string;
  category: MailEventCategory;
  uid?: string;
}

interface MailSearchItem { id: string; subject?: string }
interface MailThreadMessage {
  id: string;
  subject?: string;
  text?: string;
  html?: string;
  calendarInvite?: { uid: string; summary: string; raw: string };
  attachments?: { blobId: string; name?: string; type?: string; size?: number }[];
}

const base = { version: 1, module: "calendar", execution: "inline", openWorld: true } as const;
const everywhere = { ...base, channels: ["http", "mcp", "cli", "automation"] } as const;

export const mailEventOperations = {
  getPreference: {
    ...everywhere, openWorld: false, id: "calendar.mail.preference.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "calendar.calendar" }],
    description: "Reads whether automatic event extraction from Mail is enabled for the caller, including whether the organization disabled or locked the setting.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: {
      type: "object", additionalProperties: false, required: ["enabled", "organizationEnabled", "locked", "importedCount"],
      properties: {
        enabled: { type: "boolean", description: "Effective setting for the caller." },
        organizationEnabled: { type: "boolean", description: "Organization-level default." },
        locked: { type: "boolean", description: "True when an administrator locked the setting." },
        importedCount: { type: "integer", minimum: 0, description: "Number of events already extracted from Mail for the caller." },
      },
    },
  },
  setPreference: {
    ...everywhere, openWorld: false, id: "calendar.mail.preference.set", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "calendar.calendar" }],
    description: "Turns automatic event extraction from Mail on or off for the caller's own calendar unless locked by an organization administrator.",
    input: {
      type: "object", additionalProperties: false, required: ["enabled"],
      properties: { enabled: { type: "boolean", description: "True to opt in to automatic events from Mail; false to opt out." } },
    },
    output: {
      type: "object", additionalProperties: false, required: ["enabled", "locked"],
      properties: { enabled: { type: "boolean" }, locked: { type: "boolean" } },
    },
  },
  syncFromMail: {
    ...everywhere, id: "calendar.mail.sync", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "import", resource: "calendar.event", reaches: ["outside"] }],
    description: "Scans the caller's readable Mail messages (or a specific mailbox/message) for flights, hotels, reservations and iCalendar invitations, creating idempotent events on the caller's primary calendar with provenance back to the source email.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        mailbox: { type: "string", minLength: 3, maxLength: 320, description: "Optional mailbox address to scan. Left out: scans all readable personal mailboxes." },
        message: { type: "string", minLength: 1, maxLength: 256, description: "Optional specific message ID inside mailbox to extract from." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Maximum recent inbox messages per mailbox to inspect (default 20)." },
        timeZone: { ...timeZoneSchema, description: "Fallback IANA time zone for extracted local times without an offset." },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["scannedMessages", "created", "skippedExisting"],
      properties: {
        scannedMessages: { type: "integer", minimum: 0 },
        skippedExisting: { type: "integer", minimum: 0 },
        created: {
          type: "array",
          items: {
            type: "object", additionalProperties: false, required: ["eventId", "title", "category", "mailbox", "messageId", "start"],
            properties: {
              eventId: { type: "string" }, title: { type: "string" },
              category: { type: "string", enum: ["invite", "flight", "hotel", "reservation", "event"] },
              mailbox: { type: "string" }, messageId: { type: "string" }, start: { type: "string" },
            },
          },
        },
      },
    } satisfies JsonSchema,
  },
} satisfies Record<string, CapabilityDefinition>;

export const mailEventEvents = {
  mailSynced: {
    type: "calendar.mail.synced", version: 1, resource: "calendar.calendar",
    description: "Structured events were extracted from readable Mail messages into a member's primary calendar.",
    data: {
      type: "object", additionalProperties: false, required: ["person", "calendar", "createdCount", "scannedMessages"],
      properties: {
        person: { type: "string" }, calendar: { type: "string" },
        createdCount: { type: "integer", minimum: 0 }, scannedMessages: { type: "integer", minimum: 0 },
      },
    },
  },
} satisfies Record<string, EventDefinition>;

function hashKey(parts: string[]): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24);
}

function parseDateTimeToEventTime(rawStart: string, rawEnd: string | undefined, fallbackZone: TimeZoneId): EventTime | undefined {
  const start = rawStart.trim();
  const end = rawEnd?.trim();
  if (isInstant(start)) {
    const startMs = Date.parse(start);
    const endMs = end && isInstant(end) ? Date.parse(end) : startMs + 60 * 60_000;
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return undefined;
    return { kind: "instant", start: new Date(startMs).toISOString(), end: new Date(Math.max(endMs, startMs + 15 * 60_000)).toISOString() };
  }
  // ISO timestamp with offset like 2027-05-10T14:30:00+02:00
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:[+-]\d{2}:?\d{2})$/.test(start)) {
    const startMs = Date.parse(start);
    const endMs = end ? Date.parse(end) : startMs + 60 * 60_000;
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return undefined;
    return { kind: "instant", start: new Date(startMs).toISOString(), end: new Date(Math.max(endMs, startMs + 15 * 60_000)).toISOString() };
  }
  const normLocal = (value: string) => value.replace(" ", "T");
  if (isLocalDateTime(normLocal(start))) {
    const s = localDateTime(parseLocalDateTime(normLocal(start)));
    let e: string;
    if (end && isLocalDateTime(normLocal(end))) {
      e = localDateTime(parseLocalDateTime(normLocal(end)));
    } else {
      const parsed = parseLocalDateTime(s);
      const endHour = Math.min(23, parsed.hour + 1);
      e = `${s.slice(0, 11)}${String(endHour).padStart(2, "0")}:${String(parsed.minute).padStart(2, "0")}:00`;
    }
    return { kind: "zoned", start: s, end: e >= s ? e : s, timeZone: fallbackZone, dst: icalendarDstPolicy };
  }
  if (isPlainDate(start)) {
    const s = plainDate(parsePlainDate(start));
    let e = end && isPlainDate(end) ? plainDate(parsePlainDate(end)) : addDays(s, 1);
    if (e <= s) e = addDays(s, 1);
    return { kind: "allDay", start: s, end: e };
  }
  return undefined;
}

const MAX_EML_BYTES = 512 * 1024;
const MAX_ICS_BYTES = 256 * 1024;
const MAX_HTML_CHARS = 256 * 1024;
const MAX_TEXT_CHARS = 64 * 1024;
const MAX_EVENTS_PER_MESSAGE = 20;
const MAX_TITLE_CHARS = 1024;
const MAX_LOCATION_CHARS = 1024;
const MAX_DESCRIPTION_CHARS = 8000;
const MAX_SUBJECT_CHARS = 512;

const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function decodeBoundedBase64(encoded: string, maxBytes: number): string | undefined {
  const clean = encoded.replace(/\s+/g, "");
  if (Math.floor((clean.length * 3) / 4) > maxBytes) return undefined;
  try {
    const buf = Buffer.from(clean, "base64");
    return buf.byteLength <= maxBytes ? buf.toString("utf8") : undefined;
  } catch {
    return undefined;
  }
}

function safeJsonParse(raw: string): unknown {
  return JSON.parse(raw, (key, value) => (FORBIDDEN_JSON_KEYS.has(key) ? undefined : value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function ownString(obj: unknown, key: string): string {
  if (!isRecord(obj) || !Object.hasOwn(obj, key)) return "";
  const val = obj[key];
  return typeof val === "string" ? val : "";
}

function ownRecord(obj: unknown, key: string): Record<string, unknown> | undefined {
  if (!isRecord(obj) || !Object.hasOwn(obj, key)) return undefined;
  const val = obj[key];
  return isRecord(val) ? val : undefined;
}

function truncateText(value: string | undefined, max: number): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function asArray<T>(value: T | T[] | undefined): T[] {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

/** Extract JSON-LD script blocks in linear time using indexOf scanning on a bounded HTML slice. */
function findJsonLdScripts(html: string): string[] {
  const bounded = html.length > MAX_HTML_CHARS ? html.slice(0, MAX_HTML_CHARS) : html;
  const lower = bounded.toLowerCase();
  const blocks: string[] = [];
  let cursor = 0;
  while (cursor < lower.length && blocks.length < MAX_EVENTS_PER_MESSAGE) {
    const open = lower.indexOf("<script", cursor);
    if (open < 0) break;
    const tagEnd = lower.indexOf(">", open);
    if (tagEnd < 0) break;
    const close = lower.indexOf("</script>", tagEnd + 1);
    if (close < 0) break;
    const tagHeader = lower.slice(open, tagEnd + 1);
    if (tagHeader.includes("application/ld+json")) {
      blocks.push(bounded.slice(tagEnd + 1, close).trim());
    }
    cursor = close + "</script>".length;
  }
  return blocks;
}

function extractSchemaOrg(html: string, mailbox: string, messageId: string, fallbackZone: TimeZoneId): ExtractedMailEvent[] {
  const results: ExtractedMailEvent[] = [];
  for (const scriptBody of findJsonLdScripts(html)) {
    if (results.length >= MAX_EVENTS_PER_MESSAGE) break;
    let parsed: unknown;
    try { parsed = safeJsonParse(scriptBody); } catch { continue; }
    const nodes = asArray(parsed as unknown | unknown[]).flatMap((node) => {
      if (isRecord(node) && Object.hasOwn(node, "@graph") && Array.isArray(node["@graph"])) {
        return node["@graph"];
      }
      return [node];
    });
    for (const node of nodes) {
      if (results.length >= MAX_EVENTS_PER_MESSAGE) break;
      if (!isRecord(node)) continue;
      const type = ownString(node, "@type");
      if (!type) continue;
      const conf = ownString(node, "reservationNumber") || undefined;
      if (type === "FlightReservation") {
        const flight = ownRecord(node, "reservationFor");
        const depTime = ownString(flight, "departureTime") || undefined;
        const arrTime = ownString(flight, "arrivalTime") || undefined;
        const when = depTime ? parseDateTimeToEventTime(depTime, arrTime, fallbackZone) : undefined;
        if (!when) continue;
        const flightNum = ownString(flight, "flightNumber");
        const depAirportObj = ownRecord(flight, "departureAirport");
        const arrAirportObj = ownRecord(flight, "arrivalAirport");
        const depAirport = ownString(depAirportObj, "iataCode") || ownString(depAirportObj, "name");
        const arrAirport = ownString(arrAirportObj, "iataCode") || ownString(arrAirportObj, "name");
        const route = depAirport && arrAirport ? ` (${depAirport} → ${arrAirport})` : "";
        const title = truncateText(`Flight ${flightNum}${route}`, MAX_TITLE_CHARS) ?? "Flight";
        const location = truncateText(depAirport, MAX_LOCATION_CHARS);
        const description = conf ? truncateText(`Confirmation: ${conf}`, MAX_DESCRIPTION_CHARS) : undefined;
        results.push({
          sourceKey: `mail:ld:flight:${hashKey([mailbox, conf ?? messageId, title, when.start])}`,
          title, time: when, category: "flight",
          ...(location ? { location } : {}),
          ...(description ? { description } : {}),
        });
      } else if (type === "LodgingReservation") {
        const lodging = ownRecord(node, "reservationFor");
        const checkinRaw = ownString(node, "checkinDate");
        const checkoutRaw = ownString(node, "checkoutDate");
        const checkin = checkinRaw ? checkinRaw.slice(0, 10) : undefined;
        const checkout = checkoutRaw ? checkoutRaw.slice(0, 10) : undefined;
        const when = checkin ? parseDateTimeToEventTime(checkin, checkout, fallbackZone) : undefined;
        if (!when) continue;
        const hotelName = ownString(lodging, "name") || "Hotel stay";
        const addrObj = ownRecord(lodging, "address");
        const addr = addrObj
          ? (ownString(addrObj, "streetAddress") || ownString(addrObj, "addressLocality"))
          : ownString(lodging, "address");
        const title = truncateText(`Stay at ${hotelName}`, MAX_TITLE_CHARS) ?? "Hotel stay";
        const location = truncateText(addr, MAX_LOCATION_CHARS);
        const description = conf ? truncateText(`Confirmation: ${conf}`, MAX_DESCRIPTION_CHARS) : undefined;
        results.push({
          sourceKey: `mail:ld:hotel:${hashKey([mailbox, conf ?? messageId, hotelName, when.start])}`,
          title, time: when, category: "hotel",
          ...(location ? { location } : {}),
          ...(description ? { description } : {}),
        });
      } else if (type === "EventReservation" || type === "FoodEstablishmentReservation" || type === "RestaurantReservation") {
        const target = ownRecord(node, "reservationFor");
        const startRaw = ownString(node, "startTime") || ownString(target, "startDate") || undefined;
        const endRaw = ownString(node, "endTime") || ownString(target, "endDate") || undefined;
        const when = startRaw ? parseDateTimeToEventTime(startRaw, endRaw, fallbackZone) : undefined;
        if (!when) continue;
        const name = ownString(target, "name") || "Reservation";
        const locObj = ownRecord(target, "location");
        const loc = locObj ? ownString(locObj, "name") : ownString(target, "location");
        const title = truncateText(name, MAX_TITLE_CHARS) ?? "Reservation";
        const location = truncateText(loc, MAX_LOCATION_CHARS);
        const description = conf ? truncateText(`Confirmation: ${conf}`, MAX_DESCRIPTION_CHARS) : undefined;
        results.push({
          sourceKey: `mail:ld:res:${hashKey([mailbox, conf ?? messageId, name, when.start])}`,
          title, time: when, category: type === "EventReservation" ? "event" : "reservation",
          ...(location ? { location } : {}),
          ...(description ? { description } : {}),
        });
      }
    }
  }
  return results;
}

function extractPlainTextReservation(subject: string, text: string, mailbox: string, messageId: string, fallbackZone: TimeZoneId): ExtractedMailEvent[] {
  const safeSubject = subject.length > MAX_SUBJECT_CHARS ? subject.slice(0, MAX_SUBJECT_CHARS) : subject;
  const safeText = text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text;
  const combined = `${safeSubject}\n${safeText}`;
  const confMatch = combined.match(/(?:confirmation|booking|reference|locator)(?:[ \t]+(?:code|number))?[ \t]*[:#][ \t]*([A-Z0-9-]{4,20})/i);
  const conf = confMatch?.[1];

  // 1. Flight pattern: Flight <code/number> + Departure: YYYY-MM-DD HH:MM / Arrival: YYYY-MM-DD HH:MM
  const depMatch = combined.match(/departure[ \t]*[:\-][ \t]*(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?)/i);
  if (depMatch && /\bflight\b/i.test(combined)) {
    const arrMatch = combined.match(/arrival[ \t]*[:\-][ \t]*(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?)/i);
    const when = parseDateTimeToEventTime(depMatch[1], arrMatch?.[1], fallbackZone);
    if (when) {
      const flightMatch = combined.match(/\bflight[ \t]+([A-Z]{2}[ \t]?\d{1,4})\b/i);
      const routeMatch = combined.match(/\b([A-Z]{3})[ \t]*(?:->|→|to)[ \t]*([A-Z]{3})\b/);
      const rawTitle = flightMatch
        ? `Flight ${flightMatch[1].replace(/[ \t]+/g, "")}${routeMatch ? ` (${routeMatch[1]} → ${routeMatch[2]})` : ""}`
        : safeSubject.trim() || "Flight";
      const title = truncateText(rawTitle, MAX_TITLE_CHARS) ?? "Flight";
      const location = truncateText(routeMatch?.[1], MAX_LOCATION_CHARS);
      const description = conf ? truncateText(`Confirmation: ${conf}`, MAX_DESCRIPTION_CHARS) : undefined;
      return [{
        sourceKey: `mail:txt:flight:${hashKey([mailbox, conf ?? messageId, title, when.start])}`,
        title, time: when, category: "flight",
        ...(location ? { location } : {}),
        ...(description ? { description } : {}),
      }];
    }
  }

  // 2. Hotel pattern: Check-in: YYYY-MM-DD & Check-out: YYYY-MM-DD
  const checkinMatch = combined.match(/check-?in[ \t]*[:\-][ \t]*(\d{4}-\d{2}-\d{2})/i);
  if (checkinMatch) {
    const checkoutMatch = combined.match(/check-?out[ \t]*[:\-][ \t]*(\d{4}-\d{2}-\d{2})/i);
    const when = parseDateTimeToEventTime(checkinMatch[1], checkoutMatch?.[1], fallbackZone);
    if (when) {
      const hotelMatch = combined.match(/(?:(?:hotel|property)[ \t]*[:\-]|stay at)[ \t]*([^\n\r,]{2,80})/i);
      const rawTitle = hotelMatch ? `Stay at ${hotelMatch[1].trim()}` : safeSubject.trim() || "Hotel reservation";
      const title = truncateText(rawTitle, MAX_TITLE_CHARS) ?? "Hotel reservation";
      const locMatch = combined.match(/address[ \t]*[:\-][ \t]*([^\n\r]{2,120})/i);
      const location = truncateText(locMatch?.[1], MAX_LOCATION_CHARS);
      const description = conf ? truncateText(`Confirmation: ${conf}`, MAX_DESCRIPTION_CHARS) : undefined;
      return [{
        sourceKey: `mail:txt:hotel:${hashKey([mailbox, conf ?? messageId, title, when.start])}`,
        title, time: when, category: "hotel",
        ...(location ? { location } : {}),
        ...(description ? { description } : {}),
      }];
    }
  }

  // 3. Generic reservation / event confirmation: Reservation / Ticket + Date/Start: YYYY-MM-DD HH:MM
  if (/\b(?:reservation|booking confirmation|ticket|itinerary)\b/i.test(combined)) {
    const startMatch = combined.match(/(?:date|when|start|time)[ \t]*[:\-][ \t]*(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?)/i);
    if (startMatch) {
      const endMatch = combined.match(/(?:end|until)[ \t]*[:\-][ \t]*(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?)/i);
      const when = parseDateTimeToEventTime(startMatch[1], endMatch?.[1], fallbackZone);
      if (when) {
        const locMatch = combined.match(/(?:location|venue|at)[ \t]*[:\-][ \t]*([^\n\r]{2,120})/i);
        const title = truncateText(safeSubject, MAX_TITLE_CHARS) ?? "Reservation";
        const location = truncateText(locMatch?.[1], MAX_LOCATION_CHARS);
        const description = conf ? truncateText(`Confirmation: ${conf}`, MAX_DESCRIPTION_CHARS) : undefined;
        return [{
          sourceKey: `mail:txt:res:${hashKey([mailbox, conf ?? messageId, title, when.start])}`,
          title, time: when, category: "reservation",
          ...(location ? { location } : {}),
          ...(description ? { description } : {}),
        }];
      }
    }
  }

  return [];
}

/** Decode quoted-printable sequences on a bounded HTML MIME part so JSON-LD scripts remain parseable. */
function decodeQuotedPrintable(raw: string): string {
  const bounded = raw.length > MAX_HTML_CHARS ? raw.slice(0, MAX_HTML_CHARS) : raw;
  return bounded
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** Extract bounded, decoded text/html bodies (base64, quoted-printable, or raw) from an RFC 5322 .eml in linear time. */
function extractHtmlPartsFromEml(raw: string): string[] {
  if (!raw || raw.length > MAX_EML_BYTES) return [];
  const lower = raw.toLowerCase();
  const parts: string[] = [];
  let cursor = 0;

  while (cursor < lower.length && parts.length < 8) {
    const ctIdx = lower.indexOf("content-type:", cursor);
    if (ctIdx < 0) break;
    const lineEnd = lower.indexOf("\n", ctIdx);
    const headerLine = lower.slice(ctIdx, lineEnd < 0 ? lower.length : lineEnd);
    if (!headerLine.includes("text/html")) {
      cursor = lineEnd < 0 ? lower.length : lineEnd + 1;
      continue;
    }
    const sepCrlf = raw.indexOf("\r\n\r\n", ctIdx);
    const sepLf = raw.indexOf("\n\n", ctIdx);
    const sepIdx = sepCrlf >= 0 && (sepLf < 0 || sepCrlf < sepLf) ? sepCrlf : sepLf;
    if (sepIdx < 0) break;
    const sepLen = sepIdx === sepCrlf ? 4 : 2;
    const headersLower = lower.slice(ctIdx, sepIdx);
    const bodyStart = sepIdx + sepLen;
    const nextCrlfBoundary = raw.indexOf("\r\n--", bodyStart);
    const nextLfBoundary = raw.indexOf("\n--", bodyStart);
    const bodyEnd = nextCrlfBoundary >= 0 && (nextLfBoundary < 0 || nextCrlfBoundary < nextLfBoundary)
      ? nextCrlfBoundary
      : nextLfBoundary >= 0 ? nextLfBoundary : raw.length;
    const rawBody = raw.slice(bodyStart, bodyEnd).trim();
    cursor = bodyEnd;
    if (!rawBody) continue;
    if (headersLower.includes("content-transfer-encoding:") && headersLower.includes("base64")) {
      const decoded = decodeBoundedBase64(rawBody, MAX_HTML_CHARS);
      if (decoded) parts.push(decoded);
    } else if (headersLower.includes("content-transfer-encoding:") && headersLower.includes("quoted-printable")) {
      if (rawBody.length <= MAX_HTML_CHARS) parts.push(decodeQuotedPrintable(rawBody));
    } else if (rawBody.length <= MAX_HTML_CHARS) {
      parts.push(rawBody);
    }
  }

  if (parts.length === 0 && lower.includes("application/ld+json")) {
    parts.push(raw.length > MAX_HTML_CHARS ? raw.slice(0, MAX_HTML_CHARS) : raw);
  }
  return parts;
}

/** Pure extractor: extracts structured events from one email message (iCalendar, Schema.org JSON-LD, or structured text). */
export function extractEventsFromMessage(
  message: MailThreadMessage, mailbox: string, fallbackZone: TimeZoneId, time: ITimeService, extraIcs: string[] = [], rawOriginal?: string,
): ExtractedMailEvent[] {
  const results: ExtractedMailEvent[] = [];
  const seenKeys = new Set<string>();
  const add = (item: ExtractedMailEvent) => {
    if (results.length >= MAX_EVENTS_PER_MESSAGE || seenKeys.has(item.sourceKey)) return;
    seenKeys.add(item.sourceKey);
    const title = truncateText(item.title, MAX_TITLE_CHARS) ?? "Event";
    const location = truncateText(item.location, MAX_LOCATION_CHARS);
    const description = truncateText(item.description, MAX_DESCRIPTION_CHARS);
    results.push({
      ...item,
      title,
      ...(location ? { location } : { location: undefined }),
      ...(description ? { description } : { description: undefined }),
    });
  };

  // 1. iCalendar invites (from BP22 Mail calendarInvite, .ics attachments, or inline VCALENDAR)
  const icsBlobs: string[] = [];
  if (message.calendarInvite?.raw && message.calendarInvite.raw.length <= MAX_ICS_BYTES) icsBlobs.push(message.calendarInvite.raw);
  for (const blob of extraIcs) if (blob.length <= MAX_ICS_BYTES) icsBlobs.push(blob);
  const boundedText = message.text && message.text.length > MAX_TEXT_CHARS ? message.text.slice(0, MAX_TEXT_CHARS) : message.text;
  if (boundedText?.includes("BEGIN:VCALENDAR") && boundedText.includes("BEGIN:VEVENT")) {
    const start = boundedText.indexOf("BEGIN:VCALENDAR");
    const end = boundedText.indexOf("END:VCALENDAR", start);
    if (end > start) icsBlobs.push(boundedText.slice(start, end + "END:VCALENDAR".length));
  }
  for (const rawIcs of icsBlobs) {
    if (results.length >= MAX_EVENTS_PER_MESSAGE) break;
    try {
      const parsed = importICalendar(rawIcs, time);
      for (const entry of parsed.events) {
        if (results.length >= MAX_EVENTS_PER_MESSAGE) break;
        const loc = entry.kept?.find((p) => p.name === "LOCATION")?.value;
        const desc = entry.kept?.find((p) => p.name === "DESCRIPTION")?.value;
        add({
          sourceKey: `mail:ics:${hashKey([mailbox, entry.series.uid])}`,
          uid: entry.series.uid,
          title: entry.summary?.trim() || message.subject?.trim() || "Calendar invitation",
          time: entry.series.time,
          category: "invite",
          ...(loc ? { location: loc } : {}),
          ...(desc ? { description: desc } : {}),
        });
      }
    } catch { /* ignore malformed ICS */ }
  }

  // 2. Schema.org JSON-LD reservations in HTML (or raw .eml original when sanitized HTML strips <script> tags)
  const htmlSources = [
    ...(message.html ? [message.html] : []),
    ...(rawOriginal ? extractHtmlPartsFromEml(rawOriginal) : []),
  ];
  for (const html of htmlSources) {
    for (const item of extractSchemaOrg(html, mailbox, message.id, fallbackZone)) add(item);
  }

  // 3. Structured plain-text reservations (only if neither ICS nor JSON-LD already extracted from this message)
  if (results.length === 0) {
    for (const item of extractPlainTextReservation(message.subject ?? "", message.text ?? "", mailbox, message.id, fallbackZone)) {
      add(item);
    }
  }

  return results;
}

export function mailEventCapabilities(options: {
  repository: CalendarRepository;
  access: CalendarAccess;
  events: Events;
  time: ITimeService;
  configuration?: ConfigurationService;
  registry: () => CapabilityRegistry | undefined;
}): Capability[] {
  const { repository, access, events, time, configuration, registry } = options;
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  const ops = mailEventOperations;

  async function readPreference(context: ExecutionContext) {
    if (!configuration) return { enabled: true, organizationEnabled: true, locked: false };
    const orgEffective = await configuration.resolve("calendar.eventsFromMail", placesOf(context.workspace));
    const userEffective = await configuration.resolve("calendar.eventsFromMail", placesOf(context.workspace, context.actor.id));
    const locked = Boolean(orgEffective.locked);
    const organizationEnabled = orgEffective.value !== false;
    const enabled = organizationEnabled ? userEffective.value !== false : false;
    return { enabled, organizationEnabled, locked };
  }

  return [
    capability<Record<string, never>>(ops.getPreference, async (_input, context) => {
      const pref = await readPreference(context);
      const imports = await repository.mailImports(context.workspace, context.actor.id);
      return { ...pref, importedCount: imports.length };
    }),
    capability<{ enabled: boolean }>(ops.setPreference, async (input, context) => {
      if (context.actor.kind !== "person") throw new WorkspaceError("forbidden", "Mail event extraction preference belongs to a person.");
      if (!configuration) return { enabled: input.enabled, locked: false };
      const orgEffective = await configuration.resolve("calendar.eventsFromMail", placesOf(context.workspace));
      if (orgEffective.locked) {
        throw new WorkspaceError("forbidden", "Events from Mail is locked by an organization administrator.");
      }
      if (orgEffective.value === false && input.enabled) {
        throw new WorkspaceError("not_enabled", "Events from Mail is disabled for your organization. An administrator can enable it in Admin › Apps › Calendar.");
      }
      const userPlace = placesOf(context.workspace, context.actor.id);
      const past = await configuration.history("calendar.eventsFromMail", "user", userPlace);
      await configuration.change("calendar.eventsFromMail", "user", userPlace, {
        value: input.enabled,
        expectedVersion: past[0]?.version ?? 0,
        actor: context.actor.id,
      }, context);
      return { enabled: input.enabled, locked: false };
    }),
    capability<{ mailbox?: string; message?: string; limit?: number; timeZone?: TimeZoneId }>(ops.syncFromMail, async (input, context) => {
      if (context.actor.kind !== "person") throw new WorkspaceError("forbidden", "Events from Mail sync runs for a signed-in person.");
      const pref = await readPreference(context);
      if (!pref.enabled) {
        throw new WorkspaceError("not_enabled", pref.organizationEnabled
          ? "Events from Mail is turned off in your Calendar preferences. Turn it on to extract events from email."
          : "Events from Mail is turned off for your organization.");
      }
      const capRegistry = registry();
      if (!capRegistry) throw new WorkspaceError("unavailable", "Mail capability registry is not available.");
      const fallbackZone = input.timeZone ?? context.localization?.timeZone ?? "UTC";
      if (!time.isZone(fallbackZone)) throw new WorkspaceError("invalid_input", `"${fallbackZone}" is not a valid IANA time zone.`);

      // Discover readable mailboxes through Mail's own capability (zero direct module import!).
      let mailboxes: string[];
      if (input.mailbox) {
        mailboxes = [input.mailbox];
      } else {
        const listed = await capRegistry.execute("mail.mailbox.list", {}, context) as { mailboxes: { address: string; rights?: { read?: boolean } }[] };
        mailboxes = listed.mailboxes.filter((m) => m.rights?.read !== false).map((m) => m.address);
      }

      const targetCalendarId = primaryId(context.actor.id);
      const { calendar } = await access.require(context, targetCalendarId, "write");
      const limit = input.limit ?? 20;
      let scannedMessages = 0;
      let skippedExisting = 0;
      const created: { eventId: string; title: string; category: MailEventCategory; mailbox: string; messageId: string; start: string }[] = [];
      const seenMessageIds = new Set<string>();

      let scannedMailboxes = 0;
      let lastMailboxError: unknown;
      for (const mailbox of mailboxes) {
        let messageIds: string[];
        if (input.message) {
          messageIds = [input.message];
        } else {
          try {
            const found = await capRegistry.execute("mail.message.search", { mailbox, folder: "inbox", limit }, context) as { messages: MailSearchItem[] };
            messageIds = found.messages.map((m) => m.id);
          } catch (error) {
            if (input.mailbox) throw error;
            lastMailboxError = error;
            continue;
          }
        }
        scannedMailboxes += 1;
        for (const msgId of messageIds) {
          const pairKey = `${mailbox}\0${msgId}`;
          if (seenMessageIds.has(pairKey)) continue;
          seenMessageIds.add(pairKey);
          let thread: { messages: MailThreadMessage[] };
          try {
            thread = await capRegistry.execute("mail.thread.get", { mailbox, message: msgId }, context) as { messages: MailThreadMessage[] };
          } catch { continue; }
          for (const message of thread.messages) {
            if (input.message && message.id !== input.message) continue;
            scannedMessages += 1;
            const extraIcs: string[] = [];
            for (const att of message.attachments ?? []) {
              const isIcs = att.type?.toLowerCase().includes("text/calendar") || att.name?.toLowerCase().endsWith(".ics");
              if (!isIcs || message.calendarInvite?.raw) continue;
              if (att.size !== undefined && att.size > MAX_ICS_BYTES) continue;
              try {
                const file = await capRegistry.execute("mail.attachment.get", { mailbox, message: message.id, attachment: att.blobId }, context) as { content?: string };
                const decodedIcs = file.content ? decodeBoundedBase64(file.content, MAX_ICS_BYTES) : undefined;
                if (decodedIcs) extraIcs.push(decodedIcs);
              } catch { /* ignore unreadable attachment */ }
            }
            let rawOriginal: string | undefined;
            if (!message.calendarInvite?.raw) {
              try {
                const orig = await capRegistry.execute("mail.message.original.get", { mailbox, message: message.id }, context) as { content?: string };
                if (orig.content) rawOriginal = decodeBoundedBase64(orig.content, MAX_EML_BYTES);
              } catch { /* original export optional */ }
            }
            const extracted = extractEventsFromMessage(message, mailbox, fallbackZone, time, extraIcs, rawOriginal);
            for (const item of extracted) {
              const existingImport = await repository.mailImport(context.workspace, context.actor.id, item.sourceKey);
              if (existingImport) {
                skippedExisting += 1;
                continue;
              }
              if (item.uid) {
                const existingByUid = await repository.eventByUid(context.workspace, calendar.id, item.uid);
                if (existingByUid) {
                  await repository.putMailImport({
                    workspace: context.workspace, person: context.actor.id, sourceKey: item.sourceKey,
                    mailbox, messageId: message.id, eventId: existingByUid.id, category: item.category,
                    importedAt: epochMilliseconds(time.now()),
                  });
                  skippedExisting += 1;
                  continue;
                }
              }
              const at = epochMilliseconds(time.now());
              const id = randomUUID();
              const uid = item.uid ?? `mail-${id}@open-workspace`;
              const series: EventSeries = { uid, time: item.time };
              const safeTitle = truncateText(item.title, MAX_TITLE_CHARS) ?? "Event";
              const safeLocation = truncateText(item.location, MAX_LOCATION_CHARS);
              const safeDescription = truncateText(item.description, MAX_DESCRIPTION_CHARS);
              const mailSource: EventMailSource = {
                mailbox, messageId: message.id, subject: truncateText(message.subject, MAX_SUBJECT_CHARS) ?? truncateText(safeTitle, MAX_SUBJECT_CHARS) ?? "Event", category: item.category,
              };
              const record: EventRecord = {
                id, workspace: context.workspace, calendar: calendar.id, series, title: safeTitle,
                ...(safeDescription ? { description: safeDescription } : {}),
                ...(safeLocation ? { location: safeLocation } : {}),
                mailSource, attendees: [], attachments: [],
                busy: item.time.kind !== "allDay", visibility: "private",
                ...seriesBounds(series), version: 1, createdBy: context.actor.id, createdAt: at, updatedAt: at,
              };
              const inserted = await repository.atomically(async (store): Promise<boolean> => {
                if (calendar.version === 0) {
                  const kept = await store.calendar(context.workspace, calendar.id);
                  if (!kept) await store.putCalendar({ ...calendar, version: 1, createdAt: at, updatedAt: at });
                }
                const again = await store.mailImport(context.workspace, context.actor.id, item.sourceKey);
                if (again) { skippedExisting += 1; return false; }
                await store.putEvent(record);
                await store.putMailImport({
                  workspace: context.workspace, person: context.actor.id, sourceKey: item.sourceKey,
                  mailbox, messageId: message.id, eventId: record.id, category: item.category, importedAt: at,
                });
                await events.publish(context, calendarEvents.eventCreated.type, {
                  calendar: record.calendar, event: record.id, version: 1, imported: true,
                }, { subject: record.calendar });
                return true;
              });
              if (inserted) {
                created.push({ eventId: record.id, title: record.title, category: item.category, mailbox, messageId: message.id, start: item.time.start });
              }
            }
          }
        }
      }

      if (mailboxes.length > 0 && scannedMailboxes === 0 && lastMailboxError) {
        throw lastMailboxError;
      }

      if (created.length > 0) {
        await events.publish(context, mailEventEvents.mailSynced.type, {
          person: context.actor.id, calendar: calendar.id, createdCount: created.length, scannedMessages,
        }, { subject: calendar.id });
      }

      return { scannedMessages, created, skippedExisting };
    }),
  ];
}
