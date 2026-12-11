/** What says a moment in the person's own format: the workspace's formats, or the browser's until they are there. */
interface Formats { dateTime(value: Date, options: Intl.DateTimeFormatOptions): string }

/** When a comment was written, as Google says it: the time for today, the day as well before, the year once it differs. */
export function commentTime(written: string, today: string, formats?: Formats | null, now = new Date()): string {
  // The SDK keeps the writer's moment as the reader's local "YYYY/MM/DD HH:mm".
  const at = new Date(written);
  if (Number.isNaN(at.getTime())) return written;
  const clock = { hour: "numeric", minute: "2-digit" } as const;
  const show = (options: Intl.DateTimeFormatOptions) => formats?.dateTime(at, options) ?? new Intl.DateTimeFormat(undefined, options).format(at);
  if (at.toDateString() === now.toDateString()) return today.replace("{time}", show(clock));
  return show({ month: "short", day: "numeric", ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }), ...clock });
}
