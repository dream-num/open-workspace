import { join } from "node:path";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { knowledgeCapabilities, knowledgeEmbeddingUse, type KnowledgeSearchInput } from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { secretKey } from "@open-workspace/server-core/config/secrets";
import { EVENTS } from "@open-workspace/server-core/events";
import { PASSAGE_SOURCES } from "@open-workspace/server-core/knowledge";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TASKS } from "@open-workspace/server-core/tasks";
import { KNOWLEDGE_REPOSITORY } from "./repository.ts";
import { knowledgeService } from "./service.ts";
import { passageSources } from "./sources.ts";

export const knowledge: ServerModule = {
  manifest: {
    id: "knowledge", version: "0.1.0", platform: PLATFORM_API,
    requires: [KNOWLEDGE_REPOSITORY, TASKS, EVENTS], provides: [PASSAGE_SOURCES],
    models: [{ id: knowledgeEmbeddingUse, kind: "embedding", label: "Knowledge embeddings", description: "Represents indexed passages for search by meaning.", priority: "batch" }],
  },
  start(host, services) {
    const { port, types } = passageSources();
    services.provide(PASSAGE_SOURCES, port);
    const store = services.get(KNOWLEDGE_REPOSITORY);
    const index = knowledgeService(store, types, () => secretKey(host.config.secretKey, join(host.config.data, "secret.key")));
    const tasks = services.get(TASKS);
    tasks.defineQueue({ name: "knowledge.index", concurrency: 2, organizationShare: 1, timeoutMs: 60_000, maxWaiting: 10_000, maxWaitingPerOrganization: 1000 });
    tasks.define({ kind: "knowledge.resource.index", queue: "knowledge.index", description: "Update the passages of a changed resource.",
      async run(resource: ResourceRef, { context }) {
        if (context.actor.kind !== "system" || resource.workspace !== context.workspace) throw new Error("The indexing task does not own this resource.");
        await index.index(resource);
      },
    });
    const backfill = (workspace: string, type: string, after?: string) => {
      const key = JSON.stringify(["knowledge.backfill.v1", type, after]);
      return tasks.enqueue("knowledge.source.backfill", { type, after }, {
        workspace, actor: SYSTEM_ACTOR, scopes: ["read"], channel: "automation", requestId: key,
      }, { idempotencyKey: key });
    };
    tasks.define({ kind: "knowledge.source.backfill", queue: "knowledge.index", description: "Index a source's pre-existing resources.",
      async run({ type, after }: { type: string; after?: string }, { context, signal }) {
        if (context.actor.kind !== "system") throw new Error("The indexing task requires the internal principal.");
        const source = types.get(type);
        if (!source) return;
        const page = await source.existing(context.workspace, after, 32);
        for (const resource of page.resources) {
          signal.throwIfAborted();
          if (resource.workspace !== context.workspace || resource.type !== type) throw new Error("The source listed a resource outside its workspace.");
          await index.index(resource);
        }
        if (page.nextCursor) await backfill(context.workspace, type, page.nextCursor);
      },
    });
    host.app.addHook("onReady", async () => {
      for (const workspace of await store.workspaceIds()) {
        for (const [type, source] of types) {
          if ((await source.existing(workspace, undefined, 1)).resources.length) await backfill(workspace, type);
        }
      }
    });
    services.get(EVENTS).subscribe({
      name: "knowledge.index", types: ["*"],
      wants: event => [...types.values()].some(source => source.events.includes(event.type)),
      async handle(event) {
        const context: ExecutionContext = {
          workspace: event.workspace, actor: SYSTEM_ACTOR, scopes: ["read"], channel: "automation",
          requestId: event.requestid, correlationId: event.correlationid, causationId: event.id,
        };
        for (const [type, source] of types) {
          if (!source.events.includes(event.type)) continue;
          for (const ref of await source.affected(event)) {
            if (ref.workspace !== event.workspace || ref.type !== type) throw new Error("The index event named a resource outside its source.");
            await tasks.enqueue("knowledge.resource.index", ref, context, { idempotencyKey: JSON.stringify([event.id, ref]) });
          }
        }
      },
    });
    const search: Capability<KnowledgeSearchInput & Record<string, unknown>> = { definition: knowledgeCapabilities.search, run: index.search };
    const get: Capability<{ id: string }> = { definition: knowledgeCapabilities.get, run: ({ id }, context) => index.get(id, context) };
    return { capabilities: [search as Capability, get as Capability] };
  },
};
