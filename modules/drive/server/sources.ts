import { randomUUID } from "node:crypto";
import { PROVIDER_ID, type DriveProvider, type DriveSources, type OpenedSource, type SourceEntry } from "@open-workspace/drive-contracts";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { fileEntrySchema, isContainer, isTrashed, planCreate, type FileSource, type WorkspaceFile } from "@open-workspace/core/files";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Caller } from "@open-workspace/server-core/documents";
import type { FilesAccess } from "./access.ts";
import type { Announce } from "./documents.ts";
import type { FilesRepository, OwnedFile } from "./repository.ts";

/*
 * Files kept outside the workspace and mounted in Drive (W11; CON-01 to CON-04, NC-01, NC-04). A connector hands
 * Drive a `DriveProvider` (modules/drive/contracts); a person mounts one file of theirs at the source, which gives
 * it an entry in the catalog that names the source and holds no content. Opening it asks the source, as that
 * person, every time.
 *
 * What holds for a mounted file:
 *  - It is the person's who mounted it, and nobody else's: the entry is hidden from everyone else, and it cannot
 *    be shared, handed over or moved into a place others see (access.ts). Another person mounts it for themselves,
 *    and is then asked about at the source in their own name.
 *  - Who the person is at the source is the connector's to find from the verified context of the call. Nothing a
 *    route or a capability here takes names a user of the source.
 *  - It only reads. The connector of this step supports no writing, and what a connector lacks is switched off
 *    (CON-01): every action but reading is refused, whatever role, grant or setting there is. Reading is not
 *    exporting either: no copy, duplicate, download, print or export.
 *  - The source decides at each opening. When it refuses, cannot be reached or answers what cannot be read, the
 *    file does not open; nothing is kept here that could stand in.
 */

/** What a person is told when they try to change a mounted file. */
export const mountRefusal = (file: Pick<WorkspaceFile, "name">, source: string) =>
  new WorkspaceError("forbidden", `${file.name} is kept in ${source} and only reads here.`, { hint: `Change, move, share or delete it in ${source}. Here it can be opened, starred and taken off the list with drive.source.unmount.` });

export type MountedFile = OwnedFile & { source: FileSource };
export const isMounted = (file: OwnedFile | undefined): file is MountedFile => Boolean(file?.source);

export interface Sources extends DriveSources {
  /** What people call a provider, or its id for one this server has no connector for. */
  nameOf(provider: string): string;
  /** The content of a mounted file, asked of its source as the caller. The caller's right to read the entry is checked before. */
  open(caller: Caller, file: MountedFile, limit: number, signal?: AbortSignal): Promise<OpenedSource>;
  /** The file at its source as the caller may see it now, without its content. */
  stat(caller: Caller, file: MountedFile): Promise<SourceEntry>;
  capabilities(options: SourceCapabilityOptions): Capability[];
}

export interface SourceCapabilityOptions {
  repository: FilesRepository;
  access: FilesAccess;
  announce: Announce;
}

const abilities = ["read", "write", "conditionalWrite", "locks", "versions", "shares", "events", "atomicMove"] as const;
const allowedSchema = {
  type: "object", description: "What the source lets the caller do with it there. Here it only reads, whatever the source allows.",
  properties: Object.fromEntries(["read", "export", "write", "rename", "move", "delete", "share"].map((name) => [name, { type: "boolean" }])),
} as const;
const sourceEntrySchema = {
  type: "object", required: ["id", "path", "name", "container", "version", "allowed"],
  properties: {
    id: { type: "string", description: "The source's own id of the file or folder." },
    path: { type: "string", description: "Where it is at the source, from the top of what the caller has there. drive.source.browse and drive.source.mount take it." },
    name: { type: "string" },
    container: { type: "boolean", description: "True for a folder." },
    mediaType: { type: "string" },
    size: { type: "number", description: "Bytes." },
    modifiedAt: { type: "number", description: "Milliseconds since 1970." },
    version: { type: "string", description: "The source's version of its content, such as an ETag." },
    allowed: allowedSchema,
    shares: {
      type: "array", description: "The shares through which it reaches the caller, when it is not their own, each with its limits.",
      items: { type: "object", properties: { by: { type: "string", description: "The source's account that shared it." }, byName: { type: "string" }, allowed: { type: "object", description: "The limits of the share." } } },
    },
  },
} as const;

export function driveSources(): Sources {
  const providers = new Map<string, DriveProvider>();
  const known = (id: string) => {
    const provider = providers.get(id);
    if (!provider) throw new WorkspaceError("not_found", `This workspace has no source called ${id}.`, { hint: "drive.source.list names the sources it has.", hintCapabilities: ["drive.source.list"] });
    return provider;
  };
  /** The provider of a mounted file, able to read, with the context its calls need. */
  const reader = (caller: Caller, file: MountedFile) => {
    const provider = providers.get(file.source.provider);
    if (!provider) throw new WorkspaceError("not_configured", `${file.name} is kept in ${file.source.provider}, which this server has no connector for.`);
    if (!provider.supports.read) throw new WorkspaceError("unsupported", `${provider.name} cannot be read from here.`);
    // Who is asking at the source is found from the call's verified context, so a call without one opens nothing.
    if (!caller.context) throw new WorkspaceError("forbidden", `${file.name} is opened by a signed-in person only.`);
    return { provider, context: caller.context };
  };
  const refOf = (file: MountedFile) => ({ id: file.source.id, path: file.source.path ?? "" });
  /** The source's own answer is checked again here: a connector that hands over what may not be read does not get it past Drive. */
  const readable = (file: MountedFile, provider: DriveProvider, entry: SourceEntry) => {
    if (entry.ref.id !== file.source.id) throw new WorkspaceError("conflict", `${file.name} is no longer where it was in ${provider.name}.`, { hint: "Mount it again from where it is now." });
    if (!entry.allowed.read) throw new WorkspaceError("forbidden", `${provider.name} does not let you read ${file.name}.`);
  };
  const shown = ({ ref, ...entry }: SourceEntry) => ({ id: ref.id, path: ref.path, ...entry });

  return {
    register(provider) {
      if (!PROVIDER_ID.test(provider.id)) throw new Error(`A source's id is lower-case letters and digits, not "${provider.id}".`);
      if (providers.has(provider.id)) throw new Error(`Two connectors both call their source ${provider.id}.`);
      providers.set(provider.id, provider);
    },
    nameOf: (id) => providers.get(id)?.name ?? id,
    async open(caller, file, limit, signal) {
      const { provider, context } = reader(caller, file);
      const opened = await provider.open(refOf(file), context, { limit, ...(signal ? { signal } : {}) });
      readable(file, provider, opened.entry);
      return opened;
    },
    async stat(caller, file) {
      const { provider, context } = reader(caller, file);
      const entry = await provider.stat(refOf(file), context);
      readable(file, provider, entry);
      return entry;
    },
    capabilities({ repository, access, announce }) {
      const base = { version: 1, module: "drive", channels: ["http", "mcp", "cli", "automation"], execution: "inline" } as const;
      const query = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
      const command = { ...base, kind: "command", effect: "write", requires: { scopes: ["write"] } } as const;
      const provider = { type: "string", pattern: PROVIDER_ID.source, description: "The source, as drive.source.list names it: nextcloud." };
      const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown, more: Partial<Capability> = {}): Capability =>
        ({ definition, run: run as Capability["run"], ...more });
      // The caller of a capability is in its context, and a field that named another would be a way around that:
      // every input below is closed, so `userId` or the like is refused before anything runs.
      return [
        capability<Record<string, never>>({
          ...query, id: "drive.source.list", openWorld: false,
          acts: [{ act: "read", resource: "drive.source" }],
          description: "Lists the outside sources of files this workspace can mount from, such as Nextcloud: each with its id, what its connector supports (reading, writing back, versions and the rest), and whether the caller has connected an account of theirs there. A source is connected by the person, with the connector's own capabilities.",
          input: { type: "object", additionalProperties: false, properties: {} },
          output: {
            type: "array",
            items: {
              type: "object", required: ["provider", "name", "supports", "connected"],
              properties: {
                provider: { type: "string" }, name: { type: "string" },
                supports: { type: "object", description: "What the connector can do. What is false is switched off here.", properties: Object.fromEntries(abilities.map((name) => [name, { type: "boolean" }])) },
                connected: { type: "boolean", description: "Whether the caller has an account at the source bound to them." },
                account: { type: "string", description: "The caller's account at the source, when connected." },
              },
            },
          },
        }, async (_input, context) => Promise.all([...providers.values()].map(async (source) => {
          // A source that cannot say who the caller is right now is shown as not connected, not left out.
          const bound = await source.identity(context).catch(() => undefined);
          return { provider: source.id, name: source.name, supports: source.supports, connected: Boolean(bound), ...(bound ? { account: bound.account } : {}) };
        }))),
        capability<{ provider: string; folder?: string }>({
          ...query, id: "drive.source.browse", openWorld: true,
          acts: [{ act: "reach", resource: "drive.source", target: "provider", reaches: ["outside"] }],
          description: "Lists what a folder at an outside source holds, as the caller's own account there sees it: files and folders with the source's id, path, size, version and what the source lets the caller do with each. Nothing is copied. Needs the caller's account at the source to be connected.",
          input: {
            type: "object", required: ["provider"], additionalProperties: false,
            properties: { provider, folder: { type: "string", maxLength: 2048, description: "The folder's path at the source, such as Reports/2026. Left out: the top of what the caller has there." } },
          },
          output: { type: "array", items: sourceEntrySchema },
        }, async ({ provider: id, folder }, context) => (await known(id).list({ path: folder ?? "" }, context)).map(shown)),
        capability<{ provider: string; path: string; openWith?: string }>({
          ...command, id: "drive.source.mount", idempotent: true, openWorld: true,
          acts: [{ act: "connect", resource: "drive.source", target: "provider", reaches: ["outside"] }],
          description: "Mounts one file kept at an outside source in the caller's Drive, without copying it: the new entry names the source, and every opening asks the source as the caller. The file only reads here, is the caller's alone and cannot be shared, moved, copied or changed from the workspace. Mounting the same file again answers with the entry it has. Answers with the entry.",
          input: {
            type: "object", required: ["provider", "path"], additionalProperties: false,
            properties: {
              provider,
              path: { type: "string", minLength: 1, maxLength: 2048, description: "The file's path at the source, as drive.source.browse gives it.", examples: ["Reports/Q3.xlsx"] },
              openWith: { type: "string", pattern: "^[a-z][a-z0-9]{0,31}$", description: "The editor that opens it read-only, for an Office or PDF file: sheet, doc, slide or pdf. Left out, it is shown as an uploaded file is." },
            },
          },
          output: fileEntrySchema,
        }, async ({ provider: id, path, openWith }, context) => {
          const source = known(id);
          if (!source.supports.read) throw new WorkspaceError("unsupported", `${source.name} cannot be read from here.`);
          if (openWith !== undefined && (isContainer(openWith) || openWith === "upload")) throw new WorkspaceError("invalid_input", "openWith names an editor, such as sheet or doc.");
          const caller = callerOf(context);
          const entry = await source.stat({ path }, context);
          if (entry.container) throw new WorkspaceError("unsupported", `${entry.name} is a folder. One file at a time is mounted.`);
          if (!entry.allowed.read) throw new WorkspaceError("forbidden", `${source.name} does not let you read ${entry.name}.`);
          const made = await repository.atomically(async (store) => {
            const catalog = await store.catalog(context.workspace);
            // The person's own mount of this file, if they have one: a second would only be the same file twice.
            const there = catalog.find((file) => file.owner === caller.user && file.source?.provider === id && file.source.id === entry.ref.id && !isTrashed(catalog, file));
            if (there) return there.id;
            const kind = openWith ?? "upload";
            const planned = planCreate(catalog, {
              id: randomUUID(), kind, name: openWith ? entry.name.replace(/\.[^.]+$/, "") || entry.name : entry.name, parentId: null,
              ...(openWith ? { importName: entry.name } : { mediaType: entry.mediaType, size: entry.size }),
            }, Date.now());
            await store.put(context.workspace, caller.user, { ...planned, source: { provider: id, id: entry.ref.id, path: entry.ref.path } });
            await announce(caller, "files.file.created", { id: planned.id, kind: planned.kind, name: planned.name, parentId: null }, planned.id);
            return planned.id;
          });
          const { preview: _preview, ...view } = (await access.view(caller, made))!;
          return view;
        }, { authorizeResult: async (_input, context, output) => { await access.check(callerOf(context), (output as { id: string }).id, "read"); } }),
        capability<{ id: string }>({
          ...command, id: "drive.source.unmount", idempotent: false, openWorld: false,
          acts: [{ act: "disconnect", resource: "drive.source" }],
          description: "Takes a mounted file off the caller's Drive. Only the workspace's entry goes: the file stays at its source, untouched, and can be mounted again. Refused for a file that is not mounted. Answers with the ids removed.",
          input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string", description: "The id of the mounted file, as drive.file.list gives it." } } },
          output: { type: "object", required: ["removed"], properties: { removed: { type: "array", items: { type: "string" } } } },
        }, async ({ id }, context) => {
          const caller = callerOf(context);
          // Reading is all a mount ever allows, and only to the person whose it is: that is who may take it off.
          await access.check(caller, id, "read");
          await repository.atomically(async (store) => {
            const file = (await store.catalog(context.workspace, [id])).find((entry) => entry.id === id);
            if (!file) throw new WorkspaceError("not_found", "There is no such file, or it has not been shared with you.");
            if (!isMounted(file) || file.owner !== caller.user) throw new WorkspaceError("invalid_input", `${file.name} is not a mounted file. Files of the workspace's own go to Trash with drive.file.trash.`);
            await store.remove(context.workspace, [id]);
            await announce(caller, "files.file.deleted", { ids: [id] }, id);
          });
          await access.forget(context.workspace, [id]);
          return { removed: [id] };
        }),
      ];
    },
  };
}
