import { createHash, randomUUID } from "node:crypto";
import type { FileCapabilities } from "@open-workspace/core/access";
import type { ExecutionContext } from "@open-workspace/core/context";
import { fileRef } from "@open-workspace/core/files";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { OriginEvents, OriginSchedule, OriginScheduleSource, OriginSchedules } from "@open-workspace/server-core/calls";
import { callerOf, type Caller, type Documents } from "@open-workspace/server-core/documents";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { DriveFiling, RecordingRecord } from "./repository.ts";

/*
 * A finished recording in Drive (R5), as Google Meet files one (support.google.com/meet/answer/9308681; "Record a
 * Hangouts Meet meeting and save it to Google Drive", Google Workspace Updates, 31 October 2017):
 *
 * - It is saved in its meeting's organizer's My Drive, in a folder "Meet Recordings", and the organizer owns it. The
 *   organizer is the one the meeting's module names now (CALL_SCHEDULES); one who is no longer a member of the
 *   organization, or a call whose origin names nobody, leaves it with whoever started it.
 * - Started within the meeting's scheduled time, it is shared as viewers with the people the meeting invites by name
 *   who are members of the organizer's organization. Guests, people who joined without an invitation, and every
 *   recording made outside the scheduled time get nothing: the owner shares it as any Drive file.
 * - Whoever started it, when they are not the organizer, keeps access to it, as an editor.
 * - Started at the scheduled time, it "is automatically attached to the Calendar event": with the calendar installed
 *   (CALL_EVENTS), each event of the organizer's that holds the meeting and is under way when it started gets the
 *   Drive file among its attachments. The event's guests see it there and open it only as the file lets them.
 *
 * The Drive file holds no bytes: its id is the recording's, and the recording's files stay in its own store, played
 * and downloaded through the recording's routes, which then ask the Drive file who may (permissions.ts).
 */

/** The folder Google Meet saves recordings in, in the organizer's My Drive. */
export const RECORDINGS_FOLDER = "Meet Recordings";
/** The kind of a recording's Drive file: the Meet app opens it (modules/meet/client). */
export const RECORDING_KIND = "recording";
/** How many "Meet Recordings" folders are tried before giving up, when one after another was trashed. */
const GENERATIONS = 50;

/** Guests are not of the organization, in Google's words people outside it. */
const ofOrganization = (role: WorkspaceRole | undefined) => role === "owner" || role === "admin" || role === "member";

/** An id made from what names a thing, in the form of a UUID, so that asking again finds the same one. */
export function stableId(...parts: string[]) {
  const hex = createHash("sha256").update(parts.join("\n")).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${((parseInt(hex[16], 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The registry CALL_SCHEDULES offers: each origin type is answered by the module that registered it. */
export function originSchedules() {
  const sources = new Map<string, OriginScheduleSource>();
  const registry: OriginSchedules = {
    register(source) {
      if (sources.has(source.type)) throw new Error(`The schedule of ${source.type} is answered already.`);
      sources.set(source.type, source);
    },
  };
  return {
    registry,
    of: async (workspace: string, origin: { type: string; id: string }, at: number) => sources.get(origin.type)?.schedule(workspace, origin, at),
  };
}

/** A recording's name in Drive: its meeting's title, and when it started on its meeting's clock, as Google Meet names one. */
export function recordingName(recording: Pick<RecordingRecord, "title" | "startedAt" | "requestedAt">, timeZone = "UTC") {
  const at = new Date(recording.startedAt ?? recording.requestedAt);
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "shortOffset" }).formatToParts(at);
  } catch {
    return recordingName(recording);
  }
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${recording.title?.trim() || "Meeting"} (${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")} ${part("timeZoneName")})`;
}

export interface FilingOptions {
  documents: Documents;
  authorization: Authorization;
  memberships?: Memberships;
  schedule(workspace: string, origin: { type: string; id: string }, at: number): Promise<OriginSchedule | undefined>;
  /** The calendar's events, where the calendar module is installed: a filed recording is attached to its meeting's. */
  calendar?: OriginEvents;
  /** Told when attaching to the calendar fails: the recording is filed all the same. */
  log?(error: unknown, message: string): void;
  now(): number;
}

export function driveFiling(options: FilingOptions) {
  const { documents, authorization, memberships } = options;

  async function roles(workspace: string, users: string[]) {
    if (!users.length || !memberships) return new Map<string, WorkspaceRole>();
    if (memberships.roles) return memberships.roles(workspace, users);
    const found = new Map<string, WorkspaceRole>();
    for (const user of users) {
      const membership = (await memberships.of(user)).find((entry) => entry.id === workspace);
      if (membership) found.set(user, membership.role);
    }
    return found;
  }

  /** Whose it is, whether it started within its meeting's time, and whom it is shared with. */
  async function plan(recording: RecordingRecord) {
    const started = recording.startedAt ?? recording.requestedAt, starter = recording.startedBy.id;
    const schedule = await options.schedule(recording.workspace, recording.origin, started);
    const known = await roles(recording.workspace, [...new Set([starter, ...(schedule?.organizer ? [schedule.organizer] : []), ...(schedule?.invitees ?? [])])]);
    const owner = schedule?.organizer && ofOrganization(known.get(schedule.organizer)) ? schedule.organizer : starter;
    const window = schedule?.scheduled;
    const scheduled = !!window && window.start <= started && started < window.end;
    const shared: DriveFiling["shared"] = starter !== owner ? [{ user: starter, role: "editor" }] : [];
    if (scheduled) {
      for (const user of new Set(schedule!.invitees)) if (user !== owner && user !== starter && ofOrganization(known.get(user))) shared.push({ user, role: "viewer" });
    }
    return { owner, role: known.get(owner), scheduled, shared, timeZone: window?.timeZone };
  }

  /** The owner's "Meet Recordings" folder in their My Drive: the one made before while it is theirs to add to, else a new one. */
  async function folderOf(owner: Caller) {
    for (let generation = 0, raced = 0; generation < GENERATIONS; generation++) {
      const id = stableId("recording.folder", owner.workspace, owner.user, String(generation));
      const entry = await documents.entry(owner.workspace, id);
      if (entry) {
        if (entry.kind === "folder" && !entry.inTrash && await documents.allowed(owner, id, "create_child")) return id;
        continue;
      }
      try {
        await documents.create(owner, { id, kind: "folder", name: RECORDINGS_FOLDER, parentId: null });
        return id;
      } catch (error) {
        // Another process made it at the same moment: look at it again.
        if (raced++ < 3 && await documents.entry(owner.workspace, id)) { generation--; continue; }
        throw error;
      }
    }
    throw new Error(`No "${RECORDINGS_FOLDER}" folder could be made for ${owner.user}.`);
  }

  /**
   * Attaches the filed recording to the organizer's events that hold its meeting and were under way when it started,
   * as the organizer (calendar/server/attachments.ts). A calendar that fails leaves the recording filed without it.
   */
  async function attach(owner: ExecutionContext, recording: RecordingRecord): Promise<NonNullable<DriveFiling["events"]>> {
    if (!options.calendar) return [];
    try {
      const attached = await options.calendar.attach(owner, { origin: recording.origin, at: recording.startedAt ?? recording.requestedAt, file: fileRef(owner.workspace, recording.id) });
      return attached.map(({ calendar, event }) => ({ calendar, event }));
    } catch (error) {
      options.log?.(error, "Attaching a recording to its meeting's calendar event failed");
      return [];
    }
  }

  /** Files a finished recording in Drive and shares it; asked again, it finds what it made and makes nothing twice. */
  async function file(recording: RecordingRecord): Promise<DriveFiling> {
    const { workspace } = recording;
    const planned = await plan(recording);
    const name = planned.owner === recording.startedBy.id ? recording.startedBy.name
      : (await memberships?.people(workspace, [planned.owner]).catch(() => []))?.[0]?.name ?? planned.owner;
    const context: ExecutionContext = { workspace, actor: { id: planned.owner, name, kind: "person" }, ...(planned.role ? { role: planned.role } : {}),
      scopes: ["read", "write"], channel: "automation", requestId: randomUUID() };
    const owner = callerOf(context);
    const folder = await folderOf(owner);
    if (!await documents.entry(workspace, recording.id)) {
      try {
        await documents.create(owner, { id: recording.id, kind: RECORDING_KIND, name: recordingName(recording, planned.timeZone), parentId: folder });
      } catch (error) {
        if (!await documents.entry(workspace, recording.id)) throw error;
      }
    }
    for (const { user, role } of planned.shared) await authorization.grant(context, fileRef(workspace, recording.id), { kind: "user", id: user }, role);
    const events = await attach(context, recording);
    return { file: recording.id, folder, owner: planned.owner, scheduled: planned.scheduled, shared: planned.shared, at: options.now(), ...(events.length ? { events } : {}) };
  }

  /** What the caller may do with a filed recording: what they may do with its Drive file. */
  async function rights(context: ExecutionContext, filing: DriveFiling) {
    const caller = callerOf(context);
    const capabilities: FileCapabilities | undefined = await documents.capabilities(caller, filing.file).catch(() => undefined);
    if (!capabilities?.canRead) return undefined;
    const owner = (await documents.entry(context.workspace, filing.file))?.accessOwner === context.actor.id;
    return {
      ...(owner ? { role: "owner" as const } : capabilities.canEdit ? { role: "editor" as const } : { role: "viewer" as const }),
      read: true, export: capabilities.canDownload, share: capabilities.canShare, delete: owner,
    };
  }

  return { file, rights };
}
