import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { expandSeries } from "@open-workspace/intl/recurrence";
import { dateOf, instant, type ITimeService } from "@open-workspace/intl/time";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { NativeKnowledgeSource } from "@open-workspace/server-core/knowledge";
import { productPage, productPassages, productRead, productTextMatcher } from "@open-workspace/server-core/knowledge-query";
import { hidesDetails } from "./access.ts";
import type { CalendarView, EventView, OccurrenceView } from "./definitions.ts";
import type { CalendarRepository, EventRecord } from "./repository.ts";

const type = "calendar.event";
const day = 86_400_000;
const earliest = Date.parse("0001-01-01T00:00:00Z"), latest = Date.parse("9999-12-31T00:00:00Z");

export function calendarKnowledge(registry: CapabilityRegistry, repository: CalendarRepository, time: ITimeService): NativeKnowledgeSource {
  function occurrences(context: ExecutionContext, from: number, to: number) {
    return productRead<{ occurrences: OccurrenceView[] }>(registry, context, "calendar.event.list", {
      from: instant(from), to: instant(to), timeZone: context.localization?.timeZone ?? "UTC",
    });
  }
  function passages(context: ExecutionContext, event: EventView, occurrence: OccurrenceView) {
    if (event.hidden || occurrence.hidden || event.calendar !== occurrence.calendar) return [];
    const people = [event.createdBy, ...event.attendees.map(p => p.id),
      ...(event.occurrences?.find(item => item.recurrenceId === occurrence.recurrenceId)?.attendees.map(p => p.id) ?? [])];
    const date = dateOf(time.toLocal(occurrence.start, context.localization?.timeZone ?? "UTC"));
    const query = new URLSearchParams({ event: event.id, start: occurrence.start });
    return productPassages({ context, type, id: event.id, revision: String(event.version), at: Date.parse(occurrence.start),
      places: [{ type: "calendar.calendar", id: event.calendar }], href: "#/calendar/day/" + date + "?" + query,
      people, prefix: occurrence.start, fields: [["title", occurrence.title], ["description", event.description], ["location", occurrence.location]] });
  }
  return {
    module: "calendar", placeTypes: ["calendar.calendar"],
    async search(context, input) {
      if (input.field && input.field !== "body") return { hits: [] };
      if (input.place && (input.place.workspace !== context.workspace || input.place.type !== "calendar.calendar")) return { hits: [] };
      const calendars = await productRead<CalendarView[]>(registry, context, "calendar.calendar.list", {});
      if (!calendars) return { hits: [] };
      const readable = new Map(calendars.filter(cal => cal.access !== "freeBusy" && (!input.place || input.place.id === cal.id)).map(cal => [cal.id, cal.access]));
      const from = Math.max(0, input.from ?? 0), to = Math.min(latest, input.to ?? latest);
      if (from >= to) return { hits: [] };
      const byId = new Map<string, EventRecord>();
      const ownedOrShared = await repository.events(context.workspace, [...readable.keys()], from, to);
      for (const row of ownedOrShared) byId.set(row.id, row);
      for (const row of await repository.invitations(context.workspace, context.actor.id, from, to)) {
        if (!input.place || input.place.id === row.calendar) byId.set(row.id, row);
      }
      const pageOut = productPage(context, type, input);
      const matches = productTextMatcher(context, input.query);
      const windows = new Map<string, OccurrenceView[]>();
      for (const row of byId.values()) {
        const level = readable.get(row.calendar);
        if (hidesDetails(row, { level: level ?? "read", invited: !level }, context.actor.id)) continue;
        // Calendar stores text on the series, including a new series for "this and following". An exception changes time or guests.
        if (![row.title, row.description, row.location].some(matches)) continue;
        const event = await productRead<EventView>(registry, context, "calendar.event.get", { event: row.id });
        if (!event || event.hidden || event.version !== row.version) continue;
        const wanted = input.person?.toLowerCase();
        const party = (people: string[]) => !wanted || people.some(person => person.toLowerCase() === wanted);
        const matchesSeries = party([event.createdBy, ...event.attendees.map(p => p.id)]);
        const actorInvitedOnce = !level && !row.attendees.includes(context.actor.id);
        const starts: { from: number; to: number; recurrenceId?: string }[] = [];
        // A series contributes one representative occurrence in the requested interval. A single invitation only
        // supplies the occurrence to which that person belongs, even when it falls years after the first one.
        if (matchesSeries && !actorInvitedOnce) {
          const range = { from: instant(Math.max(row.firstAt, from)), to: instant(to), viewerZone: context.localization?.timeZone ?? "UTC", limit: 2 };
          let first;
          try { first = expandSeries(time, row.series, range); }
          catch (error) {
            if (!isWorkspaceError(error)) throw error;
            const { recurrence: _unknown, ...single } = row.series;
            first = expandSeries(time, single, range);
          }
          const sample = first.find(occurrence => Date.parse(occurrence.start) >= from);
          if (sample) starts.push({ from: Date.parse(sample.start), to: Date.parse(sample.start) + 1, recurrenceId: sample.recurrenceId });
        } else {
          for (const extra of row.occurrences ?? []) {
            if ((actorInvitedOnce && !extra.attendees.includes(context.actor.id)) || (!matchesSeries && !party(extra.attendees))) continue;
            const local = row.series.overrides?.find(item => item.recurrenceId === extra.recurrenceId)?.time?.start ?? extra.recurrenceId;
            const midnight = Date.parse(local.slice(0, 10) + "T00:00:00Z");
            const lower = Math.max(from, midnight - day), upper = Math.min(to, midnight + 2 * day);
            if (lower < upper) starts.push({ from: lower, to: upper, recurrenceId: extra.recurrenceId });
          }
        }
        for (const interval of starts) {
          const cacheKey = interval.from + "/" + interval.to;
          let listed = windows.get(cacheKey);
          if (!listed) { listed = (await occurrences(context, interval.from, interval.to))?.occurrences ?? []; windows.set(cacheKey, listed); }
          const current = listed.find(occ => !occ.hidden && occ.event === row.id && occ.recurrenceId === interval.recurrenceId);
          if (current) { pageOut.add(passages(context, event, current)); break; }
        }
      }
      return pageOut.finish();
    },
    async get(context, resource, key) {
      if (resource.workspace !== context.workspace || resource.type !== type) return;
      let parts: unknown;
      try { parts = JSON.parse(key); } catch { return; }
      if (!Array.isArray(parts) || typeof parts[0] !== "string") return;
      const at = Date.parse(parts[0]);
      if (!Number.isFinite(at) || at < earliest || at >= latest) return;
      const result = await occurrences(context, at, at + 1);
      const current = result?.occurrences.find(occ => occ.event === resource.id && occ.start === parts[0] && !occ.hidden);
      if (!current) return;
      const event = await productRead<EventView>(registry, context, "calendar.event.get", { event: resource.id });
      return event && passages(context, event, current).find(hit => hit.key === key);
    },
  };
}
