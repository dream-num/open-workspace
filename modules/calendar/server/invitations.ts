import type { ExecutionContext } from "@open-workspace/core/context";
import type { PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import type { NotificationMail, NotificationParam, NotificationRequest } from "@open-workspace/core/notification";
import { writeItip, type ItipParty } from "@open-workspace/intl/icalendar";
import type { EventSeries, EventTime } from "@open-workspace/intl/recurrence";
import { epochMilliseconds, instant, type ITimeService } from "@open-workspace/intl/time";
import type { LocalizationResolver } from "@open-workspace/server-core/localization";
import type { Person } from "@open-workspace/server-core/memberships";
import type { Notifications } from "@open-workspace/server-core/notifications";

/*
 * Invitations told to each invitee (G7; GLB-025, GLB-028, GAT-12). The calendar never writes a sentence for anyone: it
 * hands the notifications module a message of its own catalog with typed parameters, and each recipient reads it in
 * their language, their format region and their time zone, with the event's own time and zone named where it reads
 * differently. The event is the same for all of them and nothing is written into it.
 *
 * Each notification has a business key, so a retry, a change that does not move the event, or the same change told
 * twice tells nobody twice: `calendar:<event>:invited` once per invitee for good, `calendar:<event>:changed:<version>`
 * once per change of time, `calendar:<event>:cancelled` once. A person added later is told under the first key, which
 * they have not been told under yet.
 *
 * A time with a zone, or an instant, is one instant for everyone and is rendered for each reader. A date has no zone
 * (GLB-029) and a floating time is on each reader's own clock, so for those the recipients are grouped by the zone
 * their settings resolve to, and each group is given the moment that reads as that date or that wall clock there.
 *
 * Each goes by mail too (G7), which the notifications module writes for each recipient in their own terms, with the
 * iTIP object a mail program adds and answers (RFC 5546): a request, or a cancellation, of the whole event or of one
 * occurrence named by RECURRENCE-ID. Someone invited to one occurrence, and the change or the cancellation of one,
 * are told of that occurrence only, under keys of their own: `calendar:<event>:invited:<occurrence>`,
 * `calendar:<event>:cancelled:<occurrence>`.
 */

/** What the calendar tells, by language: English complete and Chinese beside it (GLB-021). */
export const invitationTexts = {
  "en-US": {
    "calendar.reconnect.title": "Reconnect {calendar}",
    "calendar.reconnect.body": "Sync for {account} is paused. Sign in again to resume it.",
    "calendar.syncConflict.paused": "Sync paused · {named, select, yes {{title}} other {Untitled meeting}}",
    "calendar.syncConflict.address": "{dated, select, yes {Occurrence {occurrence}. } other {}}Add an email address for each invited workspace member to sync this meeting.",
    "calendar.syncConflict.roster": "{dated, select, yes {Occurrence {occurrence}. } other {}}Google returned a partial guest list. Update the guests in Google Calendar.",
    "calendar.syncConflict.recurrence": "{dated, select, yes {Occurrence {occurrence}. } other {}}OWS cannot import this repeat rule. Review the series in Google Calendar.",
    "calendar.syncConflict.title": "Calendar sync conflict · {named, select, yes {{title}} other {Untitled meeting}}",
    "calendar.syncConflict.body": "{dated, select, yes {Occurrence {occurrence}. } other {}}OWS and Google Calendar have different edits. Both copies are preserved. Other meetings continue to sync.",
    "calendar.reminder.title": "{named, select, yes {{title}} other {Calendar event}}",
    "calendar.reminder.when": "{allDay, select, yes {All day on {start}} other {Starts {start}}}",
    "calendar.invitation.new": "{actor} invited you to {hasTitle, select, yes {“{title}”} other {an event}}",
    "calendar.invitation.changed": "{actor} changed the time of {hasTitle, select, yes {“{title}”} other {an event}}",
    "calendar.invitation.cancelled": "{actor} cancelled {hasTitle, select, yes {“{title}”} other {an event}}",
    "calendar.invitation.when": "{allDay, select, yes {{start}, all day} other {{start}}}{repeats, select, yes {, repeating} other {}}",
    "calendar.invitation.newOccurrence": "{actor} invited you to one occurrence of {hasTitle, select, yes {“{title}”} other {an event}}",
    "calendar.invitation.changedOccurrence": "{actor} changed the time of one occurrence of {hasTitle, select, yes {“{title}”} other {an event}}",
    "calendar.invitation.cancelledOccurrence": "{actor} cancelled one occurrence of {hasTitle, select, yes {“{title}”} other {an event}}",
  },
  "zh-CN": {
    "calendar.reconnect.title": "请重新授权 {calendar}",
    "calendar.reconnect.body": "{account} 的同步已暂停。点击此提醒重新授权即可恢复同步。",
    "calendar.syncConflict.paused": "同步已暂停 · {named, select, yes {{title}} other {无标题会议}}",
    "calendar.syncConflict.address": "{dated, select, yes {原定时间 {occurrence}。} other {}}请为每位受邀的工作区成员补充邮箱，以继续同步这场会议。",
    "calendar.syncConflict.roster": "{dated, select, yes {原定时间 {occurrence}。} other {}}Google 只返回了部分来宾，请在 Google 日历中更新来宾名单。",
    "calendar.syncConflict.recurrence": "{dated, select, yes {原定时间 {occurrence}。} other {}}OWS 无法导入这条重复规则，请在 Google 日历中查看该系列会议。",
    "calendar.syncConflict.title": "日历同步冲突 · {named, select, yes {{title}} other {无标题会议}}",
    "calendar.syncConflict.body": "{dated, select, yes {原定时间 {occurrence}。} other {}}OWS 和 Google 日历各有修改，两边的版本均已保留。其他会议会继续同步。",
    "calendar.reminder.title": "{named, select, yes {{title}} other {日程提醒}}",
    "calendar.reminder.when": "{allDay, select, yes {{start}，全天} other {{start}开始}}",
    "calendar.invitation.new": "{actor}邀请您参加{hasTitle, select, yes {“{title}”} other {一个活动}}",
    "calendar.invitation.changed": "{actor}更改了{hasTitle, select, yes {“{title}”} other {一个活动}}的时间",
    "calendar.invitation.cancelled": "{actor}取消了{hasTitle, select, yes {“{title}”} other {一个活动}}",
    "calendar.invitation.when": "{allDay, select, yes {{start}，全天} other {{start}}}{repeats, select, yes {，重复} other {}}",
    "calendar.invitation.newOccurrence": "{actor}邀请您参加{hasTitle, select, yes {“{title}”} other {一个活动}}中的一次",
    "calendar.invitation.changedOccurrence": "{actor}更改了{hasTitle, select, yes {“{title}”} other {一个活动}}中一次的时间",
    "calendar.invitation.cancelledOccurrence": "{actor}取消了{hasTitle, select, yes {“{title}”} other {一个活动}}中的一次",
  },
};

export type InvitationKind = "new" | "changed" | "cancelled";

/** What an invitation is about: the event as it is after the change, never a copy kept anywhere. */
export interface InvitedEvent {
  id: string;
  title: string;
  /** The time of its first occurrence, or of the one occurrence that changed. */
  time: EventTime;
  repeats: boolean;
  version: number;
  /** One occurrence only, by the start its rule gave it: the invitation, the change or the cancellation is of that one. */
  recurrenceId?: string;
  /** For the iTIP object sent by mail: the series, who organizes it and who is invited to what is told. */
  series?: EventSeries;
  organizer?: string;
  attendees?: string[];
  privateRoster?: boolean;
  description?: string;
  location?: string;
}

/** Tells, inside the change's own transaction, what `prepare` worked out before it. */
export type Telling = () => Promise<void>;

export interface Invitations {
  /**
   * Works out, before the change is kept, what each recipient is told: their zone is read here, outside the change's
   * transaction. The answer tells them when it is called inside it, so the notification is kept with the change or
   * not at all.
   */
  prepare(context: ExecutionContext, kind: InvitationKind, event: InvitedEvent, recipients: string[]): Promise<Telling>;
  /** Takes back the invitations to an event, or to one occurrence of it, that nobody has read yet, as when it is cancelled. */
  withdraw(context: ExecutionContext, event: string, recurrenceId?: string): Promise<void>;
}

const NOON = "T12:00:00";
const LENIENT = { skipped: "shiftForward", repeated: "earlier" } as const;

export function createInvitations(options: {
  notifications: Notifications; time: ITimeService; resolve?: LocalizationResolver;
  /** Who people are, with their addresses, for the iTIP object's organizer and attendees. Without it, mail carries the text alone. */
  people?: (workspace: string, ids: string[]) => Promise<Person[]>;
}): Invitations {
  const { notifications, time } = options;

  /** The zone each person reads in, as their settings resolve it; UTC for someone nothing resolves for. */
  async function zonesOf(workspace: string, people: string[]): Promise<Map<TimeZoneId, string[]>> {
    const groups = new Map<TimeZoneId, string[]>();
    for (const person of people) {
      const zone = options.resolve ? (await options.resolve({ workspace, user: person }).catch(() => undefined))?.timeZone ?? "UTC" : "UTC";
      groups.set(zone, [...groups.get(zone) ?? [], person]);
    }
    return groups;
  }

  /** The start as a parameter for readers in `zone`, and the date it falls on there, for the link. */
  function startFor(at: EventTime, zone: TimeZoneId): { start: NotificationParam; date: PlainDate } {
    if (at.kind === "instant") return { start: { instant: at.start, style: "dateTime" }, date: time.toLocal(at.start, zone).slice(0, 10) };
    if (at.kind === "zoned") {
      const instant = time.toInstant(at.start, at.timeZone, at.dst).instant ?? time.toInstant(at.start, at.timeZone, LENIENT).instant!;
      return { start: { instant, timeZone: at.timeZone, style: "dateTime" }, date: time.toLocal(instant, zone).slice(0, 10) };
    }
    if (at.kind === "floating") {
      // The same wall clock for everyone: the moment it shows in this group's zone.
      const instant = time.toInstant(at.start, zone, LENIENT).instant!;
      return { start: { instant, style: "dateTime" }, date: at.start.slice(0, 10) };
    }
    // A date is the same date for everyone: noon of it in this group's zone reads as that date there (GLB-029).
    return { start: { instant: time.toInstant(at.start + NOON, zone, LENIENT).instant!, style: "date" }, date: at.start };
  }

  const occurrence = (event: InvitedEvent) => event.recurrenceId ? `:${event.recurrenceId}` : "";
  const keyOf = (kind: InvitationKind, event: InvitedEvent) =>
    kind === "new" ? `calendar:${event.id}:invited${occurrence(event)}` : kind === "changed" ? `calendar:${event.id}:changed:${event.version}` : `calendar:${event.id}:cancelled${occurrence(event)}`;

  /** Resolve the addresses once, even when the invitation needs a separate iTIP object per reader. */
  async function invitationsFor(context: ExecutionContext, kind: InvitationKind, event: InvitedEvent, recipients: string[]) {
    const { series } = event;
    if (!series || !options.people) return undefined;
    const organizer = event.organizer ?? context.actor.id;
    const invited = [...new Set([...event.attendees ?? [], ...recipients])].filter((person) => person !== organizer);
    const known = new Map((await options.people(context.workspace, [organizer, ...invited]).catch(() => [])).map((person) => [person.id, person]));
    const party = (id: string): ItipParty | undefined => {
      const person = known.get(id);
      return person?.email ? { address: person.email, name: person.name } : undefined;
    };
    const from = party(organizer);
    if (!from) return undefined;
    const method = kind === "cancelled" ? "CANCEL" : "REQUEST";
    const render = (ids: string[]): NotificationMail["calendar"] => ({
      method,
      content: writeItip({
        method, productId: "-//Open Workspace//Calendar//EN", stamp: instant(epochMilliseconds(time.now())), series,
        ...(event.recurrenceId ? { recurrenceId: event.recurrenceId, time: event.time } : {}), sequence: event.version,
        summary: event.title, ...(event.description ? { description: event.description } : {}), ...(event.location ? { location: event.location } : {}),
        organizer: from, attendees: ids.flatMap((id) => party(id) ?? []),
      }),
    });
    if (event.privateRoster) return (id: string) => render([id]);
    const calendar = render(invited);
    return () => calendar;
  }

  return {
    async prepare(context, kind, event, recipients) {
      const people = [...new Set(recipients)].filter((person) => person !== context.actor.id);
      if (!people.length) return async () => {};
      const groups = await zonesOf(context.workspace, people);
      const invitation = await invitationsFor(context, kind, event, people);
      const title = event.recurrenceId ? `calendar.invitation.${kind}Occurrence` : `calendar.invitation.${kind}`;
      // Everyone reads one instant when the event has one; only dates and floating times need a group per zone.
      const shared = event.time.kind === "zoned" || event.time.kind === "instant";
      const requests: NotificationRequest[] = [];
      const batches = shared && !event.privateRoster ? [[[...groups.keys()][0], people] as const] : [...groups.entries()];
      for (const [zone, group] of batches) {
        const { start, date } = startFor(event.time, zone);
        for (const batch of event.privateRoster ? group.map(id => [id]) : [group]) {
          const calendar = invitation?.(batch[0]);
          requests.push({
            recipients: batch, app: "calendar", category: "invitation", key: keyOf(kind, event), actor: context.actor.id,
            // A cancellation belongs to the former invitee even when the event no longer exists.
            ...(kind === "cancelled" ? {} : { resource: { type: "calendar.event", id: event.id } }),
            link: `/#/calendar/day/${date}`,
            title: { id: title, params: { actor: { person: context.actor.id }, title: event.title, hasTitle: event.title ? "yes" : "no" } },
            body: { id: "calendar.invitation.when", params: { start, allDay: event.time.kind === "allDay" ? "yes" : "no", repeats: event.repeats && !event.recurrenceId ? "yes" : "no" } },
            // Nothing is pushed to a phone about an event that is already over.
            ...(event.time.kind === "instant" ? { expiresAt: epochMilliseconds(event.time.end) } : {}),
            mail: calendar ? { calendar } : {},
          });
        }
      }
      return async () => { for (const request of requests) await notifications.notify(context, request); };
    },
    withdraw: (context, event, recurrenceId) => notifications.withdraw(context, `calendar:${event}:invited${recurrenceId ? `:${recurrenceId}` : ""}`),
  };
}
