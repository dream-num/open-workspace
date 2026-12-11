import { randomUUID } from "node:crypto";
import type { Subject } from "@open-workspace/core/access";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { fileRef, type WorkspaceFile } from "@open-workspace/core/files";
import {
  fileAccessCheckSchema, fileSendingOperations, fileSentEvent, fileSentRecordSchema, grantableBy, SENDING_APP, SENDING_PLACE, SENDING_PLACE_NAME_MAX,
  type FileAccessCheck, type FileRecipientWithout, type FileSentRecord, type SentPlace, type UploadFolder, type UploadPlace,
} from "@open-workspace/core/file-sending";
import type { AddressBookDirectoryPort } from "@open-workspace/server-core/address-book";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Caller } from "@open-workspace/server-core/documents";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import type { FilesAccess } from "./access.ts";
import type { Announce } from "./documents.ts";
import type { FilesRepository } from "./repository.ts";

/*
 * Sending files from any app (OD3, decision 0093, points 6 and 7; the contract is platform/core/src/file-sending.ts).
 *
 * - Upload folders. An upload from an app goes to the uploader's own Drive, into `App/Place`: a folder for the app at
 *   the top of their files and one in it for the place, as Chat's `Chat/<conversation>` were (decision 0026). Drive
 *   makes them when first asked, finds them again by the app and the place whatever they are called or wherever they
 *   were moved, and makes one again where the one it made is in Trash or gone. Two calls at once answer the same
 *   folders: the folder is claimed in the transaction that makes it, and the loser's is never made. The calling module
 *   has decided that the caller may upload to the place; Drive asks only that they may keep files.
 * - Where a file was sent. When an app has sent a file the caller may read, Drive appends one record per app, place
 *   and sender, and tells it as `files.file.sent`. Whoever may read the file reads the records; nobody else learns
 *   that there are any.
 * - Who cannot open. Before sending, the platform's dialog asks which recipients cannot open each file and which
 *   roles the sender may give them; sharing itself stays with `drive.access.grant`, which is not offered to agents.
 */

/** What the documents port's create does, with the store of its transaction handed to `initialize`. */
export type CreateInTransaction = (caller: Caller, file: { id: string; kind: string; name: string; parentId: string | null }, content: undefined,
  initialize: (entry: WorkspaceFile, store: FilesRepository) => Promise<void>) => Promise<WorkspaceFile>;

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

/** The upload folders and the records of sending, for the documents port. */
export function sendingOf(options: {
  repository: FilesRepository;
  announce: Announce;
  find(caller: Caller, id: string): Promise<WorkspaceFile | undefined>;
  create: CreateInTransaction;
  now?: () => number;
}) {
  const { repository, announce, find, create } = options;
  const now = options.now ?? Date.now;
  const claimLost = new Error("Another upload claimed the folder.");

  /** The folder kept for (app, place), made again where the one kept is not a folder the caller still has. */
  async function ensure(caller: Caller, app: string, place: string, name: string, parentId: string | null): Promise<string> {
    for (;;) {
      const kept = await repository.uploadFolder(caller.workspace, caller.user, app, place);
      const found = kept ? await find(caller, kept) : undefined;
      if (kept && found?.kind === "folder") return kept;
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

  return {
    async uploadFolder(caller: Caller, place: UploadPlace): Promise<UploadFolder> {
      checkPlace(place);
      const appFolder = await ensure(caller, place.app, "", named(place.appName, place.app), null);
      const folder = await ensure(caller, place.app, place.place, named(place.placeName, place.place), appFolder);
      return { app: place.app, place: place.place, folder, appFolder };
    },

    async sent(caller: Caller, files: readonly string[], place: SentPlace): Promise<void> {
      checkPlace(place);
      const name = place.name === undefined ? undefined : named(place.name, place.place);
      for (const id of [...new Set(files)]) {
        const file = await find(caller, id);
        if (!file) continue;
        const at = now();
        await repository.atomically(async (store) => {
          if (!await store.recordSent(caller.workspace, id, { app: place.app, place: place.place, ...(name !== undefined ? { name } : {}), by: caller.user, at })) return;
          await announce(caller, fileSentEvent.type, { id, kind: file.kind, app: place.app, place: place.place }, id);
        });
      }
    },
  };
}
export type Sending = ReturnType<typeof sendingOf>;

/** What programs do: read where a file was sent, and ask who cannot open files before sending them. */
export function sendingCapabilities(options: {
  repository: FilesRepository;
  access: FilesAccess;
  authorization?: Authorization;
  memberships?: Memberships;
  directory?: () => AddressBookDirectoryPort | undefined;
}): Capability[] {
  const { repository, access, authorization, memberships } = options;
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
    description: "Lists where a file was sent: each app and place it was shared in through the workspace's picker or an app's upload, such as a Chat conversation or a mail, with who sent it there, when first and last, and how often, the most recent first. For whoever may read the file; anyone else is told there is no such file.",
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", description: "The id of the file, as drive.file.list gives it." } } },
    output: { type: "array", items: fileSentRecordSchema },
  };
  const check: CapabilityDefinition = {
    ...base, id: fileSendingOperations.accessCheck,
    acts: [{ act: "read", resource: "drive.file" }],
    description: "Before sending Drive files to people or groups: says for each file which of them cannot open it, whether the caller may share it, and which roles the caller may give (viewer, commenter, editor, never above their own), and whether a guest is among them. Share with drive.access.grant. Every file must be one the caller may open.",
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
      const stored = await repository.sentPlaces(context.workspace, id);
      const people = await names(context.workspace, stored.map((entry) => entry.by));
      return stored.map((entry): FileSentRecord => ({
        app: entry.app, place: entry.place, ...(entry.name !== undefined ? { name: entry.name } : {}),
        by: { id: entry.by, ...(people.has(entry.by) ? { name: people.get(entry.by) } : {}) },
        firstAt: entry.firstAt, lastAt: entry.lastAt, times: entry.times,
      }));
    },
  }, {
    definition: check,
    run: async (input, context): Promise<FileAccessCheck> => {
      const { files, recipients } = input as { files: string[]; recipients: { kind: "user" | "group"; id: string }[] };
      const caller = callerOf(context);
      const users = [...new Set(recipients.filter((each) => each.kind === "user").map((each) => each.id))].filter((user) => user !== caller.user);
      const groups = [...new Set(recipients.filter((each) => each.kind === "group").map((each) => each.id))];
      const people = await names(context.workspace, users);
      const roles: Map<string, WorkspaceRole> = memberships?.roles ? await memberships.roles(context.workspace, users).catch(() => new Map()) : new Map();
      const out: FileAccessCheck["files"] = [];
      for (const id of [...new Set(files)]) {
        const view = await access.view(caller, id, true);
        if (!view) throw unknown(id);
        const canShare = await access.may(caller, id, "share");
        const cannotOpen: FileRecipientWithout[] = [];
        for (const user of users) {
          // Asked as that person would be, in their role here: someone who is not a member opens nothing.
          const role = roles.get(user);
          const theirs: ExecutionContext | undefined = role ? { workspace: context.workspace, role, actor: { id: user, name: people.get(user) ?? user, kind: "person" }, scopes: ["read"], channel: context.channel, requestId: context.requestId } : undefined;
          if (!theirs || !await access.may({ workspace: context.workspace, user, context: theirs }, id, "read")) {
            cannotOpen.push({ kind: "user", id: user, ...(people.has(user) ? { name: people.get(user) } : {}), shareable: canShare });
          }
        }
        for (const group of groups) {
          if (await groupOpens(context, id, group) === false) cannotOpen.push({ kind: "group", id: group, shareable: canShare });
        }
        out.push({ file: { id, name: view.name, kind: view.kind }, cannotOpen, canShare, grantable: canShare ? grantableBy(view.role) : [] });
      }
      return { files: out, ...(users.some((user) => roles.get(user) === "guest") ? { external: true } : {}) };
    },
  }];
}
