import { randomUUID } from "node:crypto";
import type { Role, Subject } from "@open-workspace/core/access";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { fileRef, type WorkspaceFile } from "@open-workspace/core/files";
import {
  fileAccessCheckSchema, fileSendingOperations, fileSentEvent, fileSentRecordSchema, grantableBy, SENDING_APP, SENDING_PLACE, SENDING_PLACE_NAME_MAX,
  type FileAccessCheck, type FileRecipientWithout, type FileSentRecord, type SendingRole, type SentPlace, type UploadFolder, type UploadPlace,
} from "@open-workspace/core/file-sending";
import { agentCall } from "@open-workspace/server-core/agents";
import type { AddressBookDirectoryPort } from "@open-workspace/server-core/address-book";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { callerOf, type Caller } from "@open-workspace/server-core/documents";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import type { FilesAccess } from "./access.ts";
import type { Announce } from "./documents.ts";
import type { FilesRepository, StoredSentPlace } from "./repository.ts";

/*
 * Sending files from any app (OD3, decision 0093, points 6 and 7; the contract is platform/core/src/file-sending.ts).
 *
 * - Upload folders. An upload from an app goes to the uploader's own Drive, into `App/Place`: a folder for the app at
 *   the top of their files and one in it for the place, as Chat's `Chat/<conversation>` were (decision 0026). Drive
 *   makes them when first asked, finds them again by the app and the place whatever they are called and wherever in
 *   their own files they were moved, and makes one again where the one it made is in Trash, gone, or no longer theirs,
 *   as one moved into a shared drive is: an upload is never put in front of people the uploader did not choose. Two
 *   calls at once answer the same folder: it is claimed in the transaction that makes it, and the loser's is never
 *   made. The calling module has decided that the caller may upload to the place; Drive asks only that they may keep
 *   files.
 * - Where a file was sent. When an app has sent a file the caller may read, Drive appends one record per app, place
 *   and sender, and tells the sender as `files.file.sent`. Of a file they may read, a person reads the records of
 *   their own sendings and of the places they may read too, which the authorization service decides by the type of
 *   resource the app registered for its places; of any other they are not told that it exists, since it would name a
 *   private conversation or someone's mailbox. An app or an agent acting for them reads only those of places it may
 *   read itself.
 * - Who cannot open. Before sending, the platform's dialog asks which recipients cannot open each file and which
 *   roles the sender may give them; sharing itself stays with `drive.access.grant`, which is not offered to agents.
 */

/** What the documents port's create does, with the store of its transaction handed to `initialize`. */
export type CreateInTransaction = (caller: Caller, file: { id: string; kind: string; name: string; parentId: string | null }, content: undefined,
  initialize: (entry: WorkspaceFile, store: FilesRepository) => Promise<void>) => Promise<WorkspaceFile>;

/** A type of resource, `<module>.<type>`, as modules register them with the authorization service. */
const RESOURCE_TYPE = /^[a-z][a-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/;

const invalid = (message: string) => new WorkspaceError("invalid_input", message);
/** A place's name as a folder's or a record's: one line, at most `SENDING_PLACE_NAME_MAX` characters. */
const named = (name: string | undefined, fallback: string) => {
  const line = (name ?? "").replace(/[\u0000-\u001f\u007f/\\]+/g, " ").replace(/\s+/g, " ").trim();
  return [...(line || fallback)].slice(0, SENDING_PLACE_NAME_MAX).join("");
};

function checkPlace(place: { app: string; place: string }) {
  if (typeof place.app !== "string" || !SENDING_APP.test(place.app)) throw invalid("An app is named by its module's id, in lower case.");
  if (typeof place.place !== "string" || !SENDING_PLACE.test(place.place)) throw invalid("A place is named by the app's own id of it.");
}

/**
 * The roles someone may give on a file before they send it: none above their own, none where they may not share it, and
 * none for a `user` the file's shared drive or label keeps out.
 */
export async function grantableOn(access: FilesAccess, caller: Caller, id: string, role?: Role, user?: string): Promise<SendingRole[]> {
  if (!await access.may(caller, id, "share")) return [];
  if (user !== undefined && !await access.permitsGrant(caller, id, { kind: "user", id: user })) return [];
  return grantableBy(role ?? (await access.view(caller, id, true))?.role);
}

/** The upload folders and the records of sending, for the documents port. */
export function sendingOf(options: {
  repository: FilesRepository;
  announce: Announce;
  find(caller: Caller, id: string): Promise<WorkspaceFile | undefined>;
  /** Whose a file the caller may read is: theirs, or a shared drive's. */
  whose(caller: Caller, id: string): Promise<{ mine: boolean; driveId?: string } | undefined>;
  create: CreateInTransaction;
  now?: () => number;
}) {
  const { repository, announce, find, whose, create } = options;
  const now = options.now ?? Date.now;
  const claimLost = new Error("Another upload claimed the folder.");

  /** The folder kept for (app, place), and whether uploads may still go there. */
  async function current(caller: Caller, app: string, place: string): Promise<{ kept?: string; usable: boolean }> {
    const kept = await repository.uploadFolder(caller.workspace, caller.user, app, place);
    if (!kept || (await find(caller, kept))?.kind !== "folder") return { kept, usable: false };
    const owned = await whose(caller, kept);
    return { kept, usable: Boolean(owned?.mine && !owned.driveId) };
  }

  /** The folder for (app, place), made where there is none to use; `under` says where, once one has to be made. */
  async function ensure(caller: Caller, app: string, place: string, name: string, under: () => Promise<string | null>): Promise<string> {
    for (;;) {
      const { kept, usable } = await current(caller, app, place);
      if (kept && usable) return kept;
      const parentId = await under();
      try {
        const made = await create(caller, { id: randomUUID(), kind: "folder", name, parentId }, undefined, async (entry, store) => {
          // The folder and its claim are one change: if another call claimed the place first, neither is kept.
          if (!await store.claimUploadFolder(caller.workspace, caller.user, app, place, entry.id, kept)) throw claimLost;
        });
        return made.id;
      } catch (error) {
        if (error === claimLost) continue;
        if (error instanceof WorkspaceError && error.code === "forbidden" && !parentId) {
          throw new WorkspaceError("forbidden", "Your organization doesn't let you keep files in Drive, so you can't upload here.");
        }
        throw error;
      }
    }
  }

  async function sending(caller: Caller, files: readonly string[], place: SentPlace) {
    checkPlace(place);
    if (typeof place.resource !== "string" || !RESOURCE_TYPE.test(place.resource)) throw invalid("A place is a resource of the authorization service, named by its type.");
    const name = place.name === undefined ? undefined : named(place.name, place.place);
    const records: WorkspaceFile[] = [];
    for (const id of new Set(files)) {
      const file = await find(caller, id);
      if (file) records.push(file);
    }
    return async (store: FilesRepository) => {
      for (const file of records) {
        if (await store.recordSent(caller.workspace, file.id, { app: place.app, place: place.place, resource: place.resource, ...(name !== undefined ? { name } : {}), by: caller.user, at: now() })) {
          await announce(caller, fileSentEvent.type, { id: file.id, kind: file.kind, app: place.app, place: place.place }, file.id);
        }
      }
    };
  }

  return {
    async findUploadFolder(caller: Caller, place: Pick<UploadPlace, "app" | "place">) {
      checkPlace(place);
      const { kept, usable } = await current(caller, place.app, place.place);
      return usable ? kept : undefined;
    },

    async uploadFolder(caller: Caller, place: UploadPlace): Promise<UploadFolder> {
      checkPlace(place);
      // The place's folder first: one that was moved away from the app's does not bring the app's back.
      const folder = await ensure(caller, place.app, place.place, named(place.placeName, place.place),
        () => ensure(caller, place.app, "", named(place.appName, place.app), async () => null));
      return { app: place.app, place: place.place, folder };
    },

    async prepareSent(caller: Caller, files: readonly string[], place: SentPlace) {
      const write = await sending(caller, files, place);
      return () => write(repository);
    },
    async sent(caller: Caller, files: readonly string[], place: SentPlace) {
      const write = await sending(caller, files, place);
      await repository.atomically(write);
    },
  };
}
export type Sending = ReturnType<typeof sendingOf>;

/**
 * Which of a file's records the caller may read: those of their own sendings, and those in a place they may read
 * themselves, as the authorization service answers for the resource the place is. Whoever acts for a person, their
 * Workspace Agent, an app they connected or a service account, has no sendings of its own here: it reads a record only
 * where it may read the place itself, the agent by its rules and the app by what it was given.
 */
export async function readableSentPlaces(context: ExecutionContext, records: StoredSentPlace[], authorization?: Authorization, grantAllows?: CapabilityRegistry["grantAllows"]): Promise<StoredSentPlace[]> {
  const seen = new Map<string, Promise<boolean>>();
  const reads = (type: string, id: string) => {
    const key = JSON.stringify([type, id]);
    const place = { workspace: context.workspace, type, id };
    const asked = seen.get(key) ?? (authorization
      ? authorization.check(context, place, "read").then(() => context.delegation ? grantAllows?.(context, place, "read") ?? false : true).catch(() => false) : Promise.resolve(false));
    seen.set(key, asked);
    return asked;
  };
  const out: StoredSentPlace[] = [];
  for (const record of records) {
    if (record.by === context.actor.id && !agentCall(context) || await reads(record.resource, record.place)) out.push(record);
  }
  return out;
}

/** What programs do: read where a file was sent, and ask who cannot open files before sending them. */
export function sendingCapabilities(options: {
  repository: FilesRepository;
  access: FilesAccess;
  authorization?: Authorization;
  memberships?: Memberships;
  directory?: () => AddressBookDirectoryPort | undefined;
  /** Whether an app acting for someone was given this act on a resource: the capability pipeline's `grantAllows`. */
  grantAllows?: CapabilityRegistry["grantAllows"];
}): Capability[] {
  const { repository, access, authorization, memberships, grantAllows } = options;
  const base = { version: 1, module: "drive", channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
  const names = async (workspace: string, ids: string[]) => {
    const directory = options.directory?.();
    if (!directory || !ids.length) return new Map<string, string>();
    const found = await directory.membersById(workspace, [...new Set(ids)]).catch(() => undefined);
    return new Map([...found?.values() ?? []].map((member) => [member.userId, member.name]));
  };
  const unknown = (id: string) => new WorkspaceError("not_found", `There is no file ${id} you can open.`);

  const sentList: CapabilityDefinition = {
    ...base, id: fileSendingOperations.sentList,
    acts: [{ act: "read", resource: "drive.file", target: "id" }],
    description: "Lists where a file was sent: each app and place it was shared in through the workspace's picker or an app's upload, such as a Chat conversation or a mail, with who sent it there, when first and last, and how often, the most recent first. It holds the caller's own sendings and those in places the caller may read; a place they may not read is not mentioned. An app or an agent gets only the records of places it may read itself, its person's own sendings among them: an app needs the grant to read that conversation, mailbox or assistant's conversation beside the one to read the file. Someone who may not read the file is told there is no such file.",
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", description: "The id of the file, as drive.file.list gives it." } } },
    output: { type: "array", items: fileSentRecordSchema },
  };
  const check: CapabilityDefinition = {
    ...base, id: fileSendingOperations.accessCheck,
    acts: [{ act: "read", resource: "drive.file" }],
    description: "Before sending Drive files to people or groups: says for each file which of them cannot open it, or may not be able to where it cannot be told (unknown), whether the caller may share it, and which roles the caller may give (viewer, commenter, editor, never above their own), and whether a guest is among them. A person who is not of the organization opens nothing here. A group opens a file through a grant to it or to everyone in the organization, so a group that does not exist is listed too; where the caller may not see who has access to the file, a group is listed as unknown. Share with drive.access.grant. Every file must be one the caller may open.",
    input: {
      type: "object", additionalProperties: false, required: ["files", "recipients"],
      properties: {
        files: { type: "array", minItems: 1, maxItems: 50, items: { type: "string" }, description: "The ids of the files to send." },
        recipients: {
          type: "array", minItems: 1, maxItems: 100, description: "The people and groups the files will be shown to.",
          items: {
            type: "object", additionalProperties: false, required: ["kind", "id"],
            properties: { kind: { type: "string", enum: ["user", "group"], description: "user or group." }, id: { type: "string", description: "The person's or the group's id." } },
          },
        },
      },
    },
    output: fileAccessCheckSchema,
  };

  /** Whether a group holds a role on the file, as the caller may see who has access; undefined where they may not. */
  async function groupOpens(context: ExecutionContext, file: string, group: string): Promise<boolean | undefined> {
    if (!authorization) return undefined;
    const list = await authorization.access(context, fileRef(context.workspace, file)).catch(() => undefined);
    if (!list) return undefined;
    return list.grants.some(({ subject }: { subject: Subject }) => subject.kind === "members" || (subject.kind === "group" && subject.id === group));
  }

  return [{
    definition: sentList,
    run: async (input, context) => {
      const { id } = input as { id: string };
      const caller = callerOf(context);
      if (!await access.may(caller, id, "read")) throw unknown(id);
      const stored = await readableSentPlaces(context, await repository.sentPlaces(context.workspace, id), authorization, grantAllows);
      const people = await names(context.workspace, stored.map((entry) => entry.by));
      return stored.map((entry): FileSentRecord => ({
        app: entry.app, place: entry.place, resource: entry.resource, ...(entry.name !== undefined ? { name: entry.name } : {}),
        by: { id: entry.by, ...(people.has(entry.by) ? { name: people.get(entry.by) } : {}) },
        firstAt: entry.firstAt, lastAt: entry.lastAt, times: entry.times,
      }));
    },
  }, {
    definition: check,
    // Every file named is one an app's or an agent's call reaches, so its grant must hold each of them.
    resources: (input, context) => agentCall(context) && Array.isArray(input.files)
      ? { targets: input.files.filter((id): id is string => typeof id === "string").map((id) => fileRef(context.workspace, id)), uses: [] } : [],
    run: async (input, context): Promise<FileAccessCheck> => {
      const { files, recipients } = input as { files: string[]; recipients: { kind: "user" | "group"; id: string }[] };
      const caller = callerOf(context);
      const users = [...new Set(recipients.filter((each) => each.kind === "user").map((each) => each.id))].filter((user) => user !== caller.user);
      const groups = [...new Set(recipients.filter((each) => each.kind === "group").map((each) => each.id))];
      // The directory is closed to guests, so the answer names nobody to them: the app knows whom it asked about.
      const people = context.role === "guest" ? new Map<string, string>() : await names(context.workspace, users);
      const roles: Map<string, WorkspaceRole> = memberships?.roles ? await memberships.roles(context.workspace, users).catch(() => new Map()) : new Map();
      const out: FileAccessCheck["files"] = [];
      for (const id of [...new Set(files)]) {
        const view = await access.view(caller, id, true);
        if (!view) throw unknown(id);
        const grantable = await grantableOn(access, caller, id, view.role);
        const canShare = grantable.length > 0;
        const cannotOpen: FileRecipientWithout[] = [];
        for (const user of users) {
          // Asked as that person would be, in their role here: someone who is not a member opens nothing.
          const role = roles.get(user);
          const theirs: ExecutionContext | undefined = role ? { workspace: context.workspace, role, actor: { id: user, name: people.get(user) ?? user, kind: "person" }, scopes: ["read"], channel: context.channel, requestId: context.requestId } : undefined;
          if (theirs && await access.may({ workspace: context.workspace, user, context: theirs }, id, "read")) continue;
          // Offered only what a grant from here would be taken: the caller may share, the person is of this
          // organization, and the file's shared drive and labels let them in.
          const shareable = Boolean(canShare && role && await access.permitsGrant(caller, id, { kind: "user", id: user }));
          cannotOpen.push({ kind: "user", id: user, ...(people.has(user) ? { name: people.get(user) } : {}), shareable });
        }
        for (const group of groups) {
          const opens = await groupOpens(context, id, group);
          if (opens) continue;
          cannotOpen.push({ kind: "group", id: group, ...(opens === undefined ? { unknown: true } : {}), shareable: Boolean(canShare && await access.permitsGrant(caller, id, { kind: "group", id: group })) });
        }
        out.push({ file: { id, name: view.name, kind: view.kind }, cannotOpen, canShare, grantable });
      }
      return { files: out, ...(users.some((user) => roles.get(user) === "guest") ? { external: true } : {}) };
    },
  }];
}
