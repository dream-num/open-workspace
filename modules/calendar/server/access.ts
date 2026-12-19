import { scheduleProjectId } from "@open-workspace/core/projects";
import type { ProjectSchedule, ProjectSchedules } from "@open-workspace/server-core/projects";
import { EVENT_RESOURCE_TYPE } from "@open-workspace/calendar-contracts/event";
import { personInPerson } from "@open-workspace/core/agent-delegation";
import type { Role, Subject } from "@open-workspace/core/access";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Authorization, Placement } from "@open-workspace/server-core/authorization";
import { reminderResource, type AccessLevel } from "./definitions.ts";
import { inviteesOf, type CalendarRecord, type CalendarRepository, type EventRecord } from "./repository.ts";

/*
 * Who may do what with a calendar (COM-07, AUTH-13), answered by the authorization service as Drive's files are.
 * Google Calendar shares a calendar at four levels, and they are three different answers, never one inferred from
 * another (the module's rules):
 *
 * - `calendar.freebusy`, by the calendar's id: a viewer there sees when it is busy and nothing else. Sharing for free
 *   and busy only is a grant here. Whoever has any role on the calendar itself has the same role here.
 * - `calendar.calendar`: a viewer reads every event's details, an editor changes events, a manager also shares it.
 *   Its owner manages it.
 * - `calendar.event`, by the event's id: what the caller has on its calendar, and a viewer's role for whoever it
 *   invites. An invitation reaches the event, and nothing it links: a linked file is checked as a file, by Drive.
 *
 * What every member of the organization sees of a calendar is the calendar's own setting (`organization`), as Google
 * Workspace's "Make available for your organization", read here rather than kept as a grant: guests are not members.
 */

export const CALENDAR = "calendar.calendar";
export const FREE_BUSY = "calendar.freebusy";
export const EVENT = EVENT_RESOURCE_TYPE;

export const roleOfLevel: Record<Exclude<AccessLevel, "freeBusy">, Role> = { read: "viewer", write: "editor", manage: "manager" };
export function levelOfRole(role: Role | undefined): Exclude<AccessLevel, "freeBusy"> | undefined {
  return role === "manager" ? "manage" : role === "editor" ? "write" : role === "viewer" || role === "commenter" ? "read" : undefined;
}
const rankOf = (level: AccessLevel | undefined) => level === undefined ? -1 : ["freeBusy", "read", "write", "manage"].indexOf(level);
export const atLeast = (level: AccessLevel | undefined, needed: AccessLevel) => rankOf(level) >= rankOf(needed);

export function hidesDetails(record: EventRecord, reach: { level?: AccessLevel; invited: boolean }, person: string): boolean {
  return record.visibility === "private" && reach.level === "read" && !reach.invited && !record.attendees.includes(person);
}

/** A person's own calendar: `primary:<id>`. It exists for every member, kept once it is first changed. */
export const primaryId = (person: string) => `primary:${person}`;
export const primaryOwner = (id: string) => id.startsWith("primary:") ? id.slice("primary:".length) : undefined;
/** The color of a person's own events in Google Calendar (docs/ui/calendar.md): Peacock. */
export const DEFAULT_COLOR = "#039be5";

/** A member of the organization, and not a guest: whom the organization's own setting reaches. */
const member = (context: ExecutionContext) => context.role !== undefined && context.role !== "guest";

function calendarPlacement(context: ExecutionContext, found: CalendarRecord): Placement {
  // Read by every member, the calendar has a role for them as from a container; its owner keeps theirs.
  const open = found.organization === "read" && member(context);
  return open
    ? { owner: found.owner, parents: [], boundary: { id: found.id, role: found.owner === context.actor.id ? "manager" : "viewer" } }
    : { owner: found.owner, parents: [] };
}

/** A single-occurrence invitation never confers access to change the series or its guests. */
export function guestActions(context: ExecutionContext, event: EventRecord) {
  if (!event.guestPermissions || event.googleMeeting || !personInPerson(context) || !event.attendees.includes(context.actor.id)) return;
  return event.guestPermissions;
}

function eventPlacement(context: ExecutionContext, event: EventRecord, role?: Role): Placement {
  const invited = !role && inviteesOf(event).includes(context.actor.id);
  if (invited) role = "viewer";
  const hidden = hidesDetails(event, { level: levelOfRole(role), invited }, context.actor.id);
  const guest = guestActions(context, event);
  const reader = role === "viewer" || role === "commenter";
  return { owner: "", parents: [], boundary: { id: event.calendar, readScope: hidden ? "availability" : undefined, ...(role ? { role } : {}), actions: {
    delete: false, trash: false, move: false, share: false,
    ...(reader && guest && (guest.modify || guest.invite) && { edit: true }),
    ...(event.googleMeeting?.organizer === false && { edit: false }),
    ...((hidden || (reader && event.guestPermissions?.seeList === false)) && { list_access: false }),
  } } };
}

export function scheduleCalendar(workspace: string, project: Omit<ProjectSchedule, "members">): CalendarRecord {
  return {
    id: project.id, workspace, name: project.title, owner: project.owner, kind: "team", primary: false,
    color: "#0b8043", organization: "none", version: 0, createdAt: 0, updatedAt: 0,
  };
}

export interface CalendarAccess {
  projects?(): ProjectSchedules | undefined;
  /** The calendar as it is, or a person's own calendar not kept yet; `undefined` when there is none. */
  calendar(workspace: string, id: string): Promise<CalendarRecord | undefined>;
  /** What the caller may do with a calendar, or `undefined` when nothing. */
  level(context: ExecutionContext, calendar: CalendarRecord): Promise<AccessLevel | undefined>;
  /** Refuses unless the caller has at least a level: not found below free and busy, forbidden above it. */
  require(context: ExecutionContext, id: string, needed: AccessLevel): Promise<{ calendar: CalendarRecord; level: AccessLevel }>;
  /** What the caller may do with an event: its calendar's level, or `read` as one it invites. */
  event(context: ExecutionContext, event: EventRecord): Promise<{ level?: AccessLevel; invited: boolean }>;
  /** Visible details for a set of event references, including the viewer's calendar access. */
  readableEvents(context: ExecutionContext, ids: string[]): Promise<{ record: EventRecord; level: AccessLevel }[]>;
  /** Current revisions of local series whose indexed occurrence the caller may read. */
  readableSeries(context: ExecutionContext, ids: string[]): Promise<Map<string, string>>;
  /** The calendars shared with the caller, by grant. */
  sharedWith(context: ExecutionContext): Promise<string[]>;
  authorization?: Authorization;
}

export function calendarAccess(repository: CalendarRepository, authorization: Authorization | undefined, nameOf: (workspace: string, person: string) => Promise<string | undefined>,
  activePerson: (workspace: string, person: string) => Promise<boolean>, projects?: () => ProjectSchedules | undefined): CalendarAccess {
  async function placement(context: ExecutionContext, found: CalendarRecord): Promise<Placement> {
    if (!scheduleProjectId(found.id)) return calendarPlacement(context, found);
    const scope = await projects?.()?.get(context, found.id);
    return { owner: "", parents: [], boundary: { id: found.id, ...(scope ? { role: roleOfLevel[scope.access] } : { hidden: true }) } };
  }
  async function calendar(workspace: string, id: string, context?: ExecutionContext): Promise<CalendarRecord | undefined> {
    if (context && scheduleProjectId(id)) {
      const scope = await projects?.()?.get(context, id);
      if (!scope) return;
      const stored = await repository.calendar(workspace, id);
      return stored ? { ...stored, name: scope.title, owner: scope.owner } : scheduleCalendar(workspace, scope);
    }
    const kept = await repository.calendar(workspace, id);
    if (kept) return kept;
    const owner = primaryOwner(id);
    if (!owner) return undefined;
    const name = await nameOf(workspace, owner);
    if (name === undefined) return undefined;
    return { id, workspace, owner, name, color: DEFAULT_COLOR, primary: true, organization: "freeBusy", version: 0, createdAt: 0, updatedAt: 0 };
  }
  const ref = (workspace: string, type: string, id: string): ResourceRef => ({ workspace, type, id });
  const roleOn = (context: ExecutionContext, type: string, id: string) =>
    authorization!.check(context, ref(context.workspace, type, id), "read").then((reach) => reach.role, () => undefined);

  if (authorization) {
    authorization.register({
      type: reminderResource,
      async resolve(workspace, ids, context) {
        const id = context.actor.id;
        if (context.actor.kind !== "person" || !ids.includes(id) || !await activePerson(workspace, id)) return new Map();
        return new Map([[id, { owner: id, parents: [] }]]);
      },
    });
    authorization.register({
      type: CALENDAR,
      reviewActions: ["read", "edit", "manage_access"],
      async reviewCatalog(context, id) {
        const calendars = id ? [await calendar(context.workspace, id, context)] : await repository.workspaceCalendars(context.workspace);
        const placements = new Map<string, Placement>();
        const names = new Map<string, string>();
        for (const record of calendars) {
          if (!record) continue;
          placements.set(record.id, await placement(context, record));
          names.set(record.id, record.name);
        }
        return { placements, names, organizationRead: true };
      },
      async resolve(workspace, ids, context) {
        const placed = new Map<string, Placement>();
        for (const id of ids) {
          const found = await calendar(workspace, id, context);
          if (found) placed.set(id, await placement(context, found));
        }
        return placed;
      },
    });
    authorization.register({
      type: FREE_BUSY,
      reviewActions: ["read"],
      async reviewCatalog(context, id, _departments, source) {
        const records = id ? [await calendar(context.workspace, id, context)] : await repository.workspaceCalendars(context.workspace);
        const names = new Map<string, string>();
        const placements = new Map<string, Placement>();
        for (const record of records) {
          if (!record) continue;
          const parent = await source(CALENDAR, record.id);
          const org = record.organization !== "none" && member(context);
          const role = parent.role ?? (org ? "viewer" : undefined);
          names.set(record.id, record.name);
          placements.set(record.id, { owner: record.owner, parents: [], boundary: {
            id: record.id, role, readScope: "availability", reviewSource: parent.role ? "parent" : "organization",
          } });
        }
        return { names, placements };
      },
      async resolve(workspace, ids, context) {
        const placed = new Map<string, Placement>();
        for (const id of ids) {
          const found = await calendar(workspace, id, context);
          if (!found) continue;
          // The workspace's own work, such as delivering an event, stands on no calendar role.
          let role = context.actor.kind === "system" ? undefined : await roleOn(context, CALENDAR, id);
          if (!role && found.organization !== "none" && member(context)) role = "viewer";
          placed.set(id, { owner: found.owner, parents: [], boundary: { id, ...(role ? { role } : {}), actions: { delete: false, trash: false, move: false } } });
        }
        return placed;
      },
    });
    authorization.register({
      type: EVENT,
      reviewActions: ["read", "edit", "list_access"],
      async reviewCatalog(context, id, _departments, source, readable) {
        const { workspace, actor } = context;
        const records = id ? [await repository.event(workspace, id)] : [
          ...await repository.events(workspace, await readable(CALENDAR), Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
          ...await repository.invitations(workspace, actor.id, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
        ];
        const names = new Map<string, string>();
        const origins = new Map<string, string>();
        const placements = new Map<string, Placement>();
        for (const event of records) {
          if (!event || names.has(event.id)) continue;
          const parent = await source(CALENDAR, event.calendar);
          const placement = eventPlacement(context, event, parent.role);
          if (placement.boundary) placement.boundary.reviewSource = parent.role ? "parent" : "participant";
          placements.set(event.id, placement);
          names.set(event.id, event.id);
          if (parent.name) origins.set(event.id, parent.name);
        }
        return { names, origins, placements };
      },
      async resolve(workspace, ids, context) {
        const placed = new Map<string, Placement>();
        for (const id of ids) {
          const event = await repository.event(workspace, id);
          if (!event) continue;
          const role = context.actor.kind === "system" ? undefined : await roleOn(context, CALENDAR, event.calendar);
          placed.set(id, eventPlacement(context, event, role));
        }
        return placed;
      },
    });
  }

  async function level(context: ExecutionContext, found: CalendarRecord): Promise<AccessLevel | undefined> {
    if (scheduleProjectId(found.id)) return (await projects?.()?.get(context, found.id))?.access;
    if (!authorization) {
      // Without the authorization module only the owner reaches a calendar, and members see its free and busy.
      if (found.owner === context.actor.id) return "manage";
      return found.organization === "read" && member(context) ? "read" : found.organization === "freeBusy" && member(context) ? "freeBusy" : undefined;
    }
    const role = await roleOn(context, CALENDAR, found.id);
    if (role) return levelOfRole(role);
    return await roleOn(context, FREE_BUSY, found.id) ? "freeBusy" : undefined;
  }

  async function readableEvents(context: ExecutionContext, ids: string[], indexed = false) {
    const rows: EventRecord[] = [];
    const calendars = new Map<string, CalendarRecord | undefined>();
    const unique = [...new Set(ids)];
    const batch = repository.eventsForIndex && unique.length > 1
      ? new Map((await repository.eventsForIndex(context.workspace, unique)).map(entry => [entry.event.id, entry]))
      : undefined;
    for (const id of unique) {
      const row = batch ? batch.get(id)?.event : await repository.event(context.workspace, id);
      if (!row) continue;
      if (!calendars.has(row.calendar)) calendars.set(row.calendar, batch?.get(id)?.calendar ?? await calendar(context.workspace, row.calendar));
      const found = calendars.get(row.calendar);
      if (found && (!indexed || !found.googleSync)) rows.push(row);
    }
    const readable: { record: EventRecord; level: AccessLevel }[] = [];
    if (!rows.length) return readable;
    // Resolve the same placements as the individual checks. A calendar role alone does
    // not authorize an event, and an event grant does not reveal private details.
    const parents = new Map<string, Placement>();
    for (const [id, found] of calendars) if (found && (!indexed || !found.googleSync)) parents.set(id, await placement(context, found));
    const roles = new Map<string, Role>();
    if (authorization) {
      for (const [id, reach] of await authorization.reach(context, CALENDAR, parents)) {
        if (reach.capabilities.canRead) roles.set(id, reach.role);
      }
    } else {
      for (const id of parents.keys()) {
        const access = await level(context, calendars.get(id)!);
        if (access && access !== "freeBusy") roles.set(id, roleOfLevel[access]);
      }
    }
    const placements = new Map<string, Placement>();
    for (const row of rows) {
      const role = context.actor.kind === "system" ? undefined : roles.get(row.calendar);
      placements.set(row.id, eventPlacement(context, row, role));
    }
    const grants = await authorization?.reach(context, EVENT, placements);
    for (const row of rows) {
      const role = roles.get(row.calendar);
      const invited = !role && inviteesOf(row).includes(context.actor.id);
      if (authorization && !grants?.get(row.id)?.capabilities.canRead) continue;
      if (!authorization && !role && !invited) continue;
      if (indexed && invited && !row.attendees.includes(context.actor.id)) continue;
      if (hidesDetails(row, { level: levelOfRole(role) ?? "read", invited }, context.actor.id)) continue;
      readable.push({ record: row, level: levelOfRole(role) ?? "read" });
    }
    return readable;
  }

  return {
    authorization,
    projects,
    calendar,
    level,
    async require(context, id, needed) {
      const found = await calendar(context.workspace, id, context);
      const reached = found && await level(context, found);
      if (!found || !reached) throw new WorkspaceError("not_found", "There is no such calendar, or it is not shared with you. calendar.calendar.list names yours.", { hintCapabilities: ["calendar.calendar.list"] });
      if (!atLeast(reached, needed)) {
        const want = needed === "read" ? "see its events' details" : needed === "write" ? "change its events" : "change its settings and whom it is shared with";
        throw new WorkspaceError("forbidden", `This calendar is shared with you ${reached === "freeBusy" ? "for free and busy only" : `to ${reached}`}: you cannot ${want}. Ask its owner.`,
          needed === "read" && reached === "freeBusy" ? { hintCapabilities: ["calendar.freebusy.query"] } : {});
      }
      return { calendar: found, level: reached };
    },
    async event(context, event) {
      const invited = inviteesOf(event).includes(context.actor.id);
      if (authorization) {
        const reach = await authorization.check(context, ref(context.workspace, EVENT, event.id), "read").catch(() => undefined);
        if (!reach) return { invited };
        const fromCalendar = await roleOn(context, CALENDAR, event.calendar);
        return { level: levelOfRole(fromCalendar) ?? "read", invited: invited && !fromCalendar };
      }
      const found = await calendar(context.workspace, event.calendar);
      const reached = found && await level(context, found);
      if (reached && atLeast(reached, "read")) return { level: reached, invited: false };
      return invited ? { level: "read", invited } : { invited };
    },
    readableEvents,
    async readableSeries(context, ids) {
      const visible = await readableEvents(context, ids, true);
      return new Map(visible.map(({ record }) => [record.id, String(record.version)]));
    },
    async sharedWith(context) {
      if (!authorization) return [];
      const ids = new Set([...await authorization.sharedWith(context, CALENDAR), ...await authorization.sharedWith(context, FREE_BUSY)]);
      return [...ids];
    },
  };
}

export type { Subject };
