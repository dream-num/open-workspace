import { createHash } from "node:crypto";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { TimeZoneId } from "@open-workspace/core/localization";
import { overrideOccurrence, type EventSeries, type EventTime } from "@open-workspace/intl/recurrence";
import { epochMilliseconds, instant, icalendarDstPolicy, type ITimeService } from "@open-workspace/intl/time";
import { googleDates, googleGuests, googleMetadata, googleRecurrence, googleRecurrenceLines, googleTime, originalId } from "./google-event-format.ts";
import type { GoogleChange, GoogleDate, GoogleMeeting, GoogleMutation, GoogleMeetingTransport } from "./providers/google-meetings.ts";
import type { CalendarProviderContext } from "./providers/types.ts";
import type { CalendarCoexistenceRepository, GoogleEventLink } from "./coexistence-repository.ts";
import type { CalendarRecord, CalendarRepository, EventRecord, EventResponseRecord } from "./repository.ts";
import type { MeetAttendeeSync } from "@open-workspace/server-core/calls";
import { syncAttachedMeetings } from "./attachments.ts";
import { seriesBounds } from "./series-bounds.ts";

export const mirrorId = (account: string) => "google-" + account;
const digest = (id: string) => createHash("sha256").update(id).digest("hex");
const statusOf = (error: unknown) => {
  const detail = error instanceof WorkspaceError && error.toBody().detail;
  return detail && typeof detail === "object" ? detail.status : undefined;
};
const conflict = () => new WorkspaceError("conflict", "The meeting changed in both calendars. Both edits are preserved. Resolve the differences before syncing again.");
const isReply = (status: string): status is "accepted" | "declined" | "tentative" => ["accepted", "declined", "tentative"].includes(status);

function sameDate(a: GoogleDate | undefined, b: GoogleDate | undefined, zone: string) {
  if (a?.date) return a.date === b?.date;
  return Boolean(a?.dateTime && b?.dateTime && Date.parse(a.dateTime) === Date.parse(b.dateTime) && (a.timeZone ?? zone) === (b.timeZone ?? zone));
}

interface SyncOptions {
  calendars: CalendarRepository; links: CalendarCoexistenceRepository; time: ITimeService;
  transport: GoogleMeetingTransport; provider: CalendarProviderContext; calendar: CalendarRecord; caller: ExecutionContext;
  people: (ids: string[]) => Promise<{ id: string; email?: string }[]>;
  meetAttendeeSync?: MeetAttendeeSync;
  meetingLink?: (caller: ExecutionContext, id: string) => Promise<string>;
  permitted: () => Promise<void>;
}

/** Only a dedicated, owner-only native calendar participates. Free/busy reads never enter this function. */
export async function syncGoogleMeetings(options: SyncOptions) {
  const { calendars, links, time, transport, provider, calendar, caller, permitted } = options;
  const workspace = calendar.workspace, actor = calendar.owner;
  const binding = calendar.googleSync!;
  const all = await links.googleEventLinks(workspace, binding.accountId);
  const byGoogle = new Map(all.map(link => [link.googleId, link]));
  const byLocal = new Map(all.map(link => [link.eventId, link]));
  const local = new Map((await calendars.events(workspace, [calendar.id], -8640000000000000, 8640000000000000)).map(record => [record.id, record]));
  const now = epochMilliseconds(time.now());
  let changed = 0;
  const remember = async (record: EventRecord, remote: Pick<GoogleMeeting, "id" | "etag">, version = record.version) => {
    const link = { workspace, accountId: binding.accountId, eventId: record.id, googleId: remote.id, etag: remote.etag, version };
    await links.putGoogleEventLink(link);
    byLocal.set(record.id, link);
    byGoogle.set(remote.id, link);
  };
  async function save(record: EventRecord, previous: EventRecord | undefined, remote: Pick<GoogleMeeting, "id" | "etag">, version = record.version) {
    await permitted();
    await calendars.atomically(async store => {
      const current = await store.event(workspace, record.id, "update");
      if (current?.version !== previous?.version || (current && current.calendar !== calendar.id)) throw conflict();
      await store.putEvent(record);
      if (previous && (record.title !== previous.title || JSON.stringify(record.series) !== JSON.stringify(previous.series) || JSON.stringify(record.attendees) !== JSON.stringify(previous.attendees))) {
        await syncAttachedMeetings(options.meetAttendeeSync, caller, record);
      }
      await remember(record, remote, version);
    });
    local.set(record.id, record);
    changed++;
  }
  async function forget(link: GoogleEventLink, previous?: EventRecord) {
    await permitted();
    await calendars.atomically(async store => {
      if (previous) {
        const current = await store.event(workspace, previous.id, "update");
        if (current?.version !== previous.version || current.calendar !== calendar.id) throw conflict();
        await store.removeEvent(workspace, previous.id);
        await syncAttachedMeetings(options.meetAttendeeSync, caller, previous, true);
      }
      await links.removeGoogleEventLink(workspace, binding.accountId, link.googleId);
    });
    local.delete(link.eventId);
    byLocal.delete(link.eventId);
    byGoogle.delete(link.googleId);
    changed++;
  }
  // Hold the original cursor until every page, exception and local mutation has been applied.
  let cursor = binding.cursor;
  const incoming: GoogleChange[] = [];
  let page: string | undefined, next: string | undefined;
  let zone: TimeZoneId = calendar.timeZone ?? "UTC";
  while (true) {
    await permitted();
    try {
      const changes = await transport.changes(provider, cursor, page);
      incoming.push(...changes.items ?? []);
      page = changes.nextPageToken;
      next = changes.nextSyncToken;
      if (changes.timeZone && time.isZone(changes.timeZone)) zone = changes.timeZone;
      if (!page) break;
    } catch (error) {
      if (statusOf(error) !== 410 || !cursor) throw error;
      cursor = page = undefined;
      incoming.length = 0;
    }
  }
  if (!next) throw new WorkspaceError("unavailable", "Google did not return the next synchronization cursor.", { retryable: true });
  const remoteIds = new Set(incoming.map(event => event.id));
  const generated = new Map([...local.values()].filter(record => !byLocal.has(record.id)).map(record => [digest(record.id), record]));
  async function identities(record?: EventRecord) {
    const ids = new Map<string, string>();
    const members = record?.attendees.filter(id => !id.startsWith("google-guest:")) ?? [];
    if (members.length) for (const person of await options.people(members)) {
      if (person.email) ids.set(person.email.toLowerCase(), person.id);
    }
    return (guest: { email: string; self?: boolean }) => guest.self ? actor : ids.get(guest.email.toLowerCase()) ?? "google-guest:" + guest.email.toLowerCase();
  }
  async function importMaster(remote: GoogleChange, pushing?: EventRecord) {
    const link = byGoogle.get(remote.id);
    const prior = pushing ?? (link ? local.get(link.eventId) : generated.get(remote.id));
    if (!pushing && link && link.etag === remote.etag && (prior || link.cancelRequested)) return;
    if (!pushing && link && (prior || link.cancelRequested) && prior?.version !== link.version && !(remote.status === "cancelled" && !prior)) throw conflict();
    if (remote.status === "cancelled") { if (link) await forget(link, prior); return; }
    if (!remote.etag) throw new WorkspaceError("unavailable", "Google returned a meeting without its revision.");
    const when = googleTime(time, remote.start, remote.end, zone);
    const series: EventSeries = { uid: prior?.series.uid ?? remote.iCalUID ?? remote.id, time: when, ...googleRecurrence(time, remote, when),
      ...(prior?.series.overrides ? { overrides: prior.series.overrides } : {}) };
    const meta = googleMetadata(remote, prior?.googleMeeting);
    const guestId = await identities(prior);
    const attendees = meta.guests.filter(g => !g.self || !meta.organizer).map(g => guestId(g));
    const responses: EventResponseRecord[] = meta.guests.filter(g => isReply(g.response)).map(g => ({
      person: guestId(g),
      response: g.response as "accepted" | "declined" | "tentative", at: now,
    }));
    const record: EventRecord = { ...prior, workspace, calendar: calendar.id, id: prior?.id ?? link?.eventId ?? "ge-" + digest(calendar.id + "/" + remote.id),
      series, ...seriesBounds(series), title: remote.summary ?? "", description: remote.description, location: remote.location,
      visibility: "private", busy: remote.transparency !== "transparent", attachments: prior?.attachments ?? [], attendees,
      responses: [...responses, ...prior?.responses?.filter(r => r.recurrenceId) ?? []], googleMeeting: meta,
      createdBy: actor, createdAt: prior?.createdAt ?? now, updatedAt: now, version: (prior?.version ?? 0) + 1 };
    await save(record, prior, { id: remote.id, etag: remote.etag });
  }
  for (const remote of incoming) if (!remote.recurringEventId) await importMaster(remote);
  // A full enumeration can omit tombstones older than Google's retention period.
  if (!cursor) for (const link of all) if (!remoteIds.has(link.googleId)) {
    const record = local.get(link.eventId);
    if (record && record.version !== link.version) throw conflict();
    await forget(link, record);
  }
  async function importInstance(remote: GoogleChange) {
    const link = byGoogle.get(remote.recurringEventId!);
    const parent = link && local.get(link.eventId);
    if (!parent?.googleMeeting || !link || !remote.originalStartTime) return;
    const rid = originalId(time, remote.originalStartTime, parent.series.time);
    const cached = parent.googleMeeting.instances?.[rid];
    const cancelled = remote.status === "cancelled";
    if (cached && cached.id === remote.id && Boolean(cached.cancelled) === cancelled && (cancelled || (remote.etag && cached.etag === remote.etag))) return;
    const dirty = parent.version !== link.version;
    if (dirty) {
      // A prior attempt may have written this occurrence before another occurrence failed.
      const desired = parent.series.overrides?.find(value => value.recurrenceId === rid);
      const reply = parent.responses?.find(value => value.recurrenceId === rid && value.person === actor);
      const dates = desired?.time && googleDates(time, desired.time, zone);
      const sameTime = dates && sameDate(dates.start, remote.start, zone) && sameDate(dates.end, remote.end, zone);
      const sameReply = reply && remote.attendees?.find(g => g.self)?.responseStatus === reply.response;
      const wantsCancellation = desired?.cancelled || parent.series.exdates?.includes(rid);
      if (cancelled ? !wantsCancellation : (wantsCancellation || (!sameTime && !sameReply) || (dates && !sameTime) || (reply && !sameReply))) throw conflict();
    }
    const series = overrideOccurrence(parent.series, cancelled ? { recurrenceId: rid, cancelled: true } : { recurrenceId: rid, time: googleTime(time, remote.start, remote.end, zone) });
    const guests = cancelled ? [] : googleGuests(remote, cached?.guests);
    const instance = { id: remote.id, etag: remote.etag, cancelled, guests };
    const responses = (parent.responses ?? []).filter(r => r.recurrenceId !== rid);
    const guestId = await identities(parent);
    for (const guest of guests) if (isReply(guest.response)) responses.push({ person: guestId(guest), recurrenceId: rid, response: guest.response, at: now });
    const updated = { ...parent, series, ...seriesBounds(series), responses, googleMeeting: { ...parent.googleMeeting, instances: { ...parent.googleMeeting.instances, [rid]: instance } }, version: parent.version + 1, updatedAt: now };
    await save(updated, parent, { id: link.googleId, etag: link.etag }, dirty ? link.version : updated.version);
  }
  for (const remote of incoming) if (remote.recurringEventId) await importInstance(remote);

  for (const link of [...byLocal.values()]) if (link.cancelRequested && !local.has(link.eventId)) {
    await permitted();
    try { await transport.cancel(provider, link.googleId, link.etag); }
    catch (error) { if (![404, 410].includes(Number(statusOf(error)))) throw error; }
    await forget(link);
  }
  for (const record of [...local.values()]) {
    const link = byLocal.get(record.id);
    if (link?.version === record.version) continue;
    await permitted();
    const addresses = new Map((await options.people(record.attendees.filter(id => !id.startsWith("google-guest:")))).map(p => [p.id, p.email]));
    const guests = record.attendees.map(id => {
      const email = id.startsWith("google-guest:") ? id.slice(13) : addresses.get(id) ?? (id === actor ? record.googleMeeting?.guests.find(g => g.self)?.email : undefined);
      if (!email) throw new WorkspaceError("precondition_failed", "An invited workspace member needs an email address to receive a Google invitation.");
      return { email, responseStatus: record.responses?.find(r => !r.recurrenceId && r.person === id)?.response ?? "needsAction" };
    });
    const owner = record.googleMeeting?.organizer !== false;
    let description = record.description ?? "";
    const meet = record.attachments.find(a => a.type === "meet.meeting");
    if (meet && options.meetingLink) {
      const join = await options.meetingLink(caller, meet.id);
      if (!description.includes(join)) description = [description, join].filter(Boolean).join("\n\n");
    }
    const ownGuest = record.googleMeeting?.guests.find(g => g.self);
    const fields: GoogleMutation = owner ? { summary: record.title, location: record.location ?? "", description,
      ...googleDates(time, record.series.time, zone), recurrence: googleRecurrenceLines(record.series),
      attendees: guests, transparency: record.busy ? "opaque" : "transparent" } :
      { attendeesOmitted: true, attendees: [{ email: ownGuest?.email ?? "", responseStatus: record.responses?.find(r => r.person === actor && !r.recurrenceId)?.response ?? "needsAction" }] };
    let remote: GoogleMeeting;
    if (link) {
      const current = await transport.get(provider, link.googleId);
      if (current.etag !== link.etag) throw conflict();
      const normalizedGuests = (items: GoogleMeeting["attendees"]) => JSON.stringify((items ?? []).map(g => [g.email.toLowerCase(), g.responseStatus ?? "needsAction"]).sort());
      if (owner) {
        if (fields.summary === (current.summary ?? "")) delete fields.summary;
        if (fields.location === (current.location ?? "")) delete fields.location;
        if (fields.description === (current.description ?? "")) delete fields.description;
        if (fields.transparency === (current.transparency ?? "opaque")) delete fields.transparency;
        const currentTime = googleTime(time, current.start, current.end, zone);
        const currentRule = googleRecurrence(time, current, currentTime);
        const lines = googleRecurrenceLines({ uid: record.series.uid, time: currentTime, ...currentRule });
        if (JSON.stringify(fields.recurrence) === JSON.stringify(lines)) delete fields.recurrence;
        if (current.attendeesOmitted || record.googleMeeting?.guestsIncomplete) {
          const known = record.googleMeeting?.guests.filter(g => !g.self).map(g => g.email.toLowerCase()).sort();
          if (JSON.stringify(guests.map(g => g.email.toLowerCase()).sort()) !== JSON.stringify(known)) {
            throw new WorkspaceError("precondition_failed", "Google shared a partial guest list. Edit guests in Google Calendar.");
          }
          delete fields.attendees;
        } else if (normalizedGuests(fields.attendees) === normalizedGuests(current.attendees)) delete fields.attendees;
        for (const key of ["start", "end"] as const) {
          const a = fields[key], b = current[key];
          if (sameDate(a, b, zone)) delete fields[key];
        }
      } else if (fields.attendees?.[0]?.responseStatus === ownGuest?.response) {
        delete fields.attendees; delete fields.attendeesOmitted;
      }
      remote = current;
      if (Object.keys(fields).length) {
        await permitted();
        remote = await transport.patch(provider, link.googleId, link.etag, fields);
      }
    }
    else {
      const id = digest(record.id);
      await permitted();
      try { remote = await transport.create(provider, { id, ...fields }); }
      catch (error) { if (statusOf(error) !== 409) throw error; remote = await transport.get(provider, id); }
    }
    // Save the remote acknowledgement before touching individual occurrences. An interrupted push
    // resumes from this ETag while the native revision remains dirty until every occurrence succeeds.
    if (!link || link.etag !== remote.etag) {
      const pending = { workspace, accountId: binding.accountId, eventId: record.id, googleId: remote.id, etag: remote.etag, version: link?.version ?? 0 };
      await links.putGoogleEventLink(pending);
      byGoogle.set(remote.id, pending);
      byLocal.set(record.id, pending);
    }
    // The instance is addressed by its original start, including after it has been moved.
    const overrides = new Map(record.series.overrides?.map(o => [o.recurrenceId, o]));
    for (const rid of new Set([...overrides.keys(), ...(record.responses ?? []).flatMap(r => r.recurrenceId ? [r.recurrenceId] : [])])) {
      const original = record.series.time;
      const value = original.kind === "zoned" || original.kind === "floating"
        ? time.toInstant(rid as typeof original.start, original.kind === "zoned" ? original.timeZone : zone, icalendarDstPolicy).instant : rid;
      if (!value) throw new WorkspaceError("invalid_input", "This Google occurrence has no valid original instant.");
      const instance = (await transport.instance(provider, remote.id, value)).items?.[0];
      if (!instance) throw new WorkspaceError("conflict", "The Google occurrence could not be identified.");
      const override = overrides.get(rid);
      const cancelled = override?.cancelled || record.series.exdates?.includes(rid);
      if (cancelled && instance.status === "cancelled") continue;
      if (!instance.etag) throw conflict();
      await permitted();
      if (cancelled) { await transport.cancel(provider, instance.id, instance.etag); continue; }
      const patch: GoogleMutation = {};
      if (override?.time && owner) {
        const dates = googleDates(time, override.time, zone);
        if (!sameDate(dates.start, instance.start, zone) || !sameDate(dates.end, instance.end, zone)) Object.assign(patch, dates);
      }
      const response = record.responses?.find(r => r.recurrenceId === rid && r.person === actor);
      if (response && ownGuest && instance.attendees?.find(g => g.self)?.responseStatus !== response.response) Object.assign(patch, { attendeesOmitted: true, attendees: [{ email: ownGuest.email, responseStatus: response.response }] });
      if (Object.keys(patch).length) await transport.patch(provider, instance.id, instance.etag, patch);
    }
    await importMaster(remote, record);
  }
  await permitted();
  await calendars.atomically(async store => {
    const current = await store.calendar(workspace, calendar.id);
    if (!current?.googleSync?.enabled || current.googleSync.cursor !== binding.cursor) throw conflict();
    await store.putCalendar({ ...current, googleSync: { ...current.googleSync, cursor: next }, timeZone: zone });
  });
  return changed;
}
