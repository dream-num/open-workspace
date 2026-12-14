import type { AppointmentSettings, AppointmentSlot, BookingWindow } from "@open-workspace/calendar-contracts/booking";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Instant, PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import { addDays, atTime, dateOf, daysBetween, epochMilliseconds, instant, parseLocalDateTime, weekDayOf, type ITimeService, type LocalResolution } from "@open-workspace/intl/time";

const minute = 60_000;
const invalid = (reason: string): never => { throw new WorkspaceError("invalid_input", reason); };

export function checkedAppointmentSettings(input: AppointmentSettings, time: ITimeService): AppointmentSettings {
  const title = input.title.trim();
  if (!title || !time.isZone(input.timeZone)) invalid("Supply an appointment title and a known IANA time zone.");
  const whole = (n: number, minimum: number, maximum = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(n) && n >= minimum && n <= maximum;
  if (!whole(input.durationMinutes, 1, 1440) || !whole(input.bufferMinutes, 0, 1440) ||
      !whole(input.minimumLeadMinutes, 0) || !whole(input.advanceDays, 0) || input.dailyLimit !== undefined && !whole(input.dailyLimit, 1)) {
    invalid("Supply whole minutes and days for the booking settings, and a positive daily limit when used.");
  }
  const windows = [...input.windows].sort((a, b) => a.weekday - b.weekday || a.startMinute - b.startMinute);
  for (const [index, window] of windows.entries()) {
    if (!whole(window.weekday, 1, 7) || !whole(window.startMinute, 0, 1439) || !whole(window.endMinute, window.startMinute + 1, 1440)) {
      invalid("Each weekly interval must end after it starts on the same organizer-local day.");
    }
    const prior = windows[index - 1];
    if (prior?.weekday === window.weekday && prior.endMinute > window.startMinute) invalid("Weekly appointment intervals cannot overlap.");
  }
  return { ...input, title, windows };
}

function wallMinute(date: PlainDate, mins: number) {
  if (mins === 1440) return atTime(addDays(date, 1), "00:00");
  return atTime(date, String(Math.floor(mins / 60)).padStart(2, "0") + ":" + String(mins % 60).padStart(2, "0"));
}

function boundaries(resolved: LocalResolution): number[] {
  if (resolved.kind === "exact") return [epochMilliseconds(resolved.instant)];
  if (resolved.kind === "skipped") return [epochMilliseconds(resolved.transition)];
  return [resolved.earlier.instant, resolved.transition, resolved.later.instant].map(epochMilliseconds);
}

/** Times around a clock change can split one wall-clock opening into two distinct real intervals. */
function startsInWindow(time: ITimeService, date: PlainDate, window: BookingWindow, zone: TimeZoneId, duration: number) {
  const a = time.resolve(wallMinute(date, window.startMinute), zone), b = time.resolve(wallMinute(date, window.endMinute), zone);
  const starts: number[] = [], length = duration * minute;
  if (a.kind === "exact" && b.kind === "exact" && a.offsetSeconds === b.offsetSeconds) {
    const end = epochMilliseconds(b.instant);
    for (let start = epochMilliseconds(a.instant); start + length <= end; start += length) starts.push(start);
    return starts;
  }
  const cuts = [...new Set([...boundaries(a), ...boundaries(b)])].sort((left, right) => left - right);
  const openings: [number, number][] = [];
  for (let i = 0; i + 1 < cuts.length; i++) {
    const local = time.toLocal(instant(cuts[i]), zone), { hour, minute: minutes } = parseLocalDateTime(local);
    const value = hour * 60 + minutes;
    if (dateOf(local) !== date || value < window.startMinute || value >= window.endMinute) continue;
    const last = openings.at(-1);
    if (last && last[1] === cuts[i]) last[1] = cuts[i + 1];
    else openings.push([cuts[i], cuts[i + 1]]);
  }
  for (let mins = window.startMinute; mins < window.endMinute; mins += duration) {
    const real = time.resolve(wallMinute(date, mins), zone);
    const instants = real.kind === "exact" ? [real.instant] : real.kind === "repeated" ? [real.earlier.instant, real.later.instant] : [];
    for (const at of instants) {
      const start = epochMilliseconds(at);
      if (openings.some(([from, to]) => from <= start && start + length <= to)) starts.push(start);
    }
  }
  return starts;
}

export interface BusyAppointment extends AppointmentSlot {
  /** Preserve a buffer promised when an existing booking was made, including on a different schedule. */
  bufferMinutes?: number;
}

/** Each date in the picker reuses the same sorted, buffered commitments. */
export function appointmentBlocks(settings: AppointmentSettings, busy: readonly BusyAppointment[]) {
  return busy.map(span => {
    const buffer = Math.max(settings.bufferMinutes, span.bufferMinutes ?? 0) * minute;
    return { from: epochMilliseconds(span.start) - buffer, to: epochMilliseconds(span.end) + buffer };
  }).sort((a, b) => a.from - b.from);
}

export function appointmentSlots(time: ITimeService, settings: AppointmentSettings, date: PlainDate, viewerZone: TimeZoneId,
  blocks: ReturnType<typeof appointmentBlocks>, confirmedForSchedule: ReadonlyMap<PlainDate, number>, firstOnly = false): AppointmentSlot[] {
  time.assertAuthoritative();
  const day = time.dayBounds(date, viewerZone), from = epochMilliseconds(day.start), to = epochMilliseconds(day.end);
  const now = time.now(), earliest = Math.max(from, epochMilliseconds(now) + settings.minimumLeadMinutes * minute);
  if (earliest >= to) return [];
  const today = dateOf(time.toLocal(now, settings.timeZone)), lastDay = dateOf(time.toLocal(instant(to - 1), settings.timeZone));
  const candidates: number[] = [];
  for (let local = dateOf(time.toLocal(instant(earliest), settings.timeZone)); local <= lastDay; local = addDays(local, 1)) {
    if (daysBetween(today, local) > settings.advanceDays || settings.dailyLimit !== undefined && (confirmedForSchedule.get(local) ?? 0) >= settings.dailyLimit) continue;
    const weekday = weekDayOf(local);
    for (const window of settings.windows) {
      if (window.weekday === weekday) candidates.push(...startsInWindow(time, local, window, settings.timeZone, settings.durationMinutes));
    }
  }
  const available: AppointmentSlot[] = [];
  let index = 0;
  for (const start of candidates.sort((a, b) => a - b)) {
    const end = start + settings.durationMinutes * minute;
    if (start < earliest || start >= to) continue;
    while (index < blocks.length && blocks[index].to <= start) index++;
    if (index < blocks.length && blocks[index].from < end) continue;
    available.push({ start: instant(start), end: instant(end) });
    if (firstOnly) break;
  }
  return available;
}
