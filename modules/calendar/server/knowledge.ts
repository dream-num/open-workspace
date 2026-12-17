import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { PassageAnchor } from "@open-workspace/core/knowledge";
import { expandSeries } from "@open-workspace/intl/recurrence";
import { dateOf, instant, type ITimeService } from "@open-workspace/intl/time";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { IndexedSource, NativeKnowledgeSource } from "@open-workspace/server-core/knowledge";
import { needsProductGrant, productPage, productPassages, productRead, productResources, productRevisions, productSnapshot, productTextMatcher } from "@open-workspace/server-core/knowledge-query";
import { CALENDAR, hidesDetails, type CalendarAccess } from "./access.ts";
import type { CalendarView, EventView, OccurrenceView } from "./definitions.ts";
import { inviteesOf, type CalendarRepository, type EventRecord } from "./repository.ts";

const type = "calendar.event";
const day = 86_400_000;
const earliest = Date.parse("0001-01-01T00:00:00Z"), latest = Date.parse("9999-12-31T00:00:00Z");

export type CalendarEventAnchor = Extract<PassageAnchor, { kind: "calendarEvent" }>;

/** Constructs a canonical `calendarEvent` `PassageAnchor` for a readable calendar event & occurrence (Z.17 E.8, E.9). */
export function buildCalendarEventAnchor(
  event: Pick<EventView, "id" | "calendar">,
  occurrence?: Pick<OccurrenceView, "start"> | string,
): CalendarEventAnchor | undefined {
  const calendarId = event.calendar.trim();
  const eventId = event.id.trim();
  if (!calendarId || !eventId) return undefined;
  const occurrenceValue = typeof occurrence === "string" ? occurrence.trim() : occurrence?.start.trim();
  return {
    kind: "calendarEvent",
    calendarId,
    eventId,
    ...(occurrenceValue ? { occurrence: occurrenceValue } : {}),
  };
}

export function calendarKnowledge(registry: CapabilityRegistry, repository: CalendarRepository, time: ITimeService,
  access: CalendarAccess, enabled: (workspace: string) => Promise<boolean>): IndexedSource {
  function first(row: EventRecord) {
    const range = { from: instant(Math.max(0, row.firstAt)), to: instant(latest), viewerZone: "UTC", limit: 2 };
    try { return expandSeries(time, row.series, range)[0]; }
    catch (error) {
      if (!isWorkspaceError(error)) throw error;
      const { recurrence: _unknown, ...single } = row.series;
      return expandSeries(time, single, range)[0];
    }
  }
  // The shared index has no viewer. Resolve private guest matches through the caller's event view.
  const seriesPeople = (row: EventRecord) => row.guestPermissions?.seeList === false ? [row.createdBy] : [row.createdBy, ...row.attendees];
  function occurrences(context: ExecutionContext, from: number, to: number) {
    return productRead<{ occurrences: OccurrenceView[] }>(registry, context, "calendar.event.list", {
      from: instant(from), to: instant(to), timeZone: context.localization?.timeZone ?? "UTC",
    });
  }
  function passages(context: ExecutionContext, event: EventView, occurrence: OccurrenceView) {
    if (event.hidden || occurrence.hidden || event.calendar !== occurrence.calendar) return [];
    const anchor = buildCalendarEventAnchor(event, occurrence);
    if (!anchor) return [];
    const people = [event.createdBy, ...event.attendees.map(p => p.id),
      ...(event.occurrences?.find(item => item.recurrenceId === occurrence.recurrenceId)?.attendees.map(p => p.id) ?? [])];
    const date = dateOf(time.toLocal(occurrence.start, context.localization?.timeZone ?? "UTC"));
    const query = new URLSearchParams({ event: event.id, start: occurrence.start });
    return productPassages({ context, type, id: event.id, revision: String(event.version), at: Date.parse(occurrence.start),
      places: [{ type: "calendar.calendar", id: event.calendar }], href: "#/calendar/day/" + date + "?" + query,
      people, prefix: occurrence.start, fields: [["title", occurrence.title], ["description", event.description], ["location", occurrence.location]] })
      .map(hit => ({ ...hit, anchor }));
  }
  const original: NativeKnowledgeSource = {
    module: "calendar", placeTypes: ["calendar.calendar"],
    // Calendar-specific ranges and person filters need the actual occurrence in the caller's time zone.
    route: input => input.place?.type === CALENDAR || (input.module === "calendar" || input.type === type) &&
      (input.from !== undefined || input.to !== undefined || !!input.person) ? "native" : "both",
    async search(context, input) {
      if (input.field && input.field !== "body") return { hits: [] };
      if (input.place && (input.place.workspace !== context.workspace || input.place.type !== "calendar.calendar")) return { hits: [] };
      const calendars = await productRead<CalendarView[]>(registry, context, "calendar.calendar.list", {});
      if (!calendars) return { hits: [] };
      const readable = new Map(calendars.filter(cal => cal.access !== "freeBusy" && (!input.place || input.place.id === cal.id)).map(cal => [cal.id, cal.access]));
      const from = Math.max(0, input.from ?? 0), to = Math.min(latest, input.to ?? latest);
      if (from >= to) return { hits: [] };
      const byId = new Map<string, EventRecord>();
      const liveOnly = original.route!(input) === "native";
      const mirrors = new Set((await repository.calendars(context.workspace, context.actor.id)).filter(cal => cal.googleSync).map(cal => cal.id));
      const filtered = input.from !== undefined || input.to !== undefined || !!input.person;
      const ids = [...readable.keys()].filter(id => liveOnly || filtered || mirrors.has(id));
      const ownedOrShared = ids.length ? await repository.events(context.workspace, ids, from, to) : [];
      for (const row of ownedOrShared) byId.set(row.id, row);
      for (const row of await repository.invitations(context.workspace, context.actor.id, from, to)) {
        if (!input.place || input.place.id === row.calendar) byId.set(row.id, row);
      }
      const pageOut = productPage(context, type, input);
      const matches = productTextMatcher(context, input.query);
      // Pre-filter text and visibility in memory and sort by id to match `productPage`'s deterministic order,
      // avoiding N+1 `calendar.event.get` and `calendar.event.list` calls for events outside the requested page.
      const candidates = [...byId.values()]
        .filter((row) => {
          if (pageOut.isBeforeCursor(row.id)) return false;
          const level = readable.get(row.calendar);
          if (hidesDetails(row, { level: level ?? "read", invited: !level }, context.actor.id)) return false;
          // The index already supplies the first occurrence to readers of the series. A one-off invitation
          // must never expose that occurrence to a guest of a different date.
          if (!liveOnly && !mirrors.has(row.calendar) && (level || row.attendees.includes(context.actor.id))) {
            const privateMatch = input.person && row.guestPermissions?.seeList === false;
            if (!filtered || !privateMatch && !row.series.recurrence && !row.series.rdates?.length && !row.occurrences?.length) return false;
            const representative = first(row);
            const start = representative && Date.parse(representative.start);
            if (start !== undefined && start >= from && start < to &&
              (!input.person || seriesPeople(row).some(id => id.toLowerCase() === input.person!.trim().toLowerCase()))) return false;
          }
          // Calendar stores text on the series, including a new series for "this and following". An exception changes time or guests.
          return [row.title, row.description, row.location].some(matches);
        })
        .sort((left, right) => {
          const a = JSON.stringify(left.id), b = JSON.stringify(right.id);
          return a < b ? -1 : a > b ? 1 : 0;
        });

      // Precompute representative intervals for the bounded candidate prefix so nearby events share one `calendar.event.list` call.
      const wanted = input.person?.toLowerCase();
      const party = (people: string[]) => !wanted || people.some(person => person.toLowerCase() === wanted);
      const windows = new Map<string, OccurrenceView[]>();
      let batchWindow: { from: number; to: number; occurrences: OccurrenceView[] } | undefined;
      const limit = input.limit ?? 20;
      const prefetchCount = Math.min(candidates.length, limit + 4);
      let prefetchMin = Infinity;
      let prefetchMax = -Infinity;
      for (let i = 0; i < prefetchCount; i++) {
        const row = candidates[i];
        if (row.firstAt >= from && row.firstAt < to) {
          if (row.firstAt < prefetchMin) prefetchMin = row.firstAt;
          if (row.firstAt + 1 > prefetchMax) prefetchMax = row.firstAt + 1;
        }
      }
      if (Number.isFinite(prefetchMin) && prefetchMax > prefetchMin && prefetchMax - prefetchMin <= 366 * day) {
        const listed = (await occurrences(context, prefetchMin, prefetchMax))?.occurrences ?? [];
        batchWindow = { from: prefetchMin, to: prefetchMax, occurrences: listed };
      }

      for (const row of candidates) {
        if (pageOut.isPastPage(row.id)) break;
        const level = readable.get(row.calendar);
        const event = await productRead<EventView>(registry, context, "calendar.event.get", { event: row.id });
        if (!event || event.hidden || event.version !== row.version) continue;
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
          for (const extra of event.occurrences ?? []) {
            if ((actorInvitedOnce && !extra.attendees.some(p => p.id === context.actor.id)) || (!matchesSeries && !party(extra.attendees.map(p => p.id)))) continue;
            const local = row.series.overrides?.find(item => item.recurrenceId === extra.recurrenceId)?.time?.start ?? extra.recurrenceId;
            const midnight = Date.parse(local.slice(0, 10) + "T00:00:00Z");
            const lower = Math.max(from, midnight - day), upper = Math.min(to, midnight + 2 * day);
            if (lower < upper) starts.push({ from: lower, to: upper, recurrenceId: extra.recurrenceId });
          }
        }
        for (const interval of starts) {
          let current: OccurrenceView | undefined;
          if (batchWindow && interval.from >= batchWindow.from && interval.to <= batchWindow.to) {
            current = batchWindow.occurrences.find(occ => !occ.hidden && occ.event === row.id && occ.recurrenceId === interval.recurrenceId);
          }
          if (!current) {
            // Wide batchWindow may hit calendar.event.list's per-series occurrence cap; fall back to the exact narrow interval on miss.
            const cacheKey = interval.from + "/" + interval.to;
            let listed = windows.get(cacheKey);
            if (!listed) { listed = (await occurrences(context, interval.from, interval.to))?.occurrences ?? []; windows.set(cacheKey, listed); }
            current = listed.find(occ => !occ.hidden && occ.event === row.id && occ.recurrenceId === interval.recurrenceId);
          }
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
      const event = await productRead<EventView>(registry, context, "calendar.event.get", { event: resource.id });
      if (!event || event.hidden) return;
      const result = event.canEdit
        ? await productRead<{ occurrences: OccurrenceView[] }>(registry, context, "calendar.event.list", {
            calendars: [event.calendar], from: instant(at), to: instant(at + 1), timeZone: context.localization?.timeZone ?? "UTC",
          })
        : await occurrences(context, at, at + 1);
      const current = result?.occurrences.find(occ => occ.event === resource.id && occ.start === parts[0] && !occ.hidden);
      return current && passages(context, event, current).find(hit => hit.key === key);
    },
  };
  const authorization = access.authorization;
  authorization?.registerSearchTokens?.(type, async ({ workspace, id }) => {
    const row = await repository.event(workspace, id);
    if (!row) return;
    const calendar = await access.calendar(workspace, row.calendar);
    if (!calendar || calendar.googleSync) return;
    const parent = await authorization.indexTokensFor?.({ workspace, type: CALENDAR, id: row.calendar });
    const allow = ["user:" + calendar.owner, ...inviteesOf(row).map(id => "user:" + id), ...parent?.allow ?? []];
    if (calendar.organization === "read") allow.push("org:" + workspace);
    return { allow: [...new Set(allow)], labels: parent?.labels ?? [] };
  });
  return {
    module: "calendar", original, private: true, projectionVersion: "graph-1",
    events: ["calendar.event.created", "calendar.event.updated", "calendar.event.deleted", "calendar.event.responded", "calendar.calendar.deleted"],
    existing: productResources(type, repository.listForIndex),
    async affected(event) {
      const { event: id } = event.data as { event?: string };
      return id ? [{ workspace: event.workspace, type, id }] : [];
    },
    affectedPlaces(event) {
      const { calendar } = event.data as { calendar: string };
      return event.type === "calendar.calendar.deleted" ? [{ workspace: event.workspace, type: CALENDAR, id: calendar }] : [];
    },
    async read(resource) {
      if (resource.type !== type || resource.source) return;
      const row = await repository.event(resource.workspace, resource.id);
      if (!row) return;
      const calendar = await access.calendar(resource.workspace, row.calendar);
      if (!calendar || calendar.googleSync) return;
      const occurrence = first(row);
      if (!occurrence) return;
      const anchor = buildCalendarEventAnchor(row, occurrence);
      if (!anchor) return;
      const snapshot = productSnapshot(resource, productPassages({ context: resource, type, id: row.id, revision: String(row.version),
        at: Date.parse(occurrence.start), anchor, places: [{ type: CALENDAR, id: row.calendar }], prefix: occurrence.start,
        people: seriesPeople(row), fields: [["title", row.title], ["description", row.description], ["location", row.location]] }));
      if (!snapshot) return;
      snapshot.links = [{ subject: "Event", relation: "authorOf", inverse: true, target: { type: "Person", principal: row.createdBy } }];
      // Only links already visible on the event. In particular, never reconstruct a hidden guest list.
      for (const file of row.attachments) {
        const target = file.type === "meet.meeting" ? "Meeting" : file.type === "drive.file" ? "Document" : undefined;
        if (target) snapshot.links.push({ subject: "Event", relation: "mentions", target: { type: target, resource: { workspace: resource.workspace, type: file.type, id: file.id } } });
      }
      return snapshot;
    },
    async readableRevisions(context, resources, mode) {
      // Candidate probes and final admissions each need a fresh batch. Only read it
      // after the module and resource guards, and still admit each program grant in order.
      let batch: Promise<Map<string, string>> | undefined;
      const check = productRevisions(type, enabled, async (reader, resource, phase) => {
        if (resource.source) return;
        batch ??= access.readableSeries(reader, resources
          .filter(ref => ref.type === type && ref.workspace === reader.workspace && !ref.source)
          .map(ref => ref.id));
        const revision = (await batch).get(resource.id);
        if (!revision) return;
        if (needsProductGrant(reader) && !await registry.admitRead("calendar.event.get", { event: resource.id }, reader, phase)) return;
        return revision;
      });
      return check(context, resources, mode);
    },
  };
}
