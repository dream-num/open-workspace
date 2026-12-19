import { scheduleProjectId } from "@open-workspace/core/projects";
import { scheduleCalendar } from "./access.ts";
import type { GuestPermissions } from "@open-workspace/calendar-contracts/event";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import { syncAttachedMeetings } from "./attachments.ts";
import { roughly, seriesBounds } from "./series-bounds.ts";
export { seriesBounds } from "./series-bounds.ts";
import { randomUUID } from "node:crypto";
import { namesAgent, personInPerson } from "@open-workspace/core/agent-delegation";
import { CALL_ATTEND_DEFAULTS } from "@open-workspace/core/call-agent";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExternalWriteOutcome } from "@open-workspace/calendar-contracts/coexistence";
import type { MentionCreated, MentionRef, MentionRemoved } from "@open-workspace/core/mention";
import { bookingLink, descriptionText, type DescriptionLine } from "@open-workspace/calendar-contracts/booking";
import type { CalendarEventAgenda } from "@open-workspace/core/call-agenda";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { DstPolicy, Instant, TimeZoneId } from "@open-workspace/core/localization";
import { exportICalendar, importICalendar, occurrenceIdOf, readItip, type CalendarEvent, type CalendarProperty } from "@open-workspace/intl/icalendar";
import { expandSeries, overrideOccurrence, parseRecurrence, splitSeries, type EventOccurrence, type EventSeries, type EventTime } from "@open-workspace/intl/recurrence";
import {
  dateOf, epochMilliseconds, icalendarDstPolicy, instant, isInstant, isLocalDateTime, isPlainDate, localDateTime, localMilliseconds, parseLocalDateTime, parsePlainDate, plainDate, type ITimeService,
} from "@open-workspace/intl/time";
import type { AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import type { AddressBookDirectoryPort, AddressBookPort } from "@open-workspace/server-core/address-book";
import type { AgentAccounts } from "@open-workspace/server-core/agents";
import type { BusySource, BusyTime } from "@open-workspace/server-core/busy";
import type { MeetAttendeeSync } from "@open-workspace/server-core/calls";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { BitemporalKnowledgePort } from "@open-workspace/server-core/knowledge";
import type { ModelService } from "@open-workspace/server-core/models";
import { aiScheduleCapability } from "./ai-schedule.ts";
import { personalOpenings, personalScheduling } from "./personal-scheduling.ts";
import type { eventReminders } from "./reminders.ts";
import { eventResourceViews, resolveResourceBookings, type EventResourceView } from "./resources.ts";
import { schedulingCapability, type AvailabilityForScheduling } from "./scheduling.ts";
import { applyAutoDeclinesForAttendees, dateList, declineExistingOnOoo, resolvePersonWorkLocations } from "./work-locations.ts";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { atLeast, CALENDAR, DEFAULT_COLOR, EVENT, guestActions, FREE_BUSY, hidesDetails, levelOfRole, primaryId, primaryOwner, roleOfLevel, type CalendarAccess } from "./access.ts";
import { calendarEvents, eventOperations, type AccessLevel, type CalendarView, type EventView, type OccurrenceView } from "./definitions.ts";
import type { InvitationKind, Invitations, Telling } from "./invitations.ts";
import { inviteesOf, type CalendarKind, type CalendarRecord, type CalendarRepository, type EventKind, type EventRecord, type EventResponse, type OrganizationAccess } from "./repository.ts";

/*
 * Calendars and events on the workspace's own store (L1): what the page and programs both call, under the same
 * checks. An event is kept as its series and expanded for the range and the zone it is looked at in; a time the
 * clocks skip or repeat is never decided silently (GLB-030), a date never goes through midnight somewhere (GLB-029),
 * and a series keeps its local intent and its ids across zones and changes (GLB-031).
 */

const DAY = 86_400_000;
/** Where an occurrence may fall around the wall clock it is written in: the widest difference between two zones, and more. */
const SLACK = 2 * DAY;
/** The longest range one call reads: a year and a little, as Google Calendar's schedule view shows. */
const LONGEST_RANGE = 400 * DAY;
const EARLIEST = -8_640_000_000_000_000, LATEST = 8_640_000_000_000_000;
/** What a flow gets when it leaves the policy out (GLB-030): skip a skipped time, the earlier of two. */
const AUTOMATION_DST: DstPolicy = { skipped: "skip", repeated: "earlier" };

type Visibility = EventRecord["visibility"];
interface TimeInput { kind: EventTime["kind"]; start: string; end: string; timeZone?: TimeZoneId; dst?: DstPolicy }
interface EventInput {
  calendar?: string; title?: string; time?: TimeInput; recurrence?: string | null; description?: string; location?: string;
  attendees?: string[]; resources?: string[]; eventKind?: EventKind; autoDecline?: boolean; declineMessage?: string;
  guestPermissions?: GuestPermissions;
  color?: string | null; descriptionLines?: DescriptionLine[];
  attachments?: { type: string; id: string }[]; agenda?: CalendarEventAgenda; busy?: boolean; visibility?: Visibility; reminderMinutes?: number | null;
  writeToExternal?: boolean; externalAccountId?: string;
}

function invalid(message: string, guidance?: ConstructorParameters<typeof WorkspaceError>[2]): never {
  throw new WorkspaceError("invalid_input", message, guidance);
}
const notFound = () => new WorkspaceError("not_found", "There is no such event, or you cannot see it. calendar.event.list lists the ones you can.", { hintCapabilities: ["calendar.event.list"] });



const escapeText = (value: string) => value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const unescapeText = (value: string) => value.replace(/\\([\\;,nN])/g, (_all, character: string) => character === "n" || character === "N" ? "\n" : character);

export function eventCapabilities(options: {
  documents?: () => Documents | undefined;
  knowledge?: () => BitemporalKnowledgePort | undefined;
  repository: CalendarRepository; access: CalendarAccess; events: Events; time: ITimeService; memberships?: Memberships;
  /** Other modules' busy time, such as to-dos' planned blocks, asked for a person once their free and busy may be read. */
  busySources?: BusySource[];
  personalTime?: BusyTime;
  enabled?(workspace: string): Promise<boolean>;
  models?: () => ModelService | undefined;
  registry?: () => CapabilityRegistry | undefined;
  /** Telling invitees, each in their own language and zone (G7), where the notifications module is installed. */
  invitations?: Invitations;
  reminders?: ReturnType<typeof eventReminders>;
  /** Organization setting `calendar.defaultConferencing`: automatically add video conferencing to new events with guests. */
  defaultReminderMinutes?: (workspace: string) => Promise<number>;
  defaultConferencing?: (workspace: string) => Promise<boolean>;
  /** Organization setting `calendar.workingLocationEnabled`: whether working locations are shown in free/busy. */
  workingLocationEnabled?: (workspace: string) => Promise<boolean>;
  /** Optional ports for MA10 "Send my agent" RSVP validation and Meet synchronization (AGH-190). */
  agentAccounts?: () => AgentAccounts | undefined;
  delegations?: () => AgentDelegations | undefined;
  meetAttendeeSync?: () => MeetAttendeeSync | undefined;
  addressBook?: () => AddressBookPort | undefined;
  addressBookDirectory?: () => AddressBookDirectoryPort | undefined;
  /** Optional write-back to a connected outside calendar when `writeToExternal: true` (BP81; CL.1). */
  queueGoogleCancellation?: (context: ExecutionContext, record: EventRecord, store: CalendarRepository) => Promise<void>;
  writeExternalEvent?: (context: ExecutionContext, record: EventRecord, externalAccountId?: string) => Promise<ExternalWriteOutcome>;
}): Capability[] {
  const { repository, access, events, time, memberships, busySources = [], invitations } = options;
  // Calendar owns the write. Knowledge owns its optional history and checks source access
  // on every read. Its repository starts a separate transaction, so run only after commit.
  async function recordSchedule(context: ExecutionContext, record: EventRecord) {
    const knowledge = options.knowledge?.();
    if (!knowledge?.recordFact || record.googleMeeting) return;
    const source = { workspace: context.workspace, type: EVENT, id: record.id };
    const { time, recurrence, exdates, rdates, overrides } = record.series;
    await knowledge.recordFact(context, {
      factKey: `source-history:${EVENT}:${record.id}`,
      subject: { type: "Event", resource: source },
      predicate: "schedule", sourceModule: "calendar", source,
      // The time Calendar learned about the plan is distinct from the scheduled time.
      sourceTime: record.updatedAt, validFrom: record.updatedAt, value: String(record.version),
      valueJson: { time, recurrence, exdates, rdates, overrides },
    }).catch(() => {
      // Never ask a person to retry an already committed event. Readers detect gaps by revision.
    });
  }
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  /** A capability with whom its invitations go to resolved for its confirmation (AGP-031). */
  const inviting = (made: Capability, confirmation: NonNullable<Capability["confirmation"]>): Capability => ({ ...made, confirmation });
  /** Everyone an event's invitations reach now: its guests, and those invited to one of its occurrences alone. */
  const guestsOf = (record: { attendees: string[]; occurrences?: { attendees: string[] }[] }) =>
    [...new Set([...record.attendees, ...(record.occurrences ?? []).flatMap((entry) => entry.attendees)])].sort();
  const now = () => epochMilliseconds(time.now());
  async function prepareFiles(context: ExecutionContext, event: EventRecord, before?: EventRecord) {
    const previous = new Set(before?.attachments.filter((ref) => ref.type === "drive.file").map((ref) => ref.id));
    const ids = event.attachments.filter((ref) => ref.type === "drive.file" && !previous.has(ref.id)).map((ref) => ref.id);
    if (!ids.length) return;
    return options.documents?.()?.prepareSent?.(callerOf(context), ids, {
      app: "calendar", resource: "calendar.event", place: event.id, name: event.title,
    });
  }

  async function saveReminder(store: CalendarRepository, context: ExecutionContext, event: string, minutes: number | null | undefined) {
    if (minutes === undefined) return;
    if (!options.reminders) throw new WorkspaceError("not_enabled", "Calendar reminders need Notifications and a task worker.");
    await options.reminders.save(store, context, event, minutes);
  }

  async function chooseReminder(context: ExecutionContext, record: EventRecord, minutes: number | null) {
    await repository.atomically(async store => {
      const fresh = await store.event(context.workspace, record.id, "update");
      if (!fresh || fresh.version !== record.version) throw new WorkspaceError("conflict", "The event changed. Read it again before choosing a reminder.");
      await saveReminder(store, context, record.id, minutes);
    });
  }

  /* ---- Who people are. ---- */
  async function names(workspace: string, ids: string[]): Promise<Map<string, string>> {
    const wanted = [...new Set(ids)];
    if (!memberships || !wanted.length) return new Map(wanted.map((id) => [id, id]));
    return new Map((await memberships.people(workspace, wanted)).map((person) => [person.id, person.name]));
  }
  const zoneOf = (given: TimeZoneId | undefined, context: ExecutionContext): TimeZoneId => {
    const zone = given ?? context.localization?.timeZone;
    if (!zone) invalid("Name the time zone: the caller has none of their own here.");
    if (!time.isZone(zone)) invalid(`"${zone}" is not a time zone this server knows. calendar.timezone.list names them.`, { hintCapabilities: ["calendar.timezone.list"] });
    return zone;
  };
  function range(input: { from: Instant; to: Instant }, maximum = LONGEST_RANGE) {
    const from = epochMilliseconds(input.from), to = epochMilliseconds(input.to);
    if (to <= from) invalid("A range ends after it starts: to is later than from.");
    if (to - from > maximum) invalid(`Ask for at most ${maximum / DAY} days at a time.`);
    return { from, to };
  }

  /* ---- Calendars. ---- */
  async function calendarView(
    context: ExecutionContext, record: CalendarRecord, level: AccessLevel, known?: Map<string, string>,
    defaults?: { reminders?: boolean; defaultReminderMinutes?: number; conferencing?: boolean; subscribed?: boolean },
  ): Promise<CalendarView> {
    const name = (known ?? await names(context.workspace, [record.owner])).get(record.owner);
    const remindersAvailable = defaults?.reminders ?? (context.actor.kind === "person" && Boolean(await options.reminders?.available(context.workspace)));
    const defaultConferencing = defaults?.conferencing ?? Boolean(await options.defaultConferencing?.(context.workspace));
    return {
      id: record.id, name: record.name, ...(record.description ? { description: record.description } : {}), color: record.color, ...(record.timeZone ? { timeZone: record.timeZone } : {}),
      primary: record.primary, ...(record.kind ? { kind: record.kind } : {}), ...(defaults?.subscribed ? { subscribed: true } : {}),
      owner: { id: record.owner, ...(name ? { name } : {}) }, access: level, organization: record.organization, version: record.version,
      ...(remindersAvailable ? { remindersAvailable: true as const, defaultReminderMinutes: defaults?.defaultReminderMinutes } : {}),
      ...(defaultConferencing ? { defaultConferencing: true as const } : {}),
    };
  }
  /** A person's own calendar is kept once something is put in it or changed about it. */
  async function kept(store: CalendarRepository, record: CalendarRecord): Promise<CalendarRecord> {
    if (record.version > 0) return record;
    const at = now();
    const stored = { ...record, version: 1, createdAt: at, updatedAt: at };
    await store.putCalendar(stored);
    return stored;
  }
  /** The calendars the caller reads at all: their own, then those shared with or subscribed by them, each with its live level. */
  async function reachable(context: ExecutionContext): Promise<{ calendar: CalendarRecord; level: AccessLevel; subscribed?: boolean }[]> {
    const [own, subscriptions, sharedIds] = await Promise.all([
      repository.calendars(context.workspace, context.actor.id),
      repository.subscriptions(context.workspace, context.actor.id),
      access.sharedWith(context),
    ]);
    const found: { calendar: CalendarRecord; level: AccessLevel; subscribed?: boolean }[] = [];
    if (context.actor.kind === "person" && !own.some((entry) => entry.primary)) {
      const primary = await access.calendar(context.workspace, primaryId(context.actor.id));
      if (primary) found.push({ calendar: primary, level: "manage" });
    }
    for (const calendar of own) if (!scheduleProjectId(calendar.id)) found.push({ calendar, level: "manage" });
    for (const scope of await access.projects?.()?.list(context) ?? []) {
      found.push({ calendar: scheduleCalendar(context.workspace, scope), level: scope.access });
    }
    const seen = new Set(found.map((entry) => entry.calendar.id));
    const subscribedIds = new Set(subscriptions.map((s) => s.calendar));
    const shared: { calendar: CalendarRecord; level: AccessLevel; subscribed?: boolean }[] = [];
    for (const id of [...new Set([...sharedIds, ...subscribedIds])]) {
      if (seen.has(id)) continue;
      const calendar = await access.calendar(context.workspace, id);
      const level = calendar && await access.level(context, calendar);
      if (calendar && level) shared.push({ calendar, level, ...(subscribedIds.has(id) ? { subscribed: true } : {}) });
    }
    return [...found, ...shared.sort((left, right) => left.calendar.name.localeCompare(right.calendar.name))];
  }

  /* ---- When an event is. ---- */
  /** The time as it is kept: values in their canonical form, a zone named, and a policy chosen or defaulted with the default said. */
  function eventTime(input: TimeInput, context: ExecutionContext): { time: EventTime; defaults: string[] } {
    const local = (value: string, field: string) => {
      if (!isLocalDateTime(value)) invalid(`${field} of a ${input.kind} event is a local date and time, such as 2026-11-20T09:00, with no zone or offset.`);
      return localDateTime(parseLocalDateTime(value));
    };
    if (input.kind !== "zoned" && (input.timeZone !== undefined || input.dst !== undefined)) invalid("timeZone and dst belong to a zoned event.");
    if (input.kind === "allDay") {
      if (!isPlainDate(input.start) || !isPlainDate(input.end)) invalid("An all-day event's start and end are dates, such as 2026-11-20; the end is the day after its last (exclusive).");
      const start = plainDate(parsePlainDate(input.start)), end = plainDate(parsePlainDate(input.end));
      if (end <= start) invalid("An all-day event ends after it starts: its end is the day after its last day.");
      return { time: { kind: "allDay", start, end }, defaults: [] };
    }
    if (input.kind === "instant") {
      if (!isInstant(input.start) || !isInstant(input.end)) invalid("An instant event's start and end are instants in UTC, such as 2026-11-20T00:00:00.000Z.");
      const start = instant(epochMilliseconds(input.start)), end = instant(epochMilliseconds(input.end));
      if (end < start) invalid("An event ends when or after it starts.");
      return { time: { kind: "instant", start, end }, defaults: [] };
    }
    const start = local(input.start, "start"), end = local(input.end, "end");
    if (end < start) invalid("An event ends when or after it starts.");
    if (input.kind === "floating") return { time: { kind: "floating", start, end }, defaults: [] };
    const timeZone = zoneOf(input.timeZone, context);
    const defaults = [...(input.timeZone ? [] : ["timeZone"])];
    let dst = input.dst;
    if (!dst) {
      defaults.push("dst");
      if (context.channel === "automation") dst = AUTOMATION_DST;
      else {
        // A person is asked: a start the clocks skip or repeat is refused with the reason and the choices.
        time.toInstant(start, timeZone, { skipped: "reject", repeated: "reject" });
        dst = icalendarDstPolicy;
      }
    }
    // Whatever was chosen, the first start has to happen.
    if (!time.toInstant(start, timeZone, dst).instant) {
      invalid(`${start} does not exist in ${timeZone}: the clocks skip it, and skipping it leaves no event. Choose another time or shiftForward.`, { detail: { kind: "skipped", local: start, timeZone, choices: ["shiftForward"] } });
    }
    return { time: { kind: "zoned", start, end, timeZone, dst }, defaults };
  }
  function checkedRule(rule: string, kind: EventTime["kind"]): string {
    const text = rule.trim().replace(/^RRULE:/i, "");
    parseRecurrence(text, kind);
    return text;
  }
  async function checkedAttendees(context: ExecutionContext, ids: string[], google = false): Promise<string[]> {
    const unique = [...new Set(ids)];
    const outside = unique.filter(id => id.startsWith("google-guest:"));
    if (outside.some(id => !google || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(id.slice(13)))) invalid("External guests need a valid email address on a connected Google calendar.");
    if (!memberships) return unique;
    const found = await names(context.workspace, unique);
    const expanded: string[] = [];
    const missing: string[] = [];
    for (const id of unique) {
      if (google && outside.includes(id)) { expanded.push(id); continue; }
      if (found.has(id)) { expanded.push(id); continue; }
      const rawGroupId = id.startsWith("group:") ? id.slice("group:".length) : id;
      if (
        context.role !== "guest"
        && memberships.groupExists
        && memberships.groupMemberUsers
        && await memberships.groupExists(context.workspace, rawGroupId)
      ) {
        if ((await memberships.groupInfo?.(context.workspace, rawGroupId))?.policyOnly) {
          throw new WorkspaceError("not_found", "There is no such group in this organization.");
        }
        if (memberships.canSeeGroupMembers && !await memberships.canSeeGroupMembers(context, rawGroupId)) {
          throw new WorkspaceError("forbidden", "This organization shows a group's members only to the people in it and to organization administrators.");
        }
        for (const memberId of await memberships.groupMemberUsers(context.workspace, rawGroupId)) expanded.push(memberId);
        continue;
      }
      missing.push(id);
    }
    if (missing.length) invalid(`${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not in this organization: only its members or groups are invited here.`);
    return [...new Set(expanded)];
  }

  /* ---- Events as they are shown. ---- */
  async function eventView(context: ExecutionContext, record: EventRecord, reach: { level?: AccessLevel; invited: boolean }): Promise<EventView> {
    const hidden = hidesDetails(record, reach, context.actor.id);
    const writer = atLeast(reach.level, "write");
    const ownOnly = !writer && record.guestPermissions?.seeList === false;
    const visible = (ids: string[]) => ownOnly ? ids.filter(id => id === context.actor.id) : ids;
    const directoryIds = [...visible(inviteesOf(record))];
    if (!record.scheduleChanges && atLeast(reach.level, "read")) directoryIds.push(record.createdBy);
    const people = hidden ? [] : await memberships?.people(context.workspace, directoryIds) ?? [];
    const known = new Map(people.map(person => [person.id, person]));
    const guest = (id: string) => {
      if (id.startsWith("google-guest:") && record.googleMeeting) {
        const email = id.slice(13);
        return { id, name: record.googleMeeting.guests.find(g => g.email.toLowerCase() === email)?.name || email };
      }
      const person = known.get(id);
      return { id, ...(person?.name ? { name: person.name } : {}), ...(person?.picture ? { picture: person.picture } : {}) };
    };
    const { series } = record;
    const linkedMeeting = !hidden ? record.attachments.find((item) => item.type === "meet.meeting") : undefined;
    const meetingAllowance = linkedMeeting && options.meetAttendeeSync?.()
      ? await options.meetAttendeeSync()!.meetingAllowance(context.workspace, linkedMeeting.id).catch(() => undefined)
      : undefined;
    const resources = !hidden ? await eventResourceViews(repository, context.workspace, record.resources) : undefined;
    const view: EventView = {
      id: record.id, calendar: record.calendar, uid: series.uid, time: series.time, title: hidden ? "" : record.title,
      attendees: hidden ? [] : visible(record.attendees).map(guest), attachments: hidden ? [] : record.attachments,
      ...(!hidden && atLeast(reach.level, "read") && { scheduleChanges: record.scheduleChanges?.filter(change => !ownOnly || change.by === record.createdBy || change.by === context.actor.id) ?? [{
        by: record.createdBy, name: known.get(record.createdBy)?.name, at: instant(record.createdAt), fields: ["created"],
      }] }),
      busy: record.busy, visibility: record.visibility, version: record.version, createdBy: record.createdBy, createdAt: instant(record.createdAt), updatedAt: instant(record.updatedAt),
      canEdit: atLeast(reach.level, "write") && record.googleMeeting?.organizer !== false,
      ...(!hidden && record.googleMeeting?.joinUrl ? { conferenceUrl: record.googleMeeting.joinUrl } : {}),
      ...(!hidden && record.eventKind ? { eventKind: record.eventKind } : {}),
      ...(!hidden && record.autoDecline !== undefined ? { autoDecline: record.autoDecline } : {}),
      ...(!hidden && writer && record.declineMessage ? { declineMessage: record.declineMessage } : {}),
      ...(resources ? { resources } : {}),
      ...(!hidden && record.mailSource ? { mailSource: record.mailSource } : {}),
      ...(!hidden && context.actor.kind === "person" && await options.reminders?.available(context.workspace) ? { reminderMinutes: (await repository.reminder(context.workspace, record.id, context.actor.id))?.minutes ?? null } : {}),
      ...(series.recurrence ? { recurrence: series.recurrence } : {}), ...(series.exdates?.length ? { exdates: series.exdates } : {}),
      ...(series.rdates?.length ? { rdates: series.rdates } : {}), ...(series.overrides?.length ? { overrides: series.overrides } : {}),
      ...(!hidden && record.description ? { description: record.description } : {}), ...(!hidden && record.location ? { location: record.location } : {}),
      ...(!hidden && { guestPermissions: writer ? record.guestPermissions : guestActions(context, record) }),
      ...(!hidden && record.color && { color: record.color }),
      ...(!hidden && record.descriptionLines && { descriptionLines: record.descriptionLines.map(line => ({
        ...line, runs: line.runs.map(run => {
          if (!run.person) return run;
          const { person, ...plain } = run;
          if (!record.attendees.includes(person) || (ownOnly && person !== context.actor.id)) return plain;
          const name = known.get(person)?.name;
          return name ? { ...run, text: "@" + name } : run;
        }),
      })) }),
      ...(!hidden && record.agenda ? { agenda: record.agenda } : {}),
      ...(record.defaults?.length ? { defaults: record.defaults } : {}), ...((reach.invited || (record.googleMeeting?.organizer === false && record.attendees.includes(context.actor.id))) ? { invited: true as const } : {}), ...(hidden ? { hidden: true as const } : {}),
      ...(!hidden && record.occurrences?.length ? {
        occurrences: record.occurrences.map(entry => ({
          recurrenceId: entry.recurrenceId, attendees: visible(entry.attendees).map(guest),
          ...(entry.excluded && { excluded: visible(entry.excluded) }), ...(entry.unanswered && { unanswered: visible(entry.unanswered) }),
        })),
      } : {}),
      ...(!hidden && record.responses?.length ? {
        responses: record.responses.filter(entry => !ownOnly || entry.person === context.actor.id).map((entry) => {
          const personName = known.get(entry.person)?.name ?? entry.person;
          return {
            person: entry.person,
            ...(entry.recurrenceId ? { recurrenceId: entry.recurrenceId } : {}),
            response: entry.response,
            ...(entry.response === "declined" && entry.declineMessage && (record.createdBy === context.actor.id || entry.person === context.actor.id)
              && { declineMessage: entry.declineMessage }),
            ...(entry.response === "agent" && entry.agentName ? { agentName: entry.agentName } : {}),
            ...(entry.response === "agent" ? { label: `${entry.agentName ?? "Agent"} · attending for ${personName}` } : {}),
            ...(entry.response === "agent" && entry.person === context.actor.id && entry.update !== undefined ? { update: entry.update } : {}),
          };
        }),
      } : {}),
      ...(meetingAllowance !== undefined ? { allowAttendingAgents: meetingAllowance.allowed } : {}),
    };
    return view;
  }
  /** The occurrences of an event in a range for a viewer's zone. A rule that cannot be expanded shows its first occurrence. */
  function occurrencesOf(record: EventRecord, from: number, to: number, viewerZone: TimeZoneId): EventOccurrence[] {
    const window = { from: instant(from), to: instant(to), viewerZone, limit: 1000 };
    try { return expandSeries(time, record.series, window); } catch (problem) {
      if (!(problem instanceof WorkspaceError)) throw problem;
      const { recurrence: _rule, ...single } = record.series;
      return expandSeries(time, single, window);
    }
  }
  function occurrenceView(context: ExecutionContext, record: EventRecord, occurrence: EventOccurrence, color: string, reach: { level?: AccessLevel; invited: boolean }, resolvedResources?: EventResourceView[]): OccurrenceView {
    const hidden = hidesDetails(record, reach, context.actor.id);
    const instance = record.googleMeeting?.instances?.[occurrence.recurrenceId];
    const location = instance?.location ?? record.location;
    const conferenceUrl = instance?.joinUrl ?? record.googleMeeting?.joinUrl;
    return {
      id: `${record.id}/${occurrence.recurrenceId}`, event: record.id, calendar: record.calendar, recurrenceId: occurrence.recurrenceId, time: occurrence.time,
      start: occurrence.start, end: occurrence.end, title: hidden ? "" : record.title, busy: record.busy, visibility: record.visibility,
      recurring: Boolean(record.series.recurrence || record.series.rdates?.length), color: hidden ? color : record.color ?? color, canEdit: atLeast(reach.level, "write") && record.googleMeeting?.organizer !== false,
      ...(!hidden && (conferenceUrl || record.attachments.some(link => link.type === "meet.meeting")) && { meeting: true }),
      ...(!hidden && location ? { location } : {}),
      ...(!hidden && conferenceUrl ? { conferenceUrl } : {}),
      ...(!hidden && record.eventKind ? { eventKind: record.eventKind } : {}),
      ...(!hidden && resolvedResources?.length ? { resources: resolvedResources } : {}),
      ...(occurrence.changed ? { changed: true as const } : {}),
      ...(occurrence.applied ? { applied: occurrence.applied } : {}), ...((reach.invited || (record.googleMeeting?.organizer === false && invitedTo(record, occurrence.recurrenceId).includes(context.actor.id))) ? { invited: true as const } : {}), ...(hidden ? { hidden: true as const } : {}),
      ...responseFor(record, context.actor.id, occurrence.recurrenceId),
    };
  }
  /** What a person answered for one occurrence: its own answer, else the one for the whole event (RFC 5546's instance over master). */
  function responseFor(record: EventRecord, person: string, recurrenceId: string): { response?: EventResponse } {
    const exception = record.occurrences?.find(entry => entry.recurrenceId === recurrenceId);
    if (exception?.excluded?.includes(person)) return {};
    const own = record.responses?.find((entry) => entry.person === person && entry.recurrenceId === recurrenceId)
      ?? (exception?.unanswered?.includes(person) ? undefined : record.responses?.find((entry) => entry.person === person && entry.recurrenceId === undefined));
    return own ? { response: own.response } : {};
  }

  /** The event and what the caller may do with it; refuses as not found when they may not see it. */
  async function reachEvent(context: ExecutionContext, id: string) {
    const record = await repository.event(context.workspace, id);
    if (!record) throw notFound();
    const reach = await access.event(context, record);
    if (!reach.level) throw notFound();
    return { record, reach };
  }
  async function writable(context: ExecutionContext, id: string, changes?: EventInput & { scope?: string }) {
    const found = await reachEvent(context, id);
    if (found.record.googleMeeting?.organizer === false) throw new WorkspaceError("forbidden", "Only the Google organizer can edit or cancel this event.");
    if (atLeast(found.reach.level, "write")) return found;
    const guest = guestActions(context, found.record);
    if (!guest || !changes || !access.authorization || (changes.scope && changes.scope !== "all")) {
      throw new WorkspaceError("forbidden", "Changing this event needs its calendar to be shared with you to make changes. Ask its owner.");
    }
    await access.authorization.check(context, { workspace: context.workspace, type: EVENT, id }, "edit");
    const allowed = new Set(["event", "expectedVersion", "scope", "reminderMinutes"]);
    if (guest.modify) for (const key of ["title", "description", "descriptionLines", "location"]) allowed.add(key);
    if (guest.invite) allowed.add("attendees");
    if (Object.keys(changes).some(key => !allowed.has(key))) throw new WorkspaceError("forbidden", "This invitation does not allow that change.");
    return found;
  }
  /** That `recurrenceId` names an occurrence the series' rule gives. */
  function occurrenceOf(series: EventSeries, recurrenceId: string | undefined): string {
    if (!recurrenceId) invalid("Name the occurrence with recurrenceId: the start its rule gave it, as calendar.event.list shows it.");
    const kind = series.time.kind;
    const id = kind === "allDay" ? (isPlainDate(recurrenceId) ? recurrenceId : undefined) : kind === "instant" ? (isInstant(recurrenceId) ? instant(epochMilliseconds(recurrenceId)) : undefined)
      : isLocalDateTime(recurrenceId) ? localDateTime(parseLocalDateTime(recurrenceId)) : undefined;
    if (!id) invalid("recurrenceId names an occurrence by the start its rule gave it, in the event's own kind of time.");
    const around = roughly(id);
    const { overrides: _changed, ...plain } = series;
    const found = expandSeries(time, plain, { from: instant(around - SLACK), to: instant(around + SLACK), viewerZone: "UTC" }).some((occurrence) => occurrence.recurrenceId === id);
    if (!found) invalid(`${recurrenceId} is not an occurrence of this event.`);
    return id;
  }
  const exceptionsOf = (series: EventSeries) => [...series.exdates ?? [], ...(series.overrides ?? []).map((override) => override.recurrenceId)];
  /** Who is invited to one occurrence only. */
  const extrasOf = (record: EventRecord, recurrenceId: string) => record.occurrences?.find((entry) => entry.recurrenceId === recurrenceId)?.attendees ?? [];
  /** Everyone invited to one occurrence: to all of the event, or to that one. */
  const invitedTo = (record: EventRecord, recurrenceId: string) => {
    const exception = record.occurrences?.find(entry => entry.recurrenceId === recurrenceId);
    if (!exception) return record.attendees;
    return [...new Set([...record.attendees.filter(id => !exception.excluded?.includes(id)), ...exception.attendees])];
  };
  /** An occurrence's time as it is now: changed apart from its series, or as its rule gives it. */
  function occurrenceTime(series: EventSeries, recurrenceId: string): EventTime {
    const around = roughly(recurrenceId);
    return expandSeries(time, series, { from: instant(around - SLACK), to: instant(around + SLACK), viewerZone: "UTC" }).find((occurrence) => occurrence.recurrenceId === recurrenceId)?.time ?? series.time;
  }
  async function checkEventVersion(store: CalendarRepository, record: EventRecord) {
    if ((await store.event(record.workspace, record.id, "update"))?.version !== record.version) {
      throw new WorkspaceError("conflict", "The event changed while saving. Read it again and retry.");
    }
  }
  const syncMeeting = (context: ExecutionContext, record: EventRecord, cancelled = false) =>
    syncAttachedMeetings(options.meetAttendeeSync?.(), context, record, cancelled);
  const reviewTime = ({ kind, start, end, ...rest }: EventTime) => ({ kind, start, end, ...("timeZone" in rest ? { timeZone: rest.timeZone } : {}) });
  async function reviewCalendar(context: ExecutionContext, id: string) {
    const { calendar } = await access.require(context, id, "write");
    return { id: calendar.id, name: calendar.name };
  }
  async function reviewSchedule(input: Record<string, unknown>, record: EventRecord, context: ExecutionContext) {
    const current = input.scope && input.scope !== "all" && typeof input.recurrenceId === "string"
      ? occurrenceTime(record.series, input.recurrenceId) : record.series.time;
    return { ...await reviewCalendar(context, typeof input.calendar === "string" ? input.calendar : record.calendar),
      title: typeof input.title === "string" ? input.title : record.title, previous: reviewTime(current) };
  }
  /**
   * What of single occurrences a record keeps once its series' times change: guests and answers of one occurrence are
   * named by its old start, so they are dropped and said so, never moved silently. `keep` says which stay.
   */
  function narrowed(record: EventRecord, keep: (recurrenceId: string) => boolean): { record: EventRecord; dropped: string[] } {
    const { occurrences: _occurrences, responses: _responses, ...rest } = record;
    const occurrences = (record.occurrences ?? []).filter((entry) => keep(entry.recurrenceId));
    const responses = (record.responses ?? []).filter((entry) => entry.recurrenceId === undefined || keep(entry.recurrenceId));
    const dropped = (record.occurrences ?? []).filter((entry) => !keep(entry.recurrenceId)).map((entry) => entry.recurrenceId);
    return { record: { ...rest, ...(occurrences.length ? { occurrences } : {}), ...(responses.length ? { responses } : {}) }, dropped };
  }
  const publish = (context: ExecutionContext, type: string, record: { calendar: string }, data: object) => events.publish(context, type, { calendar: record.calendar, ...data }, { subject: record.calendar });
  /**
   * What invitees are told of a change, worked out before it is kept and told with it (G7, GAT-12): people newly
   * invited, the time changed, the event cancelled. Nothing is told where no notifications module is installed.
   */
  const tell = async (context: ExecutionContext, kind: InvitationKind, record: EventRecord, recipients: string[], at = record.series.time, recurrenceId?: string): Promise<Telling> =>
    !invitations || !recipients.length ? async () => {} : invitations.prepare(context, kind, {
      id: record.id, title: record.title, time: at, repeats: Boolean(record.series.recurrence || record.series.rdates?.length), version: record.version,
      // For the iTIP object sent by mail: the series, its organizer and who is invited to what is told (G7).
      ...(record.guestPermissions?.seeList === false && { privateRoster: true }),
      series: record.series, organizer: record.createdBy, attendees: recurrenceId ? invitedTo(record, recurrenceId) : record.attendees,
      ...(recurrenceId ? { recurrenceId } : {}), ...(record.description ? { description: record.description } : {}), ...(record.location ? { location: record.location } : {}),
    }, recipients.filter(id => !id.startsWith("google-guest:")));
  const both = (left: string[], right: string[]) => left.filter((person) => right.includes(person));
  const without = (left: string[], right: string[]) => left.filter((person) => !right.includes(person));

  /* ---- iCalendar. ---- */
  const DETAILS = new Set(["DESCRIPTION", "LOCATION", "TRANSP", "CLASS"]);
  const sourceValue = (record: EventRecord, name: string) => record.source?.kept?.find((property) => property.name === name)?.value;
  const visibilityOf = (value: string | undefined): Visibility => value === undefined ? "default" : /^(PRIVATE|CONFIDENTIAL)$/i.test(value) ? "private" : /^PUBLIC$/i.test(value) ? "public" : "default";
  function exported(record: EventRecord): CalendarEvent {
    // What the source said is written back as it came, unless it was changed here.
    const said = (name: string, value: string | undefined, same: (source: string) => boolean): CalendarProperty[] => {
      const source = record.source?.kept?.find((property) => property.name === name);
      if (source && same(source.value)) return [source];
      return value === undefined ? [] : [{ name, params: {}, value }];
    };
    const kept = [
      ...(record.source?.kept ?? []).filter((property) => !DETAILS.has(property.name)),
      ...said("DESCRIPTION", record.description === undefined ? undefined : escapeText(record.description), (value) => unescapeText(value) === record.description),
      ...said("LOCATION", record.location === undefined ? undefined : escapeText(record.location), (value) => unescapeText(value) === record.location),
      ...said("TRANSP", record.busy ? undefined : "TRANSPARENT", (value) => (value.toUpperCase() !== "TRANSPARENT") === record.busy),
      ...said("CLASS", record.visibility === "default" ? undefined : record.visibility.toUpperCase(), (value) => visibilityOf(value) === record.visibility),
    ];
    return {
      series: record.series, summary: record.title, ...(record.source?.timeZone ? { sourceTimeZone: record.source.timeZone } : {}),
      ...(kept.length ? { kept } : {}), ...(record.source?.keptComponents?.length ? { keptComponents: record.source.keptComponents } : {}),
    };
  }

  /* ---- Sharing. ---- */
  async function accessList(context: ExecutionContext, record: CalendarRecord) {
    const authorization = access.authorization;
    if (!authorization) throw new WorkspaceError("unavailable", "Sharing calendars needs the authorization module, which this server does not run.");
    const ref = (type: string) => ({ workspace: context.workspace, type, id: record.id });
    const [onCalendar, onFreeBusy] = await Promise.all([authorization.access(context, ref(CALENDAR)), authorization.access(context, ref(FREE_BUSY))]);
    const entries: { subject: { kind: "user" | "group" | "organization.audience"; id: string }; level: AccessLevel; name?: string }[] = [];
    const isCalendarSubject = (kind: string): kind is "user" | "group" | "organization.audience" =>
      kind === "user" || kind === "group" || kind === "organization.audience";
    const key = (subject: { kind: string; id?: string }) => `${subject.kind}:${subject.id ?? ""}`;
    for (const grant of onCalendar.grants) {
      const level = levelOfRole(grant.role);
      if (level && !grant.inherited && isCalendarSubject(grant.subject.kind) && "id" in grant.subject) entries.push({ subject: { kind: grant.subject.kind, id: grant.subject.id }, level });
    }
    const listed = new Set(entries.map((entry) => key(entry.subject)));
    for (const grant of onFreeBusy.grants) {
      if (grant.inherited || !isCalendarSubject(grant.subject.kind) || !("id" in grant.subject) || listed.has(key(grant.subject))) continue;
      entries.push({ subject: { kind: grant.subject.kind, id: grant.subject.id }, level: "freeBusy" });
    }
    const [known, groupNames, audienceNames] = await Promise.all([
      names(context.workspace, [record.owner, ...entries.filter((entry) => entry.subject.kind === "user").map((entry) => entry.subject.id)]),
      memberships?.groupNames ? memberships.groupNames(context.workspace, entries.filter((entry) => entry.subject.kind === "group").map((entry) => entry.subject.id)) : Promise.resolve(new Map<string, string>()),
      memberships?.audienceNames ? memberships.audienceNames(context.workspace, entries.filter((entry) => entry.subject.kind === "organization.audience").map((entry) => entry.subject.id)) : Promise.resolve(new Map<string, string>()),
    ]);
    const labelOf = (subject: { kind: "user" | "group" | "organization.audience"; id: string }) =>
      subject.kind === "user" ? known.get(subject.id) : subject.kind === "group" ? groupNames.get(subject.id) : audienceNames.get(subject.id);
    return {
      calendar: record.id, owner: { id: record.owner, ...(known.get(record.owner) ? { name: known.get(record.owner) } : {}) }, organization: record.organization,
      entries: entries.map((entry) => {
        const label = labelOf(entry.subject);
        return { ...entry, ...(label ? { name: label } : {}) };
      }),
    };
  }

  const ops = eventOperations;
  async function readAvailability(context: ExecutionContext, id: string, from: number, to: number, viewerZone: TimeZoneId, complete: boolean, excludeEventId?: string) {
    const calendar = await access.calendar(context.workspace, id);
    if (!calendar || !await access.level(context, calendar)) return;
    return availabilityData(repository, context, id, from, to, viewerZone, complete, undefined, excludeEventId);
  }
  async function availabilityData(store: CalendarRepository, context: ExecutionContext, id: string, from: number, to: number, viewerZone: TimeZoneId, complete: boolean, excludeOwnTask?: string, excludeEventId?: string) {
    const person = primaryOwner(id), spans: [number, number][] = [];
    const hosted = await store.events(context.workspace, [id], from, to);
    const invited = complete && person ? await store.invitations(context.workspace, person, from, to) : [];
    for (const record of [...hosted, ...invited.filter(item => item.calendar !== id)]) {
      if (excludeEventId && record.id === excludeEventId) continue;
      if (!record.busy) continue;
      let occurrences: EventOccurrence[];
      if (complete) {
        // A suggestion needs a complete answer; the display can still show the first instance of an unsupported rule.
        const window = { from: instant(from), to: instant(to), viewerZone, limit: 1000 };
        try { occurrences = expandSeries(time, record.series, window); } catch { return; }
        if (occurrences.length >= window.limit) return;
      } else occurrences = occurrencesOf(record, from, to, viewerZone);
      for (const occurrence of occurrences) {
        if (record.calendar !== id && person) {
          const myResponse = responseFor(record, person, occurrence.recurrenceId).response;
          if (!invitedTo(record, occurrence.recurrenceId).includes(person) || myResponse === "declined" || myResponse === "agent") continue;
        }
        spans.push([Math.max(from, epochMilliseconds(occurrence.start)), Math.min(to, epochMilliseconds(occurrence.end))]);
      }
    }
    if (person) {
      for (const source of busySources) {
        const found = await source.busy(context, [person], { from: instant(from), to: instant(to), ...(excludeOwnTask && { excludeOwnTask }) }).catch(() => undefined);
        if (!found && complete) return;
        for (const span of found?.get(person) ?? []) spans.push([Math.max(from, epochMilliseconds(span.start)), Math.min(to, epochMilliseconds(span.end))]);
      }
    }
    spans.sort((left, right) => left[0] - right[0]);
    const busy: [number, number][] = [];
    for (const span of spans) {
      if (span[1] <= span[0]) continue;
      const last = busy.at(-1);
      if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
      else busy.push(span);
    }
    const hours = person ? await store.businessCalendar(context.workspace, `person:${person}`) : undefined;
    const rules = hours && await store.businessCalendarVersion(context.workspace, hours.id, hours.version);
    if (complete && hours && !rules) return;
    return { busy, hours, rules };
  }
  if (options.personalTime) options.personalTime.taskOpenings = async (ctx, { from, to, zone, item, duration }) => {
    if (options.enabled && !await options.enabled(ctx.workspace)) return;
    if (ctx.actor.kind !== "person" || !memberships || !(await memberships.of(ctx.actor.id)).some(row => row.id === ctx.workspace)) return;
    time.assertAuthoritative();
    const data = await availabilityData(repository, ctx, primaryId(ctx.actor.id), from, to, zone, true, item);
    if (!data) return;
    return personalOpenings(time, from, to, zone, { busy: data.busy, rules: data.rules?.rules }, duration);
  };
  // Mentions never grant access. Only an invited member can be addressed, once per event.
  function mentionedGuests(record?: EventRecord) {
    const guests = new Set(record?.attendees);
    const people = new Set<string>();
    for (const line of record?.descriptionLines ?? []) {
      for (const { person, text } of line.runs) {
        if (person && text.startsWith("@") && guests.has(person) && !person.startsWith("google-guest:")) people.add(person);
      }
    }
    return people;
  }

  async function tellMentions(context: ExecutionContext, before?: EventRecord, after?: EventRecord) {
    const previous = mentionedGuests(before), current = mentionedGuests(after);
    const ref = (event: EventRecord, id: string): MentionRef => ({
      kind: "person", id, resource: { workspace: context.workspace, type: EVENT, id: event.id },
      anchor: { kind: "description", id: event.id },
    });
    // Splitting a series leaves the earlier event and its existing mentions intact.
    if (before && (!after || before.id === after.id)) for (const person of previous) {
      if (current.has(person)) continue;
      const data: MentionRemoved = { mention: ref(before, person), reason: after ? "removed" : "deleted", order: after?.version ?? before.version + 1 };
      await events.publish(context, calendarEvents.unmention.type, data, { subject: before.id });
    }
    if (after) for (const person of current) {
      if (previous.has(person) || person === context.actor.id) continue;
      const data: MentionCreated = {
        mention: ref(after, person), author: { id: context.actor.id, kind: context.actor.kind }, readable: true, order: after.version,
      };
      await events.publish(context, calendarEvents.mention.type, data, { subject: after.id });
    }
  }

  // Keep plain text for invitations, search and clients that do not edit formatting.
  function eventDescription(input: EventInput, before?: EventRecord) {
    const lines = input.descriptionLines ?? (input.description === undefined ? before?.descriptionLines : undefined);
    if (lines?.some(line => line.runs.some(run => run.href !== undefined && !bookingLink(run.href)))) invalid("Use a valid web address.");
    const text = (lines ? descriptionText(lines) : input.description ?? before?.description)?.trim();
    if (text && text.length > 8000) invalid("The event description is too long.");
    return text ? { description: text, ...(lines && { descriptionLines: lines }) } : {};
  }
  function track(context: ExecutionContext, next: EventRecord, fields: string[], before?: EventRecord, recurrenceId?: string) {
    const span = (series: EventSeries) => {
      const range = recurrenceId ? occurrenceTime(series, recurrenceId) : series.time;
      if (range.kind !== "zoned") return range.start + " – " + range.end;
      const start = time.toInstant(range.start, range.timeZone, icalendarDstPolicy).instant;
      const end = time.toInstant(range.end, range.timeZone, icalendarDstPolicy).instant;
      return start + " – " + end;
    };
    const changed = before && span(before.series) !== span(next.series);
    // Older records have an authoritative creator but no edit trail before tracking began.
    const history = before?.scheduleChanges ?? (before ? [{
      by: before.createdBy, at: instant(before.createdAt), fields: ["created"],
    }] : []);
    next.scheduleChanges = [...history, {
      by: context.actor.id, name: context.actor.name, at: instant(next.updatedAt), fields,
      ...(before && changed && { from: span(before.series), to: span(next.series) }),
    }];
  }

  async function createEvent(input: EventInput & { time: TimeInput }, context: ExecutionContext, guard?: (store: CalendarRepository) => Promise<boolean>) {
    const { calendar } = await access.require(context, input.calendar ?? primaryId(context.actor.id), "write");
    const { time: when, defaults } = eventTime(input.time, context);
    const recurrence = input.recurrence ? checkedRule(input.recurrence, when.kind) : undefined;
    const attendees = await checkedAttendees(context, input.attendees ?? [], Boolean(calendar.googleSync));
    const id = randomUUID();
    const series: EventSeries = { uid: `${id}@open-workspace`, time: when, ...(recurrence ? { recurrence } : {}) };
    const at = now();
    const eventKind = input.eventKind && input.eventKind !== "default" ? input.eventKind : undefined;
    const autoDecline = eventKind === "outOfOffice" ? (input.autoDecline ?? true) : (eventKind === "focusTime" ? input.autoDecline : undefined);
    const bounds = seriesBounds(series);
    let record: EventRecord = {
      id, workspace: context.workspace, calendar: calendar.id, series, title: input.title?.trim() ?? "", attendees, attachments: input.attachments ?? [],
      busy: input.busy ?? (eventKind === "outOfOffice" || eventKind === "focusTime" ? true : when.kind !== "allDay"), visibility: input.visibility ?? "default",
      ...(input.guestPermissions && { guestPermissions: input.guestPermissions }),
      ...eventDescription(input), ...(input.color && { color: input.color.toLowerCase() }),
      ...(input.location?.trim() ? { location: input.location.trim() } : {}),
      ...(eventKind ? { eventKind } : {}), ...(autoDecline !== undefined ? { autoDecline } : {}),
      ...(input.declineMessage?.trim() ? { declineMessage: input.declineMessage.trim() } : {}),
      ...(input.agenda ? { agenda: input.agenda } : {}),
      ...(defaults.length ? { defaults } : {}), ...bounds, version: 1, createdBy: context.actor.id, createdAt: at, updatedAt: at,
    };
    const recordFiles = await prepareFiles(context, record);
    const invite = await tell(context, "new", record, record.attendees);
    const saved = await repository.atomically(async (store) => {
      await kept(store, calendar);
      if (guard && !await (memberships?.withTransactionReads ? memberships.withTransactionReads(() => guard(store)) : guard(store))) return false;
      if (input.resources?.length) {
        record = { ...record, resources: await resolveResourceBookings(store, time, context.workspace, input.resources, series, bounds.firstAt, bounds.lastAt) };
      }
      record = await applyAutoDeclinesForAttendees(store, time, context.workspace, record);
      track(context, record, ["created"]);
      await store.putEvent(record);
      if (scheduleProjectId(calendar.id) && record.visibility !== "private") {
        await access.projects?.()?.link(context, calendar.id, "calendar.event", record.id);
      }
      await syncMeeting(context, record);
      await saveReminder(store, context, record.id, input.reminderMinutes);
      await recordFiles?.();
      await publish(context, calendarEvents.eventCreated.type, record, { event: record.id, version: 1 });
      await tellMentions(context, undefined, record);
      await declineExistingOnOoo(store, events, time, context, record);
      await invite();
      return true;
    });
    if (saved && record.attendees.length) {
      const ab = options.addressBook?.();
      const dir = options.addressBookDirectory?.();
      if (ab && dir) {
        const people = await dir.membersById(context.workspace, record.attendees).catch(() => undefined);
        const list = [...(people?.values() ?? [])].filter((p): p is { userId: string; name: string; email: string } => Boolean(p.email));
        if (list.length) {
          await ab.recordInteraction(context, { people: list.map(p => ({ email: p.email, name: p.name })), source: "calendar" }).catch(() => undefined);
        }
      }
    }
    if (!saved) return undefined;
    await recordSchedule(context, record);
    const view = await eventView(context, record, { level: "write", invited: false });
    if (input.writeToExternal && options.writeExternalEvent) {
      const externalSync = await options.writeExternalEvent(context, record, input.externalAccountId);
      return { ...view, externalSync };
    }
    return view;
  }
  return [
    ...personalScheduling(time, async (ctx, from, to, zone, store) => {
      const member = (await memberships?.of(ctx.actor.id))?.some(row => row.id === ctx.workspace);
      if (!member) return;
      const id = primaryId(ctx.actor.id);
      if (!store) await access.require(ctx, id, "read");
      const data = await availabilityData(store ?? repository, ctx, id, from, to, zone, true);
      return data && { busy: data.busy, rules: data.rules?.rules };
    }, async (ctx, { title, description, start, end }, guard) => {
      const event = await createEvent({ title, description, time: { kind: "instant", start, end }, visibility: "private" }, ctx, guard);
      return event?.id;
    }),
    schedulingCapability(time, options.models ?? (() => undefined), options.registry ?? (() => undefined), async (context, people, from, to, zone) => {
      // A persisted personal calendar alone doesn't establish current membership in this organization.
      if (!memberships || (await memberships.people(context.workspace, people)).length !== people.length) return;
      const found: AvailabilityForScheduling[] = [];
      for (const person of people) {
        const data = await readAvailability(context, primaryId(person), from, to, zone, true);
        if (!data) return;
        found.push({ busy: data.busy, ...(data.rules && { rules: data.rules.rules }) });
      }
      return found;
    }),
    aiScheduleCapability({
      time, repository, access, memberships, models: options.models ?? (() => undefined), registry: options.registry ?? (() => undefined),
      ...(options.workingLocationEnabled ? { workingLocationEnabled: options.workingLocationEnabled } : {}),
      availability: async (context, people, from, to, zone, excludeEventId) => {
        if (memberships && (await memberships.people(context.workspace, people)).length !== people.length) return;
        const found: AvailabilityForScheduling[] = [];
        for (const person of people) {
          const data = await readAvailability(context, primaryId(person), from, to, zone, true, excludeEventId);
          if (!data) return;
          found.push({ busy: data.busy, ...(data.rules && { rules: data.rules.rules }) });
        }
        return found;
      },
    }),
    capability<Record<string, never>>(ops.listCalendars, async (_input, context) => {
      const found = await reachable(context);
      const [known, reminders, conferencing, defaultReminderMinutes] = await Promise.all([
        names(context.workspace, found.map((entry) => entry.calendar.owner)),
        context.actor.kind === "person" ? (options.reminders?.available(context.workspace).then(Boolean) ?? false) : false,
        options.defaultConferencing?.(context.workspace).then(Boolean) ?? false,
        options.defaultReminderMinutes?.(context.workspace),
      ]);
      return Promise.all(found.map((entry) => calendarView(context, entry.calendar, entry.level, known, { reminders, defaultReminderMinutes, conferencing, ...(entry.subscribed ? { subscribed: true } : {}) })));
    }),
    capability<{ name: string; description?: string; color?: string; timeZone?: TimeZoneId; kind?: CalendarKind; organization?: OrganizationAccess; members?: { subject: { kind: "user" | "group"; id: string }; level: AccessLevel }[] }>(ops.createCalendar, async (input, context) => {
      if (context.actor.kind !== "person") throw new WorkspaceError("forbidden", "A calendar is a person's: a program makes one for the person it acts for.");
      if (input.timeZone) zoneOf(input.timeZone, context);
      const name = input.name.trim();
      if (!name) invalid("A calendar needs a name.");
      const kind = input.kind ?? "personal";
      const at = now();
      const record: CalendarRecord = {
        id: `c-${randomUUID()}`, workspace: context.workspace, owner: context.actor.id, name, color: input.color?.toLowerCase() ?? (kind === "team" ? "#0b8043" : "#7986cb"),
        ...(input.description?.trim() ? { description: input.description.trim() } : {}), ...(input.timeZone ? { timeZone: input.timeZone } : {}),
        primary: false, ...(kind !== "personal" ? { kind } : {}),
        organization: input.organization ?? (kind === "team" ? "read" : "freeBusy"), version: 1, createdAt: at, updatedAt: at,
      };
      await repository.atomically(async (store) => {
        await store.putCalendar(record);
        await publish(context, calendarEvents.calendarCreated.type, { calendar: record.id }, { version: 1 });
      });
      if (input.members?.length && access.authorization) {
        const ref = (type: string) => ({ workspace: context.workspace, type, id: record.id });
        for (const member of input.members) {
          if (member.subject.kind === "user" && member.subject.id === record.owner) continue;
          if (member.level === "freeBusy") await access.authorization.grant(context, ref(FREE_BUSY), member.subject, "viewer");
          else await access.authorization.grant(context, ref(CALENDAR), member.subject, roleOfLevel[member.level]);
          await publish(context, calendarEvents.accessChanged.type, { calendar: record.id }, { subject: member.subject, level: member.level });
        }
      }
      return calendarView(context, record, "manage");
    }),
    capability<{ query?: string; kind?: CalendarKind }>(ops.discoverCalendars, async (input, context) => {
      const [all, subs] = await Promise.all([
        repository.workspaceCalendars(context.workspace),
        repository.subscriptions(context.workspace, context.actor.id),
      ]);
      const subscribedIds = new Set(subs.map((s) => s.calendar));
      const filter = input.query?.trim().toLowerCase();
      const visible: { calendar: CalendarRecord; level: AccessLevel; subscribed: boolean }[] = [];
      for (const cal of all) {
        if (cal.primary && cal.owner === context.actor.id) continue;
        if (input.kind && (cal.kind ?? "personal") !== input.kind) continue;
        if (filter && !cal.name.toLowerCase().includes(filter) && !(cal.description ?? "").toLowerCase().includes(filter)) continue;
        const level = await access.level(context, cal);
        if (!level) continue;
        // Discoverable calendars: team calendars, org-visible calendars, or calendars explicitly shared with caller.
        if (cal.owner === context.actor.id && cal.kind !== "team" && cal.organization === "none") continue;
        visible.push({ calendar: cal, level, subscribed: subscribedIds.has(cal.id) });
      }
      const known = await names(context.workspace, visible.map((v) => v.calendar.owner));
      const calendars = await Promise.all(visible.map((v) =>
        calendarView(context, v.calendar, v.level, known, { ...(v.subscribed ? { subscribed: true } : {}) })));
      return { calendars };
    }),
    capability<{ calendar: string }>(ops.subscribeCalendar, async (input, context) => {
      if (context.actor.kind !== "person") throw new WorkspaceError("forbidden", "Subscriptions belong to a person.");
      const { calendar, level } = await access.require(context, input.calendar, "freeBusy");
      const at = now();
      await repository.atomically(async (store) => {
        await kept(store, calendar);
        await store.putSubscription({ workspace: context.workspace, person: context.actor.id, calendar: calendar.id, subscribedAt: at });
        await publish(context, calendarEvents.subscriptionChanged.type, { calendar: calendar.id }, { person: context.actor.id, subscribed: true });
      });
      return { calendar: await calendarView(context, calendar, level, undefined, { subscribed: true }), subscribed: true };
    }),
    capability<{ calendar: string }>(ops.unsubscribeCalendar, async (input, context) => {
      if (context.actor.kind !== "person") throw new WorkspaceError("forbidden", "Subscriptions belong to a person.");
      await repository.atomically(async (store) => {
        const had = (await store.subscriptions(context.workspace, context.actor.id)).some((s) => s.calendar === input.calendar);
        if (!had) return;
        await store.removeSubscription(context.workspace, context.actor.id, input.calendar);
        await publish(context, calendarEvents.subscriptionChanged.type, { calendar: input.calendar }, { person: context.actor.id, subscribed: false });
      });
      return { calendar: input.calendar, subscribed: false };
    }),
    capability<{ calendar: string; name?: string; description?: string; color?: string; timeZone?: TimeZoneId; organization?: OrganizationAccess; expectedVersion: number }>(ops.updateCalendar, async (input, context) => {
      const { calendar } = await access.require(context, input.calendar, "manage");
      if (calendar.version !== input.expectedVersion) throw new WorkspaceError("conflict", `${calendar.name} is at version ${calendar.version}. Read it again and make the change from there.`);
      if (calendar.googleSync && input.organization && input.organization !== "none") throw new WorkspaceError("forbidden", "A synchronized private calendar cannot be shared with the organization.");
      if (input.timeZone) zoneOf(input.timeZone, context);
      const name = input.name?.trim();
      if (input.name !== undefined && !name) invalid("A calendar needs a name.");
      const changes: Partial<CalendarRecord> = {
        ...(name ? { name } : {}), ...(input.color ? { color: input.color.toLowerCase() } : {}), ...(input.timeZone ? { timeZone: input.timeZone } : {}),
        ...(input.organization ? { organization: input.organization } : {}),
      };
      const fields = [...Object.keys(changes), ...(input.description !== undefined ? ["description"] : [])];
      const changed = await repository.atomically(async (store) => {
        const current = await store.calendar(context.workspace, calendar.id);
        if ((current?.version ?? 0) !== input.expectedVersion) throw new WorkspaceError("conflict", `${calendar.name} changed meanwhile. Read it again and make the change from there.`);
        const { description: _old, ...rest } = current ?? calendar;
        const description = input.description !== undefined ? input.description.trim() : calendar.description;
        const next: CalendarRecord = { ...rest, ...changes, ...(description ? { description } : {}), version: input.expectedVersion + 1, createdAt: current?.createdAt ?? now(), updatedAt: now() };
        await store.putCalendar(next);
        await publish(context, calendarEvents.calendarUpdated.type, { calendar: next.id }, { version: next.version, fields });
        return next;
      });
      return calendarView(context, changed, "manage");
    }),
    capability<{ calendar: string }>(ops.deleteCalendar, async (input, context) => {
      const { calendar } = await access.require(context, input.calendar, "manage");
      if (calendar.googleSync?.enabled) throw new WorkspaceError("forbidden", "Turn off synchronization before deleting this calendar.");
      if (calendar.primary) throw new WorkspaceError("forbidden", "A person's own calendar is not deleted. Delete its events instead.");
      if (calendar.owner !== context.actor.id) throw new WorkspaceError("forbidden", "Only the person who made a calendar deletes it.");
      await repository.atomically(async (store) => {
        await store.removeCalendar(context.workspace, calendar.id);
        await publish(context, calendarEvents.calendarDeleted.type, { calendar: calendar.id }, {});
      });
      await access.authorization?.forget(context.workspace, CALENDAR, [calendar.id]);
      await access.authorization?.forget(context.workspace, FREE_BUSY, [calendar.id]);
      return { calendar: calendar.id, deleted: true };
    }),

    capability<{ ids: string[] } | { calendars?: string[]; from: Instant; to: Instant; timeZone?: TimeZoneId; search?: { words?: string; without?: string; location?: string; person?: string } }>(ops.listEvents, async (input, context) => {
      if ("ids" in input) {
        const rows = await access.readableEvents(context, input.ids);
        const ids = new Set(rows.flatMap(({ record }) => (record.resources ?? []).map(booking => booking.resourceId)));
        const rooms = new Map((ids.size ? await repository.resources(context.workspace, [...ids]) : []).map(room => [room.id, room]));
        return { series: rows.map(({ record, level }) => {
          const ownOnly = !atLeast(level, "write") && record.guestPermissions?.seeList === false;
          const attendees = record.attendees.filter(id => !ownOnly || id === context.actor.id).map(id => ({ id }));
          const resources = (record.resources ?? []).flatMap(booking => {
            const room = rooms.get(booking.resourceId);
            return room ? [{ id: room.id, name: room.name, kind: room.kind, status: booking.status }] : [];
          });
          return {
            id: record.id, calendar: record.calendar, time: record.series.time, title: record.title, updatedAt: instant(record.updatedAt),
            recurring: !!(record.series.recurrence || record.series.rdates?.length), attendees, attachments: record.attachments, resources,
          };
        }) };
      }
      const { from, to } = range(input, input.search ? 4019 * DAY : LONGEST_RANGE);
      const viewerZone = zoneOf(input.timeZone, context);
      const reading = input.calendars
        ? await Promise.all([...new Set(input.calendars)].map((id) => access.require(context, id, "read")))
        : (await reachable(context)).filter((entry) => atLeast(entry.level, "read"));
      const colors = new Map(reading.map((entry) => [entry.calendar.id, entry.calendar.color]));
      const levels = new Map(reading.map((entry) => [entry.calendar.id, entry.level]));
      const occurrences: OccurrenceView[] = [];
      const seen = new Set<string>();
      const [events, invitations] = await Promise.all([
        repository.events(context.workspace, [...colors.keys()], from, to),
        input.calendars ? [] : repository.invitations(context.workspace, context.actor.id, from, to),
      ]);
      // A personal week usually has no room bookings. Load only referenced rooms and their buildings.
      const resourceIds = new Set<string>();
      for (const record of [...events, ...invitations]) {
        for (const booking of record.resources ?? []) resourceIds.add(booking.resourceId);
      }
      const allResources = resourceIds.size ? await repository.resources(context.workspace, [...resourceIds]) : [];
      const buildingIds = new Set(allResources.flatMap(resource => resource.buildingId ? [resource.buildingId] : []));
      const allBuildings = buildingIds.size ? await repository.buildings(context.workspace, [...buildingIds]) : [];
      const resMap = new Map(allResources.map((r) => [r.id, r]));
      const bldMap = new Map(allBuildings.map((b) => [b.id, b]));
      const resolveRes = (record: EventRecord): EventResourceView[] | undefined => {
        if (!record.resources?.length) return undefined;
        const list: EventResourceView[] = [];
        for (const booking of record.resources) {
          const res = resMap.get(booking.resourceId);
          if (!res) continue;
          const bld = res.buildingId ? bldMap.get(res.buildingId) : undefined;
          list.push({
            id: res.id, name: res.name, kind: res.kind, status: booking.status,
            ...(bld ? { buildingName: bld.name } : {}), ...(res.floor ? { floor: res.floor } : {}),
            ...(res.capacity !== undefined ? { capacity: res.capacity } : {}),
          });
        }
        return list.length ? list : undefined;
      };
      const search = input.search;
      const words = search?.words?.toLowerCase().trim().split(/\s+/).filter(Boolean) ?? [];
      const excluded = search?.without?.toLowerCase().trim().split(/\s+/).filter(Boolean) ?? [];
      const location = search?.location?.toLowerCase().trim();
      function collect(record: EventRecord, color: string, reach: { level?: AccessLevel; invited: boolean }) {
        if (search && hidesDetails(record, reach, context.actor.id)) return;
        const resources = resolveRes(record);
        const rendered = new Set<string>();
        // Expand long searches in bounded windows so a daily series keeps its later occurrences.
        const window = record.series.recurrence || record.series.rdates?.length ? LONGEST_RANGE : to - from;
        for (let start = from; start < to; start += window) {
          for (const occurrence of occurrencesOf(record, start, Math.min(to, start + window), viewerZone)) {
            if (rendered.has(occurrence.recurrenceId)) continue;
            const invited = invitedTo(record, occurrence.recurrenceId);
            if (reach.invited && !invited.includes(context.actor.id)) continue;
            const person = search?.person;
            if (person && person !== record.createdBy && !invited.includes(person)) continue;
            if (person && person !== record.createdBy && person !== context.actor.id && record.guestPermissions?.seeList === false && !atLeast(reach.level, "write")) continue;
            const view = occurrenceView(context, record, occurrence, color, reach, resources);
            if (search) {
              const text = [record.title, view.location, record.description].join(" ").toLowerCase();
              if (!words.every(word => text.includes(word)) || excluded.some(word => text.includes(word))) continue;
              if (location && !view.location?.toLowerCase().includes(location)) continue;
            }
            rendered.add(occurrence.recurrenceId);
            occurrences.push(view);
          }
        }
      }
      for (const record of events) {
        seen.add(record.id);
        collect(record, colors.get(record.calendar)!, { level: levels.get(record.calendar), invited: false });
      }
      if (!input.calendars) {
        const own = reading.find((entry) => entry.calendar.primary && entry.calendar.owner === context.actor.id)?.calendar.color ?? DEFAULT_COLOR;
        for (const record of invitations) {
          if (!seen.has(record.id)) collect(record, own, { level: "read", invited: true });
        }
      }
      occurrences.sort((left, right) => left.start.localeCompare(right.start) || left.end.localeCompare(right.end) || left.id.localeCompare(right.id));
      return { timeZone: viewerZone, from: instant(from), to: instant(to), occurrences };
    }),
    capability<{ event: string; minutes: number | null }>(ops.setReminder, async (input, context) => {
      const { record, reach } = await reachEvent(context, input.event);
      if (hidesDetails(record, reach, context.actor.id)) throw notFound();
      await chooseReminder(context, record, input.minutes);
      return { minutes: input.minutes };
    }),
    capability<{ event: string }>(ops.getEvent, async (input, context) => {
      const { record, reach } = await reachEvent(context, input.event);
      return eventView(context, record, reach);
    }),
    inviting(capability<EventInput & { time: TimeInput }>(ops.createEvent, (input, context) => createEvent(input, context)), async (input, context) => ({
      shown: { guests: [...new Set((input.attendees as string[] | undefined) ?? [])].sort(),
        calendar: { ...await reviewCalendar(context, String(input.calendar ?? primaryId(context.actor.id))), title: String(input.title ?? ""),
          proposed: reviewTime(eventTime(input.time as TimeInput, context).time) } },
      bound: { calendar: input.calendar ?? primaryId(context.actor.id), time: input.time ?? null, recurrence: input.recurrence ?? null },
    })),
    inviting(capability<EventInput & { event: string; expectedVersion: number; scope?: "all" | "this" | "following"; recurrenceId?: string }>(ops.updateEvent, async (input, context) => {
      const { record: before, reach } = await writable(context, input.event, input);
      if (before.version !== input.expectedVersion) throw new WorkspaceError("conflict", `The event is at version ${before.version}. Read it again and make the change from there.`);
      if (input.calendar && input.calendar !== before.calendar && (scheduleProjectId(before.calendar) || scheduleProjectId(input.calendar))) {
        invalid("Link an existing event without moving it into or out of a project calendar.");
      }
      const target = input.calendar && input.calendar !== before.calendar ? (await access.require(context, input.calendar, "write")).calendar : undefined;
      if (target && (target.googleSync || (await repository.calendar(context.workspace, before.calendar))?.googleSync)) {
        throw new WorkspaceError("invalid_input", "A synchronized event must stay on its connected calendar.");
      }
      const changedTime = input.time ? eventTime(input.time, context) : undefined;
      const recurrence = input.recurrence === undefined ? undefined : input.recurrence === null ? null : checkedRule(input.recurrence, (changedTime?.time ?? before.series.time).kind);
      let attendees = input.attendees ? await checkedAttendees(context, input.attendees, Boolean((await repository.calendar(context.workspace, before.calendar))?.googleSync)) : undefined;
      if (attendees && !atLeast(reach.level, "write")) {
        // An invitee can add people without seeing or removing anyone already on the list.
        attendees = [...new Set([...before.attendees, ...attendees])];
        if (attendees.length > 200) invalid("An event can invite at most 200 people.");
      }
      const series = before.series;
      const repeats = Boolean(series.recurrence || series.rdates?.length);
      let scope = repeats ? input.scope ?? "all" : "all";
      if (scope !== "this" && changedTime?.time.kind === "allDay" && series.time.kind !== "allDay" && recurrence === undefined && series.recurrence) checkedRule(series.recurrence, "allDay");
      const at = now();
      const fields = Object.keys(input).filter((key) => !["event", "expectedVersion", "scope", "recurrenceId", "reminderMinutes"].includes(key));
      if (!fields.length && input.reminderMinutes !== undefined) {
        await chooseReminder(context, before, input.reminderMinutes);
        return { event: await eventView(context, before, reach) };
      }
      const details = (record: EventRecord): EventRecord => {
        const { description: _description, descriptionLines: _lines, color: _color, location: _location, eventKind: _ek, autoDecline: _ad, declineMessage: _dm, ...rest } = record;
        const color = input.color === undefined ? record.color : input.color?.toLowerCase();
        const location = input.location !== undefined ? input.location.trim() : record.location;
        const eventKind = input.eventKind !== undefined ? (input.eventKind === "default" ? undefined : input.eventKind) : record.eventKind;
        const autoDecline = input.autoDecline !== undefined ? input.autoDecline : record.autoDecline;
        const declineMessage = input.declineMessage !== undefined ? input.declineMessage.trim() : record.declineMessage;
        return {
          ...rest, ...(target ? { calendar: target.id } : {}), ...(input.title !== undefined ? { title: input.title.trim() } : {}), ...(attendees ? { attendees } : {}),
          ...(input.attachments ? { attachments: input.attachments } : {}), ...(input.agenda ? { agenda: input.agenda } : {}), ...(input.busy !== undefined ? { busy: input.busy } : {}), ...(input.visibility ? { visibility: input.visibility } : {}),
          ...(input.guestPermissions && { guestPermissions: input.guestPermissions }),
          ...eventDescription(input, record), ...(color && { color }), ...(location ? { location } : {}),
          ...(eventKind ? { eventKind } : {}), ...(autoDecline !== undefined ? { autoDecline } : {}), ...(declineMessage ? { declineMessage } : {}),
        };
      };
      const retimed = (from: EventSeries): { series: EventSeries; dropped: string[] } => {
        let next: EventSeries = { ...from };
        let dropped: string[] = [];
        if (changedTime && JSON.stringify(changedTime.time) !== JSON.stringify(from.time)) {
          // The occurrences changed one by one were named by the old starts: they are dropped and said so, never moved silently.
          dropped = exceptionsOf(from);
          const { exdates: _exdates, overrides: _overrides, ...rest } = next;
          next = { ...rest, time: changedTime.time };
        }
        if (recurrence === null) {
          dropped = [...new Set([...dropped, ...exceptionsOf(next)])];
          const { recurrence: _rule, exdates: _exdates, rdates: _rdates, overrides: _overrides, ...rest } = next;
          next = rest;
        } else if (recurrence) next = { ...next, recurrence };
        return { series: next, dropped };
      };

      let recurrenceId: string | undefined;
      if (scope !== "all") {
        recurrenceId = occurrenceOf(series, input.recurrenceId);
        if (scope === "following" && recurrenceId === series.time.start) scope = "all";
      }
      if (scope === "this") {
        const others = fields.filter((field) => field !== "time" && field !== "attendees");
        if (others.length) invalid(`One occurrence changes only its time and its guests here; ${others.join(", ")} change${others.length === 1 ? "s" : ""} with scope all or following.`);
        if (!changedTime && !attendees) invalid("Give the occurrence's new time, or its guests.");
        const rid = recurrenceId!;
        const exception = before.occurrences?.find(entry => entry.recurrenceId === rid);
        const previous = extrasOf(before, rid);
        let extras = previous;
        if (attendees) {
          // Guests of one occurrence are added to it alone; someone invited to every occurrence is taken off them all, with scope all.
          const missing = before.attendees.filter((person) => !attendees.includes(person) && !exception?.excluded?.includes(person));
          if (missing.length) invalid(`${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} invited to every occurrence: take them off with scope all.`);
          extras = attendees.filter((person) => !before.attendees.includes(person));
        }
        const nextSeries = changedTime ? overrideOccurrence(series, { recurrenceId: rid, time: changedTime.time }) : series;
        const occurrences = [...(before.occurrences ?? []).filter((entry) => entry.recurrenceId !== rid), ...(extras.length || exception?.excluded || exception?.unanswered ? [{ ...exception, recurrenceId: rid, attendees: extras }] : [])];
        const { occurrences: _was, ...rest } = before;
        let next: EventRecord = { ...rest, ...(occurrences.length ? { occurrences } : {}), series: nextSeries, version: before.version + 1, updatedAt: at };
        Object.assign(next, seriesBounds(next.series));
        const when = changedTime?.time ?? occurrenceTime(nextSeries, rid);
        // Who had this occurrence hears its new time; whoever is new to it is invited to it alone (RFC 5546, RECURRENCE-ID).
        const changed = changedTime ? await tell(context, "changed", next, [...before.attendees, ...previous.filter((person) => extras.includes(person))], when, rid) : async () => {};
        const invite = await tell(context, "new", next, extras.filter((person) => !previous.includes(person)), when, rid);
        await repository.atomically(async (store) => {
          await checkEventVersion(store, before);
          if (changedTime && next.resources?.length) {
            const activeIds = new Set((await store.resources(context.workspace)).filter((r) => r.active).map((r) => r.id));
            const existingIds = next.resources.map((r) => r.resourceId).filter((id) => activeIds.has(id));
            if (existingIds.length > 0) {
              next = { ...next, resources: await resolveResourceBookings(store, time, context.workspace, existingIds, next.series, next.firstAt, next.lastAt, next.id) };
            } else {
              const { resources: _r, ...withoutRes } = next;
              next = withoutRes;
            }
          }
          if (changedTime || attendees) {
            next = await applyAutoDeclinesForAttendees(store, time, context.workspace, next, Boolean(changedTime));
          }
          track(context, next, ["occurrence", ...fields], before, rid);
          await store.putEvent(next);
          await syncMeeting(context, next);
          await saveReminder(store, context, next.id, input.reminderMinutes);
          await publish(context, calendarEvents.eventUpdated.type, next, { event: next.id, version: next.version, scope, recurrenceId, fields: [...changedTime ? ["time"] : [], ...attendees ? ["attendees"] : []] });
          await declineExistingOnOoo(store, events, time, context, next);
          await changed();
          await invite();
        });
        await recordSchedule(context, next);
        return { event: await eventView(context, next, reach) };
      }
      if (scope === "following") {
        const id = randomUUID();
        const parts = splitSeries(series, recurrenceId!, `${id}@open-workspace`);
        // Guests and answers of single occurrences stay with the part their occurrence is in; a new time drops the later ones.
        const split = recurrenceId!;
        const earlier: EventRecord = { ...narrowed(before, (rid) => rid < split).record, series: parts.before, ...seriesBounds(parts.before), version: before.version + 1, updatedAt: at };
        const { series: following, dropped: changedOnes } = retimed(parts.following);
        const moves = JSON.stringify(following.time) !== JSON.stringify(parts.following.time) || recurrence === null;
        const { record: carried, dropped: lost } = narrowed(before, (rid) => rid >= split && !moves);
        const dropped = [...new Set([...changedOnes, ...lost.filter((rid) => rid >= split)])];
        let later: EventRecord = {
          ...details({ ...carried, id, series: following }), ...(changedTime?.defaults.length ? { defaults: changedTime.defaults } : {}),
          ...seriesBounds(following), version: 1, createdBy: context.actor.id, createdAt: at, updatedAt: at,
        };
        // Replies carry over, but a note was addressed only to the original organizer.
        if (before.createdBy !== later.createdBy && later.responses) {
          later.responses = later.responses.map(({ declineMessage: _note, ...reply }) => reply);
        }
        // The following occurrences are a new event: who was invited before hears its time changed, whoever is new is invited.
        const recordFiles = await prepareFiles(context, later);
        const moved = changedTime || recurrence !== undefined ? await tell(context, "changed", later, both(later.attendees, before.attendees)) : async () => {};
        const invite = await tell(context, "new", later, without(later.attendees, before.attendees));
        await repository.atomically(async (store) => {
          await checkEventVersion(store, before);
          if (target) await kept(store, target);
          track(context, earlier, ["series"], before);
        await store.putEvent(earlier);
          await syncMeeting(context, earlier);
          if (input.resources !== undefined || (moves && later.resources?.length)) {
            let requestedIds: string[];
            if (input.resources !== undefined) {
              requestedIds = input.resources;
            } else {
              const activeIds = new Set((await store.resources(context.workspace)).filter((r) => r.active).map((r) => r.id));
              requestedIds = (later.resources ?? []).map((r) => r.resourceId).filter((rid) => activeIds.has(rid));
            }
            if (requestedIds.length > 0) {
              later = { ...later, resources: await resolveResourceBookings(store, time, context.workspace, requestedIds, later.series, later.firstAt, later.lastAt, before.id) };
            } else {
              const { resources: _r, ...withoutRes } = later;
              later = withoutRes;
            }
          }
          if (attendees || moves) {
            later = await applyAutoDeclinesForAttendees(store, time, context.workspace, later, Boolean(moves));
          }
          const rooms = options.meetAttendeeSync?.();
          if (rooms?.splitSchedule) {
            const attachments = [];
            for (const link of later.attachments) {
              if (link.type !== "meet.meeting") { attachments.push(link); continue; }
              const split = () => rooms.splitSchedule!(context, link.id, earlier.id, later.id);
              const newRoom = await (memberships?.withTransactionReads ? memberships.withTransactionReads(split) : split());
              attachments.push(newRoom ? { ...link, id: newRoom } : link);
            }
            later = { ...later, attachments };
          }
          track(context, later, ["created"]);
          await store.putEvent(later);
          if (scheduleProjectId(later.calendar) && later.visibility !== "private") {
            await access.projects?.()?.link(context, later.calendar, "calendar.event", later.id, earlier.id);
          }
          await syncMeeting(context, later);
          for (const pref of await store.reminders(context.workspace, earlier.id)) await store.saveReminder(context.workspace, later.id, { ...pref, selection: randomUUID() });
          await saveReminder(store, context, later.id, input.reminderMinutes);
          await publish(context, calendarEvents.eventUpdated.type, earlier, { event: earlier.id, version: earlier.version, scope, recurrenceId, fields: ["recurrence"] });
          await recordFiles?.();
          await publish(context, calendarEvents.eventCreated.type, later, { event: later.id, version: 1 });
          await tellMentions(context, before, later);
          await declineExistingOnOoo(store, events, time, context, later);
          await moved();
          await invite();
        });
        await recordSchedule(context, earlier);
        await recordSchedule(context, later);
        return { event: await eventView(context, later, reach), ...(dropped.length ? { dropped } : {}) };
      }
      const { series: next, dropped: changedOnes } = retimed(series);
      const moves = JSON.stringify(next.time) !== JSON.stringify(series.time) || recurrence === null;
      const { record: remaining, dropped: lost } = narrowed(before, () => !moves);
      const dropped = [...new Set([...changedOnes, ...lost])];
      let after: EventRecord = {
        ...details(remaining), series: next, ...seriesBounds(next), ...(changedTime ? (changedTime.defaults.length ? { defaults: changedTime.defaults } : {}) : {}),
        version: before.version + 1, updatedAt: at,
      };
      if (changedTime && !changedTime.defaults.length) delete after.defaults;
      // Told only of what concerns them: a new time to those who had the old one, an invitation to those new to it.
      const recordFiles = await prepareFiles(context, after, before);
      const retimedNow = JSON.stringify(after.series.time) !== JSON.stringify(before.series.time) || after.series.recurrence !== before.series.recurrence;
      const moved = retimedNow ? await tell(context, "changed", after, both(after.attendees, before.attendees)) : async () => {};
      const invite = await tell(context, "new", after, without(after.attendees, before.attendees));
      await repository.atomically(async (store) => {
        await checkEventVersion(store, before);
        if (target) await kept(store, target);
        if (input.resources !== undefined || (retimedNow && after.resources?.length)) {
          let requestedIds: string[];
          if (input.resources !== undefined) {
            requestedIds = input.resources;
          } else {
            const activeIds = new Set((await store.resources(context.workspace)).filter((r) => r.active).map((r) => r.id));
            requestedIds = (after.resources ?? []).map((r) => r.resourceId).filter((rid) => activeIds.has(rid));
          }
          if (requestedIds.length > 0) {
            after = { ...after, resources: await resolveResourceBookings(store, time, context.workspace, requestedIds, after.series, after.firstAt, after.lastAt, after.id) };
          } else {
            const { resources: _r, ...withoutRes } = after;
            after = withoutRes;
          }
        }
        if (attendees || retimedNow) {
          after = await applyAutoDeclinesForAttendees(store, time, context.workspace, after, retimedNow);
        }
        track(context, after, fields, before);
        await store.putEvent(after);
        if (input.attachments) {
          const removed = before.attachments.filter(old => old.type === "meet.meeting" && !after.attachments.some(link => link.type === old.type && link.id === old.id));
          await syncMeeting(context, { ...before, attachments: removed }, true);
        }
        await syncMeeting(context, after);
        await saveReminder(store, context, after.id, input.reminderMinutes);
        await recordFiles?.();
        await publish(context, calendarEvents.eventUpdated.type, after, { event: after.id, version: after.version, scope: "all", fields });
        await tellMentions(context, before, after);
        if (target) await publish(context, calendarEvents.eventDeleted.type, before, { event: before.id, version: after.version });
        await declineExistingOnOoo(store, events, time, context, after);
        await moved();
        await invite();
      });
      await recordSchedule(context, after);
      return { event: await eventView(context, after, target ? { level: "write", invited: false } : reach), ...(dropped.length ? { dropped } : {}) };
    }), async (input, context) => {
      // A change of time tells the event's guests as they are now, not as the input names them.
      const { record, reach } = await writable(context, String(input.event), input);
      const roster = !atLeast(reach.level, "write") && record.guestPermissions?.seeList === false ? [context.actor.id] : guestsOf(record);
      return {
        shown: { guests: input.attendees ? [...new Set(input.attendees as string[])].sort() : roster, targetVersion: `${record.version}`,
          calendar: { ...await reviewSchedule(input, record, context), ...(input.time ? { proposed: reviewTime(eventTime(input.time as TimeInput, context).time) } : {}) } },
        bound: { scope: input.scope ?? "all", recurrenceId: input.recurrenceId ?? null, before: roster },
      };
    }),
    inviting(capability<{ event: string; scope?: "all" | "this" | "following"; recurrenceId?: string; expectedVersion?: number }>(ops.deleteEvent, async (input, context) => {
      const { record, reach } = await writable(context, input.event);
      if (input.expectedVersion !== undefined && record.version !== input.expectedVersion) throw new WorkspaceError("conflict", `The event is at version ${record.version}. Read it again and decide from there.`);
      const series = record.series;
      let scope = series.recurrence || series.rdates?.length ? input.scope ?? "all" : "all";
      const recurrenceId = scope === "all" ? undefined : occurrenceOf(series, input.recurrenceId);
      if (scope === "following" && recurrenceId === series.time.start) scope = "all";
      if (scope === "all") {
        const cancelled = await tell(context, "cancelled", record, record.attendees);
        // Whoever was invited to one occurrence alone hears that occurrence is cancelled.
        const alone: Telling[] = [];
        for (const entry of record.occurrences ?? []) {
          alone.push(await tell(context, "cancelled", record, entry.attendees.filter((person) => !record.attendees.includes(person)), occurrenceTime(series, entry.recurrenceId), entry.recurrenceId));
        }
        await repository.atomically(async (store) => {
          await checkEventVersion(store, record);
          if (record.calendar.startsWith("google-")) await options.queueGoogleCancellation?.(context, record, store);
          await store.removeEvent(context.workspace, record.id);
          if (scheduleProjectId(record.calendar)) await access.projects?.()?.unlink(context, record.calendar, "calendar.event", record.id);
          await syncMeeting(context, record, true);
          await publish(context, calendarEvents.eventDeleted.type, record, { event: record.id, scope: "all" });
          await tellMentions(context, record);
          // An invitation nobody read yet is taken back; the cancellation is told instead.
          if (invitations && record.attendees.length) await invitations.withdraw(context, record.id);
          for (const entry of record.occurrences ?? []) await invitations?.withdraw(context, record.id, entry.recurrenceId);
          await cancelled();
          for (const telling of alone) await telling();
        });
        await access.authorization?.forget(context.workspace, "calendar.event", [record.id]);
        return { deleted: true };
      }
      const next: EventSeries = scope === "this"
        ? { ...series, exdates: [...new Set([...series.exdates ?? [], recurrenceId!])], overrides: (series.overrides ?? []).filter((override) => override.recurrenceId !== recurrenceId) }
        : splitSeries(series, recurrenceId!, `${randomUUID()}@open-workspace`).before;
      if (next.overrides && !next.overrides.length) delete next.overrides;
      const rid = recurrenceId!;
      // Guests and answers of the occurrences taken out go with them.
      const gone = (id: string) => scope === "this" ? id === rid : id >= rid;
      const after: EventRecord = { ...narrowed(record, (id) => !gone(id)).record, series: next, ...seriesBounds(next), version: record.version + 1, updatedAt: now() };
      // One occurrence cancelled: everyone invited to it hears of that occurrence alone, with a CANCEL that names it (RFC 5546).
      const cancelled = scope === "this" ? await tell(context, "cancelled", { ...record, version: after.version }, invitedTo(record, rid), occurrenceTime(series, rid), rid) : async () => {};
      await repository.atomically(async (store) => {
        await checkEventVersion(store, record);
        await store.putEvent(after);
        await syncMeeting(context, after);
        await publish(context, calendarEvents.eventDeleted.type, after, { event: after.id, version: after.version, scope, recurrenceId });
        if (scope === "this" && extrasOf(record, rid).length) await invitations?.withdraw(context, record.id, rid);
        await cancelled();
      });
      await recordSchedule(context, after);
      return { deleted: false, event: await eventView(context, after, reach) };
    }), async (input, context) => {
      // Whoever is told of the cancellation: the event's guests as they are now.
      const { record } = await writable(context, String(input.event));
      return { shown: { guests: guestsOf(record), targetVersion: `${record.version}`, calendar: await reviewSchedule(input, record, context) },
        bound: { scope: input.scope ?? "all", recurrenceId: input.recurrenceId ?? null } };
    }),
    capability<{ event?: string; recurrenceId?: string; response?: EventResponse; update?: string; ics?: string }>(ops.respond, async (input, context) => {
      let id = input.event, response = input.response, rid: string | undefined;
      let itipOccurrence: Parameters<typeof occurrenceIdOf>[1] | undefined;
      let uid: string | undefined;
      if (input.ics !== undefined) {
        // A mail program's answer to the invitation it was sent (RFC 5546 REPLY): its attendee must be the caller.
        const read = readItip(input.ics);
        if (read.method !== "REPLY") invalid("ics is a reply to an invitation: METHOD:REPLY.");
        if (read.events.length !== 1) invalid("A reply answers one event or one occurrence: one VEVENT.");
        const [answer] = read.events;
        id ??= answer.uid.endsWith("@open-workspace") ? answer.uid.slice(0, -"@open-workspace".length) : invalid("Name the event: its UID was not made here.");
        const caller = memberships ? (await memberships.people(context.workspace, [context.actor.id]))[0]?.email?.toLowerCase() : undefined;
        if (!caller) throw new WorkspaceError("not_configured", "The workspace knows no address of yours, so it cannot tell a reply is yours. Answer with response instead.");
        const mine = answer.attendees.find((attendee) => attendee.address === caller);
        if (!mine) throw new WorkspaceError("forbidden", "This reply answers for someone else: its ATTENDEE is not your address.");
        const partstat = { ACCEPTED: "accepted", DECLINED: "declined", TENTATIVE: "tentative" } as const;
        response = partstat[mine.partstat as keyof typeof partstat] ?? invalid("A reply says ACCEPTED, DECLINED or TENTATIVE in its attendee's PARTSTAT.");
        itipOccurrence = answer.recurrenceId;
        uid = answer.uid;
      }
      if (!id) invalid("Name the event, or give the reply as ics.");
      if (!response) invalid("Give the response: accepted, declined, tentative or agent.");
      const { record, reach } = await reachEvent(context, id);
      if (uid !== undefined && record.series.uid !== uid) invalid("The reply's UID is not this event's.");
      if (itipOccurrence) rid = occurrenceOf(record.series, occurrenceIdOf(record.series, itipOccurrence, time));
      else if (input.recurrenceId !== undefined) rid = occurrenceOf(record.series, input.recurrenceId);
      const me = context.actor.id;
      if (rid === undefined && !record.attendees.includes(me)) {
        if (inviteesOf(record).includes(me)) invalid("You are invited to one occurrence of this event: name it with recurrenceId.");
        throw new WorkspaceError("forbidden", "Only someone invited answers an invitation, and you are not invited to this event.");
      }
      if (rid !== undefined && !invitedTo(record, rid).includes(me)) throw new WorkspaceError("forbidden", "You are not invited to this occurrence.");
      const previous = (record.responses ?? []).find((entry) => entry.person === me && entry.recurrenceId === rid);
      let preparedUpdate: string | undefined;
      let agentName: string | undefined;
      const touchingAgent = response === "agent" || previous?.response === "agent";
      if (touchingAgent) {
        if (namesAgent(context) || !personInPerson(context)) {
          throw new WorkspaceError("forbidden", "Only a person in person can configure or revoke sending their attending agent (AGH-190).");
        }
      }
      if (response === "agent") {
        if (context.role === "guest") throw new WorkspaceError("forbidden", "Guests cannot send an attending agent to a meeting (AGH-190).");
        if (input.update !== undefined) {
          const trimmed = input.update.trim();
          if (trimmed.length > CALL_ATTEND_DEFAULTS.maxUpdateCharacters) {
            invalid(`A prepared update may be at most ${CALL_ATTEND_DEFAULTS.maxUpdateCharacters} characters.`);
          }
          preparedUpdate = trimmed || undefined;
        }
        const policyCheck = await options.delegations?.()?.mayAppoint?.(context, "attendee");
        if (policyCheck && !policyCheck.allowed) throw new WorkspaceError("forbidden", policyCheck.because);
        const accounts = options.agentAccounts?.();
        if (accounts) {
          const account = await accounts.forPerson(context.workspace, me);
          if (!account || !account.active) throw new WorkspaceError("conflict", "You have no Workspace Agent yet. Open your agent once, and try again.");
          if (account.pausedAt !== undefined) throw new WorkspaceError("conflict", "Your agent is paused. Resume it in My agents, and try again.");
          agentName = account.name;
        }
      }
      // Sync with any linked Meet meeting (enforces host allowAttendingAgents & org meet.agentAttending policies).
      const sync = options.meetAttendeeSync?.();
      if (sync && touchingAgent) {
        const linkedMeetings = record.attachments.filter((item) => item.type === "meet.meeting");
        for (const linked of linkedMeetings) {
          const synced = await sync.syncFromEvent(context, {
            meeting: linked.id,
            enabled: response === "agent",
            ...(response === "agent" && preparedUpdate !== undefined ? { update: preparedUpdate } : {}),
          });
          if (!synced.allowed) throw new WorkspaceError("forbidden", synced.reason);
          if (synced.agentName) agentName ??= synced.agentName;
        }
      }
      const answered = await repository.atomically(async (store) => {
        // Read again inside the change, so that an organizer's change made meanwhile is kept with the answer.
        const current = await store.event(context.workspace, record.id) ?? record;
        const responses = [
          ...(current.responses ?? []).filter((entry) => !(entry.person === me && entry.recurrenceId === rid)),
          {
            person: me,
            ...(rid !== undefined ? { recurrenceId: rid } : {}),
            response: response!,
            ...(response === "agent" && agentName ? { agentName } : {}),
            ...(response === "agent" && preparedUpdate !== undefined ? { update: preparedUpdate } : {}),
            at: now(),
          },
        ];
        const next: EventRecord = { ...current, responses, ...(current.googleMeeting && { version: current.version + 1, updatedAt: now() }) };
        await store.putEvent(next);
        await publish(context, calendarEvents.eventResponded.type, next, { event: next.id, person: me, ...(rid !== undefined ? { recurrenceId: rid } : {}), response });
        return next;
      });
      return { event: await eventView(context, answered, reach), ...(rid !== undefined ? { recurrenceId: rid } : {}), response };
    }),
    capability<{ calendar?: string; ics: string }>(ops.importEvents, async (input, context) => {
      const { calendar } = await access.require(context, input.calendar ?? primaryId(context.actor.id), "write");
      const { events: read, differences } = importICalendar(input.ics, time);
      const created: string[] = [], updated: string[] = [];
      await repository.atomically(async (store) => {
        await kept(store, calendar);
        for (const entry of read) {
          const value = (name: string) => entry.kept?.find((property) => property.name === name)?.value;
          const description = value("DESCRIPTION"), location = value("LOCATION");
          const known = await store.eventByUid(context.workspace, calendar.id, entry.series.uid);
          const at = now();
          const fromSource = {
            series: entry.series, title: entry.summary ?? "", busy: value("TRANSP")?.toUpperCase() !== "TRANSPARENT", visibility: visibilityOf(value("CLASS")),
            ...(description ? { description: unescapeText(description) } : {}), ...(location ? { location: unescapeText(location) } : {}),
            source: { ...(entry.sourceTimeZone ? { timeZone: entry.sourceTimeZone } : {}), ...(entry.kept ? { kept: entry.kept } : {}), ...(entry.keptComponents ? { keptComponents: entry.keptComponents } : {}) },
            ...seriesBounds(entry.series),
          };
          if (known) {
            // The same event again: it is updated in place, with its id and its attendees, never doubled (GLB-031).
            const { description: _description, location: _location, ...rest } = known;
            const next: EventRecord = { ...rest, ...fromSource, version: known.version + 1, updatedAt: at };
            await store.putEvent(next);
            updated.push(next.id);
            await publish(context, calendarEvents.eventUpdated.type, next, { event: next.id, version: next.version, scope: "all", imported: true });
          } else {
            const record: EventRecord = { id: randomUUID(), workspace: context.workspace, calendar: calendar.id, attendees: [], attachments: [], ...fromSource, version: 1, createdBy: context.actor.id, createdAt: at, updatedAt: at };
            await store.putEvent(record);
            created.push(record.id);
            await publish(context, calendarEvents.eventCreated.type, record, { event: record.id, version: 1, imported: true });
          }
        }
      });
      return { created, updated, differences };
    }),
    capability<{ calendar: string }>(ops.exportEvents, async (input, context) => {
      const { calendar } = await access.require(context, input.calendar, "read");
      const records = await repository.events(context.workspace, [calendar.id], EARLIEST, LATEST);
      records.sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
      return { ics: exportICalendar(records.map(exported), { productId: "-//Open Workspace//Calendar//EN", stamp: time.now() }), events: records.length };
    }),
    // Free and busy is granted calendar by calendar (AGP-025): the call acts on each calendar it names and on each
    // named person's own, so an app's item on one calendar lets through a question about that calendar and no other.
    // Whether the caller may see a calendar's free and busy at all is still answered below, calendar by calendar.
    { resources: (input: { people?: string[]; calendars?: string[] }, context: ExecutionContext) => ({
      targets: [...new Set([...(input.people ?? []).map(primaryId), ...input.calendars ?? []])].map(id => ({ workspace: context.workspace, type: CALENDAR, id })), uses: [],
    }), ...capability<{ people?: string[]; calendars?: string[]; from: Instant; to: Instant; timeZone?: TimeZoneId }>(ops.freeBusy, async (input, context) => {
      const { from, to } = range(input);
      const viewerZone = zoneOf(input.timeZone, context);
      const targets = [...new Set([...(input.people ?? []).map(primaryId), ...input.calendars ?? []])];
      if (!targets.length) invalid("Name the people or the calendars to ask about.");
      const wlOn = await options.workingLocationEnabled?.(context.workspace) ?? true;
      const peopleIds = targets.map(primaryOwner).filter((id): id is string => Boolean(id));
      const wlDates = wlOn && peopleIds.length > 0 && to - from <= 90 * DAY
        ? dateList(dateOf(time.toLocal(instant(from), viewerZone)), dateOf(time.toLocal(instant(Math.max(from, to - 1)), viewerZone)))
        : [];
      const [wlRows, wlBuildings] = wlDates.length > 0
        ? await Promise.all([repository.workLocations(context.workspace, peopleIds, wlDates), repository.buildings(context.workspace)])
        : [[], []];
      const bldMap = new Map(wlBuildings.map((b) => [b.id, b]));
      const answers = [];
      for (const id of targets) {
        const person = primaryOwner(id);
        const data = await readAvailability(context, id, from, to, viewerZone, false);
        if (!data) { answers.push({ calendar: id, ...(person ? { person } : {}), error: "unavailable" }); continue; }
        const { busy: merged, hours, rules } = data;
        const locs = person && wlDates.length > 0
          ? resolvePersonWorkLocations(wlRows.filter((r) => r.person === person), wlDates, bldMap)
          : [];
        answers.push({
          calendar: id, ...(person ? { person } : {}), busy: merged.map(([start, end]) => ({ start: instant(start), end: instant(end) })),
          ...(hours && rules ? { workingHours: { calendar: hours.id, version: hours.version, timeZone: rules.rules.timeZone, workingDays: rules.rules.workingDays, hours: rules.rules.hours } } : {}),
          ...(locs.length > 0 ? { workingLocations: locs } : {}),
        });
      }
      return { from: instant(from), to: instant(to), calendars: answers };
    }) } as Capability,
    capability<{ calendar: string }>(ops.listAccess, async (input, context) => {
      const { calendar } = await access.require(context, input.calendar, "manage");
      return accessList(context, calendar);
    }),
    capability<{ calendar: string; subject: { kind: "user" | "group" | "organization.audience"; id: string }; level: AccessLevel }>(ops.share, async (input, context) => {
      const { calendar } = await access.require(context, input.calendar, "manage");
      const authorization = access.authorization;
      if (!authorization) throw new WorkspaceError("unavailable", "Sharing calendars needs the authorization module, which this server does not run.");
      if (calendar.googleSync) throw new WorkspaceError("forbidden", "A synchronized private calendar cannot be shared.");
      if (input.subject.kind === "user" && input.subject.id === calendar.owner) throw new WorkspaceError("conflict", "That is the calendar's owner, who has every access already.");
      const stored = await repository.atomically((store) => kept(store, calendar));
      const before = await accessList(context, stored);
      const had = before.entries.find((entry) => entry.subject.kind === input.subject.kind && entry.subject.id === input.subject.id);
      const ref = (type: string) => ({ workspace: context.workspace, type, id: calendar.id });
      if (input.level === "freeBusy") {
        await authorization.grant(context, ref(FREE_BUSY), input.subject, "viewer");
        if (had && had.level !== "freeBusy") await authorization.revoke(context, ref(CALENDAR), input.subject);
      } else {
        await authorization.grant(context, ref(CALENDAR), input.subject, roleOfLevel[input.level]);
        if (had?.level === "freeBusy") await authorization.revoke(context, ref(FREE_BUSY), input.subject);
      }
      await publish(context, calendarEvents.accessChanged.type, { calendar: calendar.id }, { subject: input.subject, level: input.level });
      return accessList(context, stored);
    }),
    capability<{ calendar: string; subject: { kind: "user" | "group" | "organization.audience"; id: string } }>(ops.unshare, async (input, context) => {
      const own = input.subject.kind === "user" && input.subject.id === context.actor.id;
      const calendar = own ? await access.calendar(context.workspace, input.calendar) : (await access.require(context, input.calendar, "manage")).calendar;
      const authorization = access.authorization;
      if (!calendar || !authorization) throw new WorkspaceError("not_found", "There is no such calendar, or it is not shared with you.");
      const ref = (type: string) => ({ workspace: context.workspace, type, id: calendar.id });
      for (const type of [CALENDAR, FREE_BUSY]) {
        const listed = own ? undefined : await authorization.access(context, ref(type));
        if (listed && !listed.grants.some((grant) => !grant.inherited && grant.subject.kind === input.subject.kind && "id" in grant.subject && grant.subject.id === input.subject.id)) continue;
        await authorization.revoke(context, ref(type), input.subject).catch((problem: unknown) => { if (!own) throw problem; });
      }
      await publish(context, calendarEvents.accessChanged.type, { calendar: calendar.id }, { subject: input.subject });
      if (own) return { calendar: calendar.id, owner: { id: calendar.owner }, organization: calendar.organization, entries: [] };
      return accessList(context, calendar);
    }),
  ];
}
