import type { Temporal as TemporalNamespace } from "temporal-polyfill";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { DstPolicy, Instant, LocalDateTime, PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import type { LocalTimeResolution, TimeEnvironment } from "@open-workspace/core/time";
import { formatLocal, parseDate, parseLocal } from "./days.ts";

/*
 * Time with Temporal's semantics (G4; GLB-027, GLB-030, GLB-034; decision 0047). This is the one adapter: the
 * runtime's own Temporal where it has one, `temporal-polyfill` loaded only where it does not, and the same
 * functions over both, on the wire types of the core. Nothing outside this file holds a Temporal object, so the
 * implementation can change without touching a module.
 *
 * A local time meets a zone here and nowhere else: what it means there (once, skipped, twice), which instant a
 * policy chooses, what an instant shows in a zone. `Date` never reads what a person or a program typed; the wire
 * forms are read strictly and refused when they are not what they say they are.
 */

type Api = typeof TemporalNamespace;
type Instance = TemporalNamespace.ZonedDateTime;

/** A clock that can be handed in, so that what "now" is can be fixed in a test or replayed in an audit (GLB-010). */
export interface IClock { now(): Instant }
export const systemClock: IClock = { now: () => new Date().toISOString() };

/** A clock that says what it is told: fixed, moved on by hand. */
export function manualClock(start: Instant): IClock & { set(at: Instant): void; advance(milliseconds: number): void } {
  let at = start;
  return {
    now: () => at,
    set(next) { at = next; },
    advance(milliseconds) { at = new Date(Date.parse(at) + milliseconds).toISOString(); },
  };
}

export interface TimeService {
  readonly implementation: "native" | "polyfill";
  /** What this runtime can do with time: the implementation, the time zone database version where it tells it, the zones it knows. */
  environment(): TimeEnvironment;
  /** Whether the runtime knows the zone. */
  isTimeZone(zone: string): boolean;
  /** The zone as the runtime names it, refused when it does not know it: a calculation never goes on in an unknown zone (GLB-060). */
  zone(zone: string): TimeZoneId;
  /** The zones the runtime knows. */
  zones(): TimeZoneId[];
  /** An instant read strictly, in its canonical form `2026-11-20T03:00:00.000Z`. */
  instant(text: string): Instant;
  plainDate(text: string): PlainDate;
  /** A local date and time read strictly, in its canonical form `2026-11-20T09:00:00`. */
  localDateTime(text: string): LocalDateTime;
  /** What a local time is in a zone, and the instant the policy chooses when one is given (GLB-030). Never throws for an ambiguous time. */
  resolve(local: LocalDateTime, zone: TimeZoneId, policy?: DstPolicy): LocalTimeResolution;
  /**
   * The instant a local time stands for in a zone, by the policy. Undefined when the policy skips a skipped time;
   * refused with `precondition_failed`, naming the choices, when the policy says to refuse.
   */
  toInstant(local: LocalDateTime, zone: TimeZoneId, policy: DstPolicy): Instant | undefined;
  /** What an instant shows on the clocks of a zone. */
  toLocal(instant: Instant, zone: TimeZoneId): LocalDateTime;
  /** The day an instant falls on in a zone. */
  dateOf(instant: Instant, zone: TimeZoneId): PlainDate;
  /** The offset from UTC in a zone at an instant, such as `-05:00`. */
  offsetOf(instant: Instant, zone: TimeZoneId): string;
  /** The first instant of a day in a zone, which is not always midnight. */
  startOfDay(date: PlainDate, zone: TimeZoneId): Instant;
  /** An instant moved by an exact length of time: hours are hours whatever the zone does. */
  addToInstant(instant: Instant, milliseconds: number): Instant;
  epochMilliseconds(instant: Instant): number;
  fromEpochMilliseconds(milliseconds: number): Instant;
}

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const invalid = (message: string) => new WorkspaceError("invalid_input", message);

/** The time service on a given implementation: the runtime's or the polyfill's, which the tests both run. */
export function createTimeService(api: Api, implementation: "native" | "polyfill"): TimeService {
  const instantOf = (text: string) => {
    if (!INSTANT.test(text)) throw invalid(`"${text}" is not an instant: write it in UTC with a Z, such as 2026-11-20T03:00:00.000Z.`);
    try { return api.Instant.from(text); } catch { throw invalid(`"${text}" is not an instant that exists.`); }
  };
  const write = (instant: TemporalNamespace.Instant): Instant => instant.toString({ fractionalSecondDigits: 3 });
  const plainOf = (local: LocalDateTime) => {
    const parts = parseLocal(local);
    return api.PlainDateTime.from({ year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute, second: parts.second });
  };
  const localOf = (zoned: Instance): LocalDateTime =>
    formatLocal({ year: zoned.year, month: zoned.month, day: zoned.day, hour: zoned.hour, minute: zoned.minute, second: zoned.second });
  const known = new Map<string, string | undefined>();
  const canonical = (zone: string): string | undefined => {
    if (known.has(zone)) return known.get(zone);
    let found: string | undefined;
    if (zone && zone.length <= 64) {
      try { found = new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone; } catch { found = undefined; }
    }
    if (known.size > 1024) known.clear();
    known.set(zone, found);
    return found;
  };
  const zoneOf = (zone: string) => {
    const found = canonical(zone);
    if (!found) throw new WorkspaceError("unsupported", `"${zone}" is not a time zone this runtime knows, so nothing is worked out in it.`);
    return found;
  };

  const service: TimeService = {
    implementation,
    environment() {
      const versions = (globalThis as { process?: { versions?: Record<string, string | undefined> } }).process?.versions;
      return {
        implementation, zones: Intl.supportedValuesOf("timeZone").length,
        ...(versions?.tz ? { timeZoneDatabase: versions.tz } : {}), ...(versions?.icu ? { icu: versions.icu } : {}),
      };
    },
    isTimeZone: (zone) => canonical(zone) !== undefined,
    zone: zoneOf,
    zones: () => [...Intl.supportedValuesOf("timeZone"), "UTC"].filter((zone, index, all) => all.indexOf(zone) === index),
    instant: (text) => write(instantOf(text)),
    plainDate: (text) => { parseDate(text); return text; },
    localDateTime: (text) => formatLocal(parseLocal(text)),
    resolve(local, zone, policy) {
      const timeZone = zoneOf(zone);
      const plain = plainOf(local);
      const earlier = plain.toZonedDateTime(timeZone, { disambiguation: "earlier" });
      const later = plain.toZonedDateTime(timeZone, { disambiguation: "later" });
      const canonicalLocal = formatLocal(parseLocal(local));
      const base = { local: canonicalLocal, timeZone };
      const chosen = (zoned: Instance | undefined, kind: LocalTimeResolution["kind"], candidates: Instance[]): LocalTimeResolution => ({
        ...base, kind, candidates: candidates.map((entry) => write(entry.toInstant())),
        ...(zoned ? { instant: write(zoned.toInstant()), offset: zoned.offset, ...(localOf(zoned) !== canonicalLocal ? { shown: localOf(zoned) } : {}) } : {}),
      });
      if (earlier.epochMilliseconds === later.epochMilliseconds) return chosen(earlier, "exact", [earlier]);
      const repeated = localOf(earlier) === canonicalLocal && localOf(later) === canonicalLocal;
      if (repeated) {
        const pick = !policy || policy.repeated === "reject" ? undefined : policy.repeated === "later" ? later : earlier;
        return chosen(pick, "repeated", [earlier, later]);
      }
      // Skipped: moving it forward reads it with the offset before the gap, as RFC 5545 does, and shows the later clock time.
      const pick = policy?.skipped === "shiftForward" ? later : undefined;
      return chosen(pick, "skipped", [earlier, later]);
    },
    toInstant(local, zone, policy) {
      const resolution = service.resolve(local, zone, policy);
      if (resolution.instant) return resolution.instant;
      const refused = resolution.kind === "repeated" ? policy.repeated === "reject" : policy.skipped === "reject";
      if (!refused) return undefined;
      throw new WorkspaceError("precondition_failed", resolution.kind === "repeated"
        ? `${resolution.local} happens twice in ${resolution.timeZone}, when the clocks go back. Choose the earlier or the later one (dst.repeated: "earlier" or "later").`
        : `${resolution.local} does not exist in ${resolution.timeZone}: the clocks skip over it. Move it forward (dst.skipped: "shiftForward") or choose another time.`);
    },
    toLocal: (instant, zone) => localOf(instantOf(instant).toZonedDateTimeISO(zoneOf(zone))),
    dateOf: (instant, zone) => localOf(instantOf(instant).toZonedDateTimeISO(zoneOf(zone))).slice(0, 10),
    offsetOf: (instant, zone) => instantOf(instant).toZonedDateTimeISO(zoneOf(zone)).offset,
    startOfDay(date, zone) {
      const { year, month, day } = parseDate(date);
      return write(api.PlainDate.from({ year, month, day }).toZonedDateTime({ timeZone: zoneOf(zone) }).toInstant());
    },
    addToInstant: (instant, milliseconds) => write(instantOf(instant).add({ milliseconds })),
    epochMilliseconds: (instant) => instantOf(instant).epochMilliseconds,
    fromEpochMilliseconds: (milliseconds) => write(api.Instant.fromEpochMilliseconds(milliseconds)),
  };
  return service;
}

const native = (globalThis as { Temporal?: Api }).Temporal;
/** The runtime's Temporal, or the polyfill where it has none (decision 0047). Loaded once, before anything here runs. */
const loaded: Api = native ?? (await import("temporal-polyfill/implementation")).Temporal;

/** The time service of this runtime. */
export const time: TimeService = createTimeService(loaded, native ? "native" : "polyfill");
