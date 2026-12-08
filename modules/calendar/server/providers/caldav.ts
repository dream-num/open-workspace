import { randomUUID } from "node:crypto";
import type { CalendarProviderAbilities, ExternalBusyKind } from "@open-workspace/calendar-contracts/coexistence";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  DEFAULT_ADDRESS_RULES,
  EXTERNAL_CALENDAR_FETCH_TIMEOUT_MS,
  EXTERNAL_CALENDAR_MAX_RESPONSE_BYTES,
  guardedProviderFetch,
  normalizeBusySpans,
  normalizeProviderEndpoint,
  parseExternalDateTime,
  readBoundedResponseText,
  type AddressRules,
  type CalendarBusySpan,
  type CalendarProvider,
  type CalendarProviderContext,
  type CalendarProviderTestResult,
  type CalendarWriteEventInput,
  type CalendarWriteEventResult,
} from "./types.ts";

/*
 * CalDAV (RFC 4791) calendar provider (BP81; Part CL — CL.1; COX-BP-001).
 *
 * Uses:
 * - `REPORT` with `<C:free-busy-query>` for minimal free/busy queries
 * - `REPORT` with `<C:calendar-query>` parsing ONLY `DTSTART`, `DTEND`, `TRANSP`, `STATUS`,
 *   and `CATEGORIES` from returned `VEVENT`s — discarding `SUMMARY`, `DESCRIPTION`, `ATTENDEE`,
 *   and all private fields (CL.1 no-full-copy rule)
 * - Optional `PUT <endpoint>/<uid>.ics` with RFC 5545 `VEVENT` when write-back is enabled by
 *   both the organization and the member.
 */

export const caldavCalendarAbilities: CalendarProviderAbilities = {
  readEvents: true,
  writeEvents: true,
  freeBusy: true,
  invitations: false,
  rooms: false,
  changeNotifications: false,
};

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const SAFE_ATTENDEE_EMAIL = /^[^\s@<>",;:()\\]+@[^\s@<>",;:()\\]+\.[^\s@<>",;:()\\]+$/;

/** Formats an epoch ms timestamp as RFC 5545 UTC `YYYYMMDDTHHMMSSZ`. */
export function formatIcalUtc(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/**
 * Parses an RFC 5545 `YYYYMMDDTHHMMSSZ`, `YYYYMMDDTHHMMSS` (with optional `TZID`), or `YYYYMMDD`
 * value to epoch ms. Resolves non-UTC IANA `TZID` cleanly into UTC rather than assuming UTC.
 */
export function parseIcalTimestamp(raw: string, tzid?: string): number | undefined {
  const clean = raw.trim();
  const stamped = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i.exec(clean);
  if (stamped) {
    const [, y, mo, d, h, mi, s, z] = stamped;
    if (z) {
      const ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
      return Number.isFinite(ms) ? ms : undefined;
    }
    return parseExternalDateTime(`${y}-${mo}-${d}T${h}:${mi}:${s}`, tzid);
  }
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(clean);
  if (dateOnly) {
    const [, y, mo, d] = dateOnly;
    return parseExternalDateTime(`${y}-${mo}-${d}`, tzid);
  }
  return parseExternalDateTime(clean, tzid);
}

function unescapeXml(text: string): string {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function escapeIcalText(text: string): string {
  return text
    .replaceAll("\x00", "")
    .replaceAll("\\", "\\\\")
    .replaceAll(";", "\\;")
    .replaceAll(",", "\\,")
    .replace(/\r\n|\r|\n/g, "\\n");
}

function isCalendarDataTagName(tagName: string): boolean {
  const colon = tagName.indexOf(":");
  if (colon < 0) return tagName === "calendar-data";
  const prefix = tagName.slice(0, colon);
  const local = tagName.slice(colon + 1);
  if (local !== "calendar-data" || prefix.length === 0) return false;
  for (let i = 0; i < prefix.length; i++) {
    const ch = prefix.charCodeAt(i);
    const ok = (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch === 95 || ch === 45 || ch === 46;
    if (!ok) return false;
  }
  return true;
}

/**
 * Strictly O(n) single-pass extractor for `<calendar-data>` / `<prefix:calendar-data>` XML elements.
 * Never uses backtracking regexes so pathological payloads (e.g. tens of thousands of unclosed tags)
 * finish in linear time.
 */
export function extractCalendarDataBlocks(body: string): string[] {
  const lower = body.toLowerCase();
  const blocks: string[] = [];
  let pos = 0;

  while (pos < body.length) {
    const lt = lower.indexOf("<", pos);
    if (lt < 0) break;
    const gt = lower.indexOf(">", lt + 1);
    if (gt < 0) break;

    pos = gt + 1;
    // Skip closing tags, comments, processing instructions, CDATA, and self-closing tags.
    const nextCh = lower.charCodeAt(lt + 1);
    if (nextCh === 47 /* / */ || nextCh === 33 /* ! */ || nextCh === 63 /* ? */) continue;
    if (lower.charCodeAt(gt - 1) === 47 /* / */) continue;

    // Read opening tag name linearly until whitespace or '>'.
    let nameEnd = lt + 1;
    while (nameEnd < gt) {
      const c = lower.charCodeAt(nameEnd);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 47) break;
      nameEnd++;
    }
    const tagName = lower.slice(lt + 1, nameEnd);
    if (!isCalendarDataTagName(tagName)) continue;

    const contentStart = gt + 1;
    let scan = contentStart;
    let closeStart = -1;
    let closeEnd = -1;
    while (scan < body.length) {
      const cLt = lower.indexOf("</", scan);
      if (cLt < 0) break;
      const cGt = lower.indexOf(">", cLt + 2);
      if (cGt < 0) break;
      const closeTag = lower.slice(cLt + 2, cGt).trim();
      if (isCalendarDataTagName(closeTag)) {
        closeStart = cLt;
        closeEnd = cGt;
        break;
      }
      scan = cGt + 1;
    }

    // If no closing tag exists anywhere in the remainder, no subsequent opening tag can match either.
    if (closeStart < 0) break;

    let inner = body.slice(contentStart, closeStart);
    const trimmedInner = inner.trim();
    if (trimmedInner.startsWith("<![CDATA[") && trimmedInner.endsWith("]]>")) {
      inner = trimmedInner.slice(9, -3);
    }
    blocks.push(unescapeXml(inner));
    pos = closeEnd + 1;
  }

  return blocks;
}

function extractTzid(params: string | undefined): string | undefined {
  if (!params) return undefined;
  const match = /(?:^|;)TZID=(?:"([^"]+)"|([^;]+))/i.exec(params);
  const raw = (match?.[1] ?? match?.[2])?.trim();
  return raw || undefined;
}

/** Extracts minimal busy spans from raw iCalendar text or XML multistatus containing `<calendar-data>`. */
export function parseCaldavBusyPayload(body: string, range: { from: number; to: number }): CalendarBusySpan[] {
  const extracted = extractCalendarDataBlocks(body);
  const blocks = extracted.length > 0 ? extracted : [body];

  const spans: CalendarBusySpan[] = [];
  for (const raw of blocks) {
    // RFC 5545 line unfolding (CRLF or LF followed by space/tab).
    const unfolded = raw.replace(/\r?\n[ \t]/g, "");
    const lines = unfolded.split(/\r?\n/);

    // 1. Parse VFREEBUSY FREEBUSY properties (e.g., FREEBUSY;FBTYPE=BUSY:20261208T100000Z/20261208T110000Z)
    for (const line of lines) {
      const fb = /^FREEBUSY(?:;([^:]+))?:(.+)$/i.exec(line.trim());
      if (!fb) continue;
      const params = (fb[1] ?? "").toUpperCase();
      if (params.includes("FBTYPE=FREE")) continue;
      const busyKind: ExternalBusyKind = params.includes("BUSY-UNAVAILABLE") ? "out_of_office" : "busy";
      for (const period of fb[2].split(",")) {
        const [startRaw, endRaw] = period.trim().split("/");
        const startAt = startRaw ? parseIcalTimestamp(startRaw) : undefined;
        const endAt = endRaw ? parseIcalTimestamp(endRaw) : undefined;
        if (startAt !== undefined && endAt !== undefined) {
          spans.push({ startAt, endAt, busyKind });
        }
      }
    }

    // 2. Parse VEVENT blocks minimally (ONLY DTSTART, DTEND, TRANSP, STATUS, CATEGORIES — discard SUMMARY/DESCRIPTION/ATTENDEE!)
    let inEvent = false;
    let dtStart: number | undefined;
    let dtEnd: number | undefined;
    let transparent = false;
    let cancelled = false;
    let categories = "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (/^BEGIN:VEVENT$/i.test(trimmed)) {
        inEvent = true;
        dtStart = undefined;
        dtEnd = undefined;
        transparent = false;
        cancelled = false;
        categories = "";
        continue;
      }
      if (/^END:VEVENT$/i.test(trimmed)) {
        if (inEvent && !transparent && !cancelled && dtStart !== undefined && dtEnd !== undefined) {
          let busyKind: ExternalBusyKind = "meeting";
          if (/\b(?:out[- ]?of[- ]?office|ooo)\b/i.test(categories)) busyKind = "out_of_office";
          else if (/\bfocus\b/i.test(categories)) busyKind = "focus_time";
          spans.push({ startAt: dtStart, endAt: dtEnd, busyKind });
        }
        inEvent = false;
        continue;
      }
      if (!inEvent) continue;
      const prop = /^([A-Z-]+)(?:;([^:]+))?:(.*)$/i.exec(trimmed);
      if (!prop) continue;
      const name = prop[1].toUpperCase();
      const params = prop[2];
      const val = prop[3].trim();
      if (name === "DTSTART") dtStart = parseIcalTimestamp(val, extractTzid(params));
      else if (name === "DTEND") dtEnd = parseIcalTimestamp(val, extractTzid(params));
      else if (name === "TRANSP" && val.toUpperCase() === "TRANSPARENT") transparent = true;
      else if (name === "STATUS" && val.toUpperCase() === "CANCELLED") cancelled = true;
      else if (name === "CATEGORIES") categories = categories ? `${categories},${val}` : val;
    }
  }
  return normalizeBusySpans(spans, range);
}

function validateUid(raw: string): string {
  if (!raw || !raw.trim() || CONTROL_CHARS.test(raw) || /\s/.test(raw)) {
    throw new WorkspaceError("invalid_input", "CalDAV event UID must not contain whitespace or control characters.");
  }
  return raw;
}

function validateAttendeeEmail(raw: string): string {
  if (CONTROL_CHARS.test(raw)) {
    throw new WorkspaceError("invalid_input", "CalDAV attendee address must not contain control characters.");
  }
  const trimmed = raw.trim();
  if (!SAFE_ATTENDEE_EMAIL.test(trimmed) || trimmed.length > 320) {
    throw new WorkspaceError("invalid_input", `CalDAV attendee address "${trimmed}" is not a valid email address.`);
  }
  return trimmed;
}

export function caldavCalendarProvider(
  options: { fetch?: typeof fetch; baseUrl?: string; addressRules?: AddressRules } = {},
): CalendarProvider {
  const rulesOf = (ctx: CalendarProviderContext): AddressRules =>
    ctx.addressRules ?? options.addressRules ?? DEFAULT_ADDRESS_RULES;

  const maxBytesOf = (ctx: CalendarProviderContext): number =>
    ctx.maxResponseBytes ?? EXTERNAL_CALENDAR_MAX_RESPONSE_BYTES;

  const endpointOf = (ctx: CalendarProviderContext) => {
    const raw = ctx.endpointUrl || options.baseUrl;
    if (!raw) throw new WorkspaceError("not_configured", "CalDAV provider requires an endpointUrl.");
    return normalizeProviderEndpoint(raw, "CalDAV", rulesOf(ctx));
  };

  const authHeaderOf = (ctx: CalendarProviderContext): Record<string, string> => {
    const token = ctx.credential?.accessToken?.trim();
    if (token) return { authorization: `Bearer ${token}` };
    const username = ctx.credential?.username?.trim();
    const password = ctx.credential?.password;
    if (username && password !== undefined) {
      return { authorization: `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}` };
    }
    return {};
  };

  async function send(ctx: CalendarProviderContext, url: string, init: RequestInit): Promise<Response> {
    const rules = rulesOf(ctx);
    const maxBytes = maxBytesOf(ctx);
    const customFetch = ctx.fetch ?? options.fetch;
    const fetcher = customFetch ?? guardedProviderFetch(rules, maxBytes, EXTERNAL_CALENDAR_FETCH_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetcher(url, {
        ...init,
        redirect: "error",
        headers: {
          ...authHeaderOf(ctx),
          ...(init.headers as Record<string, string> | undefined),
        },
        signal: AbortSignal.timeout(EXTERNAL_CALENDAR_FETCH_TIMEOUT_MS),
      });
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      throw new WorkspaceError("unavailable", `CalDAV server did not answer: ${(error as Error).message}`, { retryable: true });
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new WorkspaceError("unavailable", "CalDAV server returned a redirect, which is refused.");
    }
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      throw new WorkspaceError("precondition_failed", "CalDAV server rejected the credential; reconnect required.", {
        detail: { reconnect: true, provider: "caldav", status: 401 },
      });
    }
    if (response.status === 403) {
      await response.body?.cancel().catch(() => undefined);
      throw new WorkspaceError("forbidden", "CalDAV server refused access to the calendar.");
    }
    return response;
  }

  const provider: CalendarProvider = {
    kind: "caldav",
    abilities: () => ({ ...caldavCalendarAbilities }),

    async testConnection(ctx: CalendarProviderContext): Promise<CalendarProviderTestResult> {
      try {
        const res = await send(ctx, endpointOf(ctx), { method: "OPTIONS" });
        await res.body?.cancel().catch(() => undefined);
        return res.ok ? { ok: true, status: res.status } : { ok: false, status: res.status, message: `CalDAV answered ${res.status}` };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    },

    async fetchFreeBusy(ctx: CalendarProviderContext, range: { from: number; to: number }): Promise<CalendarBusySpan[]> {
      const xml = [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<C:free-busy-query xmlns:C="urn:ietf:params:xml:ns:caldav">',
        `  <C:time-range start="${formatIcalUtc(range.from)}" end="${formatIcalUtc(range.to)}"/>`,
        "</C:free-busy-query>",
      ].join("\n");
      const res = await send(ctx, endpointOf(ctx), {
        method: "REPORT",
        headers: { "content-type": "application/xml; charset=utf-8", depth: "1" },
        body: xml,
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new WorkspaceError("unavailable", `CalDAV free-busy-query answered ${res.status}.`, {
          retryable: res.status >= 500 || res.status === 429,
        });
      }
      const text = await readBoundedResponseText(res, maxBytesOf(ctx), "CalDAV");
      return parseCaldavBusyPayload(text, range);
    },

    async listWindowBusy(ctx: CalendarProviderContext, range: { from: number; to: number }): Promise<CalendarBusySpan[]> {
      const xml = [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">',
        "  <D:prop><C:calendar-data/></D:prop>",
        "  <C:filter>",
        '    <C:comp-filter name="VCALENDAR">',
        '      <C:comp-filter name="VEVENT">',
        `        <C:time-range start="${formatIcalUtc(range.from)}" end="${formatIcalUtc(range.to)}"/>`,
        "      </C:comp-filter>",
        "    </C:comp-filter>",
        "  </C:filter>",
        "</C:calendar-query>",
      ].join("\n");
      const res = await send(ctx, endpointOf(ctx), {
        method: "REPORT",
        headers: { "content-type": "application/xml; charset=utf-8", depth: "1" },
        body: xml,
      });
      if (res.status === 405 || res.status === 501) {
        await res.body?.cancel().catch(() => undefined);
        return provider.fetchFreeBusy(ctx, range);
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new WorkspaceError("unavailable", `CalDAV calendar-query answered ${res.status}.`, {
          retryable: res.status >= 500 || res.status === 429,
        });
      }
      const text = await readBoundedResponseText(res, maxBytesOf(ctx), "CalDAV");
      return parseCaldavBusyPayload(text, range);
    },

    async writeEvent(ctx: CalendarProviderContext, event: CalendarWriteEventInput): Promise<CalendarWriteEventResult> {
      const uid = validateUid(event.uid ?? `${randomUUID()}@open-workspace`);
      const attendees = (event.attendees ?? []).map(validateAttendeeEmail);
      const safeFile = `${encodeURIComponent(uid)}.ics`;
      const lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Open Workspace//Calendar Coexistence//EN",
        "BEGIN:VEVENT",
        `UID:${uid}`,
        `DTSTAMP:${formatIcalUtc(Date.now())}`,
        `DTSTART:${formatIcalUtc(event.startAt)}`,
        `DTEND:${formatIcalUtc(event.endAt)}`,
        `SUMMARY:${escapeIcalText(event.title)}`,
        ...(event.description ? [`DESCRIPTION:${escapeIcalText(event.description)}`] : []),
        ...(event.location ? [`LOCATION:${escapeIcalText(event.location)}`] : []),
        ...attendees.map((email) => `ATTENDEE:mailto:${email}`),
        "END:VEVENT",
        "END:VCALENDAR",
        "",
      ];
      const res = await send(ctx, `${endpointOf(ctx)}/${safeFile}`, {
        method: "PUT",
        headers: { "content-type": "text/calendar; charset=utf-8" },
        body: lines.join("\r\n"),
      });
      await res.body?.cancel().catch(() => undefined);
      if (!res.ok) {
        throw new WorkspaceError("unavailable", `CalDAV PUT event answered ${res.status}.`, {
          retryable: res.status >= 500 || res.status === 429,
        });
      }
      return { externalEventId: uid, uid };
    },
  };

  return provider;
}
