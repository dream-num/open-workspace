import { parseRecurrence, type EventSeries } from "@open-workspace/intl/recurrence";
import { epochMilliseconds, isInstant, isPlainDate, localMilliseconds } from "@open-workspace/intl/time";

const DAY = 86_400_000;
const SLACK = 2 * DAY;

/** A date, a local time or an instant as milliseconds, the first two read on a wall clock at UTC: only for bounds, with slack. */
export function roughly(value: string): number {
  if (isPlainDate(value)) return localMilliseconds(`${value}T00:00:00`);
  if (isInstant(value)) return epochMilliseconds(value);
  return localMilliseconds(value);
}

/** Where a series' occurrences can fall: from a day or two before its first, until a day or two after its last, or without end. */
export function seriesBounds(series: EventSeries): { firstAt: number; lastAt: number | null } {
  const times = [series.time, ...(series.overrides ?? []).flatMap((override) => override.time ? [override.time] : [])];
  const length = Math.max(0, roughly(series.time.end) - roughly(series.time.start));
  const starts = [...times.map((time) => roughly(time.start)), ...(series.rdates ?? []).map(roughly)];
  const ends = [...times.map((time) => roughly(time.end)), ...(series.rdates ?? []).map((id) => roughly(id) + length)];
  const firstAt = Math.min(...starts) - SLACK;
  let last = Math.max(...ends);
  if (series.recurrence) {
    let rule;
    try { rule = parseRecurrence(series.recurrence); } catch { return { firstAt, lastAt: null }; }
    if (!rule.until) return { firstAt, lastAt: null };
    const until = rule.until;
    last = Math.max(last, ("date" in until ? roughly(until.date) + DAY : "local" in until ? roughly(until.local) : epochMilliseconds(until.instant)) + length);
  }
  return { firstAt, lastAt: last + SLACK };
}
