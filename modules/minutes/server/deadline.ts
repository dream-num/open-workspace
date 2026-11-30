import type { SummaryItem, TranscriptSegment } from "@open-workspace/core/call-artifacts";
import { addDays, dateOf, instant, isPlainDate, type ITimeService } from "@open-workspace/intl/time";
import type { RecordingClock } from "@open-workspace/server-core/call-permissions";

export function meetingDay(clock: RecordingClock | undefined, time: ITimeService) {
  if (!clock) return undefined;
  return dateOf(time.toLocal(instant(clock.startedAt), clock.timeZone));
}

/** Only read a deadline phrase that belongs to an actual cited passage. Unknown expressions remain quotations. */
export function suggestedDeadline(quote: { phrase: string; segmentId: string }, cited: TranscriptSegment[], day: ReturnType<typeof meetingDay>,
  fallbackLocale: string): SummaryItem["suggestedDue"] {
  const source = cited.find(segment => segment.segmentId === quote.segmentId);
  const phrase = quote.phrase.trim();
  if (!source || !phrase || !source.text.includes(phrase)) return undefined;
  const result = { phrase, segmentId: source.segmentId };
  if (isPlainDate(result.phrase)) return { ...result, date: result.phrase };
  if (!day) return result;
  let locale = fallbackLocale;
  try {
    locale = Intl.DateTimeFormat.supportedLocalesOf(source.language)[0] ?? fallbackLocale;
  } catch { /* An unrecognized provider language leaves the task's localization in effect. */ }
  const match = phrase.toLocaleLowerCase(locale);
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  for (const offset of [0, 1, 2]) {
    if (match === relative.format(offset, "day").toLocaleLowerCase(locale)) return { ...result, date: addDays(day, offset) };
  }
  // An explicit English "by Friday" includes today. "Next Friday" without a convention stays a quotation.
  if (locale.toLowerCase().startsWith("en") && match.startsWith("by ")) {
    const weekday = new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" });
    for (let offset = 0; offset < 7; offset++) {
      const date = addDays(day, offset);
      if (match === "by " + weekday.format(Date.parse(date + "T12:00:00Z")).toLocaleLowerCase(locale)) return { ...result, date };
    }
  }
  if (locale.toLowerCase().startsWith("zh")) {
    const named = match.replace(/^\u5728/u, "").replace(/(?:\u4e4b|\u4ee5)?\u524d$/u, "");
    const forms = (["short", "long"] as const).map(weekday => new Intl.DateTimeFormat(locale, { weekday, timeZone: "UTC" }));
    for (let offset = 0; offset < 7; offset++) {
      const date = addDays(day, offset);
      if (forms.some(format => format.format(Date.parse(date + "T12:00:00Z")) === named)) return { ...result, date };
    }
  }
  return result;
}
