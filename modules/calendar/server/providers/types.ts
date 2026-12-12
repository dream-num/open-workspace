import type { GoogleMeetingTransport } from "./google-meetings.ts";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type {
  CalendarProviderAbilities,
  CalendarProviderKind,
  ExternalBusyKind,
} from "@open-workspace/calendar-contracts/coexistence";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { LocalDateTime, PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import { createTimeService, epochMilliseconds, type ITimeService } from "@open-workspace/intl/time";
import {
  addressForm,
  checkAddress,
  guardedLookup,
  refusedAddress,
  type AddressRules,
} from "@open-workspace/server-core/subscriptions/webhooks";

/*
 * Calendar provider contract (BP81; Part CL — CL.1; COX-BP-001).
 *
 * Mirrors `modules/mail/server/providers/`: each provider declares its abilities and serves
 * minimal time-span busy projections (`fetchFreeBusy`, `listWindowBusy`) plus optional event
 * write-back (`writeEvent`) and connection checks (`testConnection`).
 *
 * CL.1 No-full-copy rule:
 * Busy spans NEVER carry outside titles, descriptions, attendees, locations, or private bodies.
 *
 * Outbound security (SSRF + DNS rebinding + response bounding):
 * All external provider requests enforce `AddressRules` (`https:` only, loopback `http:` only in
 * testing), reject query strings/fragments on base endpoints, bind socket resolution through
 * `guardedLookup`, refuse HTTP redirects, and cap streamed responses at 2 MiB.
 */

export const EXTERNAL_CALENDAR_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const EXTERNAL_CALENDAR_FETCH_TIMEOUT_MS = 15_000;
export const DEFAULT_ADDRESS_RULES: AddressRules = { privateNetworks: false, loopback: false };

export type { AddressRules };

export interface CalendarBusySpan {
  startAt: number;
  endAt: number;
  busyKind: ExternalBusyKind;
}

export interface CalendarWriteEventInput {
  title: string;
  allDay?: { start: string; end: string };
  recurrence?: string;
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
  /** Retry one rejected Google token without persisting a callback. */
  renew?: (rejected: string) => Promise<string>;
  rejected?: () => Promise<void>;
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
  addressRules?: AddressRules;
  maxResponseBytes?: number;
}

export interface CalendarProviderTestResult {
  ok: boolean;
  status?: number;
  message?: string;
}

export interface CalendarProvider {
  readonly googleMeetings?: GoogleMeetingTransport;
  readonly kind: CalendarProviderKind;
  abilities(): CalendarProviderAbilities;
  testConnection(ctx: CalendarProviderContext): Promise<CalendarProviderTestResult>;
  fetchFreeBusy(ctx: CalendarProviderContext, range: { from: number; to: number }): Promise<CalendarBusySpan[]>;
  listWindowBusy(ctx: CalendarProviderContext, range: { from: number; to: number }): Promise<CalendarBusySpan[]>;
  writeEvent(ctx: CalendarProviderContext, event: CalendarWriteEventInput): Promise<CalendarWriteEventResult>;
}

const hostOf = (url: URL) => url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();

/**
 * Validates and normalizes an external calendar provider base endpoint URL synchronously:
 * - HTTPS required (plain HTTP allowed ONLY on loopback when `rules.loopback === true`)
 * - No embedded credentials, query strings, or `#` fragments
 * - Literal private, link-local (including `169.254.169.254` and `[::ffff:169.254.169.254]`),
 *   multicast, reserved, and (when `!rules.loopback`) loopback/localhost hosts are refused immediately.
 */
export function normalizeProviderEndpoint(
  raw: string,
  providerName: string,
  rules: AddressRules = DEFAULT_ADDRESS_RULES,
): string {
  const trimmed = raw.trim();
  const parsed = addressForm(trimmed, rules);
  if (parsed.search || parsed.hash) {
    throw new WorkspaceError("invalid_input", `${providerName} endpoint URL must not contain a query string or fragment.`);
  }
  const host = hostOf(parsed);
  if (!rules.loopback && (host === "localhost" || host.endsWith(".localhost"))) {
    throw new WorkspaceError("invalid_input", `${providerName} endpoint URL cannot target localhost.`);
  }
  if (isIP(host) !== 0) {
    const refused = refusedAddress(host, rules);
    if (refused) {
      throw new WorkspaceError("invalid_input", `${providerName} endpoint URL is refused: ${refused}`);
    }
  }
  return trimmed.replace(/\/+$/, "");
}

/**
 * Full async validation of an external calendar provider base endpoint URL:
 * validates URL form (protocol, no credentials/query/fragment) AND resolves DNS via `checkAddress`
 * so hostnames resolving to link-local, loopback, or private networks are refused before storage.
 */
export async function checkProviderEndpoint(
  raw: string,
  providerName: string,
  rules: AddressRules = DEFAULT_ADDRESS_RULES,
): Promise<string> {
  const normalized = normalizeProviderEndpoint(raw, providerName, rules);
  await checkAddress(normalized, rules);
  return normalized;
}

/**
 * SSRF-guarded HTTP/HTTPS fetch for external calendar providers (mirrors `modules/identity/server/sso-providers.ts`):
 * - Checks full URL via `checkAddress`
 * - Refuses `#` fragments
 * - Resolves sockets through `guardedLookup(rules)` to prevent DNS rebinding
 * - Refuses 3xx redirects without following them
 * - Enforces a strict streaming response byte cap (destroying the request immediately on overflow)
 * - Enforces request timeout and caller AbortSignal.
 */
export function guardedProviderFetch(
  rules: AddressRules = DEFAULT_ADDRESS_RULES,
  maxBytes = EXTERNAL_CALENDAR_MAX_RESPONSE_BYTES,
  timeoutMs = EXTERNAL_CALENDAR_FETCH_TIMEOUT_MS,
): typeof fetch {
  return async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const validated = await checkAddress(rawUrl, rules);
    const target = new URL(validated);
    if (target.hash) {
      throw new WorkspaceError("invalid_input", "Calendar provider URL must not contain a fragment.");
    }

    const headers: Record<string, string> = {};
    if (init?.headers) {
      const normalized = new Headers(init.headers);
      normalized.forEach((value, key) => { headers[key] = value; });
    }
    let bodyBuf: Buffer | undefined;
    if (init?.body !== undefined && init.body !== null) {
      if (typeof init.body === "string") bodyBuf = Buffer.from(init.body, "utf8");
      else if (init.body instanceof URLSearchParams) bodyBuf = Buffer.from(init.body.toString(), "utf8");
      else if (init.body instanceof Uint8Array) bodyBuf = Buffer.from(init.body);
      else if (init.body instanceof ArrayBuffer) bodyBuf = Buffer.from(init.body);
      else throw new WorkspaceError("invalid_input", "Unsupported calendar provider request body type.");
      if (!headers["content-length"]) headers["content-length"] = String(bodyBuf.length);
    }

    return new Promise<Response>((resolve, reject) => {
      const requestFn = target.protocol === "https:" ? httpsRequest : httpRequest;
      let settled = false;
      const done = (error?: Error, response?: Response) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        init?.signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve(response!);
      };

      const req = requestFn(
        target,
        {
          method: init?.method ?? "GET",
          headers,
          lookup: guardedLookup(rules),
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            res.resume();
            return done(new WorkspaceError("unavailable", "External calendar provider returned a redirect, which is refused."));
          }
          const declaredLen = Number(res.headers["content-length"]);
          if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
            req.destroy();
            return done(new WorkspaceError("unavailable", `External calendar provider response exceeded maximum allowed size (${maxBytes} bytes).`));
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > maxBytes) {
              req.destroy();
              done(new WorkspaceError("unavailable", `External calendar provider response exceeded maximum allowed size (${maxBytes} bytes).`));
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            const responseHeaders = new Headers();
            for (const [key, value] of Object.entries(res.headers)) {
              if (Array.isArray(value)) for (const item of value) responseHeaders.append(key, item);
              else if (value !== undefined) responseHeaders.set(key, value);
            }
            const body = status === 204 || status === 304 ? null : Buffer.concat(chunks);
            done(undefined, new Response(body, { status, statusText: res.statusMessage ?? "", headers: responseHeaders }));
          });
          res.on("error", (error) => done(error));
        },
      );

      const onAbort = () => {
        req.destroy();
        done(new WorkspaceError("unavailable", "External calendar provider request aborted.", { retryable: true }));
      };
      if (init?.signal?.aborted) return onAbort();
      init?.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        req.destroy();
        done(new WorkspaceError("unavailable", "External calendar provider request timed out.", { retryable: true }));
      }, timeoutMs);

      req.on("error", (error) => {
        const err = error as NodeJS.ErrnoException;
        if (err.code === "EREFUSEDADDRESS") {
          return done(new WorkspaceError("invalid_input", err.message));
        }
        done(error);
      });
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  };
}

/**
 * Streams a `Response` body up to `maxBytes`, canceling the underlying stream immediately on overflow
 * so neither production nor injected-fetch callers can ever allocate an unbounded response body.
 */
export async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  providerName: string,
): Promise<Uint8Array> {
  const declaredLen = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new WorkspaceError("unavailable", `${providerName} response exceeded maximum allowed size (${maxBytes} bytes).`);
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new WorkspaceError("unavailable", `${providerName} response exceeded maximum allowed size (${maxBytes} bytes).`);
    }
    return buf;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new WorkspaceError("unavailable", `${providerName} response exceeded maximum allowed size (${maxBytes} bytes).`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  providerName: string,
): Promise<string> {
  const bytes = await readBoundedResponseBytes(response, maxBytes, providerName);
  return new TextDecoder("utf-8").decode(bytes);
}

export async function readBoundedResponseJson<T>(
  response: Response,
  maxBytes: number,
  providerName: string,
): Promise<T> {
  const text = await readBoundedResponseText(response, maxBytes, providerName);
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new WorkspaceError("unavailable", `${providerName} returned malformed JSON.`);
  }
}

/** Common Windows timezone identifiers returned by Microsoft Graph mapped to canonical IANA IDs. */
const WINDOWS_TZ_ALIASES: Record<string, TimeZoneId> = {
  "utc": "UTC",
  "coordinated universal time": "UTC",
  "gmt standard time": "Europe/London",
  "greenwich standard time": "Atlantic/Reykjavik",
  "w. europe standard time": "Europe/Berlin",
  "central europe standard time": "Europe/Budapest",
  "romance standard time": "Europe/Paris",
  "eastern standard time": "America/New_York",
  "central standard time": "America/Chicago",
  "mountain standard time": "America/Denver",
  "pacific standard time": "America/Los_Angeles",
  "alaskan standard time": "America/Anchorage",
  "hawaiian standard time": "Pacific/Honolulu",
  "india standard time": "Asia/Kolkata",
  "china standard time": "Asia/Shanghai",
  "singapore standard time": "Asia/Singapore",
  "tokyo standard time": "Asia/Tokyo",
  "korea standard time": "Asia/Seoul",
  "aus eastern standard time": "Australia/Sydney",
  "new zealand standard time": "Pacific/Auckland",
};

let sharedTime: ITimeService | undefined;
function timeService(): ITimeService {
  sharedTime ??= createTimeService();
  return sharedTime;
}

function canonicalZone(hint: string | undefined): TimeZoneId | undefined {
  if (!hint) return undefined;
  const cleaned = hint.trim().replace(/^["']|["']$/g, "");
  if (!cleaned) return undefined;
  if (/^(?:utc|etc\/utc|etc\/gmt|gmt|z)$/i.test(cleaned)) return "UTC";
  const mapped = WINDOWS_TZ_ALIASES[cleaned.toLowerCase()];
  if (mapped) return mapped;
  try {
    if (timeService().isZone(cleaned)) return cleaned as TimeZoneId;
  } catch {
    // Fall through
  }
  return undefined;
}

/**
 * Parses an ISO 8601 / RFC 3339 or Microsoft Graph `{ dateTime, timeZone }` string to epoch ms.
 * Resolves non-UTC IANA `timeZoneHint` (and common Windows TZ names) accurately using `@open-workspace/intl/time`
 * including DST transitions, rather than blindly assuming UTC.
 */
export function parseExternalDateTime(value: string | undefined, timeZoneHint?: string): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  // All-day date `YYYY-MM-DD`
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const zone = canonicalZone(timeZoneHint);
    if (zone && zone !== "UTC") {
      try {
        const bounds = timeService().dayBounds(trimmed as PlainDate, zone);
        return epochMilliseconds(bounds.start);
      } catch {
        // Fall back to UTC date midnight below
      }
    }
    const ms = Date.parse(`${trimmed}T00:00:00.000Z`);
    return Number.isFinite(ms) ? ms : undefined;
  }

  // Explicit timezone designator (`Z` or `+/-HH:MM` / `+/-HHMM`) — already an unambiguous instant.
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    const normalized = trimmed.replace(/(\.\d{3})\d+(?=(?:Z|[+-]\d{2}:?\d{2})$)/i, "$1");
    const ms = Date.parse(normalized);
    return Number.isFinite(ms) ? ms : undefined;
  }

  // Floating local datetime `YYYY-MM-DDTHH:MM(:SS(.fff...)?)?`
  const localMatch = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)$/.exec(trimmed);
  if (localMatch) {
    const zone = canonicalZone(timeZoneHint);
    if (zone && zone !== "UTC") {
      try {
        const resolved = timeService().toInstant(trimmed as LocalDateTime, zone, {
          skipped: "shiftForward",
          repeated: "earlier",
        });
        if (resolved.instant) return epochMilliseconds(resolved.instant);
      } catch {
        // Fall through to UTC fallback if runtime zone fails
      }
    }
    const normalized = trimmed.replace(/(\.\d{3})\d+$/, "$1");
    const ms = Date.parse(`${normalized}Z`);
    return Number.isFinite(ms) ? ms : undefined;
  }

  const fallback = Date.parse(trimmed);
  return Number.isFinite(fallback) ? fallback : undefined;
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
