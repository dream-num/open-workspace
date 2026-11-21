import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, readFile, rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { API, CONTENT_KIND, CONTENT_REVISION, routes, type ModuleStatus } from "@open-workspace/core/api";
import {
  CatalogError, contentRevision, fileEntrySchema, isTrashed, planConversion, planCopy, planCreate, planRemoval, planSave, planUpdate,
  type FilePatch, type NewFile, type WorkspaceFile,
} from "@open-workspace/core/files";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contextFor, type Capability } from "@open-workspace/server-core/capabilities";
import { EVENTS } from "@open-workspace/server-core/events";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import { WHOLE_FILE, type ServerModule } from "@open-workspace/server-core/module";
import { callerOf, DOCUMENTS, type Caller } from "@open-workspace/server-core/documents";
import type { FastifyRequest } from "fastify";
import { documentsOf, type Announce } from "./documents.ts";
import { FILES_REPOSITORY } from "./repository.ts";

/*
 * The file catalog and the content of the files, kept on the server so that every browser, and every program
 * with permission, sees the same workspace. The rules for changing the catalog are the shared ones
 * (platform/core/src/files.ts), which the page also follows when it keeps a catalog of its own without a server.
 *
 * An entry and an editor's snapshot are rows in the database, reached only through the repository. The bytes
 * of an uploaded file are files on disk, named by the entry's id. Everything is one person's: a route only
 * ever touches the catalog of the principal that calls it.
 */

// Ids are made here or come from a browser's catalog on import. Either way they also name files on disk.
const ID = "^[A-Za-z0-9_-]{1,80}$";
const idParams = { type: "object", properties: { id: { type: "string", pattern: ID } }, required: ["id"] } as const;
type WithId = { Params: { id: string } };
const tags = ["files"];
/** Text an uploaded file may be read as by a tool, and up to what size. */
const READABLE = /^text\/|^application\/(json|xml|yaml|x-yaml|javascript)/;
const READABLE_SIZE = 1024 * 1024;

/** The settings of the files (architecture, section 12): the deployment sets the largest upload, an organization may lower it. */
const fileEvent = (type: string, description: string, properties: Record<string, unknown>) =>
  ({ type, version: 1, description, resource: "drive.file", data: { type: "object" as const, required: Object.keys(properties), properties } });
/**
 * What the files tell the rest of the workspace (W7). An event names the file and what changed, not what is in it:
 * whoever needs the content reads it with their own permission.
 */
const fileEvents = [
  fileEvent("files.file.created", "A file, folder or project was made: new, copied, uploaded or opened with an editor.",
    { id: { type: "string" }, kind: { type: "string" }, name: { type: "string" }, parentId: { type: ["string", "null"] } }),
  fileEvent("files.file.changed", "A file was renamed, moved, starred, put in Trash or brought back. `fields` names what changed.",
    { id: { type: "string" }, kind: { type: "string" }, fields: { type: "array", items: { type: "string" } } }),
  fileEvent("files.file.saved", "A file's content was saved, by an editor, an upload or a program. `revision` is the content's new revision.",
    { id: { type: "string" }, kind: { type: "string" }, revision: { type: "number" } }),
  fileEvent("files.file.deleted", "Files in Trash were deleted for good.", { ids: { type: "array", items: { type: "string" } } }),
];

const settings: ConfigDefinition[] = [{
  key: "files.maxUploadMegabytes", version: 1, type: "integer", label: "Largest upload",
  description: "The largest file a person can upload, in megabytes. An organization may set it lower than the deployment, never higher.",
  default: 1024, minimum: 1, scopes: ["organization"], narrows: true, effect: "live",
}];

export const files: ServerModule = {
  manifest: {
    id: "files", version: "0.1.0", platform: 1, requires: [FILES_REPOSITORY, CONFIGURATION], optional: [EVENTS], provides: [DOCUMENTS],
    configuration: settings, events: fileEvents,
  },
  async start({ app, config, allow, directory }, services) {
    const repository = services.get(FILES_REPOSITORY);
    const configuration = services.get(CONFIGURATION);
    const events = services.find(EVENTS);
    // Called inside the change's transaction, so the event is kept exactly when the change is.
    const announce: Announce = async (caller, type, data, subject) => {
      if (events && caller.context) await events.publish(caller.context, type, data, { subject });
    };
    /**
     * Passes bytes on until there are more than `limit`, and then lets the rest go by unwritten, so that the request
     * still ends and can be answered with the reason. Breaking it off would leave the browser with a closed connection.
     */
    const capped = (limit: number) => {
      let seen = 0;
      const stream = new Transform({
        transform(chunk: Buffer, _encoding, next) {
          seen += chunk.length;
          next(null, seen > limit ? undefined : chunk);
        },
      });
      return Object.assign(stream, { over: () => seen > limit });
    };
    // Other modules work on the files through this port, not through the database or this module.
    services.provide(DOCUMENTS, documentsOf(repository, announce));
    const blobs = await directory("blobs");
    const blob = (id: string) => resolve(blobs, id);
    const mine = async ({ workspace, user }: Caller, id: string) => (await repository.list(workspace, user)).find((file) => file.id === id);
    /** The person a page's request is from, in the organization it works in. */
    const me = (request: FastifyRequest): Caller => ({
      workspace: request.principal!.workspace!.id, user: request.principal!.user.id, context: contextFor(request.principal!, "page", request.id),
    });

    /** Changes one entry by the catalog's rules and stores the outcome. */
    const change = (caller: Caller, id: string, patch: FilePatch) => repository.atomically(async (store) => {
      const { workspace, user } = caller;
      const entry = planUpdate(await store.list(workspace, user), id, patch, Date.now());
      await store.put(workspace, user, entry);
      // Opening a file says when it was last opened, which changes nothing anyone else would act on.
      const fields = Object.keys(patch).filter((field) => field !== "openedAt");
      if (fields.length) await announce(caller, "files.file.changed", { id, kind: entry.kind, fields }, id);
      return entry;
    });
    // What a program is told of an entry: what it needs to find it again, without the text of its first page.
    const described = ({ preview: _preview, ...entry }: WorkspaceFile) => entry;
    function named(value: unknown) {
      const name = typeof value === "string" ? value.trim() : "";
      if (!name) throw new WorkspaceError("invalid_input", "A name is needed.");
      return name;
    }

    /** Stores the entry `plan` gives next to `source`, with a copy of the source's content. */
    async function derive(caller: Caller, source: string, plan: (files: WorkspaceFile[], id: string) => WorkspaceFile, bytesOnly = false) {
      const { workspace, user } = caller;
      const stored = await mine(caller, source) && await repository.content(workspace, source);
      if (bytesOnly && stored?.kind !== "bytes") throw new CatalogError("The uploaded file is unavailable.");
      const id = randomUUID();
      if (stored?.kind === "bytes") await copyFile(blob(source), blob(id));
      try {
        return await repository.atomically(async (store) => {
          const entry = plan(await store.list(workspace, user), id);
          await store.put(workspace, user, entry);
          if (stored) await store.putContent(workspace, id, stored);
          await announce(caller, "files.file.created", { id, kind: entry.kind, name: entry.name, parentId: entry.parentId }, id);
          return entry;
        });
      } catch (error) {
        await rm(blob(id), { force: true });
        throw error;
      }
    }

    await app.register(async (scope) => {
      // A change the catalog refuses is the caller's to fix, and says how.
      scope.setErrorHandler((error, _request, reply) =>
        error instanceof CatalogError ? reply.code(409).send({ message: error.message }) : reply.send(error));
      // The bytes of a file arrive as a stream and go to disk without being held in memory.
      scope.addContentTypeParser("application/octet-stream", (_request, payload, done) => done(null, payload));

      scope.get(routes.files, { preHandler: allow("read"), schema: { summary: "The caller's file catalog", tags } },
        async (request, reply) => {
          const { workspace, user } = me(request);
          return reply.header("Cache-Control", "no-store").send(await repository.list(workspace, user));
        });

      scope.post<{ Body: Omit<NewFile, "id"> }>(routes.files, {
        preHandler: allow("write"),
        schema: {
          summary: "Add a file, a folder or a project", description: "A file that has bytes, such as an upload, gets them next with PUT on its bytes.", tags,
          body: {
            type: "object", required: ["kind", "name", "parentId"],
            properties: {
              kind: { type: "string" }, name: { type: "string", minLength: 1 }, parentId: { type: ["string", "null"] },
              templateId: { type: "string" }, preview: { type: "string" }, importName: { type: "string" },
              mediaType: { type: "string" }, size: { type: "number" },
            },
          },
        },
      }, async (request, reply) => {
        const caller = me(request);
        const { workspace, user } = caller;
        const file = await repository.atomically(async (store) => {
          const entry = planCreate(await store.list(workspace, user), { ...request.body, id: randomUUID() }, Date.now());
          await store.put(workspace, user, entry);
          await announce(caller, "files.file.created", { id: entry.id, kind: entry.kind, name: entry.name, parentId: entry.parentId }, entry.id);
          return entry;
        });
        return reply.code(201).send(file);
      });

      scope.put<WithId & { Body: Readable }>(routes.fileBytes(":id"), {
        preHandler: allow("write"),
        schema: { summary: "Store the bytes of a file", description: "The body is the file, sent as application/octet-stream. It becomes the content of an entry that was added before: an upload, or an editor file waiting to convert an Office file.", tags, params: idParams },
      }, async (request, reply) => {
        const caller = me(request);
        const { workspace, user } = caller;
        const { id } = request.params;
        const file = await mine(caller, id);
        if (!file) return reply.code(404).send({ message: "The file is unavailable." });
        const megabytes = await configuration.value<number>("files.maxUploadMegabytes", placesOf(workspace, user)) ?? 1024;
        const limit = megabytes * 1024 * 1024;
        if (Number(request.headers["content-length"] ?? 0) > limit) {
          return reply.code(413).send({ message: `The file is larger than ${megabytes} MB, the largest this workspace takes.` });
        }
        // The bytes land under a name nothing reads, and take the file's name only once they are all here. The
        // name is this request's own, so that a second try does not meet what the first leaves behind.
        const arriving = blob(`${id}.${randomUUID()}.part`);
        try {
          const target = createWriteStream(arriving);
          const cap = capped(limit);
          await pipeline(request.body, cap, target);
          if (cap.over()) return reply.code(413).send({ message: `The file is larger than ${megabytes} MB, the largest this workspace takes.` });
          await rename(arriving, blob(id));
          const entry = file.kind === "upload" ? { ...file, size: target.bytesWritten } : file;
          await repository.atomically(async (store) => {
            await store.put(workspace, user, entry);
            await store.putContent(workspace, id, { kind: "bytes", mediaType: file.mediaType });
            await announce(caller, "files.file.saved", { id, kind: entry.kind, revision: contentRevision(entry) }, id);
          });
          return reply.send(entry);
        } finally {
          await rm(arriving, { force: true });
        }
      });

      scope.patch<WithId & { Body: Record<string, unknown> }>(routes.file(":id"), {
        preHandler: allow("write"),
        schema: {
          summary: "Rename, move, star, trash or restore a file", description: "A field set to null is cleared.", tags, params: idParams,
          body: {
            type: "object", additionalProperties: false,
            properties: {
              name: { type: "string", minLength: 1 }, parentId: { type: ["string", "null"] }, starred: { type: ["boolean", "null"] },
              openedAt: { type: ["number", "null"] }, trashedAt: { type: ["number", "null"] }, watermark: { type: ["string", "null"] },
              kind: { type: "string" }, importName: { type: ["string", "null"] },
            },
          },
        },
      }, async (request, reply) => {
        // JSON has no way to say "present and empty", so null stands for it; only a parent can really be null.
        const patch = Object.fromEntries(Object.entries(request.body)
          .map(([key, value]) => [key, value === null && key !== "parentId" ? undefined : value])) as FilePatch;
        return reply.send(await change(me(request), request.params.id, patch));
      });

      scope.delete<WithId>(routes.file(":id"), {
        preHandler: allow("write"), schema: { summary: "Delete a file in Trash for good, with everything inside it", tags, params: idParams },
      }, async (request, reply) => {
        const caller = me(request);
        const { workspace, user } = caller;
        const removed = await repository.atomically(async (store) => {
          const ids = planRemoval(await store.list(workspace, user), request.params.id);
          await store.remove(workspace, user, ids);
          await announce(caller, "files.file.deleted", { ids }, request.params.id);
          return ids;
        });
        await Promise.all(removed.map((id) => rm(blob(id), { force: true })));
        return reply.send({ removed });
      });

      scope.get<WithId>(routes.fileContent(":id"), {
        preHandler: allow("read"),
        schema: { summary: "A file's content", description: `The ${CONTENT_KIND} header says what it is: an editor's snapshot as JSON, or the bytes of an uploaded file. A file with nothing saved yet answers 204.`, tags, params: idParams },
      }, async (request, reply) => {
        const caller = me(request);
        const file = await mine(caller, request.params.id);
        if (!file) return reply.code(404).send({ message: "The file is unavailable." });
        const stored = await repository.content(caller.workspace, file.id);
        // A file that was never opened has nothing saved yet. That is an answer, not a failure.
        reply.header("Cache-Control", "no-store").header(CONTENT_REVISION, contentRevision(file));
        if (!stored) return reply.code(204).send();
        reply.header(CONTENT_KIND, stored.kind);
        return stored.kind === "snapshot" ? reply.type("application/json").send(stored.body)
          : reply.type(stored.mediaType || "application/octet-stream").send(createReadStream(blob(file.id)));
      });

      scope.put<WithId & { Body: { content: unknown; preview: string; base?: number } }>(routes.fileContent(":id"), {
        preHandler: allow("write"), bodyLimit: WHOLE_FILE,
        schema: {
          summary: "Save an editor's content", tags, params: idParams,
          body: { type: "object", required: ["content", "preview"], properties: { content: {}, preview: { type: "string" }, base: { type: "number" } } },
        },
      }, async (request, reply) => {
        const caller = me(request);
        const { workspace, user } = caller;
        const { id } = request.params;
        const file = await repository.atomically(async (store) => {
          const entry = planSave(await store.list(workspace, user), id, request.body.preview, Date.now(), request.body.base);
          await store.put(workspace, user, entry);
          await store.putContent(workspace, id, { kind: "snapshot", body: JSON.stringify(request.body.content) });
          await announce(caller, "files.file.saved", { id, kind: entry.kind, revision: contentRevision(entry) }, id);
          return entry;
        });
        // An Office file that waited here to be converted has become the snapshot just saved.
        await rm(blob(id), { force: true });
        return reply.send(file);
      });

      scope.post<WithId & { Body: { name: string } }>(routes.fileCopy(":id"), {
        preHandler: allow("write"),
        schema: { summary: "Copy a file and its content", tags, params: idParams, body: { type: "object", required: ["name"], properties: { name: { type: "string", minLength: 1 } } } },
      }, async (request, reply) => reply.code(201).send(await derive(me(request), request.params.id,
        (all, id) => planCopy(all, request.params.id, id, request.body.name, Date.now()))));

      scope.post<WithId & { Body: { kind: string } }>(routes.fileConversion(":id"), {
        preHandler: allow("write"),
        schema: {
          summary: "Open an uploaded file with an editor", description: "Adds an editor file next to the upload. It holds the upload's bytes until its editor converts them.",
          tags, params: idParams, body: { type: "object", required: ["kind"], properties: { kind: { type: "string" } } },
        },
      }, async (request, reply) => reply.code(201).send(await derive(me(request), request.params.id,
        (all, id) => planConversion(all, request.params.id, id, request.body.kind, Date.now()), true)));

      scope.post<{ Body: { files: WorkspaceFile[] } }>(routes.catalogImport, {
        preHandler: allow("write"), bodyLimit: WHOLE_FILE,
        schema: { summary: "Take over a browser's catalog", description: "Stores the entries as they are, dates included. An id another file already has is replaced, and the answer maps each such id to its new one. Only an empty catalog accepts them.", tags, body: { type: "object", required: ["files"], properties: { files: { type: "array", items: { type: "object" } } } } },
      }, async (request, reply) => {
        const { workspace, user } = me(request);
        if (request.body.files.some((file) => !new RegExp(ID).test(String(file.id)))) return reply.code(400).send({ message: "A file has an id that cannot be stored." });
        // A browser makes up its ids alone, and the sample files it starts with have the same ones in every
        // browser. An id that someone's file already has is replaced here, and the answer says by what.
        const ids: Record<string, string> = {};
        await repository.atomically(async (store) => {
          if ((await store.list(workspace, user)).length) throw new CatalogError("This workspace already has files.");
          for (const id of await store.taken(request.body.files.map((file) => file.id))) ids[id] = randomUUID();
          for (const file of request.body.files) {
            await store.put(workspace, user, { ...file, id: ids[file.id] ?? file.id, parentId: file.parentId && (ids[file.parentId] ?? file.parentId) });
          }
        });
        return reply.send({ ids });
      });

      scope.put<WithId & { Body: unknown }>(routes.importedSnapshot(":id"), {
        preHandler: allow("write"), bodyLimit: WHOLE_FILE,
        schema: { summary: "The snapshot of an imported file", description: "Stores an editor's content for an entry that came with an imported catalog. The entry keeps its dates.", tags, params: idParams },
      }, async (request, reply) => {
        const caller = me(request);
        const file = await mine(caller, request.params.id);
        if (!file) return reply.code(404).send({ message: "The file is unavailable." });
        await repository.putContent(caller.workspace, file.id, { kind: "snapshot", body: JSON.stringify(request.body) });
        return reply.code(204).send();
      });

      // The end-to-end tests start each case from an empty workspace. The route exists only when asked for.
      if (config.testing) {
        scope.post(`${API}/testing/reset`, { preHandler: allow("write"), schema: { hide: true } }, async (request, reply) => {
          const { workspace, user } = me(request);
          const ids = (await repository.list(workspace, user)).map((file) => file.id);
          await repository.atomically((store) => store.remove(workspace, user, ids));
          await Promise.all(ids.map((id) => rm(blob(id), { force: true })));
          return reply.code(204).send();
        });
      }
    });

    // What programs and flows can do with the files: the capabilities of Drive. They go by the rules the page's
    // routes go by (core/files.ts), so a program can do what a person can do in Drive and nothing else. Deleting
    // for good is left to people.
    const id = { type: "string", description: "The id of the file or folder, as drive.file.list gives it." };
    const base = { version: 1, module: "drive", channels: ["http", "mcp", "automation"], execution: "inline" } as const;
    const query = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
    const command = { ...base, kind: "command", effect: "write", requires: { scopes: ["write"] } } as const;
    const unknownFile = () => new WorkspaceError("not_found", "There is no file with that id. Use drive.file.list to see the ids.");
    const readOnly = { state: "unsupported", reason: "The store this workspace keeps its files in only reads." } as const;
    const capability = <Input,>(definition: CapabilityDefinition, run: Capability<Input>["run"]): Capability => ({
      definition, run,
      // A store that only reads cannot do what a command would change.
      availability: () => definition.kind === "command" && repository.readOnly ? readOnly : { state: "ready" },
    } as Capability);

    const capabilities: Capability[] = [
      capability({
        ...query, id: "drive.file.list",
        description: "Lists the files of the workspace: documents, spreadsheets, presentations, uploads and the folders they are in. Each has an id, a name, a kind, the id of its folder (null at the top) and when it last changed. Files in Trash are left out.",
        input: { type: "object" },
        output: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, kind: { type: "string" }, parentId: { type: ["string", "null"] }, modifiedAt: { type: "number" } }, required: ["id", "name", "kind", "parentId", "modifiedAt"] } },
      }, async (_input, context) => {
        const { workspace, user } = callerOf(context);
        const all = await repository.list(workspace, user);
        return all.filter((file) => !isTrashed(all, file)).map(({ id, name, kind, parentId, modifiedAt }) => ({ id, name, kind, parentId, modifiedAt }));
      }),
      capability<{ id: string }>({
        ...query, id: "drive.file.read",
        description: "Reads one file by the id that drive.file.list gives. An editor's file comes back as its Univer snapshot, the JSON the editor saves. An uploaded text file comes back as its text; for other uploads the answer says what the file is.",
        input: { type: "object", properties: { id }, required: ["id"] },
        output: { type: "string", description: "The snapshot as JSON text, the file's text, or a sentence about the file." },
      }, async ({ id }, context) => {
        const file = await mine(callerOf(context), id);
        if (!file) throw unknownFile();
        const stored = await repository.content(context.workspace, file.id);
        if (!stored) return `${file.name} has no content yet: it has not been opened since it was made.`;
        if (stored.kind === "snapshot") return stored.body ?? "";
        if (READABLE.test(stored.mediaType ?? "") && (file.size ?? Infinity) <= READABLE_SIZE) return readFile(blob(file.id), "utf8");
        return `${file.name} is a ${stored.mediaType || "binary"} file of ${file.size ?? "unknown"} bytes. Its content is not text.`;
      }),
      capability<{ name: string; folder?: string; project?: boolean }>({
        ...command, id: "drive.folder.create", idempotent: false,
        description: "Makes a folder, or a project: a top-level place for a team's files, next to My files. Answers with the new entry.",
        input: {
          type: "object", required: ["name"],
          properties: {
            name: { type: "string", description: "What to call it." },
            folder: { type: "string", description: "The id of the folder or project to make it in. Left out, it is made at the top." },
            project: { type: "boolean", description: "True makes a project instead of a folder. A project is always at the top." },
          },
        },
        output: fileEntrySchema,
      }, async ({ name, folder, project }, context) => {
        const caller = callerOf(context);
        const { workspace, user } = caller;
        return described(await repository.atomically(async (store) => {
          const entry = planCreate(await store.list(workspace, user),
            { id: randomUUID(), kind: project ? "project" : "folder", name: named(name), parentId: folder ?? null }, Date.now());
          await store.put(workspace, user, entry);
          await announce(caller, "files.file.created", { id: entry.id, kind: entry.kind, name: entry.name, parentId: entry.parentId }, entry.id);
          return entry;
        }));
      }),
      capability<{ id: string; name?: string; folder?: string | null; starred?: boolean }>({
        ...command, id: "drive.file.update", idempotent: true,
        description: "Renames a file or folder, moves it, or stars it. Give the id and only what should change. Answers with the entry as it is afterwards.",
        input: {
          type: "object", required: ["id"],
          properties: {
            id,
            name: { type: "string", description: "The new name." },
            folder: { type: ["string", "null"], description: "The id of the folder or project to move it into, or null for the top." },
            starred: { type: "boolean", description: "Whether it is starred." },
          },
        },
        output: fileEntrySchema,
      }, async ({ id, name, folder, starred }, context) => {
        const patch: FilePatch = {};
        if (name !== undefined) patch.name = named(name);
        if (folder !== undefined) patch.parentId = folder;
        if (starred !== undefined) patch.starred = starred || undefined;
        return described(await change(callerOf(context), id, patch));
      }),
      capability<{ id: string }>({
        ...command, id: "drive.file.trash", idempotent: true,
        description: "Moves a file or a folder with everything in it to Trash. It stays there until a person deletes it for good, and drive.file.restore brings it back.",
        input: { type: "object", required: ["id"], properties: { id } },
        output: fileEntrySchema,
      }, async ({ id }, context) => described(await change(callerOf(context), id, { trashedAt: Date.now() }))),
      capability<{ id: string }>({
        ...command, id: "drive.file.restore", idempotent: true,
        description: "Brings a file or folder back from Trash, to where it was. If its folder is still in Trash it comes back at the top.",
        input: { type: "object", required: ["id"], properties: { id: { type: "string", description: "The id of the file or folder in Trash." } } },
        output: fileEntrySchema,
      }, async ({ id }, context) => described(await change(callerOf(context), id, { trashedAt: undefined }))),
      capability<{ id: string; name?: string }>({
        ...command, id: "drive.file.copy", idempotent: false,
        description: "Makes a copy of a file, with its content, next to the original. Folders cannot be copied. Answers with the copy's entry.",
        input: {
          type: "object", required: ["id"],
          properties: {
            id: { type: "string", description: "The id of the file to copy." },
            name: { type: "string", description: "The copy's name. Left out, it is \"Copy of\" and the original's name." },
          },
        },
        output: fileEntrySchema,
      }, async ({ id, name }, context) => {
        const caller = callerOf(context);
        const source = await mine(caller, id);
        if (!source) throw unknownFile();
        return described(await derive(caller, source.id,
          (all, copyId) => planCopy(all, source.id, copyId, name === undefined ? `Copy of ${source.name}` : named(name), Date.now())));
      }),
    ];
    return { status: (): ModuleStatus["files"] => ({ ready: true }), capabilities };
  },
};
