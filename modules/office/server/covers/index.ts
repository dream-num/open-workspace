import { COVER_CROP, COVER_REVISION, coverTargetFor, coverUnits, routes, type CoverUnit, type ModuleStatus } from "@open-workspace/core/api";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contextFor, Picture, type Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, DOCUMENTS, EDITOR_SNAPSHOTS, type Caller, type CoverSource } from "@open-workspace/server-core/documents";
import { EVENTS } from "@open-workspace/server-core/events";
import { WHOLE_FILE, type ServerModule } from "@open-workspace/server-core/module";
import { BLOB_STORAGE } from "@open-workspace/server-core/storage";
import { coverClient } from "./client.ts";
import { createCoverQueue } from "./queue.ts";
import { renderCoverFromSource } from "./source.ts";
import { createCoverStore, type StoredCover } from "./store.ts";

/**
 * File covers (T5, DS2).
 *
 * Renders and persists the first page of Drive files in `BLOB_STORAGE.area("covers")`:
 *  - Native Univer documents (`doc`, `smartdoc`, `sheet`, `slide`, `base`, `board`, `pdf`)
 *  - Uploaded Office originals (`.docx`, `.doc`, `.xlsx`, `.xls`, `.csv`, `.tsv`, `.pptx`, `.ppt`, converted in memory)
 *  - Uploaded PDFs (`.pdf`, rendered directly via `pdfjs-dist` in `services/covers`)
 *
 * Pre-renders new files immediately and debounces continuous edits (`WORKSPACE_COVERS_DEBOUNCE_SECONDS`, default 30s).
 * Serves authorized callers via `GET /workspace-api/files/:id/cover` and `office.file.cover` (HTTP, MCP, CLI) while
 * keeping `POST /workspace-api/cover/:unit` and `office.page.render` for direct snapshot rendering.
 */
export const covers: ServerModule = {
  manifest: {
    id: "covers",
    version: "0.1.0",
    platform: 1,
    optional: [DOCUMENTS, EDITOR_SNAPSHOTS, BLOB_STORAGE, EVENTS],
  },
  start({ app, config, allow }, services) {
    const renderer = coverClient(config.coversUrl);
    const documents = services.find(DOCUMENTS);
    const editorSnapshots = services.find(EDITOR_SNAPSHOTS);
    const blobs = services.find(BLOB_STORAGE);
    const events = services.find(EVENTS);

    const store = createCoverStore(blobs?.area("covers"));
    const uploadsArea = blobs?.area("blobs");

    const queue = createCoverQueue({
      store,
      debounceMs: (config.coversDebounceSeconds ?? 30) * 1000,
      loadSource: async (workspace, fileId) => documents?.coverSource?.(workspace, fileId),
      renderSource: (source) => renderCoverFromSource(source, {
        renderer,
        uploads: uploadsArea,
        // Only configure exchange-node with the startup license when the exchange module is not active;
        // otherwise exchange owns the live / Admin-configured license.
        ...(editorSnapshots ? {} : { serverLicense: config.serverLicense }),
      }),
      log: (message) => app.log.debug(message),
    });

    /** Authorizes `caller` for `id`, enforces EN2 protection and label rules, and returns the persisted or freshly rendered cover. */
    async function fileCoverFor(caller: Caller, id: string): Promise<StoredCover> {
      if (!documents?.coverSource) {
        throw new WorkspaceError("unavailable", "Drive file catalog is unavailable.");
      }
      const entry = await documents.find(caller, id);
      if (!entry) {
        throw new WorkspaceError("not_found", "The file is unavailable.");
      }
      if (documents.protect) {
        await documents.protect(caller, id, "preview");
      }
      if (entry.protected || !await documents.allowed(caller, id, "read")) {
        throw new WorkspaceError("forbidden", "Covers are not generated for protected or restricted files.");
      }
      const source = await documents.coverSource(caller.workspace, id);
      if (!source || source.inTrash) {
        throw new WorkspaceError("not_found", "The file is unavailable.");
      }
      if (source.protected) {
        throw new WorkspaceError("forbidden", "Covers are not generated for protected or restricted files.");
      }
      // If a native collaborative document has not been mirrored to Drive yet, read its live snapshot once.
      let resolved: CoverSource = source;
      if (resolved.snapshot === undefined && resolved.kind !== "upload" && editorSnapshots) {
        const live = await editorSnapshots.read(caller, id).catch(() => undefined);
        if (live?.snapshot !== undefined) {
          resolved = { ...resolved, snapshot: live.snapshot, revision: Math.max(resolved.revision, live.revision) };
        }
      }
      return queue.getOrRender(caller.workspace, id, resolved);
    }

    const statusForError = (error: unknown) => {
      if (error instanceof WorkspaceError) {
        if (error.code === "not_found") return 404;
        if (error.code === "forbidden") return 403;
        if (error.code === "invalid_input") return 422;
      }
      return 503;
    };

    // Direct snapshot rendering route (kept for browser-only local mode and backwards compatibility).
    app.post<{ Params: { unit: CoverUnit }; Body: Record<string, unknown> }>(routes.cover(":unit"), {
      preHandler: allow("read"),
      bodyLimit: WHOLE_FILE,
      schema: {
        summary: "Draw the first page of a file",
        description: `Takes a file's saved content and answers with a PNG. When only part of the picture is the cover, the ${COVER_CROP} header gives that part as left,top,width,height.`,
        tags: ["covers"],
        params: { type: "object", properties: { unit: { type: "string", enum: [...coverUnits] } }, required: ["unit"] },
        body: { type: "object" },
      },
    }, async (request, reply) => {
      try {
        const image = await renderer.render(request.params.unit, request.body);
        if (image.crop) reply.header(COVER_CROP, image.crop);
        // A cover shows what a file holds: no cache keeps it for anyone after access is taken away (ENT-012).
        return reply.type("image/png").header("Cache-Control", "private, no-store").send(image.bytes);
      } catch (error) {
        return reply.code(error instanceof WorkspaceError && error.code === "invalid_input" ? 422 : 503).send({ message: error instanceof Error ? error.message : String(error) });
      }
    });

    // Authorized server-side persisted cover route for any supported Drive file (DS2).
    app.get<{ Params: { id: string } }>(routes.fileCover(":id"), {
      preHandler: allow("read"),
      schema: {
        summary: "Get or render a file's persisted cover",
        description: `Returns the persisted PNG cover of an authorized Drive file (native document, Office original, or PDF), rendering and caching it on first access. Refuses protected or label-restricted files.`,
        tags: ["covers"],
        params: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      },
    }, async (request, reply) => {
      try {
        const caller = callerOf(contextFor(request.principal!, "page", request.id));
        const image = await fileCoverFor(caller, request.params.id);
        if (image.crop) reply.header(COVER_CROP, image.crop);
        reply.header(COVER_REVISION, String(image.revision));
        // Never allow shared HTTP caches to retain a cover after access is revoked (ENT-012).
        return reply.type("image/png").header("Cache-Control", "private, no-store").send(image.bytes);
      } catch (error) {
        return reply.code(statusForError(error)).send({ message: error instanceof Error ? error.message : String(error) });
      }
    });

    // Background pre-rendering & cleanup from committed Drive / Authorization events (DS2).
    const stopListening = events && documents?.coverSource
      ? events.listen((event) => {
        const data = event.data as {
          id?: string;
          fileId?: string;
          ids?: string[];
          kind?: string;
          name?: string;
          fields?: string[];
          resource?: string | { id?: string };
          protected?: boolean;
        };
        if (event.type === "files.file.created" && data.id) {
          if (data.kind && !coverTargetFor({ kind: data.kind, name: data.name }) && (data.kind !== "upload" || Boolean(data.name))) return;
          if (config.coversUrl) queue.schedule(event.workspace, data.id, "immediate");
          return;
        }
        if (event.type === "files.file.saved" && data.id) {
          if (data.kind && !coverTargetFor({ kind: data.kind, name: data.name }) && (data.kind !== "upload" || Boolean(data.name))) return;
          if (config.coversUrl) queue.schedule(event.workspace, data.id, "save");
          return;
        }
        if (event.type === "files.file.deleted") {
          for (const id of data.ids ?? (data.id ? [data.id] : [])) {
            void queue.remove(event.workspace, id).catch(() => undefined);
          }
          return;
        }
        if (event.type === "files.file.changed" && data.id && data.fields?.some((field) => field === "trashedAt" || field === "protected")) {
          void documents.coverSource?.(event.workspace, data.id).then((source) => {
            if (!source || source.inTrash || source.protected) return queue.remove(event.workspace, data.id!);
          }).catch(() => undefined);
          return;
        }
        if (event.type === "drive.label.file.changed") {
          const targetId = data.fileId ?? data.id;
          if (!targetId) return;
          void documents.coverSource?.(event.workspace, targetId).then((source) => {
            if (!source || source.inTrash || source.protected) return queue.remove(event.workspace, targetId);
          }).catch(() => undefined);
          return;
        }
        if (event.type === "authorization.protection.changed") {
          const resourceId = typeof data.resource === "string" ? data.resource : data.resource?.id;
          if (!resourceId || data.protected === false) return;
          // Purge the protected resource itself and any direct/nested children if a folder or Shared Drive was protected.
          void (async () => {
            await queue.remove(event.workspace, resourceId);
            if (!documents.children) return;
            const pending = [resourceId];
            const seen = new Set(pending);
            while (pending.length) {
              const parent = pending.shift()!;
              const kids = await documents.children(event.workspace, parent).catch(() => []);
              for (const child of kids) {
                if (seen.has(child.id)) continue;
                seen.add(child.id);
                await queue.remove(event.workspace, child.id).catch(() => undefined);
                if (child.kind === "folder" || child.kind === "project") pending.push(child.id);
              }
            }
          })().catch(() => undefined);
        }
      })
      : undefined;

    /** Why covers cannot be drawn here, for a person who can do something about it. */
    const missing = (reason: ModuleStatus["covers"]["reason"]) => {
      if (reason === "unconfigured") return "Set WORKSPACE_COVERS_URL (or run `pnpm covers`) to enable file covers.";
      if (reason === "page") return "The cover service needs its built render page (`pnpm build:render`).";
      if (reason === "browser") return "The cover service needs a Chromium browser (`pnpm covers`).";
      return "The cover service is unavailable.";
    };

    const availability = async () => {
      const { ready, reason } = await renderer.status();
      return ready ? { state: "ready" as const } : { state: reason === "unavailable" ? "unavailable" as const : "not_configured" as const, reason: missing(reason) };
    };

    const render: Capability<{ unit: CoverUnit; content: Record<string, unknown> }> = {
      definition: {
        id: "office.page.render", version: 1, module: "office", kind: "query", effect: "none", idempotent: true, openWorld: false,
        acts: [{ act: "preview", resource: "office.input", reaches: ["outside"] }],
        channels: ["http", "mcp", "cli"], execution: "inline", requires: { scopes: ["read"] },
        leftOut: { automation: "Not a step of flows: a flow's steps hand nothing on to one another, so a picture drawn in one would go nowhere." },
        description: "Draws the first page of a spreadsheet, document, presentation, whiteboard or smart table as a PNG, exactly as the editor shows it. Give the content as a Univer snapshot, the JSON drive.file.read answers with for an editor's file.",
        input: {
          type: "object", required: ["unit", "content"],
          properties: {
            unit: { type: "string", enum: [...coverUnits], description: "What the content is: sheet, doc, slide, board, or base for a smart table." },
            content: { type: "object", description: "The Univer snapshot to draw." },
          },
        },
        output: { type: "string", description: "A PNG picture." },
      },
      availability,
      async run({ unit, content }) {
        return new Picture((await renderer.render(unit, content)).bytes, "image/png");
      },
    };

    const fileCover: Capability<{ id: string }> = {
      definition: {
        id: "office.file.cover", version: 1, module: "office", kind: "query", effect: "none", idempotent: true, openWorld: false,
        acts: [{ act: "preview", resource: "drive.file", reaches: ["outside"] }],
        channels: ["http", "mcp", "cli"], execution: "inline", requires: { scopes: ["read"] },
        leftOut: { automation: "Not a step of flows: a flow's steps hand nothing on to one another, so a picture drawn in one would go nowhere." },
        description: "Reads or renders the persisted first-page PNG cover of a Drive file (native document, spreadsheet, presentation, whiteboard, smart table, PDF, or uploaded Office/PDF file). Respects file permissions and refuses protected or label-restricted files.",
        input: {
          type: "object", required: ["id"],
          properties: {
            id: { type: "string", description: "The id of the Drive file." },
          },
        },
        output: { type: "string", description: "A PNG picture of the file's first page." },
      },
      availability,
      async run({ id }, context) {
        const image = await fileCoverFor(callerOf(context), id);
        return new Picture(image.bytes, "image/png");
      },
    };

    return {
      capabilities: [render as Capability, fileCover as Capability],
      status: (): Promise<ModuleStatus["covers"]> => renderer.status(),
      async notes() {
        const { ready, reason } = await renderer.status();
        return ready ? [] : [missing(reason)];
      },
      stop() {
        stopListening?.();
        queue.close();
      },
    };
  },
};
