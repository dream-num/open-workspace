import { atLeastAccess, type AccessLevel, type CalendarShare, type SharedAccess } from "@open-workspace/calendar-contracts";
import type { Role, Subject } from "@open-workspace/core/access";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Authorization, Placement } from "@open-workspace/server-core/authorization";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { CalendarRepository, StoredCalendar } from "./repository.ts";

/*
 * Who may do what with a calendar (COM-07, AUTH-13, AT-36). The authorization service answers it, as it does for
 * every module, over two types of resource: `calendar.calendar` for what is in it (a viewer sees every detail, an
 * editor makes changes to events, a manager also shares it) and `calendar.freebusy` for when it is busy, which
 * anyone with a role on the calendar has too. What the organization's members see unless they have more is the
 * calendar's own setting, given as a role from the calendar itself. A guest of the organization never gets it.
 *
 * Without the authorization service, which only a server for tests leaves out, a calendar is its owner's and the
 * organization's setting alone.
 */

export const CALENDAR = "calendar.calendar";
export const FREE_BUSY = "calendar.freebusy";

const levelOfRole = (role: Role | undefined): AccessLevel => role === "manager" ? "manage" : role === "editor" ? "edit" : role ? "details" : "none";
const grantOf: Record<SharedAccess, { type: string; role: Role }> = {
  freeBusy: { type: FREE_BUSY, role: "viewer" }, details: { type: CALENDAR, role: "viewer" }, edit: { type: CALENDAR, role: "editor" }, manage: { type: CALENDAR, role: "manager" },
};
const member = (context: ExecutionContext) => Boolean(context.role && context.role !== "guest");

export interface CalendarAccess {
  /** What the caller may do with each calendar: `none` for one they may not even know is busy. */
  levels(context: ExecutionContext, calendars: StoredCalendar[]): Promise<Map<string, AccessLevel>>;
  level(context: ExecutionContext, calendar: StoredCalendar): Promise<AccessLevel>;
  /** Refuses unless the caller has at least `needed`, saying no more than that the calendar is not theirs to see when they have nothing. */
  require(context: ExecutionContext, calendar: StoredCalendar, needed: AccessLevel): Promise<AccessLevel>;
  /** Who has access beside the owner. For those who manage it. */
  shares(context: ExecutionContext, calendar: StoredCalendar): Promise<CalendarShare[]>;
  /** Gives a person or a group access, or takes it away with `none`. For those who manage it. */
  share(context: ExecutionContext, calendar: StoredCalendar, subject: { kind: "user" | "group"; id: string }, access: SharedAccess | "none"): Promise<CalendarShare[]>;
  /** The calendars shared with the caller by name, by a group or with all members. */
  sharedWithMe(context: ExecutionContext): Promise<string[]>;
  forget(workspace: string, id: string): Promise<void>;
}

export function calendarAccess(repository: CalendarRepository, authorization: Authorization | undefined, memberships: Memberships | undefined): CalendarAccess {
  const ownerOf = (context: ExecutionContext, calendar: StoredCalendar) => calendar.owner.id === context.actor.id;
  const placementsOf = (calendars: StoredCalendar[], boundary: (calendar: StoredCalendar) => Placement["boundary"]) =>
    new Map(calendars.map((calendar) => [calendar.id, { owner: calendar.owner.id, parents: [], ...(boundary(calendar) ? { boundary: boundary(calendar) } : {}) } satisfies Placement]));
  // Members see what the calendar's setting gives them; its owner is its owner, with no boundary in the way.
  const calendarBoundary = (context: ExecutionContext) => (calendar: StoredCalendar) =>
    !ownerOf(context, calendar) && member(context) && calendar.organizationAccess === "details" ? { id: calendar.id, role: "viewer" as Role } : undefined;
  async function calendarRoles(context: ExecutionContext, calendars: StoredCalendar[]) {
    if (!authorization) return new Map<string, Role>();
    const reach = await authorization.reach(context, CALENDAR, placementsOf(calendars, calendarBoundary(context)));
    return new Map([...reach].map(([id, found]) => [id, found.role]));
  }
  if (authorization) {
    authorization.register({
      type: CALENDAR,
      async resolve(workspace, ids, context) {
        return placementsOf(await repository.calendars(workspace, ids), calendarBoundary(context));
      },
    });
    authorization.register({
      type: FREE_BUSY,
      async resolve(workspace, ids, context) {
        const calendars = await repository.calendars(workspace, ids);
        const roles = await calendarRoles(context, calendars.filter((calendar) => !ownerOf(context, calendar)));
        // A role on the calendar sees when it is busy too, and shares that as it shares the rest.
        return placementsOf(calendars, (calendar) => {
          if (ownerOf(context, calendar)) return undefined;
          const role = roles.get(calendar.id) ?? (member(context) && calendar.organizationAccess !== "none" ? "viewer" : undefined);
          return role ? { id: calendar.id, role } : undefined;
        });
      },
    });
  }

  const access: CalendarAccess = {
    async levels(context, calendars) {
      const levels = new Map<string, AccessLevel>();
      const others = calendars.filter((calendar) => !ownerOf(context, calendar));
      for (const calendar of calendars) if (ownerOf(context, calendar)) levels.set(calendar.id, "owner");
      if (!authorization) {
        for (const calendar of others) levels.set(calendar.id, member(context) ? calendar.organizationAccess : "none");
        return levels;
      }
      const roles = await calendarRoles(context, others);
      const rest = others.filter((calendar) => !roles.has(calendar.id));
      const busy = rest.length ? await authorization.reach(context, FREE_BUSY, placementsOf(rest, (calendar) =>
        member(context) && calendar.organizationAccess !== "none" ? { id: calendar.id, role: "viewer" as Role } : undefined)) : new Map();
      for (const calendar of others) levels.set(calendar.id, roles.has(calendar.id) ? levelOfRole(roles.get(calendar.id)) : busy.has(calendar.id) ? "freeBusy" : "none");
      return levels;
    },
    async level(context, calendar) {
      return (await access.levels(context, [calendar])).get(calendar.id) ?? "none";
    },
    async require(context, calendar, needed) {
      const level = await access.level(context, calendar);
      if (level === "none") throw new WorkspaceError("not_found", "There is no such calendar, or it has not been shared with you.");
      if (!atLeastAccess(level, needed)) {
        const what = needed === "details" ? "You can see only when this calendar is busy, not its events. Ask for its free and busy time with calendar.freebusy.query."
          : needed === "edit" ? "You can see this calendar's events but not change them."
          : "Only those who manage this calendar's sharing can do that.";
        throw new WorkspaceError("forbidden", what);
      }
      return level;
    },
    async shares(context, calendar) {
      await access.require(context, calendar, "manage");
      if (!authorization) return [];
      const ref = (type: string) => ({ workspace: context.workspace, type, id: calendar.id });
      const [details, busy] = await Promise.all([authorization.access(context, ref(CALENDAR)), authorization.access(context, ref(FREE_BUSY))]);
      const found = new Map<string, CalendarShare>();
      const keep = (subject: Subject, level: SharedAccess) => {
        if (subject.kind === "members") return;
        const key = `${subject.kind}:${subject.id}`;
        if (!found.has(key) || atLeastAccess(level, found.get(key)!.access)) found.set(key, { subject: { kind: subject.kind, id: subject.id }, access: level });
      };
      for (const grant of busy.grants) if (!grant.inherited) keep(grant.subject, "freeBusy");
      for (const grant of details.grants) if (!grant.inherited) keep(grant.subject, levelOfRole(grant.role) as SharedAccess);
      const people = await memberships?.people(context.workspace, [...found.values()].filter((entry) => entry.subject.kind === "user").map((entry) => entry.subject.id)) ?? [];
      return [...found.values()].map((entry) => {
        const name = people.find((person) => person.id === entry.subject.id)?.name;
        return name && entry.subject.kind === "user" ? { ...entry, subject: { ...entry.subject, name } } : entry;
      }).sort((left, right) => (left.subject.name ?? left.subject.id).localeCompare(right.subject.name ?? right.subject.id));
    },
    async share(context, calendar, subject, level) {
      await access.require(context, calendar, "manage");
      if (!authorization) throw new WorkspaceError("not_configured", "Calendars cannot be shared on this server: it has no authorization service.");
      if (subject.kind === "user" && subject.id === calendar.owner.id) throw new WorkspaceError("conflict", "That is the calendar's owner, who has every access already.");
      const ref = (type: string) => ({ workspace: context.workspace, type, id: calendar.id });
      const wanted = level === "none" ? undefined : grantOf[level];
      // One grant per subject: the other type's goes, so a person is never both free and busy only and more.
      for (const type of [CALENDAR, FREE_BUSY]) if (type !== wanted?.type) await authorization.revoke(context, ref(type), subject);
      if (wanted) await authorization.grant(context, ref(wanted.type), subject, wanted.role);
      return access.shares(context, calendar);
    },
    async sharedWithMe(context) {
      if (!authorization) return [];
      const [details, busy] = await Promise.all([authorization.sharedWith(context, CALENDAR), authorization.sharedWith(context, FREE_BUSY)]);
      return [...new Set([...details, ...busy])];
    },
    async forget(workspace, id) {
      await authorization?.forget(workspace, CALENDAR, [id]);
      await authorization?.forget(workspace, FREE_BUSY, [id]);
    },
  };
  return access;
}
