import type { ExecutionContext } from "@open-workspace/core/context";
import type { PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import type { NotificationParam, NotificationRequest } from "@open-workspace/core/notification";
import type { EventTime } from "@open-workspace/intl/recurrence";
import { epochMilliseconds, type ITimeService } from "@open-workspace/intl/time";
import type { LocalizationResolver } from "@open-workspace/server-core/localization";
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
 */

/** What the calendar tells, by language: English complete and Chinese beside it (GLB-021). */
export const invitationTexts = {
  "en-US": {
    "calendar.invitation.new": "{actor} invited you to {hasTitle, select, yes {“{title}”} other {an event}}",
    "calendar.invitation.changed": "{actor} changed the time of {hasTitle, select, yes {“{title}”} other {an event}}",
    "calendar.invitation.cancelled": "{actor} cancelled {hasTitle, select, yes {“{title}”} other {an event}}",
    "calendar.invitation.when": "{allDay, select, yes {{start}, all day} other {{start}}}{repeats, select, yes {, repeating} other {}}",
  },
  "zh-CN": {
    "calendar.invitation.new": "{actor}邀请您参加{hasTitle, select, yes {“{title}”} other {一个活动}}",
    "calendar.invitation.changed": "{actor}更改了{hasTitle, select, yes {“{title}”} other {一个活动}}的时间",
    "calendar.invitation.cancelled": "{actor}取消了{hasTitle, select, yes {“{title}”} other {一个活动}}",
    "calendar.invitation.when": "{allDay, select, yes {{start}，全天} other {{start}}}{repeats, select, yes {，重复} other {}}",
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
  /** Takes back the invitations to an event nobody has read yet, as when it is cancelled. */
  withdraw(context: ExecutionContext, event: string): Promise<void>;
}

const NOON = "T12:00:00";
const LENIENT = { skipped: "shiftForward", repeated: "earlier" } as const;

export function createInvitations(options: { notifications: Notifications; time: ITimeService; resolve?: LocalizationResolver }): Invitations {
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

  const keyOf = (kind: InvitationKind, event: InvitedEvent) =>
    kind === "new" ? `calendar:${event.id}:invited` : kind === "changed" ? `calendar:${event.id}:changed:${event.version}` : `calendar:${event.id}:cancelled`;

  return {
    async prepare(context, kind, event, recipients) {
      const people = [...new Set(recipients)].filter((person) => person !== context.actor.id);
      if (!people.length) return async () => {};
      const groups = await zonesOf(context.workspace, people);
      // Everyone reads one instant when the event has one; only dates and floating times need a group per zone.
      const shared = event.time.kind === "zoned" || event.time.kind === "instant";
      const requests: NotificationRequest[] = [];
      for (const [zone, group] of shared ? [[[...groups.keys()][0], people] as const] : [...groups.entries()]) {
        const { start, date } = startFor(event.time, zone);
        requests.push({
          recipients: [...group], app: "calendar", category: "invitation", key: keyOf(kind, event), actor: context.actor.id,
          resource: { type: "calendar.event", id: event.id }, link: `/#/calendar/day/${date}`,
          title: { id: `calendar.invitation.${kind}`, params: { actor: { person: context.actor.id }, title: event.title, hasTitle: event.title ? "yes" : "no" } },
          body: { id: "calendar.invitation.when", params: { start, allDay: event.time.kind === "allDay" ? "yes" : "no", repeats: event.repeats ? "yes" : "no" } },
          // Nothing is pushed to a phone about an event that is already over.
          ...(event.time.kind === "instant" ? { expiresAt: epochMilliseconds(event.time.end) } : {}),
        });
      }
      return async () => { for (const request of requests) await notifications.notify(context, request); };
    },
    withdraw: (context, event) => notifications.withdraw(context, `calendar:${event}:invited`),
  };
}
