import { createHash } from "node:crypto";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { OccurrenceTimeChoice } from "@open-workspace/calendar-contracts/coexistence";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { TimeZoneId } from "@open-workspace/core/localization";
import { occurrenceTimeAt, overrideOccurrence, type EventSeries } from "@open-workspace/intl/recurrence";
import { epochMilliseconds, instant, icalendarDstPolicy, type ITimeService } from "@open-workspace/intl/time";
import { googleDates, googleGuests, googleJoinUrl, googleMetadata, googleRecurrence, googleRecurrenceLines, googleTime, originalId } from "./google-event-format.ts";
import type { GoogleChange, GoogleDate, GoogleMeeting, GoogleMutation, GoogleMeetingTransport } from "./providers/google-meetings.ts";
import type { CalendarProviderContext } from "./providers/types.ts";
import type { CalendarCoexistenceRepository, GoogleEventLink } from "./coexistence-repository.ts";
import type { CalendarRecord, CalendarRepository, EventRecord, EventResponseRecord, GoogleSeriesConflict, GoogleTimeDecision } from "./repository.ts";
import type { MeetAttendeeSync } from "@open-workspace/server-core/calls";
import type { NotificationRequest } from "@open-workspace/core/notification";
import type { Notifications } from "@open-workspace/server-core/notifications";
import { syncAttachedMeetings } from "./attachments.ts";
import { seriesBounds } from "./series-bounds.ts";

export const mirrorId = (account: string) => "google-" + account;
const digest = (id: string) => createHash("sha256").update(id).digest("hex");
const statusOf = (error: unknown) => {
  const detail = error instanceof WorkspaceError && error.toBody().detail;
  return detail && typeof detail === "object" ? detail.status : undefined;
};
class MeetingConflict extends Error {
  occurrence?: string;
  observed?: GoogleChange;
  constructor(occurrence?: string, observed?: GoogleChange) {
    super("This meeting changed in both calendars.");
    this.occurrence = occurrence;
    this.observed = observed;
  }
}
const isReply = (status: string): status is "accepted" | "declined" | "tentative" => ["accepted", "declined", "tentative"].includes(status);

function sameDate(a: GoogleDate | undefined, b: GoogleDate | undefined, zone: string) {
  if (a?.date) return a.date === b?.date;
  return Boolean(a?.dateTime && b?.dateTime && Date.parse(a.dateTime) === Date.parse(b.dateTime) && (a.timeZone ?? zone) === (b.timeZone ?? zone));
}

/** Only offer a time choice when both copies describe the same active occurrence. */
export function occurrenceConflict(time: ITimeService, calendar: CalendarRecord, record: EventRecord, googleId: string, recurrenceId: string) {
  const binding = calendar.googleSync;
  const checkpoint = binding?.conflicts?.find(item => item.googleId === googleId);
  const local = record.series.overrides?.find(item => item.recurrenceId === recurrenceId);
  if (!binding?.enabled || !checkpoint || checkpoint.decision || !local?.time || local.cancelled || record.series.exdates?.includes(recurrenceId)) return;
  const remote = checkpoint.pending.find(item => item.recurringEventId === googleId && item.originalStartTime && originalId(time, item.originalStartTime, record.series.time) === recurrenceId);
  if (!remote?.etag || remote.status === "cancelled" || !remote.start || !remote.end || record.googleMeeting?.organizer !== true) return;
  const zone = calendar.timeZone ?? "UTC";
  const dates = googleDates(time, local.time, zone);
  if (sameDate(dates.start, remote.start, zone) && sameDate(dates.end, remote.end, zone)) return;
  const revision = digest(JSON.stringify([checkpoint.key, record.id, record.version, recurrenceId, remote.id, remote.etag]));
  return { revision, remote, dates, local, checkpoint };
}

interface SyncOptions {
  calendars: CalendarRepository; links: CalendarCoexistenceRepository; time: ITimeService;
  transport: GoogleMeetingTransport; provider: CalendarProviderContext; calendar: CalendarRecord; caller: ExecutionContext;
  people: (ids: string[]) => Promise<{ id: string; email?: string }[]>;
  notifications?: Pick<Notifications, "notify">;
  meetAttendeeSync?: MeetAttendeeSync;
  meetingLink?: (caller: ExecutionContext, id: string) => Promise<string>;
  permitted: (store?: CalendarRepository) => Promise<void>;
}

/** Only a dedicated, owner-only native calendar participates. Free/busy reads never enter this function. */
export async function syncGoogleMeetings(options: SyncOptions) {
  // A process can stop after the owner chose a time or after Google accepted the patch.
  for (const entry of options.calendar.googleSync?.conflicts ?? []) {
    if (!entry.decision) continue;
    try { await finishTimeDecision(options, entry, entry.decision); }
    catch (error) {
      // A transient failure on one instance leaves its decision queued for the next poll.
      if (!(error instanceof WorkspaceError && error.toBody().retryable)) throw error;
    }
    const current = await options.calendars.calendar(options.calendar.workspace, options.calendar.id);
    if (!current?.googleSync?.enabled) throw staleChoice();
    options = { ...options, calendar: current };
  }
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
      if (current?.version !== previous?.version || (current && current.calendar !== calendar.id)) throw new MeetingConflict();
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
        if (current?.version !== previous.version || current.calendar !== calendar.id) throw new MeetingConflict();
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
  // A cursor covers every page. Conflicted changes are checkpointed alongside it.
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
  async function identities(record?: EventRecord, rid?: string) {
    const ids = new Map<string, string>();
    const members = [...record?.attendees ?? [], ...record?.occurrences?.find(item => item.recurrenceId === rid)?.attendees ?? []]
      .filter(id => !id.startsWith("google-guest:"));
    if (members.length) for (const person of await options.people(members)) {
      if (person.email) ids.set(person.email.toLowerCase(), person.id);
    }
    return (guest: { email: string; self?: boolean }) => guest.self ? actor : ids.get(guest.email.toLowerCase()) ?? "google-guest:" + guest.email.toLowerCase();
  }
  async function importMaster(remote: GoogleChange, pushing?: EventRecord) {
    const link = byGoogle.get(remote.id);
    const prior = pushing ?? (link ? local.get(link.eventId) : generated.get(remote.id));
    // Creation may have succeeded before the first acknowledgement reached OWS.
    if (!pushing && !link && prior && prior.version > 1) throw new MeetingConflict();
    if (!pushing && link && link.etag === remote.etag && (prior || link.cancelRequested)) return;
    if (!pushing && link && (prior || link.cancelRequested) && prior?.version !== link.version && !(remote.status === "cancelled" && !prior)) throw new MeetingConflict();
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
  // Google replaces the entire attendee array on PATCH. Keep the provider's objects
  // (including resources, RSVP and organizer flags) and edit only occurrence guests.
  async function occurrenceRoster(record: EventRecord, rid: string, instance: GoogleChange) {
    const extras = record.occurrences?.find(item => item.recurrenceId === rid)?.attendees ?? [];
    const previous = record.googleMeeting?.instances?.[rid]?.extraEmails ?? [];
    if (!extras.length && !previous.length) return;
    const emails = await guestEmails(options, record, extras);
    const wanted = new Set(emails.map(email => email.toLowerCase()));
    const inherited = new Set(record.googleMeeting?.guests.map(g => g.email.toLowerCase()));
    const removed = previous.filter(email => !wanted.has(email) && !inherited.has(email));
    const added = [...wanted].filter(email => !previous.includes(email) && !inherited.has(email));
    if (!added.length && !removed.length) return;
    if (instance.attendeesOmitted) throw incompleteRoster();
    const current = instance.attendees ?? [];
    const roster = current.filter(g => g.self || g.organizer || !removed.includes(g.email.toLowerCase()));
    const present = new Set(roster.map(g => g.email.toLowerCase()));
    const additions = added.filter(email => !present.has(email));
    if (roster.length === current.length && !additions.length) return;
    return [...roster, ...additions.map(email => ({ email, responseStatus: "needsAction" }))];
  }
  async function importInstance(remote: GoogleChange) {
    const link = byGoogle.get(remote.recurringEventId!);
    const parent = link && local.get(link.eventId);
    if (!parent?.googleMeeting || !link || !remote.originalStartTime) return;
    const rid = originalId(time, remote.originalStartTime, parent.series.time);
    const cached = parent.googleMeeting.instances?.[rid];
    const cancelled = remote.status === "cancelled";
    // A full representation may arrive after a partial page with the same ETag.
    const dirty = parent.version !== link.version;
    const fillsRoster = !dirty && (cached?.guestsIncomplete === undefined || (cached.guestsIncomplete && !remote.attendeesOmitted));
    if (cached?.id === remote.id && Boolean(cached.cancelled) === cancelled && (cancelled || (remote.etag && cached.etag === remote.etag && !fillsRoster))) return;
    if (dirty) {
      // A prior attempt may have written this occurrence before another occurrence failed.
      const desired = parent.series.overrides?.find(value => value.recurrenceId === rid);
      const reply = parent.responses?.find(value => value.recurrenceId === rid && value.person === actor);
      const dates = desired?.time && googleDates(time, desired.time, zone);
      const sameTime = dates && sameDate(dates.start, remote.start, zone) && sameDate(dates.end, remote.end, zone);
      const sameReply = reply && remote.attendees?.find(g => g.self)?.responseStatus === reply.response;
      const wantsCancellation = desired?.cancelled || parent.series.exdates?.includes(rid);
      const extraIds = parent.occurrences?.find(item => item.recurrenceId === rid)?.attendees ?? [];
      const extras = (await guestEmails(options, parent, extraIds)).map(email => email.toLowerCase());
      const previous = cached?.extraEmails ?? [];
      const editedGuests = extras.length !== previous.length || extras.some(email => !previous.includes(email));
      const sameGuests = editedGuests && !cancelled && !remote.attendeesOmitted && !await occurrenceRoster(parent, rid, remote);
      const matches = (sameTime || sameReply || sameGuests) && (!dates || sameTime) && (!reply || sameReply) && (!editedGuests || sameGuests);
      if (cancelled ? !wantsCancellation : wantsCancellation || !matches) throw new MeetingConflict(rid);
    }
    const series = overrideOccurrence(parent.series, cancelled ? { recurrenceId: rid, cancelled: true } : { recurrenceId: rid, time: googleTime(time, remote.start, remote.end, zone) });
    const guests = cancelled ? [] : googleGuests(remote, cached?.guests ?? parent.googleMeeting.guests);
    const inherited = new Set(parent.googleMeeting.guests.map(g => g.email.toLowerCase()));
    const extraGuests = guests.filter(g => !g.self && !inherited.has(g.email.toLowerCase()));
    const instance = {
      id: remote.id, etag: remote.etag, cancelled, guests,
      guestsIncomplete: Boolean(remote.attendeesOmitted),
      extraEmails: extraGuests.map(g => g.email.toLowerCase()),
      // Empty strings record an explicit removal instead of inheriting the master.
      location: remote.location ?? "", joinUrl: googleJoinUrl(remote) ?? "",
    };
    const responses = (parent.responses ?? []).filter(r => r.recurrenceId !== rid);
    const guestId = await identities(parent, rid);
    for (const guest of guests) if (isReply(guest.response)) responses.push({ person: guestId(guest), recurrenceId: rid, response: guest.response, at: now });
    const occurrences = (parent.occurrences ?? []).filter(item => item.recurrenceId !== rid);
    const present = new Set(guests.map(guestId));
    const excluded = parent.attendees.filter(id => !present.has(id));
    const unanswered = guests.filter(g => g.response === "needsAction" && inherited.has(g.email.toLowerCase())).map(guestId);
    if (!cancelled && (extraGuests.length || excluded.length || unanswered.length)) {
      occurrences.push({ recurrenceId: rid, attendees: extraGuests.map(guestId),
        ...(excluded.length ? { excluded } : {}), ...(unanswered.length ? { unanswered } : {}) });
    }
    const updated = { ...parent, series, ...seriesBounds(series), responses, occurrences, googleMeeting: { ...parent.googleMeeting, instances: { ...parent.googleMeeting.instances, [rid]: instance } }, version: parent.version + 1, updatedAt: now };
    await save(updated, parent, { id: link.googleId, etag: link.etag }, dirty ? link.version : updated.version);
  }
  async function cancelMaster(link: GoogleEventLink) {
    await permitted();
    try { await transport.cancel(provider, link.googleId, link.etag); }
    catch (error) { if (![404, 410].includes(Number(statusOf(error)))) throw error; }
    await forget(link);
  }
  async function push(record: EventRecord) {
    const link = byLocal.get(record.id);
    if (link?.version === record.version) return;
    await permitted();
    const owner = record.googleMeeting?.organizer !== false;
    const ownGuest = record.googleMeeting?.guests.find(g => g.self);
    let remote: GoogleMeeting;
    if (link) {
      const current = await transport.get(provider, link.googleId);
      if (current.etag !== link.etag) throw new MeetingConflict();
      const fields = await masterFields(options, record, zone, current);
      remote = current;
      if (Object.keys(fields).length) {
        await permitted();
        remote = await transport.patch(provider, link.googleId, link.etag, fields);
      }
    }
    else {
      const id = digest(record.id);
      const fields = await masterFields(options, record, zone);
      await permitted();
      try { remote = await transport.create(provider, { id, ...fields }); }
      catch (error) {
        if (statusOf(error) !== 409) throw error;
        if (record.version > 1) throw new MeetingConflict();
        remote = await transport.get(provider, id);
      }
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
    const observed: GoogleChange[] = [];
    const affected = new Set([
      ...overrides.keys(),
      ...record.occurrences?.map(item => item.recurrenceId) ?? [],
      ...(record.responses ?? []).flatMap(r => r.recurrenceId ? [r.recurrenceId] : []),
    ]);
    for (const rid of affected) {
      const original = record.series.time;
      const value = original.kind === "zoned" || original.kind === "floating"
        ? time.toInstant(rid as typeof original.start, original.kind === "zoned" ? original.timeZone : zone, icalendarDstPolicy).instant : rid;
      if (!value) throw new WorkspaceError("invalid_input", "This Google occurrence has no valid original instant.");
      const instance = (await transport.instance(provider, remote.id, value)).items?.[0];
      if (!instance) throw new MeetingConflict(rid);
      const override = overrides.get(rid);
      const cancelled = override?.cancelled || record.series.exdates?.includes(rid);
      const cached = record.googleMeeting?.instances?.[rid];
      if (instance.status === "cancelled") {
        if (!cancelled) throw new MeetingConflict(rid);
        observed.push(instance);
        continue;
      }
      if (!instance.etag) throw new MeetingConflict(rid);
      const patch: GoogleMutation = {};
      if (override?.time && owner) {
        const dates = googleDates(time, override.time, zone);
        if (!sameDate(dates.start, instance.start, zone) || !sameDate(dates.end, instance.end, zone)) Object.assign(patch, dates);
      }
      if (owner && !cancelled) {
        const attendees = await occurrenceRoster(record, rid, instance);
        if (attendees) patch.attendees = attendees;
      }
      const response = record.responses?.find(r => r.recurrenceId === rid && r.person === actor);
      if (!owner && response && ownGuest && instance.attendees?.find(g => g.self)?.responseStatus !== response.response) Object.assign(patch, { attendeesOmitted: true, attendees: [{ email: ownGuest.email, responseStatus: response.response }] });
      let acknowledged = instance;
      if (cancelled || Object.keys(patch).length) {
        // A first lookup is not a baseline. Check the original slot before trusting its ETag.
        if (cached) {
          if (cached.id !== instance.id || cached.etag !== instance.etag) throw new MeetingConflict(rid, instance);
        } else {
          if (patch.attendeesOmitted && (instance.attendees?.find(g => g.self)?.responseStatus ?? "needsAction") !== (ownGuest?.response ?? "needsAction")) throw new MeetingConflict(rid, instance);
          const expected = googleDates(time, occurrenceTimeAt(record.series, rid), zone);
          if (!sameDate(expected.start, instance.start, zone) || !sameDate(expected.end, instance.end, zone)) throw new MeetingConflict(rid, instance);
        }
        await permitted();
        try {
          if (cancelled) {
            await transport.cancel(provider, instance.id, instance.etag);
            observed.push({ ...instance, status: "cancelled", etag: undefined });
            continue;
          }
          acknowledged = await transport.patch(provider, instance.id, instance.etag, patch);
        } catch (error) {
          if (statusOf(error) === 412) {
            await permitted();
            const latest = await transport.instance(provider, remote.id, value);
            throw new MeetingConflict(rid, latest.items?.find(item => item.id === instance.id));
          }
          throw error;
        }
      }
      observed.push(acknowledged);
    }
    await importMaster(remote, record);
    for (const change of observed) await importInstance(change);
  }
  const notices: NotificationRequest[] = [];
  const previous = new Map(binding.conflicts?.map(item => [item.googleId, item]));
  const conflicts: NonNullable<typeof binding.conflicts> = [];
  const groups = new Map<string, Map<string, GoogleChange>>();
  function group(id: string) {
    let items = groups.get(id);
    if (!items) { items = new Map(); groups.set(id, items); }
    return items;
  }
  // A later change for an occurrence supersedes its deferred revision. A full scan is authoritative.
  if (cursor) for (const item of previous.values()) for (const change of item.pending) group(item.googleId).set(change.id, change);
  for (const change of incoming) group(change.recurringEventId ?? change.id).set(change.id, change);
  for (const link of all) {
    const items = group(link.googleId);
    if (!cursor && !remoteIds.has(link.googleId)) items.set(link.googleId, { id: link.googleId, status: "cancelled" });
  }
  for (const record of local.values()) if (byLocal.get(record.id)?.version !== record.version) group(byLocal.get(record.id)?.googleId ?? digest(record.id));
  for (const [googleId, items] of groups) {
    const held = previous.get(googleId);
    if (held?.decision) {
      conflicts.push({ ...held, pending: [...items.values()] });
      continue;
    }
    const master = items.get(googleId);
    let occurrence: string | undefined;
    let issue: "address" | "recurrence" | "roster" | undefined;
    try {
      if (master) await importMaster(master);
      for (const change of items.values()) if (change.recurringEventId) await importInstance(change);
      const link = byGoogle.get(googleId);
      const record = link ? local.get(link.eventId) : generated.get(googleId);
      if (record) {
        await push(record);
        // Older cursors have already consumed these exceptions. Read only the missing
        // details, once, after local writes so a backfill cannot acknowledge a dirty edit.
        const saved = local.get(record.id);
        for (const [rid, cached] of Object.entries(saved?.googleMeeting?.instances ?? {})) {
          if (cached.cancelled || cached.guestsIncomplete !== undefined) continue;
          await permitted();
          const detail = await transport.get(provider, cached.id);
          if (detail.id !== cached.id || detail.recurringEventId !== googleId || !detail.originalStartTime ||
              originalId(time, detail.originalStartTime, record.series.time) !== rid) throw new MeetingConflict(rid);
          await importInstance(detail);
        }
      } else if (link?.cancelRequested) await cancelMaster(link);
      continue;
    } catch (error) {
      const detail = error instanceof WorkspaceError && error.toBody().detail;
      const reason = detail && typeof detail === "object" && detail.googleMeetingIssue;
      if (reason === "address" || reason === "recurrence" || reason === "roster") issue = reason;
      if (!(error instanceof MeetingConflict) && !issue && ![404, 410, 412].includes(Number(statusOf(error)))) throw error;
      if (error instanceof MeetingConflict) {
        occurrence = error.occurrence;
        if (error.observed?.recurringEventId === googleId) items.set(error.observed.id, error.observed);
      }
    }
    const link = byGoogle.get(googleId);
    const record = link ? local.get(link.eventId) : generated.get(googleId);
    // Google can also revise the master ETag when one occurrence moves. Its exception
    // still identifies which local time the owner needs to review.
    if (!occurrence && record?.series.overrides?.length) {
      for (const change of items.values()) {
        if (!change.recurringEventId || !change.originalStartTime) continue;
        const rid = originalId(time, change.originalStartTime, record.series.time);
        const override = record.series.overrides.find(value => value.recurrenceId === rid);
        if (!override?.time) continue;
        const desired = googleDates(time, override.time, zone);
        if (!sameDate(desired.start, change.start, zone) || !sameDate(desired.end, change.end, zone)) {
          occurrence = rid;
          break;
        }
      }
    }
    const key = previous.get(googleId)?.key ?? "calendar:google-conflict:" + digest(JSON.stringify([calendar.id, googleId, binding.cursor, link?.etag, record?.version]));
    conflicts.push({ googleId, key, pending: [...items.values()] });
    await permitted();
    const title = record?.title || master?.summary;
    const localOccurrence = record?.series.overrides?.find(item => item.recurrenceId === occurrence);
    const date = (localOccurrence?.time?.start ?? occurrence ?? record?.series.time.start)?.slice(0, 10);
    const target = new URLSearchParams({ event: record?.id ?? "", calendar: calendar.id });
    if (occurrence && !localOccurrence?.cancelled) target.set("occurrence", occurrence);
    notices.push({
      app: "calendar", category: "syncConflict", recipients: [actor], includeActor: true, key,
      title: { id: issue ? "calendar.syncConflict.paused" : "calendar.syncConflict.title", params: { named: title ? "yes" : "no", title: title ?? "" } },
      body: { id: "calendar.syncConflict." + (issue ?? "body"), params: { dated: occurrence ? "yes" : "no", occurrence: occurrence ?? "" } },
      link: record && date ? `/#/calendar/day/${date}?${target}` : "/#/calendar",
      ...(record && { resource: { type: "calendar.event", id: record.id } }),
    });
  }
  await permitted();
  await calendars.atomically(async store => {
    const current = await store.calendar(workspace, calendar.id);
    if (!current?.googleSync?.enabled || current.googleSync.cursor !== binding.cursor || JSON.stringify(current.googleSync.conflicts) !== JSON.stringify(binding.conflicts)) throw new WorkspaceError("conflict", "The calendar synchronization changed during this refresh.");
    for (const notice of notices) await options.notifications?.notify(caller, notice);
    await store.putCalendar({ ...current, googleSync: { ...current.googleSync, cursor: next, conflicts: conflicts.length ? conflicts : undefined }, timeZone: zone });
  });
  return changed;
}

function incompleteRoster() {
  return new WorkspaceError("precondition_failed", "Google shared a partial guest list. Edit guests in Google Calendar.", { detail: { googleMeetingIssue: "roster" } });
}

async function guestEmails(options: SyncOptions, record: EventRecord, ids: string[]) {
  const members = ids.filter(id => !id.startsWith("google-guest:"));
  const addresses = new Map((await options.people(members)).map(p => [p.id, p.email]));
  return ids.map(id => {
    const email = id.startsWith("google-guest:") ? id.slice(13) : addresses.get(id) ?? (id === options.calendar.owner ? record.googleMeeting?.guests.find(g => g.self)?.email : undefined);
    if (!email) throw new WorkspaceError("precondition_failed", "An invited workspace member needs an email address to receive a Google invitation.", { detail: { googleMeetingIssue: "address" } });
    return email;
  });
}

async function masterFields(options: SyncOptions, record: EventRecord, zone: TimeZoneId, current?: GoogleMeeting) {
  const { caller, time } = options;
  const actor = options.calendar.owner;
  const emails = await guestEmails(options, record, record.attendees);
  const guests = record.attendees.map((id, index) => ({
    email: emails[index], responseStatus: record.responses?.find(r => !r.recurrenceId && r.person === id)?.response ?? "needsAction",
  }));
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
  return current ? changedMasterFields(time, zone, record, current, fields) : fields;
}

function changedMasterFields(time: ITimeService, zone: TimeZoneId, record: EventRecord, current: GoogleMeeting, fields: GoogleMutation) {
  const normalizedGuests = (items: GoogleMeeting["attendees"]) => JSON.stringify((items ?? []).map(g => [g.email.toLowerCase(), g.responseStatus ?? "needsAction"]).sort());
  if (record.googleMeeting?.organizer !== false) {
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
      if (JSON.stringify((fields.attendees ?? []).map(g => g.email.toLowerCase()).sort()) !== JSON.stringify(known)) {
        throw incompleteRoster();
      }
      delete fields.attendees;
    } else if (normalizedGuests(fields.attendees) === normalizedGuests(current.attendees)) delete fields.attendees;
    for (const key of ["start", "end"] as const) {
      const a = fields[key], b = current[key];
      if (sameDate(a, b, zone)) delete fields[key];
    }
  } else if (fields.attendees?.[0]?.responseStatus === record.googleMeeting?.guests.find(guest => guest.self)?.response) {
    delete fields.attendees; delete fields.attendeesOmitted;
  }
  return fields;
}

const staleChoice = () => new WorkspaceError("conflict", "This occurrence changed. Refresh the calendar and review its times again.");

export async function resolveOccurrenceTime(options: SyncOptions, choice: OccurrenceTimeChoice) {
  const { calendar, calendars, links, time, transport, provider, caller, permitted } = options;
  const workspace = calendar.workspace;
  const binding = calendar.googleSync!;
  const record = await calendars.event(workspace, choice.event);
  if (!record?.googleMeeting || record.calendar !== calendar.id) throw staleChoice();
  const link = (await links.googleEventLinks(workspace, binding.accountId)).find(item => item.eventId === record.id);
  if (!link) throw staleChoice();
  const previous = binding.conflicts?.find(entry => entry.googleId === link.googleId);
  if (previous?.decision) {
    if (previous.decision.revision !== choice.revision || previous.decision.keep !== choice.keep || previous.decision.recurrenceId !== choice.recurrenceId) throw staleChoice();
    if (!await finishTimeDecision(options, previous, previous.decision)) throw staleChoice();
    return 1;
  }
  const candidate = occurrenceConflict(time, calendar, record, link.googleId, choice.recurrenceId);
  if (!candidate || candidate.revision !== choice.revision) throw staleChoice();
  const { remote, dates, checkpoint } = candidate;
  await permitted();
  const instance = await transport.get(provider, remote.id);
  if (instance.status === "cancelled" || instance.id !== remote.id || instance.etag !== remote.etag || !instance.originalStartTime ||
    instance.recurringEventId !== link.googleId || originalId(time, instance.originalStartTime, record.series.time) !== choice.recurrenceId) throw staleChoice();
  const zone = calendar.timeZone ?? "UTC";
  const selected = choice.keep === "ows" ? candidate.local.time : googleTime(time, instance.start, instance.end, zone);
  const series = overrideOccurrence(record.series, { ...candidate.local, recurrenceId: choice.recurrenceId, time: selected });
  const decision: GoogleTimeDecision = { event: record.id, recurrenceId: choice.recurrenceId, revision: choice.revision, keep: choice.keep,
    instanceId: instance.id, etag: instance.etag, ...(choice.keep === "ows" ? dates : { start: instance.start!, end: instance.end! }) };
  await calendars.atomically(async store => {
    const current = await store.event(workspace, record.id, "update");
    const mirror = await store.calendar(workspace, calendar.id);
    const sync = mirror?.googleSync;
    const entry = sync?.conflicts?.find(item => item.googleId === link.googleId);
    if (!mirror || !sync?.enabled || current?.version !== record.version || JSON.stringify(entry) !== JSON.stringify(checkpoint)) throw staleChoice();
    await permitted(store);
    const updated = { ...record, series, ...seriesBounds(series), version: record.version + 1, updatedAt: epochMilliseconds(time.now()) };
    await store.putEvent(updated);
    await syncAttachedMeetings(options.meetAttendeeSync, caller, updated);
    await store.putCalendar({ ...mirror, googleSync: { ...sync, conflicts: sync.conflicts!.map(item => item === entry ? { ...item, decision } : item) } });
  });
  if (!await finishTimeDecision(options, checkpoint, decision)) throw staleChoice();
  return 1;
}

/** Provider requests run outside database locks. A retry can only finish the same decision. */
async function finishTimeDecision(options: SyncOptions, checkpoint: GoogleSeriesConflict, decision: GoogleTimeDecision) {
  const { calendar, calendars, links, transport, provider, permitted, time } = options;
  const { workspace } = calendar;
  const zone = calendar.timeZone ?? "UTC";
  const record = await calendars.event(workspace, decision.event);
  const link = (await links.googleEventLinks(workspace, calendar.googleSync!.accountId)).find(item => item.eventId === decision.event);
  let acknowledged = false;
  let agrees = false;
  let instance: GoogleChange | undefined;
  let master: GoogleMeeting | undefined;
  if (record?.calendar === calendar.id && link?.googleId === checkpoint.googleId) {
    await permitted();
    try {
      instance = await transport.get(provider, decision.instanceId);
      const sameInstance = instance.id === decision.instanceId && instance.recurringEventId === link.googleId && instance.originalStartTime &&
        originalId(time, instance.originalStartTime, record.series.time) === decision.recurrenceId;
      if (!sameInstance) throw staleChoice();
      const matches = (value: GoogleChange) => value.status !== "cancelled" && sameDate(decision.start, value.start, zone) && sameDate(decision.end, value.end, zone);
      if (!matches(instance) && decision.keep === "ows" && instance.status !== "cancelled" && instance.etag === decision.etag) {
        await permitted();
        try { instance = await transport.patch(provider, decision.instanceId, decision.etag, { start: decision.start, end: decision.end }); }
        catch (error) {
          if (statusOf(error) !== 412) throw error;
          instance = await transport.get(provider, decision.instanceId);
        }
      }
      acknowledged = matches(instance);
      master = await transport.get(provider, link.googleId);
      if (master.status !== "cancelled") {
        try { agrees = !Object.keys(await masterFields(options, record, zone, master)).length; }
        catch (error) {
          const detail = error instanceof WorkspaceError && error.toBody().detail;
          if (!detail || typeof detail !== "object" || !["address", "roster", "recurrence"].includes(String(detail.googleMeetingIssue))) throw error;
        }
      }
    } catch (error) {
      if (![404, 410].includes(Number(statusOf(error)))) throw error;
    }
  }
  await calendars.atomically(async store => {
    const current = await store.event(workspace, decision.event, "update");
    const mirror = await store.calendar(workspace, calendar.id);
    const sync = mirror?.googleSync;
    const entry = sync?.conflicts?.find(item => item.googleId === checkpoint.googleId);
    if (!mirror || !sync?.enabled || entry?.decision?.revision !== decision.revision) return;
    await permitted(store);
    const acceptMaster = agrees && current?.version === record?.version;
    if (acceptMaster && master && link) await links.putGoogleEventLink({ ...link, etag: master.etag });
    const pending = entry.pending.filter(item => item.id !== decision.instanceId && !(acceptMaster && item.id === checkpoint.googleId));
    if (!acknowledged && instance) pending.push(instance);
    const conflicts = sync.conflicts!.filter(item => item.googleId !== checkpoint.googleId);
    if (pending.length || !acceptMaster) conflicts.push({ googleId: entry.googleId, key: entry.key, pending });
    await store.putCalendar({ ...mirror, googleSync: { ...sync, conflicts: conflicts.length ? conflicts : undefined } });
  });
  return acknowledged;
}
