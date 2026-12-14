import type { SeriesOverride } from "@open-workspace/intl/recurrence";
import type { ITimeService } from "@open-workspace/intl/time";

interface Guest { id: string; name?: string; picture?: string }
export interface EventDetails {
  description?: string; location?: string; attendees: Guest[];
  overrides?: SeriesOverride[];
  occurrences?: { recurrenceId: string; attendees: Guest[]; excluded?: string[] }[];
}

export function meetingGuests(time: ITimeService, event: EventDetails | undefined, host: string, occurrence?: { start: string; local: string }) {
  if (!event) return [];
  const guests = new Map(event.attendees.map(person => [person.id, person]));
  if (occurrence && event.occurrences?.length) {
    // Calendar keys guest changes by the original slot, even after a move to another time or zone.
    const moved = event.overrides?.find(({ cancelled, time: slot }) => {
      if (cancelled || !slot) return false;
      if (slot.kind === "zoned") return time.toInstant(slot.start, slot.timeZone, slot.dst).instant === occurrence.start;
      if (slot.kind === "instant") return Date.parse(slot.start) === Date.parse(occurrence.start);
      return slot.start === occurrence.local;
    });
    const exception = event.occurrences.find(({ recurrenceId }) => moved
      ? recurrenceId === moved.recurrenceId
      : recurrenceId === occurrence.start || recurrenceId === occurrence.local);
    for (const id of exception?.excluded ?? []) guests.delete(id);
    for (const person of exception?.attendees ?? []) guests.set(person.id, person);
  }
  guests.delete(host);
  // Calendar may only have an id for a former member. Avatar needs a name to derive initials.
  return [...guests.values()].map(person => ({ ...person, name: person.name?.trim() || person.id }));
}
