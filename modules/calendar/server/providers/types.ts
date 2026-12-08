import type {
  CalendarProviderAbilities,
  CalendarProviderKind,
  ExternalBusyKind,
} from "@open-workspace/calendar-contracts/coexistence";
import { WorkspaceError } from "@open-workspace/core/errors";

/*
 * Calendar provider contract (BP81; Part CL — CL.1; COX-BP-001).
 *
 * Mirrors `modules/mail/server/providers/`: each provider declares its abilities and serves
 * minimal time-span busy projections (`fetchFreeBusy`, `listWindowBusy`) plus optional event
 * write-back (`writeEvent`) and connection checks (`testConnection`).
 *
 * CL.1 No-full-copy rule:
 * Busy spans NEVER carry outside titles, descriptions, attendees, locations, or private bodies.
 */

export interface CalendarBusySpan {
  startAt: number;
  endAt: number;
  busyKind: ExternalBusyKind;
}

export interface CalendarWriteEventInput {
  title: string;
  startAt: number;
  endAt: number;
  timeZone?: string;
  description?: string;
  location?: string;
  attendees?: string[];
  uid?: string;
}

export interface CalendarWriteEventResult {
  externalEventId: string;
  uid?: string;
}

export interface CalendarProviderCredential {
  accessToken?: string;
  username?: string;
  password?: string;
}

export interface CalendarProviderContext {
  workspace: string;
  userId: string;
  accountLabel: string;
  endpointUrl?: string;
  credential?: CalendarProviderCredential;
  fetch?: typeof fetch;
}

export interface CalendarProviderTestResult {
  ok: boolean;
  status?: number;
  message?: string;
}

export interface CalendarProvider {
  readonly kind: CalendarProviderKind;
  abilities(): CalendarProviderAbilities;
  testConnection(ctx: CalendarProviderContext): Promise<CalendarProviderTestResult>;
  fetchFreeBusy(ctx: CalendarProviderContext, range: { from: number; to: number }): Promise<CalendarBusySpan[]>;
  listWindowBusy(ctx: CalendarProviderContext, range: { from: number; to: number }): Promise<CalendarBusySpan[]>;
  writeEvent(ctx: CalendarProviderContext, event: CalendarWriteEventInput): Promise<CalendarWriteEventResult>;
}

/** Validates and normalizes an external calendar provider endpoint URL (http/https only, no embedded credentials). */
export function normalizeProviderEndpoint(raw: string, providerName: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WorkspaceError("invalid_input", `${providerName} endpoint URL is invalid.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new WorkspaceError("invalid_input", `${providerName} endpoint URL must use http or https.`);
  }
  if (parsed.username || parsed.password) {
    throw new WorkspaceError("invalid_input", `${providerName} endpoint URL must not embed credentials.`);
  }
  return trimmed.replace(/\/+$/, "");
}

/** Parses an ISO 8601 / RFC 3339 or Microsoft Graph `{ dateTime, timeZone }` string to epoch ms. */
export function parseExternalDateTime(value: string | undefined, timeZoneHint?: string): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  // All-day date `YYYY-MM-DD`
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const ms = Date.parse(`${trimmed}T00:00:00.000Z`);
    return Number.isFinite(ms) ? ms : undefined;
  }
  // Has explicit timezone designator (Z or +/-HH:MM)
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : undefined;
  }
  // Microsoft Graph often omits trailing Z when timeZone is UTC (e.g. `2026-12-08T10:00:00.0000000`).
  if (!timeZoneHint || /^utc$/i.test(timeZoneHint) || /^etc\/utc$/i.test(timeZoneHint)) {
    const normalized = trimmed.replace(/(\.\d{3})\d+$/, "$1");
    const ms = Date.parse(`${normalized}Z`);
    return Number.isFinite(ms) ? ms : undefined;
  }
  const normalized = trimmed.replace(/(\.\d{3})\d+$/, "$1");
  const ms = Date.parse(`${normalized}Z`);
  return Number.isFinite(ms) ? ms : undefined;
}

/** Clamps, validates, deduplicates and sorts busy spans within `[from, to]`. */
export function normalizeBusySpans(
  spans: readonly CalendarBusySpan[],
  range: { from: number; to: number },
): CalendarBusySpan[] {
  const seen = new Set<string>();
  const out: CalendarBusySpan[] = [];
  for (const span of spans) {
    if (!Number.isFinite(span.startAt) || !Number.isFinite(span.endAt)) continue;
    const startAt = Math.max(range.from, Math.trunc(span.startAt));
    const endAt = Math.min(range.to, Math.trunc(span.endAt));
    if (endAt <= startAt) continue;
    const key = `${startAt}:${endAt}:${span.busyKind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ startAt, endAt, busyKind: span.busyKind });
  }
  out.sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt || a.busyKind.localeCompare(b.busyKind));
  return out;
}
