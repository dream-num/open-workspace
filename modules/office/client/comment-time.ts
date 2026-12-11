/** What says a moment in the person's own format and time zone: the workspace's formats, or the browser's until they are there. */
interface Formats { dateTime(value: Date, options: Intl.DateTimeFormatOptions): string }

/** When a comment was written, as Google says it: the time for today, the day as well before, the year once it differs. */
export function commentTime(written: string, today: string, formats?: Formats | null, now = new Date()): string {
  // The SDK keeps the writer's moment as the device's local "YYYY/MM/DD HH:mm".
  const at = new Date(written);
  if (Number.isNaN(at.getTime())) return written;
  const show = (options: Intl.DateTimeFormatOptions, moment = at) =>
    formats?.dateTime(moment, options) ?? new Intl.DateTimeFormat(undefined, options).format(moment);
  // The day is the one of the account's time zone, as the clock is, and not the device's.
  const same = (options: Intl.DateTimeFormatOptions) => show(options) === show(options, now);
  const clock = { hour: "numeric", minute: "2-digit" } as const;
  if (same({ year: "numeric", month: "numeric", day: "numeric" })) return today.replace("{time}", show(clock));
  return show({ month: "short", day: "numeric", ...(same({ year: "numeric" }) ? {} : { year: "numeric" }), ...clock });
}
