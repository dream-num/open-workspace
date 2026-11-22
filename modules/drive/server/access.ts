import { accessSettingKeys, actions, capabilityOf, roles, type AccessSetting, type Action, type FileCapabilities, type Role, type Subject } from "@open-workspace/core/access";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { isTrashed, type FileView } from "@open-workspace/core/files";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Authorization, Placement, Reach } from "@open-workspace/server-core/authorization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Caller } from "@open-workspace/server-core/documents";
import type { FileMark, FilesRepository, OwnedFile } from "./repository.ts";

/*
 * Who may do what to the files (W5; docs/design/permissions.md). The catalog is the organization's; what a person
 * sees of it, and may do, the authorization service decides from the grants on each file and the folders above it.
 * Without that service, as in a server started without it, each person has their own files alone, as before.
 */

export const FILE = "drive.file";
export const fileRef = (workspace: string, id: string): ResourceRef => ({ workspace, type: FILE, id });

export type { FileView };

/** Each file's owner and the folders above it, nearest first, from one read of the catalog. */
export function placementsOf(catalog: OwnedFile[]): Map<string, Placement> {
  const byId = new Map(catalog.map((file) => [file.id, file]));
  return new Map(catalog.map((file) => {
    const parents: string[] = [];
    for (let parent = file.parentId; parent && byId.has(parent) && !parents.includes(parent); parent = byId.get(parent)!.parentId) parents.push(parent);
    return [file.id, { owner: file.owner, parents }];
  }));
}

const everything = Object.fromEntries(Object.keys(capabilityOf).map((name) => [name, true])) as unknown as FileCapabilities;

export function filesAccess(repository: FilesRepository, authorization: Authorization | undefined) {
  authorization?.register({
    type: FILE,
    async resolve(workspace, ids) {
      const all = placementsOf(await repository.catalog(workspace));
      return new Map(ids.filter((id) => all.has(id)).map((id) => [id, all.get(id)!]));
    },
  });
  const unknown = () => new WorkspaceError("not_found", "There is no such file, or it has not been shared with you.");

  /** What the caller reaches of a catalog. */
  async function reach(caller: Caller, catalog: OwnedFile[]): Promise<Map<string, Reach>> {
    if (!authorization || !caller.context) {
      return new Map(catalog.filter((file) => file.owner === caller.user).map((file) => [file.id, { role: "manager" as const, owner: true, capabilities: everything }]));
    }
    return authorization.reach(caller.context, FILE, placementsOf(catalog));
  }

  function viewOf(caller: Caller, file: OwnedFile, reached: Map<string, Reach>, marks: Record<string, FileMark>): FileView {
    const { owner, ownerName, starred: _starred, openedAt: _openedAt, ...entry } = file;
    const it = reached.get(file.id)!;
    // A folder the person cannot see is not shown: the file is at the top of what they have (AT-06).
    const parentShown = Boolean(file.parentId && reached.has(file.parentId));
    return {
      ...entry, parentId: parentShown ? file.parentId : null, ...marks[file.id],
      owner: { id: owner, ...(ownerName ? { name: ownerName } : {}), me: owner === caller.user },
      role: it.role, capabilities: it.capabilities, ...(owner !== caller.user && !parentShown ? { shared: true } : {}),
    };
  }

  return {
    reach,
    /** The catalog as the caller may see it. */
    async visible(caller: Caller) {
      const catalog = await repository.catalog(caller.workspace);
      const reached = await reach(caller, catalog);
      const marks = await repository.marks(caller.workspace, caller.user);
      const views = catalog.filter((file) => reached.has(file.id)).map((file) => viewOf(caller, file, reached, marks));
      // A file in a folder its owner put in Trash goes with the folder, also for whoever does not see the folder.
      const byId = new Map(catalog.map((file) => [file.id, file]));
      return { catalog, views: views.filter((view) => isTrashed(views, view) === isTrashed(catalog, byId.get(view.id)!)) };
    },
    /** One file as the caller may see it, or `undefined`. */
    async view(caller: Caller, id: string) {
      const catalog = await repository.catalog(caller.workspace);
      const reached = await reach(caller, catalog);
      const file = catalog.find((entry) => entry.id === id);
      return file && reached.has(id) ? viewOf(caller, file, reached, await repository.marks(caller.workspace, caller.user)) : undefined;
    },
    /** Refuses unless the caller may do the action to the file. */
    async check(caller: Caller, id: string, action: Action) {
      if (!authorization || !caller.context) {
        if (!(await repository.list(caller.workspace, caller.user)).some((file) => file.id === id)) throw unknown();
        return;
      }
      await authorization.check(caller.context, fileRef(caller.workspace, id), action);
    },
    async may(caller: Caller, id: string, action: Action) {
      try { await this.check(caller, id, action); return true; } catch { return false; }
    },
    forget: (workspace: string, ids: string[]) => authorization?.forget(workspace, FILE, ids),
  };
}
export type FilesAccess = ReturnType<typeof filesAccess>;

const subjectSchema: JsonSchema = {
  type: "object", required: ["kind"], additionalProperties: false,
  properties: { kind: { enum: ["user", "group", "members"] }, id: { type: "string", description: "The user's or the group's id; none for members." } },
};
const roleSchema: JsonSchema = { enum: [...roles] };
const accessSchema: JsonSchema = {
  type: "object", required: ["owner", "grants", "settings"],
  properties: {
    owner: { type: "string" },
    grants: { type: "array", items: { type: "object", properties: { subject: subjectSchema, role: roleSchema, inherited: { type: "string", description: "The folder the grant is on, when it comes from one." } } } },
    settings: { type: "array", items: { type: "object", properties: { key: { type: "string" }, value: roleSchema, from: { type: "string" }, where: { type: "string" }, version: { type: "integer" } } } },
  },
};
const explanationSchema: JsonSchema = {
  type: "object", required: ["role", "sources", "actions"],
  properties: { role: { type: ["string", "null"] }, owner: { type: "boolean" }, sources: { type: "array" }, actions: { type: "object" } },
};

/** Sharing as capabilities (design, section 9): the page's Share dialog calls them, and programs may read. */
export function accessCapabilities(authorization: Authorization): Capability[] {
  const base = { version: 1, module: "drive", execution: "inline" } as const;
  const read = {
    ...base, kind: "query", effect: "none", idempotent: true, openWorld: false, channels: ["http", "mcp", "cli"], requires: { scopes: ["read"] },
    leftOut: { automation: "Not a step of flows: who has access is read to decide what to share, and flows do not share (drive.access.grant says why)." },
  } as const;
  // Writing ones are not offered to programs: an assistant led astray by what a document says must not share it.
  const write = {
    ...base, kind: "command", effect: "write", idempotent: true, openWorld: false, channels: ["http", "cli"], requires: { scopes: ["write"] },
    leftOut: {
      mcp: "Not offered to agents: an assistant led astray by what a document says must not share it. Agents read who has access with drive.access.get.",
      automation: "Not a step of flows: a flow set off by what a document says must not share it. Sharing is changed by people.",
    },
  } as const;
  const id = { type: "string", description: "The id of the file or folder." };
  const subject = (value: { kind: string; id?: string }): Subject => {
    if (value.kind === "members") return { kind: "members" };
    if (!value.id) throw new WorkspaceError("invalid_input", "A user or a group is named by its id.");
    return { kind: value.kind as "user" | "group", id: value.id };
  };
  const at = (context: ExecutionContext, file: string) => fileRef(context.workspace, file);
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  return [
    capability<{ id: string }>({
      ...read, id: "drive.access.get",
      description: "Who has access to a file or folder: its owner, each grant with its role and whether it comes from a folder above, and the file's settings in effect with what limits them.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id } }, output: accessSchema,
    }, ({ id: file }, context) => authorization.access(context, at(context, file))),
    capability<{ id: string }>({
      ...read, id: "drive.access.explain",
      description: "Why the caller may or may not do each thing to a file: their role, where it comes from (owner, direct, group, everyone in the organization, a folder), and for each action what draws the line.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id } }, output: explanationSchema,
    }, ({ id: file }, context) => authorization.explain(context, at(context, file))),
    capability<{ id: string; subject: { kind: string; id?: string }; role: Role }>({
      ...write, id: "drive.access.grant",
      description: "Gives a person, a group or everyone in the organization a role on a file or folder, or changes the one they have. Adding people needs the file's setting for adding people; changing someone needs managing; nobody gives more than their own role.",
      input: { type: "object", required: ["id", "subject", "role"], additionalProperties: false, properties: { id, subject: subjectSchema, role: roleSchema } }, output: accessSchema,
    }, ({ id: file, subject: who, role }, context) => authorization.grant(context, at(context, file), subject(who), role)),
    capability<{ id: string; subject: { kind: string; id?: string } }>({
      ...write, id: "drive.access.revoke",
      description: "Removes a grant given on the file itself. A grant on a folder above stays; remove it there. Needs managing, except for one's own.",
      input: { type: "object", required: ["id", "subject"], additionalProperties: false, properties: { id, subject: subjectSchema } }, output: accessSchema,
    }, ({ id: file, subject: who }, context) => authorization.revoke(context, at(context, file), subject(who))),
    capability<{ id: string; key: AccessSetting; value: Role; expectedVersion: number }>({
      ...write, id: "drive.access.settings.update",
      description: "Changes a setting of a file or folder: who can see who has access, add people, copy content, take a copy out (download, print, export, duplicate) and comment. Within the folders' ceilings and the organization's policy, against the version it was read at.",
      input: {
        type: "object", required: ["id", "key", "value", "expectedVersion"], additionalProperties: false,
        properties: { id, key: { enum: [...accessSettingKeys] }, value: roleSchema, expectedVersion: { type: "integer", minimum: 0 } },
      },
      output: accessSchema,
    }, ({ id: file, key, value, expectedVersion }, context) => authorization.setSetting(context, at(context, file), key, value, expectedVersion)),
  ];
}

export { actions };
