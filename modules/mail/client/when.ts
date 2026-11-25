import type { MailSentDate } from "@open-workspace/mail-contracts";

/*
 * Mail's times for the person reading (G7, GLB-049): in the zone their settings resolved, never the browser's unless
 * they follow it. When a message arrived and when it says it was sent are told apart, and the sender's own clock, from
 * the offset its Date header kept, is named where it reads otherwise than the reader's.
 */

const cache = new Map<string, Intl.DateTimeFormat>();
function format(locale: string, options: Intl.DateTimeFormatOptions) {
  const key = `${locale}|${JSON.stringify(options)}`;
  let found = cache.get(key);
  if (!found) cache.set(key, found = new Intl.DateTimeFormat(locale, options));
  return found;
}
/** The calendar day of an instant in a zone, as `YYYY-MM-DD`. */
const dayIn = (time: number, zone: string) => format("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: zone }).format(time);

/** How a list dates a message, as Gmail's does: the time today, the day this year, the full date before. */
export function whenText(time: number, locale: string, zone: string, now = Date.now()): string {
  const day = dayIn(time, zone), today = dayIn(now, zone);
  if (day === today) return format(locale, { hour: "numeric", minute: "2-digit", timeZone: zone }).format(time);
  if (day.slice(0, 4) === today.slice(0, 4)) return format(locale, { month: "short", day: "numeric", timeZone: zone }).format(time);
  return format(locale, { year: "numeric", month: "numeric", day: "numeric", timeZone: zone }).format(time);
}

/** A date and time in full, in the reader's zone. */
export const fullTime = (time: number, locale: string, zone: string) => format(locale, { dateStyle: "medium", timeStyle: "short", timeZone: zone }).format(time);

/** `+08:00` as minutes east of UTC. */
const minutesOf = (offset: string) => { const [, sign, hours, minutes] = /^([+-])(\d{2}):(\d{2})$/.exec(offset) ?? []; return sign ? (sign === "-" ? -1 : 1) * (Number(hours) * 60 + Number(minutes)) : undefined; };
/** The offset a zone has at an instant, in minutes east of UTC. */
function zoneMinutes(time: number, zone: string): number {
  const parts = Object.fromEntries(format("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" }).formatToParts(time).map((part) => [part.type, part.value]));
  const wall = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
  return Math.round((wall - Math.floor(time / 60_000) * 60_000) / 60_000);
}

/**
 * When a message says it was sent, for the reader: on their clock, and on its sender's where the offset its Date header
 * kept reads otherwise (`9:00 AM UTC+08:00`). Nothing where the message has no date of its own.
 */
export function sentText(sent: MailSentDate | undefined, locale: string, zone: string): { time: string; sender?: string } | undefined {
  if (!sent) return undefined;
  const time = fullTime(sent.at, locale, zone);
  const offset = sent.offset === undefined ? undefined : minutesOf(sent.offset);
  if (offset === undefined || offset === zoneMinutes(sent.at, zone)) return { time };
  // The sender's wall clock is the instant moved by their offset, written as UTC would be, then named by that offset.
  const wall = format(locale, { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).format(sent.at + offset * 60_000);
  return { time, sender: `${wall} UTC${sent.offset}` };
}
