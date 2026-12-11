import { COVER_CROP, COVER_REVISION, coverTargetFor, coverUnits, routes, type CoverUnit, type ModuleStatus } from "@open-workspace/core/api";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contextFor, Picture, type Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, DOCUMENTS, EDITOR_SNAPSHOTS, FORM_COVER_PAGES, SITE_COVER_PAGES, type Caller, type CoverSource } from "@open-workspace/server-core/documents";
import { EVENTS } from "@open-workspace/server-core/events";
import { WHOLE_FILE, type ServerModule } from "@open-workspace/server-core/module";
import { BLOB_STORAGE } from "@open-workspace/server-core/storage";
import { RetryLater, TASKS } from "@open-workspace/server-core/tasks";
import { coverClient } from "./client.ts";
import { createCoverQueue } from "./queue.ts";
import { renderCoverFromSource } from "./source.ts";
import { createCoverStore, type StoredCover } from "./store.ts";

/** OWS worker queue name for distributed background cover rendering (N5, DS2). */
export const COVERS_QUEUE = "covers";
/** OWS task kind executed by worker nodes for background cover rendering. */
export const COVER_RENDER_TASK = "office.cover.render";
const SWEEP_INTERVAL_MS = 3_600_000;

interface CoverEventData {
  id?: string;
  fileId?: string;
  ids?: string[];
  kind?: string;
  fields?: string[];
  resource?: string | { id?: string };
  protected?: boolean;
}

/**
 * File covers (T5, DS2).
 *
 * Renders and persists the first page of Drive files in `BLOB_STORAGE.area("covers")`:
 *  - Native Univer documents (`doc`, `smartdoc`, `sheet`, `slide`, `base`, `board`, `pdf`)
 *  - Uploaded Office originals (`.docx`, `.doc`, `.xlsx`, `.xls`, `.csv`, `.tsv`, `.pptx`, `.ppt`, converted in memory)
 *  - Uploaded PDFs (`.pdf`, rendered directly via `pdfjs-dist` in `services/covers`)
 *
 * Integrates natively into OWS's distributed architecture (`EVENTS.subscribe` + `TASKS` queue `covers`):
 *  - Single-node and multi-node deployments route background cover rendering & cleanup through the database outbox
 *    and `worker` task leases, using deterministic time-bucket `idempotencyKey` + `runAfter` so bursts of continuous
 *    edits across any nodes coalesce into one delayed task (`WORKSPACE_COVERS_DEBOUNCE_SECONDS`, default 30s).
 *  - Interactive `GET /workspace-api/files/:id/cover` and `office.file.cover` on any `api` node serve cached covers
 *    from shared `BLOB_STORAGE` in O(1) or single-flight render on cache miss.
 */
export const covers: ServerModule = {
  manifest: {
    id: "covers",
    version: "0.1.0",
    platform: 1,
    optional: [DOCUMENTS, EDITOR_SNAPSHOTS, BLOB_STORAGE, EVENTS, TASKS, { ...SITE_COVER_PAGES, lookup: "on-use" }, { ...FORM_COVER_PAGES, lookup: "on-use" }],
  },
  start({ app, config, allow }, services) {
    const renderer = coverClient(config.coversUrl);
    const documents = services.find(DOCUMENTS);
    const editorSnapshots = services.find(EDITOR_SNAPSHOTS);
    const blobs = services.find(BLOB_STORAGE);
    const events = services.find(EVENTS);
    const tasks = services.find(TASKS);

    const store = createCoverStore(blobs?.area("covers"));
    const uploadsArea = blobs?.area("blobs");
    const debounceMs = (config.coversDebounceSeconds ?? 30) * 1000;

    function pagesFor(kind?: string) {
      if (kind === "site") return services.find(SITE_COVER_PAGES);
      if (kind === "form") return services.find(FORM_COVER_PAGES);
    }

    async function loadSource(workspace: string, id: string) {
      const source = await documents?.coverSource?.(workspace, id);
      if (!source || source.inTrash || source.protected) return source;
      if (source.kind !== "site" && source.kind !== "form") return source;
      const revision = await pagesFor(source.kind)?.draftVersion(workspace, id);
      return revision === undefined ? undefined : { ...source, revision };
    }

    const queue = createCoverQueue({
      store,
      debounceMs,
      loadSource,
      renderSource: async (source, workspace) => {
        if (source.kind === "site" || source.kind === "form") {
          const page = await pagesFor(source.kind)?.snapshot(workspace, source.id, source.revision);
          if (!page) throw new WorkspaceError("not_found", "The cover revision is unavailable.");
          return renderer.render(source.kind, page);
        }
        return renderCoverFromSource(source, {
          renderer,
          uploads: uploadsArea,
          // Only configure exchange-node with the startup license when the exchange module is not active;
          // otherwise exchange owns the live / Admin-configured license.
          ...(editorSnapshots ? {} : { serverLicense: config.serverLicense }),
        });
      },
      log: (message) => app.log.debug(message),
    });

    async function removeCovers(workspace: string, id: string) {
      await queue.remove(workspace, id);
      const related = await services.find(FORM_COVER_PAGES)?.relatedFiles(workspace, id);
      for (const formId of related ?? []) await queue.remove(workspace, formId);
    }

    /** Purges persisted covers for a resource and any nested children (e.g. a newly protected folder or Shared Drive). */
    async function purgeTree(workspace: string, resourceId: string): Promise<void> {
      await removeCovers(workspace, resourceId);
      if (!documents?.children) return;
      const pending = [resourceId];
      const seen = new Set(pending);
      while (pending.length) {
        const parent = pending.shift()!;
        const kids = await documents.children(workspace, parent).catch(() => []);
        for (const child of kids) {
          if (seen.has(child.id)) continue;
          seen.add(child.id);
          await removeCovers(workspace, child.id).catch(() => undefined);
          if (child.kind === "folder" || child.kind === "project") pending.push(child.id);
        }
      }
    }

    /** Authorizes `caller` for `id`, enforces EN2 protection and label rules, and returns the persisted or freshly rendered cover. */
    async function fileCoverFor(caller: Caller, id: string): Promise<StoredCover> {
      if (!documents?.coverSource) {
        throw new WorkspaceError("unavailable", "Drive file catalog is unavailable.");
      }
      const entry = await documents.find(caller, id);
      const hasModulePages = services.find(SITE_COVER_PAGES) || services.find(FORM_COVER_PAGES);
      const kind = entry?.kind ?? (hasModulePages && (await documents.entry(caller.workspace, id))?.kind);
      if (kind === "site" || kind === "form") {
        const pages = pagesFor(kind);
        const context = caller.context;
        if (!context || !pages) throw new WorkspaceError("not_found", "The file is unavailable.");
        const version = await pages.versionFor(context, id);
        if (version === undefined) throw new WorkspaceError("not_found", "The cover is unavailable.");
        await documents.protect?.(caller, id, "preview");
        const source = await documents.coverSource(caller.workspace, id);
        if (!source || source.inTrash || source.protected) throw new WorkspaceError("forbidden", "The cover is unavailable.");
        const image = await queue.getOrRender(caller.workspace, id, { ...source, revision: version });
        const current = await documents.entry(caller.workspace, id);
        if (!current || current.inTrash || await pages.versionFor(context, id) !== version || await documents.permitsCover?.(caller.workspace, id) === false) {
          throw new WorkspaceError("not_found", "The cover changed or is unavailable.");
        }
        return image;
      }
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
        if (error.code === "rate_limited") return 429;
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
        return reply.type(image.contentType).header("Cache-Control", "private, no-store").send(image.bytes);
      } catch (error) {
        return reply.code(error instanceof WorkspaceError && error.code === "invalid_input" ? 422 : 503).send({ message: error instanceof Error ? error.message : String(error) });
      }
    });

    // Authorized server-side persisted cover route for any supported Drive file (DS2).
    app.get<{ Params: { id: string } }>(routes.fileCover(":id"), {
      preHandler: allow("read"),
      schema: {
        summary: "Get or render a file's persisted cover",
        description: `Returns the persisted cover image (WebP or PNG) of an authorized Drive file (native document, Site home, Form, Office original, or PDF), rendering and caching it on first access. Refuses protected or label-restricted files.`,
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
        return reply.type(image.contentType).header("Cache-Control", "private, no-store").send(image.bytes);
      } catch (error) {
        return reply.code(statusForError(error)).send({ message: error instanceof Error ? error.message : String(error) });
      }
    });

    // Upload events can omit the filename and MIME type. Resolve both from the committed bytes.
    const isRenderableEvent = (data: CoverEventData) =>
      Boolean(data.id && (!data.kind || data.kind === "upload" || coverTargetFor({ kind: data.kind })));

    function moduleSave(type: string) {
      if (type === "sites.project.created" || type === "forms.form.created") return "immediate";
      if (type === "sites.project.updated" || type === "forms.form.changed" || type === "forms.form.published" || type === "forms.form.unpublished") return "save";
    }

    const systemContext = (workspace: string, requestId: string): ExecutionContext => ({
      workspace,
      actor: SYSTEM_ACTOR,
      scopes: ["read"],
      channel: "automation",
      requestId,
    });

    // Cluster-native background processing via OWS TASKS + durable outbox subscriber (N5, DS2).
    let stopListening: (() => void) | undefined;
    let sweepTimer: ReturnType<typeof setInterval> | undefined;

    if (tasks && events && documents?.coverSource) {
      tasks.defineQueue({
        name: COVERS_QUEUE,
        concurrency: 2,
        timeoutMs: 60_000,
        maxWaiting: 10_000,
        maxWaitingPerOrganization: 500,
        organizationShare: 1,
        breaker: { failures: 5, cooldownMs: 30_000 },
      });

      tasks.define({
        kind: COVER_RENDER_TASK,
        queue: COVERS_QUEUE,
        maxAttempts: 3,
        description: "Renders and persists the first-page cover of a Drive file in BLOB_STORAGE.",
        async run({ fileId }: { fileId: string }, { context }) {
          if (context.actor.kind !== "system") {
            throw new WorkspaceError("forbidden", "Only the covers worker renders background file covers.");
          }
          if (!config.coversUrl) return { skipped: "unconfigured" };
          const source = await loadSource(context.workspace, fileId);
          if (!source || source.inTrash || source.protected) {
            await removeCovers(context.workspace, fileId).catch(() => undefined);
            return { skipped: "unavailable" };
          }
          if (source.kind !== "site" && source.kind !== "form" && !source.snapshot && !source.blobKey) return { skipped: "empty" };
          try {
            const cover = await queue.getOrRender(context.workspace, fileId, source);
            return { revision: cover.revision };
          } catch (error) {
            if (error instanceof WorkspaceError) {
              // Unrenderable / forbidden / missing files end cleanly without retrying.
              if (error.code === "invalid_input" || error.code === "forbidden" || error.code === "not_found" || error.code === "not_configured") {
                return { skipped: error.code };
              }
              if (error.code === "rate_limited") {
                const retryMs = Math.max(1_000, ((error.toBody().retryAfter ?? 2) * 1_000));
                throw new RetryLater(error.message, retryMs, { unavailable: false });
              }
              if (error.code === "unavailable") {
                throw new RetryLater(error.message, 10_000, { unavailable: true });
              }
            }
            throw error;
          }
        },
      });

      const enqueueRender = async (workspace: string, fileId: string, scene: "immediate" | "save", eventId: string) => {
        if (!config.coversUrl) return;
        const now = Date.now();
        if (scene === "immediate" || debounceMs === 0) {
          const key = `cover:now:${workspace}:${fileId}:${eventId}`;
          await tasks.enqueue(COVER_RENDER_TASK, { fileId }, systemContext(workspace, key), { idempotencyKey: key, priority: "batch" }).catch(() => undefined);
          return;
        }
        const exists = await store.has(workspace, fileId).catch(() => false);
        if (!exists) {
          const key = `cover:first:${workspace}:${fileId}:${eventId}`;
          await tasks.enqueue(COVER_RENDER_TASK, { fileId }, systemContext(workspace, key), { idempotencyKey: key, priority: "batch" }).catch(() => undefined);
          return;
        }
        // Deterministic time-bucket idempotencyKey coalesces bursts across all cluster nodes into ONE delayed task.
        const bucket = Math.floor(now / debounceMs);
        const key = `cover:save:${workspace}:${fileId}:${bucket}`;
        const runAfter = (bucket + 1) * debounceMs;
        await tasks.enqueue(COVER_RENDER_TASK, { fileId }, systemContext(workspace, key), { idempotencyKey: key, runAfter, priority: "batch" }).catch(() => undefined);
      };

      events.subscribe({
        name: "office.covers",
        types: [
          "forms.form.created",
          "forms.form.changed",
          "forms.form.published",
          "forms.form.unpublished",
          "forms.form.deleted",
          "sites.project.created",
          "sites.project.updated",
          "files.file.created",
          "files.file.saved",
          "files.file.deleted",
          "files.file.changed",
          "drive.file.label.changed",
          "authorization.protection.changed",
        ],
        wants(event) {
          const data = event.data as CoverEventData;
          if (event.type === "files.file.created" || event.type === "files.file.saved") {
            return Boolean(config.coversUrl && isRenderableEvent(data));
          }
          if (event.type === "files.file.changed") {
            return Boolean(data.id && data.fields?.some((field) => field === "parentId" || field === "trashedAt" || field === "protected"));
          }
          if (event.type === "authorization.protection.changed") {
            return data.protected !== false;
          }
          return true;
        },
        async handle(event) {
          const data = event.data as CoverEventData;
          const scene = moduleSave(event.type);
          if (scene && event.subject) {
            await enqueueRender(event.workspace, event.subject, scene, event.id);
            return;
          }
          if ((event.type === "files.file.created" || event.type === "files.file.saved") && data.id) {
            if (data.kind === "upload") {
              // Copies arrive with bytes, ordinary uploads commit them later, and resumable uploads emit both events together.
              const source = await loadSource(event.workspace, data.id);
              if (!source?.blobKey || source.inTrash || source.protected || !coverTargetFor(source)) return;
              await enqueueRender(event.workspace, data.id, "immediate", `upload:${source.revision}`);
            } else {
              await enqueueRender(event.workspace, data.id, event.type === "files.file.created" ? "immediate" : "save", event.id);
            }
            return;
          }
          if (event.type === "forms.form.deleted" && event.subject) {
            await queue.remove(event.workspace, event.subject);
            return;
          }
          if (event.type === "files.file.deleted") {
            for (const id of data.ids ?? (data.id ? [data.id] : [])) {
              await removeCovers(event.workspace, id).catch(() => undefined);
            }
            return;
          }
          if (event.type === "files.file.changed" && data.id) {
            const source = await documents.coverSource!(event.workspace, data.id);
            if (!source || source.inTrash || source.protected) await purgeTree(event.workspace, data.id);
            return;
          }
          if (event.type === "drive.file.label.changed") {
            const targetId = data.fileId ?? data.id;
            if (!targetId) return;
            const source = await documents.coverSource!(event.workspace, targetId);
            if (!source || source.inTrash || source.protected) await removeCovers(event.workspace, targetId);
            return;
          }
          if (event.type === "authorization.protection.changed") {
            const resourceId = typeof data.resource === "string" ? data.resource : data.resource?.id;
            if (!resourceId || data.protected === false) return;
            await purgeTree(event.workspace, resourceId);
          }
        },
      });

      // Local real-time listener only bumps in-process epochs so a racing interactive GET on an api node
      // cannot write back a cover that was just deleted, trashed, or protected.
      stopListening = events.listen((event) => {
        const data = event.data as CoverEventData;
        if (event.type === "forms.form.deleted" && event.subject) {
          queue.invalidate(event.workspace, event.subject);
          return;
        }
        if (event.type === "files.file.deleted") {
          for (const id of data.ids ?? (data.id ? [data.id] : [])) queue.invalidate(event.workspace, id);
          return;
        }
        if (event.type === "files.file.changed" && data.id && data.fields?.some((field) => field === "parentId" || field === "trashedAt" || field === "protected")) {
          queue.invalidate(event.workspace, data.id);
          return;
        }
        if (event.type === "drive.file.label.changed") {
          const targetId = data.fileId ?? data.id;
          if (targetId) queue.invalidate(event.workspace, targetId);
          return;
        }
        if (event.type === "authorization.protection.changed" && data.protected !== false) {
          const resourceId = typeof data.resource === "string" ? data.resource : data.resource?.id;
          if (resourceId) queue.invalidate(event.workspace, resourceId);
        }
      });

      // Hourly stale-revision cleanup on worker processes clears any older cover revisions left across restarts.
      if (config.roles.includes("worker")) {
        sweepTimer = setInterval(() => {
          void store.sweepStale().catch(() => undefined);
        }, SWEEP_INTERVAL_MS);
        sweepTimer.unref?.();
      }
    } else if (events && documents?.coverSource) {
      // Fallback for minimal setups without TASKS bound.
      stopListening = events.listen((event) => {
        const data = event.data as CoverEventData;
        const scene = moduleSave(event.type);
        if (scene && event.subject) {
          if (config.coversUrl) queue.schedule(event.workspace, event.subject, scene);
          return;
        }
        if (event.type === "files.file.created" && isRenderableEvent(data)) {
          if (config.coversUrl) queue.schedule(event.workspace, data.id!, "immediate");
          return;
        }
        if (event.type === "files.file.saved" && isRenderableEvent(data)) {
          if (config.coversUrl) queue.schedule(event.workspace, data.id!, data.kind === "upload" ? "immediate" : "save");
          return;
        }
        if (event.type === "forms.form.deleted" && event.subject) {
          void queue.remove(event.workspace, event.subject).catch(() => undefined);
          return;
        }
        if (event.type === "files.file.deleted") {
          for (const id of data.ids ?? (data.id ? [data.id] : [])) {
            void removeCovers(event.workspace, id).catch(() => undefined);
          }
          return;
        }
        if (event.type === "files.file.changed" && data.id && data.fields?.some((field) => field === "parentId" || field === "trashedAt" || field === "protected")) {
          void documents.coverSource?.(event.workspace, data.id).then((source) => {
            if (!source || source.inTrash || source.protected) return purgeTree(event.workspace, data.id!);
          }).catch(() => undefined);
          return;
        }
        if (event.type === "drive.file.label.changed") {
          const targetId = data.fileId ?? data.id;
          if (!targetId) return;
          void documents.coverSource?.(event.workspace, targetId).then((source) => {
            if (!source || source.inTrash || source.protected) return removeCovers(event.workspace, targetId);
          }).catch(() => undefined);
          return;
        }
        if (event.type === "authorization.protection.changed") {
          const resourceId = typeof data.resource === "string" ? data.resource : data.resource?.id;
          if (!resourceId || data.protected === false) return;
          void purgeTree(event.workspace, resourceId).catch(() => undefined);
        }
      });
    }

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
        const rendered = await renderer.render(unit, content);
        return new Picture(rendered.bytes, rendered.contentType);
      },
    };

    const fileCover: Capability<{ id: string }> = {
      definition: {
        id: "office.file.cover", version: 1, module: "office", kind: "query", effect: "none", idempotent: true, openWorld: false,
        acts: [{ act: "preview", resource: "drive.file", reaches: ["outside"] }],
        channels: ["http", "mcp", "cli"], execution: "inline", requires: { scopes: ["read"] },
        leftOut: { automation: "Not a step of flows: a flow's steps hand nothing on to one another, so a picture drawn in one would go nowhere." },
        description: "Reads or renders the persisted first-page cover image of a Drive file (native document, spreadsheet, presentation, whiteboard, smart table, PDF, Site home, Form, or uploaded Office/PDF file). Respects file permissions and refuses protected or label-restricted files.",
        input: {
          type: "object", required: ["id"],
          properties: {
            id: { type: "string", description: "The id of the Drive file." },
          },
        },
        output: { type: "string", description: "A WebP or PNG picture of the file's first page." },
      },
      async run({ id }, context) {
        const image = await fileCoverFor(callerOf(context), id);
        return new Picture(image.bytes, image.contentType);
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
        if (sweepTimer) clearInterval(sweepTimer);
        queue.close();
      },
    };
  },
};
