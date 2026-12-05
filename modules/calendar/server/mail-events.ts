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
  attachments?: { blobId: string; name?: string; type?: string }[];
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

function asArray<T>(value: T | T[] | undefined): T[] {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function extractSchemaOrg(html: string, mailbox: string, messageId: string, fallbackZone: TimeZoneId): ExtractedMailEvent[] {
  const results: ExtractedMailEvent[] = [];
  const scriptRe = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = scriptRe.exec(html)) !== null) {
    let parsed: unknown;
    try { parsed = JSON.parse(match[1].trim()); } catch { continue; }
    const nodes = asArray(parsed as Record<string, unknown> | Record<string, unknown>[]).flatMap((node) => {
      if (node && typeof node === "object" && Array.isArray((node as { "@graph"?: unknown[] })["@graph"])) {
        return (node as { "@graph": Record<string, unknown>[] })["@graph"];
      }
      return [node];
    });
    for (const node of nodes) {
      if (!node || typeof node !== "object") continue;
      const type = String(node["@type"] ?? "");
      const conf = typeof node.reservationNumber === "string" ? node.reservationNumber : undefined;
      if (type === "FlightReservation") {
        const flight = (node.reservationFor ?? {}) as Record<string, unknown>;
        const depTime = typeof flight.departureTime === "string" ? flight.departureTime : undefined;
        const arrTime = typeof flight.arrivalTime === "string" ? flight.arrivalTime : undefined;
        const when = depTime ? parseDateTimeToEventTime(depTime, arrTime, fallbackZone) : undefined;
        if (!when) continue;
        const flightNum = typeof flight.flightNumber === "string" ? flight.flightNumber : "";
        const depAirport = ((flight.departureAirport as Record<string, unknown> | undefined)?.iataCode ?? (flight.departureAirport as Record<string, unknown> | undefined)?.name ?? "") as string;
        const arrAirport = ((flight.arrivalAirport as Record<string, unknown> | undefined)?.iataCode ?? (flight.arrivalAirport as Record<string, unknown> | undefined)?.name ?? "") as string;
        const route = depAirport && arrAirport ? ` (${depAirport} → ${arrAirport})` : "";
        const title = `Flight ${flightNum}${route}`.trim();
        results.push({
          sourceKey: `mail:ld:flight:${hashKey([mailbox, conf ?? messageId, title, when.start])}`,
          title, time: when, category: "flight",
          ...(depAirport ? { location: String(depAirport) } : {}),
          ...(conf ? { description: `Confirmation: ${conf}` } : {}),
        });
      } else if (type === "LodgingReservation") {
        const lodging = (node.reservationFor ?? {}) as Record<string, unknown>;
        const checkin = typeof node.checkinDate === "string" ? node.checkinDate.slice(0, 10) : undefined;
        const checkout = typeof node.checkoutDate === "string" ? node.checkoutDate.slice(0, 10) : undefined;
        const when = checkin ? parseDateTimeToEventTime(checkin, checkout, fallbackZone) : undefined;
        if (!when) continue;
        const hotelName = typeof lodging.name === "string" ? lodging.name : "Hotel stay";
        const addr = lodging.address && typeof lodging.address === "object"
          ? String((lodging.address as Record<string, unknown>).streetAddress ?? (lodging.address as Record<string, unknown>).addressLocality ?? "")
          : typeof lodging.address === "string" ? lodging.address : "";
        results.push({
          sourceKey: `mail:ld:hotel:${hashKey([mailbox, conf ?? messageId, hotelName, when.start])}`,
          title: `Stay at ${hotelName}`, time: when, category: "hotel",
          ...(addr ? { location: addr } : {}),
          ...(conf ? { description: `Confirmation: ${conf}` } : {}),
        });
      } else if (type === "EventReservation" || type === "FoodEstablishmentReservation" || type === "RestaurantReservation") {
        const target = (node.reservationFor ?? {}) as Record<string, unknown>;
        const startRaw = typeof node.startTime === "string" ? node.startTime : typeof target.startDate === "string" ? target.startDate : undefined;
        const endRaw = typeof node.endTime === "string" ? node.endTime : typeof target.endDate === "string" ? target.endDate : undefined;
        const when = startRaw ? parseDateTimeToEventTime(startRaw, endRaw, fallbackZone) : undefined;
        if (!when) continue;
        const name = typeof target.name === "string" ? target.name : "Reservation";
        const loc = target.location && typeof target.location === "object"
          ? String((target.location as Record<string, unknown>).name ?? "")
          : typeof target.location === "string" ? target.location : "";
        results.push({
          sourceKey: `mail:ld:res:${hashKey([mailbox, conf ?? messageId, name, when.start])}`,
          title: name, time: when, category: type === "EventReservation" ? "event" : "reservation",
          ...(loc ? { location: loc } : {}),
          ...(conf ? { description: `Confirmation: ${conf}` } : {}),
        });
      }
    }
  }
  return results;
}

function extractPlainTextReservation(subject: string, text: string, mailbox: string, messageId: string, fallbackZone: TimeZoneId): ExtractedMailEvent[] {
  const combined = `${subject}\n${text}`;
  const confMatch = combined.match(/(?:confirmation|booking|reference|locator)\s*(?:code|number|#|:)?\s*[:#]?\s*([A-Z0-9-]{4,20})/i);
  const conf = confMatch?.[1];

  // 1. Flight pattern: Flight <code/number> + Departure: YYYY-MM-DD HH:MM / Arrival: YYYY-MM-DD HH:MM
  const depMatch = combined.match(/departure\s*[:\-]\s*(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?)/i);
  if (depMatch && /\bflight\b/i.test(combined)) {
    const arrMatch = combined.match(/arrival\s*[:\-]\s*(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?)/i);
    const when = parseDateTimeToEventTime(depMatch[1], arrMatch?.[1], fallbackZone);
    if (when) {
      const flightMatch = combined.match(/\bflight\s+([A-Z]{2}\s?\d{1,4})\b/i);
      const routeMatch = combined.match(/\b([A-Z]{3})\s*(?:->|→|to)\s*([A-Z]{3})\b/);
      const title = flightMatch
        ? `Flight ${flightMatch[1].replace(/\s+/g, "")}${routeMatch ? ` (${routeMatch[1]} → ${routeMatch[2]})` : ""}`
        : subject.trim() || "Flight";
      return [{
        sourceKey: `mail:txt:flight:${hashKey([mailbox, conf ?? messageId, title, when.start])}`,
        title, time: when, category: "flight",
        ...(routeMatch ? { location: routeMatch[1] } : {}),
        ...(conf ? { description: `Confirmation: ${conf}` } : {}),
      }];
    }
  }

  // 2. Hotel pattern: Check-in: YYYY-MM-DD & Check-out: YYYY-MM-DD
  const checkinMatch = combined.match(/check-?in\s*[:\-]\s*(\d{4}-\d{2}-\d{2})/i);
  if (checkinMatch) {
    const checkoutMatch = combined.match(/check-?out\s*[:\-]\s*(\d{4}-\d{2}-\d{2})/i);
    const when = parseDateTimeToEventTime(checkinMatch[1], checkoutMatch?.[1], fallbackZone);
    if (when) {
      const hotelMatch = combined.match(/(?:(?:hotel|property)\s*[:\-]|stay at)\s*([^\n\r,]{2,80})/i);
      const title = hotelMatch ? `Stay at ${hotelMatch[1].trim()}` : subject.trim() || "Hotel reservation";
      const locMatch = combined.match(/address\s*[:\-]\s*([^\n\r]{2,120})/i);
      return [{
        sourceKey: `mail:txt:hotel:${hashKey([mailbox, conf ?? messageId, title, when.start])}`,
        title, time: when, category: "hotel",
        ...(locMatch ? { location: locMatch[1].trim() } : {}),
        ...(conf ? { description: `Confirmation: ${conf}` } : {}),
      }];
    }
  }

  // 3. Generic reservation / event confirmation: Reservation / Ticket + Date/Start: YYYY-MM-DD HH:MM
  if (/\b(?:reservation|booking confirmation|ticket|itinerary)\b/i.test(combined)) {
    const startMatch = combined.match(/(?:date|when|start|time)\s*[:\-]\s*(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?)/i);
    if (startMatch) {
      const endMatch = combined.match(/(?:end|until)\s*[:\-]\s*(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?)/i);
      const when = parseDateTimeToEventTime(startMatch[1], endMatch?.[1], fallbackZone);
      if (when) {
        const locMatch = combined.match(/(?:location|venue|at)\s*[:\-]\s*([^\n\r]{2,120})/i);
        const title = subject.trim() || "Reservation";
        return [{
          sourceKey: `mail:txt:res:${hashKey([mailbox, conf ?? messageId, title, when.start])}`,
          title, time: when, category: "reservation",
          ...(locMatch ? { location: locMatch[1].trim() } : {}),
          ...(conf ? { description: `Confirmation: ${conf}` } : {}),
        }];
      }
    }
  }

  return [];
}

/** Decode basic quoted-printable sequences in raw .eml parts so JSON-LD scripts remain parseable. */
function decodeQuotedPrintable(raw: string): string {
  return raw
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** Extract decoded text/html bodies (base64, quoted-printable, or raw) from an RFC 5322 .eml message. */
function extractHtmlPartsFromEml(raw: string): string[] {
  const parts: string[] = [raw, decodeQuotedPrintable(raw)];
  const mimePartRe = /Content-Type:\s*text\/html[^\r\n]*\r?\n([\s\S]*?)\r?\n\r?\n([\s\S]*?)(?=\r?\n--|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = mimePartRe.exec(raw)) !== null) {
    const headers = m[1];
    const body = m[2].trim();
    if (/Content-Transfer-Encoding:\s*base64/i.test(headers)) {
      try { parts.push(Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8")); } catch { /* ignore */ }
    } else if (/Content-Transfer-Encoding:\s*quoted-printable/i.test(headers)) {
      parts.push(decodeQuotedPrintable(body));
    } else {
      parts.push(body);
    }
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
    if (seenKeys.has(item.sourceKey)) return;
    seenKeys.add(item.sourceKey);
    results.push(item);
  };

  // 1. iCalendar invites (from BP22 Mail calendarInvite, .ics attachments, or inline VCALENDAR)
  const icsBlobs: string[] = [];
  if (message.calendarInvite?.raw) icsBlobs.push(message.calendarInvite.raw);
  icsBlobs.push(...extraIcs);
  if (message.text?.includes("BEGIN:VCALENDAR") && message.text.includes("BEGIN:VEVENT")) {
    const start = message.text.indexOf("BEGIN:VCALENDAR");
    const end = message.text.indexOf("END:VCALENDAR", start);
    if (end > start) icsBlobs.push(message.text.slice(start, end + "END:VCALENDAR".length));
  }
  for (const rawIcs of icsBlobs) {
    try {
      const parsed = importICalendar(rawIcs, time);
      for (const entry of parsed.events) {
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
              try {
                const file = await capRegistry.execute("mail.attachment.get", { mailbox, message: message.id, attachment: att.blobId }, context) as { content?: string };
                if (file.content) extraIcs.push(Buffer.from(file.content, "base64").toString("utf8"));
              } catch { /* ignore unreadable attachment */ }
            }
            let rawOriginal: string | undefined;
            if (!message.calendarInvite?.raw) {
              try {
                const orig = await capRegistry.execute("mail.message.original.get", { mailbox, message: message.id }, context) as { content?: string };
                if (orig.content) rawOriginal = Buffer.from(orig.content, "base64").toString("utf8");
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
              const mailSource: EventMailSource = {
                mailbox, messageId: message.id, subject: message.subject?.trim() || item.title, category: item.category,
              };
              const record: EventRecord = {
                id, workspace: context.workspace, calendar: calendar.id, series, title: item.title,
                ...(item.description ? { description: item.description } : {}),
                ...(item.location ? { location: item.location } : {}),
                mailSource, attendees: [], attachments: [],
                busy: item.time.kind !== "allDay", visibility: "private",
                ...seriesBounds(series), version: 1, createdBy: context.actor.id, createdAt: at, updatedAt: at,
              };
              await repository.atomically(async (store) => {
                if (calendar.version === 0) {
                  const kept = await store.calendar(context.workspace, calendar.id);
                  if (!kept) await store.putCalendar({ ...calendar, version: 1, createdAt: at, updatedAt: at });
                }
                const again = await store.mailImport(context.workspace, context.actor.id, item.sourceKey);
                if (again) { skippedExisting += 1; return; }
                await store.putEvent(record);
                await store.putMailImport({
                  workspace: context.workspace, person: context.actor.id, sourceKey: item.sourceKey,
                  mailbox, messageId: message.id, eventId: record.id, category: item.category, importedAt: at,
                });
                await events.publish(context, calendarEvents.eventCreated.type, {
                  calendar: record.calendar, event: record.id, version: 1, imported: true,
                }, { subject: record.calendar });
              });
              created.push({ eventId: record.id, title: record.title, category: item.category, mailbox, messageId: message.id, start: item.time.start });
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
