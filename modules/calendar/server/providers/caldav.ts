import { randomUUID } from "node:crypto";
import type { CalendarProviderAbilities, ExternalBusyKind } from "@open-workspace/calendar-contracts/coexistence";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  normalizeBusySpans,
  normalizeProviderEndpoint,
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

/** Formats an epoch ms timestamp as RFC 5545 UTC `YYYYMMDDTHHMMSSZ`. */
export function formatIcalUtc(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/** Parses an RFC 5545 `YYYYMMDDTHHMMSSZ`, `YYYYMMDDTHHMMSS`, or `YYYYMMDD` value to epoch ms. */
export function parseIcalTimestamp(raw: string): number | undefined {
  const clean = raw.trim();
  const utc = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/i.exec(clean);
  if (utc) {
    const [, y, mo, d, h, mi, s] = utc;
    const ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
    return Number.isFinite(ms) ? ms : undefined;
  }
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(clean);
  if (dateOnly) {
    const [, y, mo, d] = dateOnly;
    const ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), 0, 0, 0);
    return Number.isFinite(ms) ? ms : undefined;
  }
  const fallback = Date.parse(clean);
  return Number.isFinite(fallback) ? fallback : undefined;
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
    .replaceAll("\\", "\\\\")
    .replaceAll(";", "\\;")
    .replaceAll(",", "\\,")
    .replace(/\r?\n/g, "\\n");
}

/** Extracts minimal busy spans from raw iCalendar text or XML multistatus containing `<calendar-data>`. */
export function parseCaldavBusyPayload(body: string, range: { from: number; to: number }): CalendarBusySpan[] {
  const blocks: string[] = [];
  const xmlMatches = [...body.matchAll(/<(?:\w+:)?calendar-data\b[^>]*>([\s\S]*?)<\/(?:\w+:)?calendar-data>/gi)];
  if (xmlMatches.length > 0) {
    for (const match of xmlMatches) {
      const inner = match[1].replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, "$1");
      blocks.push(unescapeXml(inner));
    }
  } else {
    blocks.push(body);
  }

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
      const prop = /^([A-Z-]+)(?:;[^:]+)?:(.*)$/i.exec(trimmed);
      if (!prop) continue;
      const name = prop[1].toUpperCase();
      const val = prop[2].trim();
      if (name === "DTSTART") dtStart = parseIcalTimestamp(val);
      else if (name === "DTEND") dtEnd = parseIcalTimestamp(val);
      else if (name === "TRANSP" && val.toUpperCase() === "TRANSPARENT") transparent = true;
      else if (name === "STATUS" && val.toUpperCase() === "CANCELLED") cancelled = true;
      else if (name === "CATEGORIES") categories = categories ? `${categories},${val}` : val;
    }
  }
  return normalizeBusySpans(spans, range);
}

export function caldavCalendarProvider(options: { fetch?: typeof fetch; baseUrl?: string } = {}): CalendarProvider {
  const defaultFetch = options.fetch ?? fetch;

  const endpointOf = (ctx: CalendarProviderContext) => {
    const raw = ctx.endpointUrl || options.baseUrl;
    if (!raw) throw new WorkspaceError("not_configured", "CalDAV provider requires an endpointUrl.");
    return normalizeProviderEndpoint(raw, "CalDAV");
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
    const fetcher = ctx.fetch ?? defaultFetch;
    let response: Response;
    try {
      response = await fetcher(url, {
        ...init,
        redirect: "error",
        headers: {
          ...authHeaderOf(ctx),
          ...(init.headers as Record<string, string> | undefined),
        },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new WorkspaceError("unavailable", `CalDAV server did not answer: ${(error as Error).message}`, { retryable: true });
    }
    if (response.status === 401) {
      throw new WorkspaceError("precondition_failed", "CalDAV server rejected the credential; reconnect required.", {
        detail: { reconnect: true, provider: "caldav", status: 401 },
      });
    }
    if (response.status === 403) {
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
        throw new WorkspaceError("unavailable", `CalDAV free-busy-query answered ${res.status}.`, {
          retryable: res.status >= 500 || res.status === 429,
        });
      }
      return parseCaldavBusyPayload(await res.text(), range);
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
        return provider.fetchFreeBusy(ctx, range);
      }
      if (!res.ok) {
        throw new WorkspaceError("unavailable", `CalDAV calendar-query answered ${res.status}.`, {
          retryable: res.status >= 500 || res.status === 429,
        });
      }
      return parseCaldavBusyPayload(await res.text(), range);
    },

    async writeEvent(ctx: CalendarProviderContext, event: CalendarWriteEventInput): Promise<CalendarWriteEventResult> {
      const uid = event.uid ?? `${randomUUID()}@open-workspace`;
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
        ...(event.attendees ?? []).map((email) => `ATTENDEE:mailto:${email}`),
        "END:VEVENT",
        "END:VCALENDAR",
        "",
      ];
      const res = await send(ctx, `${endpointOf(ctx)}/${safeFile}`, {
        method: "PUT",
        headers: { "content-type": "text/calendar; charset=utf-8" },
        body: lines.join("\r\n"),
      });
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
