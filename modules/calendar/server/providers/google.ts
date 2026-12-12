import { googleMeetingTransport } from "./google-meetings.ts";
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
  readBoundedResponseJson,
  type AddressRules,
  type CalendarBusySpan,
  type CalendarProvider,
  type CalendarProviderContext,
  type CalendarProviderTestResult,
  type CalendarWriteEventInput,
  type CalendarWriteEventResult,
} from "./types.ts";

/*
 * Google Calendar REST v3 provider (BP81; Part CL — CL.1; COX-BP-001).
 *
 * Uses:
 * - `POST /calendar/v3/freeBusy` for minimal free/busy queries
 * - Event windows with no titles, descriptions or guest identities. A single projected
 *   participant flag lets us exclude invitations declined on the connected calendar.
 * - Optional `POST /calendar/v3/calendars/{calendarId}/events` when write-back is enabled
 *   by both the organization and the member.
 */

export const DEFAULT_GOOGLE_CALENDAR_BASE_URL = "https://www.googleapis.com";

export const googleCalendarAbilities: CalendarProviderAbilities = {
  readEvents: true,
  writeEvents: true,
  freeBusy: true,
  invitations: true,
  rooms: true,
  changeNotifications: true,
};

interface GoogleFreeBusyResponse {
  calendars?: Record<string, { errors?: { reason?: string }[]; busy?: { start?: string; end?: string }[] }>;
}

interface GoogleMinimalEvent {
  status?: string;
  transparency?: string;
  eventType?: string;
  attendees?: { self?: boolean; responseStatus?: string }[];
  start?: { dateTime?: string; date?: string; timeZone?: string };
  end?: { dateTime?: string; date?: string; timeZone?: string };
}

interface GoogleEventsListResponse {
  items?: GoogleMinimalEvent[];
  timeZone?: string;
  nextPageToken?: string;
}

interface GoogleCreatedEvent {
  id?: string;
  iCalUID?: string;
}

function classifyGoogleEvent(item: GoogleMinimalEvent): ExternalBusyKind | undefined {
  if (item.status === "cancelled") return undefined;
  if (item.transparency === "transparent") return undefined;
  if (item.attendees?.some((attendee) => attendee.self && attendee.responseStatus === "declined")) return undefined;
  if (item.eventType === "outOfOffice") return "out_of_office";
  if (item.eventType === "focusTime") return "focus_time";
  return "meeting";
}

export function googleCalendarProvider(
  options: { fetch?: typeof fetch; baseUrl?: string; addressRules?: AddressRules } = {},
): CalendarProvider {
  const defaultBase = options.baseUrl ?? DEFAULT_GOOGLE_CALENDAR_BASE_URL;

  const rulesOf = (ctx: CalendarProviderContext): AddressRules =>
    ctx.addressRules ?? options.addressRules ?? DEFAULT_ADDRESS_RULES;

  const maxBytesOf = (ctx: CalendarProviderContext): number =>
    ctx.maxResponseBytes ?? EXTERNAL_CALENDAR_MAX_RESPONSE_BYTES;

  const baseOf = (ctx: CalendarProviderContext) =>
    normalizeProviderEndpoint(ctx.endpointUrl || defaultBase, "Google Calendar", rulesOf(ctx));

  const calendarIdOf = (ctx: CalendarProviderContext) => ctx.accountLabel.trim() || "primary";
  const eventsPath = (ctx: CalendarProviderContext) =>
    `/calendar/v3/calendars/${encodeURIComponent(calendarIdOf(ctx))}/events`;

  const tokenOf = (ctx: CalendarProviderContext) => {
    const token = ctx.credential?.accessToken?.trim();
    if (!token) {
      throw new WorkspaceError("precondition_failed", "Google Calendar account has no access token configured.", {
        detail: { reconnect: true, provider: "google" },
      });
    }
    return token;
  };

  async function request<T>(ctx: CalendarProviderContext, path: string, init: RequestInit = {}, retried = false): Promise<T> {
    const rules = rulesOf(ctx);
    const maxBytes = maxBytesOf(ctx);
    const url = `${baseOf(ctx)}${path}`;
    const token = tokenOf(ctx);
    const customFetch = ctx.fetch ?? options.fetch;
    const fetcher = customFetch ?? guardedProviderFetch(rules, maxBytes, EXTERNAL_CALENDAR_FETCH_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetcher(url, {
        ...init,
        redirect: "error",
        headers: {
          accept: "application/json",
          ...(init.headers as Record<string, string> | undefined),
          authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(EXTERNAL_CALENDAR_FETCH_TIMEOUT_MS),
      });
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      throw new WorkspaceError("unavailable", `Google Calendar did not answer: ${(error as Error).message}`, { retryable: true });
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new WorkspaceError("unavailable", "Google Calendar returned a redirect, which is refused.");
    }
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      if (!retried && ctx.credential?.renew) {
        ctx.credential.accessToken = await ctx.credential.renew(token);
        return request<T>(ctx, path, init, true);
      }
      await ctx.credential?.rejected?.();
      throw new WorkspaceError("precondition_failed", "Google Calendar rejected the account credential; reconnect required.", {
        detail: { reconnect: true, provider: "google", status: 401 },
      });
    }
    if (response.status === 403) {
      const body = await readBoundedResponseJson<{ error?: { message?: string } }>(response, Math.min(maxBytes, 64 * 1024), "Google Calendar")
        .catch(() => ({} as { error?: { message?: string } }));
      throw new WorkspaceError("forbidden", `Google Calendar refused the request: ${body.error?.message ?? "403"}.`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new WorkspaceError("unavailable", `Google Calendar answered ${response.status}.`, {
        retryable: response.status >= 500 || response.status === 429, detail: { status: response.status },
      });
    }
    if (response.status === 204) return {} as T;
    return readBoundedResponseJson<T>(response, maxBytes, "Google Calendar");
  }

  const provider: CalendarProvider = {
    kind: "google",
    googleMeetings: googleMeetingTransport(eventsPath, request),
    abilities: () => ({ ...googleCalendarAbilities }),

    async testConnection(ctx: CalendarProviderContext): Promise<CalendarProviderTestResult> {
      try {
        const from = Date.now();
        await provider.listWindowBusy(ctx, { from, to: from + 60_000 });
        return { ok: true, status: 200 };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    },

    async fetchFreeBusy(ctx: CalendarProviderContext, range: { from: number; to: number }): Promise<CalendarBusySpan[]> {
      const calendarId = calendarIdOf(ctx);
      const answer = await request<GoogleFreeBusyResponse>(ctx, "/calendar/v3/freeBusy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          timeMin: new Date(range.from).toISOString(),
          timeMax: new Date(range.to).toISOString(),
          items: [{ id: calendarId }],
        }),
      });
      const spans: CalendarBusySpan[] = [];
      // Google can return HTTP 200 with a per-calendar error. An unreadable calendar is not free.
      const calendars = Object.values(answer.calendars ?? {});
      const cal = calendars[0];
      if (calendars.length !== 1 || cal.errors?.length || !Array.isArray(cal.busy)) {
        throw new WorkspaceError("unavailable", "Google Calendar could not read availability for the selected calendar.");
      }
      for (const entry of cal.busy) {
        const startAt = parseExternalDateTime(entry.start);
        const endAt = parseExternalDateTime(entry.end);
        if (startAt !== undefined && endAt !== undefined) {
          spans.push({ startAt, endAt, busyKind: "busy" });
        }
      }
      return normalizeBusySpans(spans, range);
    },

    async listWindowBusy(ctx: CalendarProviderContext, range: { from: number; to: number }): Promise<CalendarBusySpan[]> {
      const params = new URLSearchParams({
        singleEvents: "true",
        timeMin: new Date(range.from).toISOString(),
        timeMax: new Date(range.to).toISOString(),
        maxResults: "2500",
        maxAttendees: "1",
        fields: "nextPageToken,timeZone,items(status,transparency,eventType,start,end,attendees(self,responseStatus))",
      });
      try {
        const spans: CalendarBusySpan[] = [];
        // Limit the work for very dense calendars. Free/busy covers the whole window in one request.
        for (let page = 0; page < 20; page++) {
          const answer = await request<GoogleEventsListResponse>(ctx, `${eventsPath(ctx)}?${params}`);
          for (const item of answer.items ?? []) {
            const busyKind = classifyGoogleEvent(item);
            if (!busyKind) continue;
            const startAt = parseExternalDateTime(item.start?.dateTime ?? item.start?.date, item.start?.timeZone ?? answer.timeZone);
            const endAt = parseExternalDateTime(item.end?.dateTime ?? item.end?.date, item.end?.timeZone ?? answer.timeZone);
            if (startAt !== undefined && endAt !== undefined) spans.push({ startAt, endAt, busyKind });
          }
          if (!answer.nextPageToken) return normalizeBusySpans(spans, range);
          params.set("pageToken", answer.nextPageToken);
        }
        return provider.fetchFreeBusy(ctx, range);
      } catch (error) {
        if (error instanceof WorkspaceError && (error.code === "forbidden" || error.code === "not_found")) {
          return provider.fetchFreeBusy(ctx, range);
        }
        throw error;
      }
    },

    async writeEvent(ctx: CalendarProviderContext, event: CalendarWriteEventInput): Promise<CalendarWriteEventResult> {
      const tz = event.timeZone || "UTC";
      const created = await request<GoogleCreatedEvent>(ctx, eventsPath(ctx), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          summary: event.title,
          ...(event.description ? { description: event.description } : {}),
          ...(event.location ? { location: event.location } : {}),
          start: event.allDay ? { date: event.allDay.start } : { dateTime: new Date(event.startAt).toISOString(), timeZone: tz },
          end: event.allDay ? { date: event.allDay.end } : { dateTime: new Date(event.endAt).toISOString(), timeZone: tz },
          ...(event.recurrence ? { recurrence: [`RRULE:${event.recurrence.replace(/^RRULE:/i, "")}`] } : {}),
          ...(event.attendees?.length ? { attendees: event.attendees.map((email) => ({ email })) } : {}),
          ...(event.uid ? { iCalUID: event.uid } : {}),
        }),
      });
      return {
        externalEventId: created.id ?? event.uid ?? `google-${event.startAt}`,
        ...(created.iCalUID ? { uid: created.iCalUID } : event.uid ? { uid: event.uid } : {}),
      };
    },
  };

  return provider;
}
