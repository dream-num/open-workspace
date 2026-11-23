import { join } from "node:path";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { indexingTargetProperties, knowledgeCapabilities, knowledgeEmbeddingUse, type KnowledgeSearchInput } from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { secretKey } from "@open-workspace/server-core/config/secrets";
import { EVENTS } from "@open-workspace/server-core/events";
import { MODELS } from "@open-workspace/server-core/models";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { INDEXING_CONTROLS, PASSAGE_SOURCES } from "@open-workspace/server-core/knowledge";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TASKS } from "@open-workspace/server-core/tasks";
import { KNOWLEDGE_REPOSITORY } from "./repository.ts";
import { indexingControls } from "./controls.ts";
import { knowledgeService } from "./service.ts";
import { passageSources } from "./sources.ts";

export const knowledge: ServerModule = {
  manifest: {
    id: "knowledge", version: "0.1.0", platform: PLATFORM_API,
    requires: [KNOWLEDGE_REPOSITORY, TASKS, EVENTS, CONFIGURATION], optional: [MODELS, MEMBERSHIPS], provides: [PASSAGE_SOURCES, INDEXING_CONTROLS],
    events: [{ type: "knowledge.indexing.changed", version: 1, description: "An organization changed the indexing of a module or place.", data: {
      type: "object", required: ["module", "enabled", "version"], properties: { module: { type: "string" }, enabled: { type: "boolean" }, version: { type: "integer" }, place: indexingTargetProperties.place },
    } }],
    configuration: [{ key: "knowledge.privateEmbeddings", version: 1, type: "boolean", default: true, scopes: ["organization"], effect: "live",
      label: "Keep knowledge embeddings private", description: "Send index text and semantic search queries only to connections marked private." }],
    models: [{ privateConnectionSetting: "knowledge.privateEmbeddings", id: knowledgeEmbeddingUse, kind: "embedding", label: "Knowledge embeddings", description: "Represents indexed passages for search by meaning.", priority: "batch" }],
  },
  start(host, services) {
    const { port, types } = passageSources();
    services.provide(PASSAGE_SOURCES, port);
    const store = services.get(KNOWLEDGE_REPOSITORY);
    const index = knowledgeService(store, types, () => secretKey(host.config.secretKey, join(host.config.data, "secret.key")), services.find(MODELS));
    const tasks = services.get(TASKS);
    tasks.defineQueue({ name: "knowledge.index", concurrency: 2, organizationShare: 1, timeoutMs: 60_000, maxWaiting: 10_000, maxWaitingPerOrganization: 1000 });
    tasks.define({ kind: "knowledge.resource.index", queue: "knowledge.index", description: "Update the passages of a changed resource.",
      async run(resource: ResourceRef, { context, signal }) {
        if (context.actor.kind !== "system" || resource.workspace !== context.workspace) throw new Error("The indexing task does not own this resource.");
        await index.index(resource, context, signal);
      },
    });
    const backfill = (workspace: string, type: string, version: string, after?: string) => {
      const key = JSON.stringify(["knowledge.backfill.v1", type, version, after]);
      return tasks.enqueue("knowledge.source.backfill", { type, version, after }, {
        workspace, actor: SYSTEM_ACTOR, scopes: ["read"], channel: "automation", requestId: key,
      }, { idempotencyKey: key });
    };
    tasks.define({ kind: "knowledge.source.backfill", queue: "knowledge.index", description: "Index a source's pre-existing resources.",
      async run({ type, version, after }: { type: string; version: string; after?: string }, { context, signal }) {
        if (context.actor.kind !== "system") throw new Error("The indexing task requires the internal principal.");
        const source = types.get(type);
        if (!source) return;
        const page = await source.existing(context.workspace, after, 32);
        for (const resource of page.resources) {
          signal.throwIfAborted();
          if (resource.workspace !== context.workspace || resource.type !== type) throw new Error("The source listed a resource outside its workspace.");
          await index.index(resource, context, signal);
        }
        if (page.nextCursor) await backfill(context.workspace, type, version, page.nextCursor);
      },
    });
    services.provide(INDEXING_CONTROLS, indexingControls(store, types, services.find(MEMBERSHIPS), async (context, target, enabled, version) => {
      await services.get(EVENTS).publish(context, "knowledge.indexing.changed", { ...target, enabled, version });
      if (enabled) {
        for (const [type, source] of types) if (source.module === target.module) await backfill(context.workspace, type, "scope:" + version);
      }
    }));
    services.get(CONFIGURATION).onChange("knowledge", async (scope, at, changes) => {
      const privacy = changes.find(change => change.key === "knowledge.privateEmbeddings");
      if (scope !== "organization" || !at.organization || !privacy) return;
      for (const type of types.keys()) await backfill(at.organization, type, "privacy:" + privacy.state.version);
    });
    host.app.addHook("onReady", async () => {
      for (const workspace of await store.workspaceIds()) {
        for (const [type, source] of types) {
          if ((await source.existing(workspace, undefined, 1)).resources.length) await backfill(workspace, type, "install");
        }
      }
    });
    services.get(EVENTS).subscribe({
      name: "knowledge.models", types: ["models.use.changed", "models.connection.changed"],
      wants(event) {
        const data = event.data as { use?: string; kind?: string; change?: string; fields?: string[] };
        return event.type === "models.use.changed" ? data.use === knowledgeEmbeddingUse || data.kind === "embedding"
          : data.change === "removed" || Boolean(data.fields?.some(field => ["private", "address", "enabled", "models"].includes(field)));
      },
      async handle(event) {
        const shared = event.type === "models.connection.changed" || (event.data as { kind?: string }).kind === "embedding";
        const organizations = shared ? await store.workspaceIds() : [event.workspace];
        for (const workspace of organizations) {
          for (const [type, source] of types) {
            if ((await source.existing(workspace, undefined, 1)).resources.length) await backfill(workspace, type, event.id);
          }
        }
      },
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
