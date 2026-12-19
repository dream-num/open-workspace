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

export type ProjectMonthGrid = ReturnType<typeof projectMonth>;

/** Positions use civil days in the viewer's zone, including short and long DST days. */
export function scheduleSpan(item: { start?: number; end?: number }, days: ProjectMonthGrid["days"]) {
  if (item.start === undefined) return;
  const start = item.start;
  const end = Math.max(item.end ?? start, start + 1);
  if (end <= days[0].start || start >= days[days.length - 1].end) return;
  const first = days.findIndex(day => start < day.end);
  let last = days.length - 1;
  while (last > first && days[last].start >= end) last--;
  return { first, last, continued: start < days[0].start, continues: end > days[days.length - 1].end };
}

export function onProjectDay(item: { start?: number; end?: number }, day: { start: number; end: number }) {
  if (item.start === undefined || item.start >= day.end) return false;
  return item.end !== undefined && item.end > item.start ? item.end > day.start : item.start >= day.start;
}

/** Split only at week boundaries. Keep a free lane for the entire visible
 * segment, or count it in the overflow for each affected day. */
export function monthLanes<T extends { start?: number; end?: number }>(items: T[], days: ProjectMonthGrid["days"], lanes: number) {
  const dates = days.map(() => ({ entries: [] as T[], hidden: 0 }));
  const weeks = Array.from({ length: days.length / 7 }, () => ({
    occupied: Array<number>(lanes).fill(-1),
    bars: [] as { item: T; first: number; last: number; lane: number; continued: boolean; continues: boolean }[],
  }));
  const spans = items.flatMap(item => {
    const span = scheduleSpan(item, days);
    return span ? [{ item, ...span }] : [];
  }).sort((a, b) => a.first - b.first || b.last - a.last);
  for (const span of spans) {
    for (let first = span.first; first <= span.last;) {
      const index = Math.floor(first / 7);
      const week = weeks[index];
      const last = Math.min(span.last, index * 7 + 6);
      const lane = week.occupied.findIndex(end => end < first);
      if (lane >= 0) {
        week.occupied[lane] = last;
        week.bars.push({ item: span.item, first, last, lane,
          continued: span.continued || first > span.first, continues: span.continues || last < span.last });
      }
      for (let day = first; day <= last; day++) {
        dates[day].entries.push(span.item);
        if (lane < 0) dates[day].hidden++;
      }
      first = last + 1;
    }
  }
  return { weeks, dates };
}
