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
 * Microsoft 365 Calendar provider over Microsoft Graph v1.0 (BP81; Part CL — CL.1; COX-BP-001, AC 17).
 *
 * Uses:
 * - `POST /v1.0/me/calendar/getSchedule` for free/busy queries
 * - `GET /v1.0/me/calendarView?$select=start,end,showAs,isCancelled,categories` for minimal busy-span
 *   classification (`meeting` / `focus_time` / `out_of_office`) without ever selecting or persisting
 *   `subject`, `body`, `bodyPreview`, or `attendees` (CL.1 no-full-copy rule)
 * - Optional `POST /v1.0/me/events` when write-back is enabled by both the organization and the member.
 */

export const DEFAULT_MICROSOFT_GRAPH_BASE_URL = "https://graph.microsoft.com";

export const microsoftCalendarAbilities: CalendarProviderAbilities = {
  readEvents: true,
  writeEvents: true,
  freeBusy: true,
  invitations: true,
  rooms: true,
  changeNotifications: true,
};

interface GraphDateTime {
  dateTime?: string;
  timeZone?: string;
}

interface GraphScheduleItem {
  status?: string;
  start?: GraphDateTime;
  end?: GraphDateTime;
}

interface GraphGetScheduleResponse {
  value?: { scheduleId?: string; scheduleItems?: GraphScheduleItem[] }[];
}

interface GraphCalendarViewEvent {
  start?: GraphDateTime;
  end?: GraphDateTime;
  showAs?: string;
  isCancelled?: boolean;
  categories?: string[];
}

interface GraphCalendarViewResponse {
  value?: GraphCalendarViewEvent[];
}

interface GraphCreatedEvent {
  id?: string;
  iCalUId?: string;
}

function classifyMicrosoftShowAs(showAs: string | undefined, categories: readonly string[] | undefined): ExternalBusyKind | undefined {
  const status = (showAs ?? "busy").toLowerCase();
  if (status === "free" || status === "workingelsewhere" || status === "unknown") return undefined;
  if (status === "oof") return "out_of_office";
  if ((categories ?? []).some((cat) => /\bfocus\b/i.test(cat))) return "focus_time";
  if (status === "busy" || status === "tentative") return "meeting";
  return "busy";
}

function classifyScheduleStatus(status: string | undefined): ExternalBusyKind | undefined {
  const s = (status ?? "").toLowerCase();
  if (!s || s === "free" || s === "workingelsewhere" || s === "unknown") return undefined;
  if (s === "oof") return "out_of_office";
  if (s === "busy" || s === "tentative") return "meeting";
  return "busy";
}

export function microsoftCalendarProvider(
  options: { fetch?: typeof fetch; baseUrl?: string; addressRules?: AddressRules } = {},
): CalendarProvider {
  const defaultBase = options.baseUrl ?? DEFAULT_MICROSOFT_GRAPH_BASE_URL;

  const rulesOf = (ctx: CalendarProviderContext): AddressRules =>
    ctx.addressRules ?? options.addressRules ?? DEFAULT_ADDRESS_RULES;

  const maxBytesOf = (ctx: CalendarProviderContext): number =>
    ctx.maxResponseBytes ?? EXTERNAL_CALENDAR_MAX_RESPONSE_BYTES;

  const baseOf = (ctx: CalendarProviderContext) =>
    normalizeProviderEndpoint(ctx.endpointUrl || defaultBase, "Microsoft 365 Calendar", rulesOf(ctx));

  const tokenOf = (ctx: CalendarProviderContext) => {
    const token = ctx.credential?.accessToken?.trim();
    if (!token) {
      throw new WorkspaceError("precondition_failed", "Microsoft 365 calendar account has no access token configured.", {
        detail: { reconnect: true, provider: "microsoft" },
      });
    }
    return token;
  };

  async function graph<T>(ctx: CalendarProviderContext, path: string, init: RequestInit = {}): Promise<T> {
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
      throw new WorkspaceError("unavailable", `Microsoft 365 did not answer: ${(error as Error).message}`, { retryable: true });
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new WorkspaceError("unavailable", "Microsoft 365 returned a redirect, which is refused.");
    }
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      throw new WorkspaceError("precondition_failed", "Microsoft 365 rejected the account credential; reconnect required.", {
        detail: { reconnect: true, provider: "microsoft", status: 401 },
      });
    }
    if (response.status === 403) {
      const body = await readBoundedResponseJson<{ error?: { message?: string } }>(response, Math.min(maxBytes, 64 * 1024), "Microsoft 365")
        .catch(() => ({} as { error?: { message?: string } }));
      throw new WorkspaceError("forbidden", `Microsoft 365 refused the calendar request: ${body.error?.message ?? "403"}.`);
    }
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      throw new WorkspaceError("not_found", "Microsoft 365 calendar endpoint was not found.");
    }
    if (!response.ok) {
      const body = await readBoundedResponseJson<{ error?: { message?: string } }>(response, Math.min(maxBytes, 64 * 1024), "Microsoft 365")
        .catch(() => ({} as { error?: { message?: string } }));
      throw new WorkspaceError("unavailable", `Microsoft 365 answered ${response.status}: ${body.error?.message ?? "error"}.`, {
        retryable: response.status >= 500 || response.status === 429,
      });
    }
    if (response.status === 204) return {} as T;
    return readBoundedResponseJson<T>(response, maxBytes, "Microsoft 365");
  }

  const provider: CalendarProvider = {
    kind: "microsoft",
    abilities: () => ({ ...microsoftCalendarAbilities }),

    async testConnection(ctx: CalendarProviderContext): Promise<CalendarProviderTestResult> {
      try {
        await graph(ctx, "/v1.0/me/calendar?$select=id");
        return { ok: true, status: 200 };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    },

    async fetchFreeBusy(ctx: CalendarProviderContext, range: { from: number; to: number }): Promise<CalendarBusySpan[]> {
      const scheduleTarget = ctx.accountLabel.trim() || "me";
      const answer = await graph<GraphGetScheduleResponse>(ctx, "/v1.0/me/calendar/getSchedule", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          prefer: 'outlook.timezone="UTC"',
        },
        body: JSON.stringify({
          schedules: [scheduleTarget],
          startTime: { dateTime: new Date(range.from).toISOString(), timeZone: "UTC" },
          endTime: { dateTime: new Date(range.to).toISOString(), timeZone: "UTC" },
          availabilityViewInterval: 30,
        }),
      });
      const spans: CalendarBusySpan[] = [];
      for (const entry of answer.value ?? []) {
        for (const item of entry.scheduleItems ?? []) {
          const busyKind = classifyScheduleStatus(item.status);
          if (!busyKind) continue;
          const startAt = parseExternalDateTime(item.start?.dateTime, item.start?.timeZone);
          const endAt = parseExternalDateTime(item.end?.dateTime, item.end?.timeZone);
          if (startAt !== undefined && endAt !== undefined) {
            spans.push({ startAt, endAt, busyKind });
          }
        }
      }
      return normalizeBusySpans(spans, range);
    },

    async listWindowBusy(ctx: CalendarProviderContext, range: { from: number; to: number }): Promise<CalendarBusySpan[]> {
      const params = new URLSearchParams({
        startDateTime: new Date(range.from).toISOString(),
        endDateTime: new Date(range.to).toISOString(),
        $select: "start,end,showAs,isCancelled,categories",
      });
      try {
        const answer = await graph<GraphCalendarViewResponse>(
          ctx,
          `/v1.0/me/calendarView?${params.toString()}`,
          { headers: { prefer: 'outlook.timezone="UTC"' } },
        );
        const spans: CalendarBusySpan[] = [];
        for (const item of answer.value ?? []) {
          if (item.isCancelled) continue;
          const busyKind = classifyMicrosoftShowAs(item.showAs, item.categories);
          if (!busyKind) continue;
          const startAt = parseExternalDateTime(item.start?.dateTime, item.start?.timeZone);
          const endAt = parseExternalDateTime(item.end?.dateTime, item.end?.timeZone);
          if (startAt !== undefined && endAt !== undefined) {
            spans.push({ startAt, endAt, busyKind });
          }
        }
        return normalizeBusySpans(spans, range);
      } catch (error) {
        if (error instanceof WorkspaceError && (error.code === "forbidden" || error.code === "not_found")) {
          return provider.fetchFreeBusy(ctx, range);
        }
        throw error;
      }
    },

    async writeEvent(ctx: CalendarProviderContext, event: CalendarWriteEventInput): Promise<CalendarWriteEventResult> {
      const tz = event.timeZone || "UTC";
      const created = await graph<GraphCreatedEvent>(ctx, "/v1.0/me/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subject: event.title,
          ...(event.description ? { body: { contentType: "text", content: event.description } } : {}),
          ...(event.location ? { location: { displayName: event.location } } : {}),
          start: { dateTime: new Date(event.startAt).toISOString(), timeZone: tz },
          end: { dateTime: new Date(event.endAt).toISOString(), timeZone: tz },
          ...(event.attendees?.length
            ? { attendees: event.attendees.map((address) => ({ emailAddress: { address }, type: "required" })) }
            : {}),
        }),
      });
      return {
        externalEventId: created.id ?? event.uid ?? `ms-${event.startAt}`,
        ...(created.iCalUId ? { uid: created.iCalUId } : event.uid ? { uid: event.uid } : {}),
      };
    },
  };

  return provider;
}
