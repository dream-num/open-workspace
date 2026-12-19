import { accessSettingKeys, roles, type AccessSetting, type Role, type Subject } from "@open-workspace/core/access";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { ancestry } from "@open-workspace/core/files";
import { administers } from "@open-workspace/core/organization";
import type { AccessList, Authorization } from "@open-workspace/server-core/authorization";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { Handovers } from "@open-workspace/server-core/handovers";
import { teamDriveEvents } from "@open-workspace/core/team-drives";
import { randomUUID } from "node:crypto";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf } from "@open-workspace/server-core/documents";
import { driveIdOf, fileRef } from "./access.ts";
import type { Announce } from "./documents.ts";
import type { FilesRepository, OwnedFile } from "./repository.ts";

/*
 * Files in Admin (W13; docs/design/permissions.md, section 5): the organization's owners and administrators find any
 * of its files, see who has access and its settings in effect with where each comes from, change and lock a setting,
 * add a manager or remove someone's access, and hand a file to another owner, all without a role on it and without
 * opening it (ADM-03, AUTH-01). What they see is about the file and never from inside it, and looking is recorded
 * as well as changing (`audited`). Nothing here is offered to apps over MCP unless the organization opened
 * administration to them (ADM-06).
 */

/** A file as Admin shows it: what it is and where, never what is in it. */
export interface AdministeredFile {
  id: string;
  name: string;
  kind: string;
  owner: { id: string; name?: string };
  parentId: string | null;
  driveId?: string;
  /** The folders above it, from the top. */
  path: { id: string; name: string }[];
  size?: number;
  createdAt: number;
  modifiedAt: number;
  trashed: boolean;
}

const base = { version: 1, module: "drive", execution: "inline", channels: ["http", "cli"], leftOut: administrationLeftOut, openWorld: false, administrative: true } as const;
const lookUp = { ...base, kind: "query", effect: "none", idempotent: true, audited: true, requires: { scopes: ["read"] } } as const;
const change = { ...base, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] } } as const;

const fileSchema: JsonSchema = {
  type: "object", required: ["id", "name", "kind", "owner", "parentId", "path", "createdAt", "modifiedAt", "trashed"],
  properties: {
    id: { type: "string" }, name: { type: "string" }, kind: { type: "string" },
    owner: { type: "object", required: ["id"], properties: { id: { type: "string" }, name: { type: "string" } } },
    parentId: { type: ["string", "null"] }, driveId: { type: "string" },
    path: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } } },
    size: { type: "number" }, createdAt: { type: "number" }, modifiedAt: { type: "number" }, trashed: { type: "boolean" },
  },
};
const subjectSchema: JsonSchema = {
  type: "object", required: ["kind"], additionalProperties: false,
  properties: {
    kind: { type: "string", pattern: "^(user|group|members|[a-z][a-z0-9]*\\.[a-z][a-z0-9]*)$", description: "user, group, members, or a set of people a module keeps, such as organization.role or chat.conversation (decision 0026)." },
    id: { type: "string", description: "The user's, the group's or the set's id; none for members." },
  },
};
const accessSchema: JsonSchema = {
  type: "object", required: ["owner", "grants", "settings"],
  properties: {
    owner: { type: "string" },
    grants: { type: "array", items: { type: "object" } },
    settings: { type: "array", items: { type: "object", description: "A setting in effect: its value, where it comes from, what an administrator set and locked." } },
  },
};
const id = { type: "string", description: "The id of the file or folder, as drive.admin.file.search gives it." };

const administering = (context: ExecutionContext) => {
  if (!administers(context.role)) throw new WorkspaceError("forbidden", "Only the organization's owners and administrators manage its files from Admin.");
};
const subjectOf = (value: { kind: string; id?: string }): Subject => {
  if (value.kind === "members") return { kind: "members" };
  if (!value.id) throw new WorkspaceError("invalid_input", "A user, group or subject set is named by its id.");
  return { kind: value.kind as "user" | "group" | `${string}.${string}`, id: value.id };
};

function shown(file: OwnedFile, catalog: OwnedFile[]): AdministeredFile {
  const parents = ancestry(catalog, file);
  const drive = file.kind === "project" ? file : parents.findLast((entry) => entry.kind === "project");
  const driveId = drive?.id;
  const name = drive?.name ?? file.ownerName;
  return {
    id: file.id, name: file.name, kind: file.kind, owner: { id: driveId ?? file.owner, ...(name ? { name } : {}) }, parentId: file.parentId,
    ...(driveId ? { driveId } : {}),
    path: parents.map((folder) => ({ id: folder.id, name: folder.name })),
    ...(file.size !== undefined ? { size: file.size } : {}), createdAt: file.createdAt, modifiedAt: file.modifiedAt, trashed: Boolean(file.trashedAt || parents.some((folder) => folder.trashedAt)),
  };
}

export function adminFileCapabilities(options: {
  repository: FilesRepository;
  authorization: Authorization;
  announce: Announce;
  /** Whether someone belongs to the organization, for a file handed to them. */
  isMember(workspace: string, userId: string): Promise<boolean>;
  /** Where each file handed over is recorded, one record a file (ENT-014). */
  audit?: AuditRepository;
  /** What other modules keep in the leaver's name, handed over in the same step: their flows, say (ENT-014). */
  handovers?: Handovers;
  /** A member's name, for what other modules record as the successor's. */
  nameOf?(workspace: string, userId: string): Promise<string>;
}): Capability[] {
  const { repository, authorization, announce, audit } = options;
  /** One record in the audit for one file handed over: who did it, the file, whose it was and whose it became. */
  const recorded = (context: ExecutionContext, file: string, from: string, to: string) => audit?.add({
    id: randomUUID(), workspace: context.workspace, at: Date.now(), actor: context.actor, channel: context.channel, capability: "drive.admin.file.transfer", outcome: "done",
    requestId: context.requestId, ...(context.correlationId ? { correlationId: context.correlationId } : {}), ...(context.taskId ? { taskId: context.taskId } : {}),
    ...(context.delegation ? { delegation: context.delegation } : {}), operation: { resource: at(context, file), handover: { from, to } },
  });
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  const at = (context: ExecutionContext, file: string) => fileRef(context.workspace, file);
  async function found(context: ExecutionContext, file: string) {
    const catalog = await repository.catalog(context.workspace);
    const entry = catalog.find((candidate) => candidate.id === file);
    if (!entry) throw new WorkspaceError("not_found", "There is no such file in this organization.");
    return { entry, catalog };
  }

  return [
    capability<{ query?: string; kind?: string; owner?: string; trashed?: boolean; limit?: number; after?: string }>({
      ...lookUp, id: "drive.admin.file.search",
      acts: [{ act: "reach", resource: "drive.file" }],
      description: "Finds files, folders and shared drives of the organization, whoever's they are, by a part of their name or their owner, the latest changed first. Answers what each is and where, never what is in it. For the organization's administrators. Omit after on the first request. For the next page, keep the filters and send the last file's id as after. A short or empty page marks the end of a stable results list.",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          query: { type: "string", description: "A part of the name, in any case." },
          kind: { type: "string", description: "An exact file kind, such as site." },
          owner: { type: "string", description: "The owner's id, or a part of their name." },
          trashed: { type: "boolean", description: "true for what is in Trash alone, false for what is not; left out, both." },
          limit: { type: "integer", minimum: 1, maximum: 200 },
          after: { type: "string", description: "The id of the last file of the page before." },
        },
        examples: [{ limit: 1 }, { limit: 1, after: "folder-1" }],
      },
      output: {
        type: "array", items: fileSchema,
        examples: [[{
          id: "folder-1", name: "Plans", kind: "folder", parentId: null, owner: { id: "user-1" }, path: [], trashed: false,
          createdAt: 1767225600000, modifiedAt: 1767225600000,
        }], []],
      },
    }, async ({ query, kind, owner, trashed, limit = 50, after }, context) => {
      administering(context);
      const catalog = await repository.catalog(context.workspace);
      const words = query?.trim().toLowerCase();
      const whose = owner?.trim().toLowerCase();
      const matching = catalog
        .filter((file) => (!kind || file.kind === kind) && (!words || file.name.toLowerCase().includes(words)))
        .map((file) => shown(file, catalog))
        .filter((file) => !whose || file.owner.id.toLowerCase() === whose || (file.owner.name ?? "").toLowerCase().includes(whose))
        .filter((file) => trashed === undefined || file.trashed === trashed)
        .sort((left, right) => right.modifiedAt - left.modifiedAt || (left.id < right.id ? -1 : 1));
      const start = after ? matching.findIndex((file) => file.id === after) + 1 : 0;
      return matching.slice(start, start + limit);
    }),
    capability<{ id: string }>({
      ...lookUp, id: "drive.admin.file.get",
      acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: "A file of the organization as its administrators manage it: what it is and where, who has access and through what, and each setting in effect with where it comes from, what an administrator set and what is locked. Never what is in it.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id } },
      output: { type: "object", required: ["file", "access"], properties: { file: fileSchema, access: accessSchema } },
    }, async ({ id: file }, context) => {
      administering(context);
      const { entry, catalog } = await found(context, file);
      return { file: shown(entry, catalog), access: await authorization.administer(context, at(context, file)) };
    }),
    capability<{ id: string; key: AccessSetting; value: Role; expectedVersion: number; lock?: string | null }>({
      ...change, id: "drive.admin.setting.change",
      acts: [{ act: "manage_access", resource: "drive.file", target: "id", reaches: ["people"] }],
      description: "Puts an administrator's value on a setting of a file, tighter or looser, within the folders' ceilings and the organization's policy, and locks it with a reason so that the file's managers cannot change it, or lifts the lock (null). Against the version it was read at.",
      input: {
        type: "object", required: ["id", "key", "value", "expectedVersion"], additionalProperties: false,
        properties: {
          id, key: { enum: [...accessSettingKeys] }, value: { enum: [...roles] }, expectedVersion: { type: "integer", minimum: 0 },
          lock: { type: ["string", "null"], description: "Why it is locked, which the file's managers read; null lifts the lock; left out, the lock stays as it is." },
        },
      },
      output: accessSchema,
    }, ({ id: file, key, value, expectedVersion, lock }, context): Promise<AccessList> =>
      authorization.administerSetting(context, at(context, file), key, value, expectedVersion, lock)),
    capability<{ id: string; subject: { kind: string; id?: string }; role: Role }>({
      ...change, id: "drive.admin.access.grant",
      acts: [{ act: "share", resource: "drive.file", target: "id", reaches: ["people"] }],
      description: "Gives a person, a group or everyone in the organization a role on a file, as its managers could: to add a manager to a file whose owner left, say. The administrator gets no access to it themselves.",
      input: { type: "object", required: ["id", "subject", "role"], additionalProperties: false, properties: { id, subject: subjectSchema, role: { enum: [...roles] } } },
      output: accessSchema,
    }, ({ id: file, subject, role }, context) => authorization.administerGrant(context, at(context, file), subjectOf(subject), role)),
    capability<{ id: string; subject: { kind: string; id?: string } }>({
      ...change, id: "drive.admin.access.revoke",
      acts: [{ act: "revoke", resource: "drive.file", target: "id" }],
      description: "Removes a grant given on the file itself, as its managers could. A grant on a folder above stays; remove it there.",
      input: { type: "object", required: ["id", "subject"], additionalProperties: false, properties: { id, subject: subjectSchema } },
      output: accessSchema,
    }, ({ id: file, subject }, context) => authorization.administerRevoke(context, at(context, file), subjectOf(subject))),
    capability<{ id: string; to: string }>({
      ...change, id: "drive.admin.file.transfer",
      acts: [{ act: "transfer_ownership", resource: "drive.file", target: "id", reaches: ["people"] }],
      description: "Hands a personally owned file or folder to another member of the organization, who becomes its owner; what is inside a folder stays its owners'. The previous owner keeps editing it while they belong to the organization. For a file whose owner left or cannot be reached.",
      input: { type: "object", required: ["id", "to"], additionalProperties: false, properties: { id, to: { type: "string", description: "The new owner's id." } } },
      output: fileSchema,
    }, async ({ id: file, to }, context) => {
      administering(context);
      if (!await options.isMember(context.workspace, to)) throw new WorkspaceError("invalid_input", "The new owner must be a member of this organization.");
      const previous = await repository.atomically(async (store) => {
        const catalog = await store.catalog(context.workspace);
        const entry = catalog.find((candidate) => candidate.id === file);
        if (!entry) throw new WorkspaceError("not_found", "There is no such file in this organization.");
        if (driveIdOf(catalog, file)) throw new WorkspaceError("forbidden", "The shared drive owns this file.");
        // A mounted file is opened at its source in its owner's own name there, which nobody else can be handed.
        if (entry.source) throw new WorkspaceError("forbidden", `${entry.name} is mounted from an outside source by its owner and cannot be handed over. The new owner mounts it themselves.`);
        if (entry.owner === to) throw new WorkspaceError("conflict", "That person owns it already.");
        await store.setOwner(context.workspace, file, to);
        await announce(callerOf(context), "files.file.transferred", { id: file, kind: entry.kind, from: entry.owner, to }, file);
        return entry.owner;
      });
      // The new owner had a grant of their own, which ownership now covers; the previous owner, still here, edits.
      await authorization.administerRevoke(context, at(context, file), { kind: "user", id: to }, "ownership-transfer");
      if (await options.isMember(context.workspace, previous)) await authorization.administerGrant(context, at(context, file), { kind: "user", id: previous }, "editor");
      const { entry: now, catalog } = await found(context, file);
      return shown(now, catalog);
    }),
    capability<{ from: string; to: string }>({
      ...change, id: "drive.admin.owner.transfer",
      acts: [{ act: "transfer_ownership", resource: "organization.member", target: "from", reaches: ["people"] }],
      description: "Hands everything a member owns to a successor in one step, as when someone leaves (ENT-014): every file and folder of their My Drive, Sites and flows kept as files among them, their place as manager of each shared drive where they were the last manager, and what other modules keep in their name, such as their flows, which are turned off where they ran as the leaver until the successor turns them on to run as themselves. Ids, and so links, stay the same; shares stay as they were; each file handed over is in the audit log with whose it was and whose it became. Files mounted from an outside source stay with the leaver, listed with the reason. Running it again hands over only what is still theirs.",
      input: {
        type: "object", required: ["from", "to"], additionalProperties: false,
        properties: { from: { type: "string", description: "The id of the member who leaves, or left." }, to: { type: "string", description: "The id of the successor, an active member of the organization." } },
        examples: [{ from: "user-ada", to: "user-grace" }],
      },
      output: {
        type: "object", required: ["from", "to", "files", "drives", "kept", "more"],
        properties: {
          from: { type: "string", description: "Whose it was." }, to: { type: "string", description: "Whose it is now." },
          files: { type: "array", description: "The files and folders handed over.", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, kind: { type: "string" } } } },
          drives: { type: "array", description: "The shared drives the successor now manages in the leaver's place.", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } } },
          kept: { type: "array", description: "What could not be handed over, with why.", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, reason: { type: "string" }, module: { type: "string" } } } },
          more: {
            type: "array", description: "What other modules handed over in the same step: the leaver's flows, say, each with what changed besides its owner.",
            items: { type: "object", required: ["module", "kind", "id", "name"], properties: { module: { type: "string" }, kind: { type: "string" }, id: { type: "string" }, name: { type: "string" }, reason: { type: "string" } } },
          },
        },
      },
    }, async ({ from, to }, context) => {
      administering(context);
      if (from === to) throw new WorkspaceError("invalid_input", "Choose a successor other than the person who leaves.");
      if (!await options.isMember(context.workspace, to)) throw new WorkspaceError("invalid_input", "The successor must be an active member of this organization.");
      const handed = await repository.atomically(async (store) => {
        const catalog = await store.catalog(context.workspace);
        const files: { id: string; name: string; kind: string }[] = [];
        const kept: { id: string; name: string; reason: string }[] = [];
        // What a shared drive holds is the drive's, never a person's: only My Drive's files are handed.
        for (const entry of catalog.filter((candidate) => candidate.owner === from && candidate.kind !== "project" && !driveIdOf(catalog, candidate.id))) {
          if (entry.source) {
            kept.push({ id: entry.id, name: entry.name, reason: "Mounted from an outside source in the leaver's own name there; the successor mounts it themselves." });
            continue;
          }
          await store.setOwner(context.workspace, entry.id, to);
          await announce(callerOf(context), "files.file.transferred", { id: entry.id, kind: entry.kind, from, to }, entry.id);
          files.push({ id: entry.id, name: entry.name, kind: entry.kind });
        }
        const drives: { id: string; name: string }[] = [];
        for (const drive of catalog.filter((candidate) => candidate.kind === "project" && !candidate.trashedAt)) {
          const members = await store.teamDriveMembers(context.workspace, drive.id);
          const managers = members.filter((member) => member.role === "manager");
          if (managers.length !== 1 || managers[0].userId !== from) continue;
          const already = members.some((member) => member.userId === to);
          await store.putTeamDriveMember(context.workspace, drive.id, to, "manager");
          await store.putTeamDriveMember(context.workspace, drive.id, from, null);
          if (already) await announce(callerOf(context), teamDriveEvents.changed.type, { id: drive.id, fields: ["members"] }, drive.id);
          else await announce(callerOf(context), teamDriveEvents.memberAdded.type, { id: drive.id, userId: to, role: "manager" }, drive.id);
          await announce(callerOf(context), teamDriveEvents.memberRemoved.type, { id: drive.id, userId: from }, drive.id);
          drives.push({ id: drive.id, name: drive.name });
        }
        return { files, drives, kept };
      });
      // A grant the successor had on a file of the leaver's is covered by owning it now; the leaver, if still a member,
      // keeps editing what was theirs, as handing one file over leaves them (W13).
      const stays = await options.isMember(context.workspace, from);
      for (const file of handed.files) {
        await authorization.administerRevoke(context, at(context, file.id), { kind: "user", id: to }, "ownership-transfer");
        if (stays) await authorization.administerGrant(context, at(context, file.id), { kind: "user", id: from }, "editor");
        await recorded(context, file.id, from, to)?.catch(() => undefined);
      }
      // Then what other modules keep in the leaver's name, in the same step: their flows (ENT-014).
      const others = options.handovers
        ? await options.handovers.run(context, from, { id: to, name: await options.nameOf?.(context.workspace, to) ?? to })
        : { handed: [], kept: [] };
      return { from, to, ...handed, kept: [...handed.kept, ...others.kept], more: others.handed };
    }),
  ];
}
