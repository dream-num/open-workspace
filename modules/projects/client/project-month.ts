import { addDays, addMonths, calendarDays, daysBetween, instant, parsePlainDate, plainDate, weekDayOf, type WeekDay } from "@open-workspace/intl/time";

// Use whole local weeks, including the days of adjacent months shown in the grid.
// Local midnights need not be 24 hours apart.
export function projectMonth(zone: string, firstDay: WeekDay, offset: number, now?: number) {
  const dates = calendarDays(zone, now);
  const month = plainDate({ ...parsePlainDate(addMonths(dates.today, offset)), day: 1 });
  const first = addDays(month, -((weekDayOf(month) - firstDay + 7) % 7));
  const count = Math.ceil(daysBetween(first, addMonths(month, 1)) / 7) * 7;
  const days = Array.from({ length: count }, (_, i) => {
    const date = addDays(first, i);
    return { date, start: dates.start(date), end: dates.end(date) };
  });
  return {
    today: dates.today, month, days,
    range: { from: instant(days[0].start), to: instant(days[count - 1].end), timeZone: zone },
  };
}

export function onProjectDay(item: { start?: number; end?: number }, day: { start: number; end: number }) {
  if (item.start === undefined || item.start >= day.end) return false;
  return item.end !== undefined && item.end > item.start ? item.end > day.start : item.start >= day.start;
}
