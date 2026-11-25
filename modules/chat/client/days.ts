/*
 * Day groups in a timeline (G7, GLB-049). Messages keep the order the server gave them, by position, for every reader;
 * the days they are grouped under are each reader's own, in the zone their settings resolved. A message whose server
 * instant is earlier than the one before it, as two servers' clocks may give, stays where its position puts it and
 * opens a group only when its day differs from the group it follows.
 */

/** The ids of the messages that open a day, in the order given, with the day each opens. */
export function dayBreaks<T extends { id: string; sentAt: number }>(messages: readonly T[], dayOf: (time: number) => string): Map<string, string> {
  const breaks = new Map<string, string>();
  let current: string | undefined;
  for (const message of messages) {
    const day = dayOf(message.sentAt);
    if (day !== current) breaks.set(message.id, day);
    current = day;
  }
  return breaks;
}

/** The calendar day of an instant in a zone, as `YYYY-MM-DD`, where the page has no resolved formats of its own. */
export const dayIn = (zone: string) => {
  const format = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: zone });
  return (time: number) => format.format(time);
};
