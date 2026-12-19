import { SYSTEM_ACTOR } from "@open-workspace/core/context";
import type { TemplateCover } from "@open-workspace/core/document-management";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { SiteTemplateProvider } from "@open-workspace/server-core/documents";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import type { OfficeRepository, OrgTemplateEntry } from "../locale/repository.ts";
import type { CoverClient } from "./client.ts";
import { renderCoverFromSource } from "./source.ts";
import type { CoverStore } from "./store.ts";

const taskKind = "office.template.render";
const queue = "template-covers";
type Entry = Pick<OrgTemplateEntry, "workspace" | "id" | "version">;

/** A task carries a version, never the file or the publishing administrator's access. */
export function templateCovers(options: {
  tasks: Tasks;
  repository: OfficeRepository;
  store: CoverStore;
  renderer: CoverClient;
  sites: () => SiteTemplateProvider | undefined;
  serverLicense?: { license?: string; licenseKey?: string };
}) {
  const { tasks, repository, store, renderer } = options;
  tasks.defineQueue({
    name: queue, concurrency: 1, organizationShare: 1, timeoutMs: 90_000,
    maxWaiting: 10_000, maxWaitingPerOrganization: 500,
    breaker: { failures: 5, cooldownMs: 30_000 },
  });
  tasks.define({
    kind: taskKind, queue, maxAttempts: 3,
    description: "Draw the current version of an uploaded template in the product's cover renderer.",
    async run({ id, version }: Pick<Entry, "id" | "version">, { context, signal }) {
      if (context.actor.kind !== "system") throw new WorkspaceError("forbidden", "Only the workspace renders template covers.");
      const { workspace } = context;
      const record = await repository.orgTemplate(workspace, id);
      if (record?.version !== version) return { skipped: true };
      if (await store.read(workspace, id, version)) return { version };
      try {
        const source = { id, name: record.title, kind: record.kind, revision: version, snapshot: record.snapshot, protected: false, inTrash: false };
        const page = record.kind === "site" ? options.sites()?.cover(record.snapshot) : undefined;
        if (record.kind === "site" && !page) throw new WorkspaceError("not_configured", "Sites is unavailable.");
        const image = page ? await renderer.render("site", page) : await renderCoverFromSource(source, { renderer, serverLicense: options.serverLicense });
        signal.throwIfAborted();
        const current = async () => (await repository.orgTemplates(workspace, { id, includeArchived: true }))[0];
        if ((await current())?.version !== version) return { skipped: true };
        await store.write(workspace, id, version, image);
        if (!await current()) await store.remove(workspace, id);
        return { version };
      } catch (error) {
        if (error instanceof WorkspaceError && (error.code === "unavailable" || error.code === "rate_limited")) {
          throw new RetryLater(error.message, (error.toBody().retryAfter ?? 5) * 1000, { unavailable: error.code === "unavailable" });
        }
        throw error;
      }
    },
  });

  async function schedule({ workspace, id, version }: Entry, repair = false) {
    const key = `template-cover:${workspace}:${id}:${version}`;
    return tasks.enqueue(taskKind, { id, version }, {
      workspace, actor: SYSTEM_ACTOR, scopes: ["read"], channel: "automation", requestId: key,
    }, { idempotencyKey: repair ? `${key}:repair` : key, priority: "batch" });
  }

  async function stored({ workspace, id, version }: Entry): Promise<TemplateCover | undefined> {
    const hit = await store.read(workspace, id, version);
    if (!hit) return;
    return {
      state: "ready", image: `data:${hit.contentType};base64,${hit.bytes.toString("base64")}`,
      ...(hit.crop ? { crop: hit.crop } : {}),
    };
  }

  return {
    // Admission failure must not undo publication. A later read can admit a missed or pre-existing entry.
    async request(entry: Entry) {
      await schedule(entry).catch(() => undefined);
    },
    async read(entry: Entry): Promise<TemplateCover> {
      const hit = await stored(entry);
      if (hit) return hit;
      try {
        let task = await schedule(entry);
        // A completed job can outlive its derived image. Coalesce a single recovery job
        // per version, even when several users open the gallery at the same time.
        if (task.state === "done" || task.state === "failed") {
          const completed = await stored(entry);
          if (completed) return completed;
          task = await schedule(entry, true);
        }
        if (task.state === "done") return await stored(entry) ?? { state: "failed" };
        if (task.state === "failed" || task.state === "cancelled") return { state: "failed" };
        return { state: "queued" };
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "rate_limited") return { state: "queued" };
        throw error;
      }
    },
  };
}
