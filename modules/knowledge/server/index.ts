import { join } from "node:path";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import {
  indexingTargetProperties, knowledgeAnswerUse, knowledgeCapabilities, knowledgeEmbeddingUse, knowledgeGraphCapabilities,
  type EntityReference, type EntityRelatedInput, type EntitySearchInput, type KnowledgeAnswerInput, type KnowledgeSearchInput,
} from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import { CAPABILITIES, type Capability } from "@open-workspace/server-core/capabilities";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { secretKey } from "@open-workspace/server-core/config/secrets";
import { EVENTS } from "@open-workspace/server-core/events";
import { MODELS } from "@open-workspace/server-core/models";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { INDEXING_CONTROLS, PASSAGE_SOURCES, SHARED_FILE_ANSWERS } from "@open-workspace/server-core/knowledge";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { RetryLater, TASKS } from "@open-workspace/server-core/tasks";
import { knowledgeAnswers } from "./answer.ts";
import { KNOWLEDGE_REPOSITORY, type GraphFact } from "./repository.ts";
import { indexingControls } from "./controls.ts";
import { knowledgeGraph } from "./graph.ts";
import { ontologyOf } from "./ontology.ts";
import { organizationOntology } from "./organization-ontology.ts";
import { knowledgeService } from "./service.ts";
import { passageSources } from "./sources.ts";

export const knowledge: ServerModule = {
  manifest: {
    id: "knowledge", version: "0.1.0", platform: PLATFORM_API,
    requires: [KNOWLEDGE_REPOSITORY, TASKS, EVENTS, CONFIGURATION], optional: [MODELS, MEMBERSHIPS, SERVER_SKILLS, CAPABILITIES], provides: [PASSAGE_SOURCES, INDEXING_CONTROLS, SHARED_FILE_ANSWERS],
    events: [{ type: "knowledge.indexing.changed", version: 1, description: "An organization changed the indexing of a module or place.", data: {
      type: "object", required: ["module", "enabled", "version"], properties: { module: { type: "string" }, enabled: { type: "boolean" }, version: { type: "integer" }, place: indexingTargetProperties.place },
    } }, { type: "knowledge.ontology.changed", version: 1, description: "The organization saved, published or restored a set of knowledge mappings.",
      data: { type: "object", required: ["revision", "published", "action"], properties: { revision: { type: "integer" }, published: { type: "integer" }, action: { enum: ["draft", "publish", "restore"] } } } }],
    configuration: [{ key: "knowledge.privateEmbeddings", version: 1, type: "boolean", default: true, scopes: ["organization"], effect: "live",
      label: "Keep knowledge embeddings private", description: "Send index text and semantic search queries only to connections marked private." }],
    models: [
      { privateConnectionSetting: "knowledge.privateEmbeddings", id: knowledgeEmbeddingUse, kind: "embedding", label: "Knowledge embeddings", description: "Represents indexed passages for search by meaning.", priority: "batch", sends: ["files"] },
      { id: knowledgeAnswerUse, kind: "chat", needs: ["structured-output"], label: "Knowledge answers", description: "Answers a person's question from the passages they may read, and names the passages the answer rests on.", sends: ["typed", "documents", "messages"] },
    ],
    // Decision 0054. Indexing runs by itself on every change, so the quick set-up never proposes it ticked; the
    // organization's `knowledge.privateEmbeddings` still keeps its text on private connections once it is on.
    aiFeatures: [
      { id: "knowledge.index", name: "Search by meaning", uses: [knowledgeEmbeddingUse], runs: "itself",
        description: "Indexes the passages of files and messages with an embedding model as they change, so that search finds them by meaning." },
      { id: "knowledge.answers", name: "Answers from your workspace", uses: [knowledgeAnswerUse], runs: "asked", proposed: true,
        description: "Answers a person's question from the passages they may read, sending the question and those passages." },
    ],
  },
  start(host, services) {
    // Its runbooks for administrators' agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("knowledge", new URL("../skills/", import.meta.url));
    const { port, types } = passageSources();
    services.provide(PASSAGE_SOURCES, port);
    const store = services.get(KNOWLEDGE_REPOSITORY);
    // The ontology: the core's and what the loaded modules declare in their manifests, checked before anything started.
    const manifests = host.modules ?? [];
    const ontology = ontologyOf(manifests);
    // The modules an organization turned off (EXT-11) add nothing to what its people see of the graph. The ones
    // everything stands on cannot be turned off, whatever the setting holds, as the host reads it.
    const essential = new Set(manifests.filter(manifest => manifest.essential).map(manifest => manifest.id));
    const off = async (workspace: string): Promise<ReadonlySet<string>> =>
      new Set((await services.get(CONFIGURATION).value<string[]>("workspace.servicesOff", { organization: workspace }) ?? []).filter(id => !essential.has(id)));
    const index = knowledgeService(store, types, () => secretKey(host.config.secretKey, join(host.config.data, "secret.key")), services.find(MODELS),
      (id, context) => graph.require(id, context));
    const graph = knowledgeGraph({ store, sources: types, ontology, visiblePassages: index.visible, people: services.find(MEMBERSHIPS), off });
    const organization = organizationOntology(store, graph, services.find(MEMBERSHIPS), services.get(EVENTS), services.find(CAPABILITIES));
    const answers = knowledgeAnswers(index, services.find(MODELS));
    services.provide(SHARED_FILE_ANSWERS, { async answer(question, service, shared, signal, persona) {
      const available = await answers.available(service);
      if (available.state !== "ready") throw new WorkspaceError("not_enabled", available.reason ?? "Knowledge answers are unavailable.");
      return answers.answer({ question, module: "drive" }, service, signal, async candidates => {
        if (!await host.isOn(service.workspace, { fresh: true })) throw new WorkspaceError("not_enabled", "Knowledge is unavailable.");
        return shared(candidates);
      }, persona);
    } });
    const tasks = services.get(TASKS);
    tasks.defineQueue({ name: "knowledge.index", concurrency: 2, organizationShare: 1, timeoutMs: 60_000, maxWaiting: 10_000, maxWaitingPerOrganization: 1000 });
    tasks.define({ kind: "knowledge.resource.index", queue: "knowledge.index", description: "Update the passages of a changed resource.",
      // `facts`: what the event that asked for this said for certain, with this resource as its source (KG2).
      async run({ facts = [], ...resource }: ResourceRef & { facts?: GraphFact[] }, { context, signal }) {
        if (context.actor.kind !== "system" || resource.workspace !== context.workspace) throw new Error("The indexing task does not own this resource.");
        try {
          await index.index(resource, context, signal, facts);
        } catch (error) {
          // A source that changed under the indexing ends this attempt for good where only text is at stake, since the
          // newer change brings its own task. That task does not carry these facts, so they are handed over again.
          if (facts.length && isWorkspaceError(error) && error.code === "precondition_failed") throw new RetryLater(error.message, 250);
          throw error;
        }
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
      const unchecked = ontology.sourceTypes().filter(type => !types.has(type));
      if (unchecked.length) host.app.log.warn(`Facts taken from ${unchecked.join(", ")} are not kept: no module offers these resources to the content index, so nobody could be told whether they may read them.`);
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
      wants: event => ontology.feeds(event.type) || [...types.values()].some(source => source.events.includes(event.type)),
      async handle(event) {
        const context: ExecutionContext = {
          workspace: event.workspace, actor: SYSTEM_ACTOR, scopes: ["read"], channel: "automation",
          requestId: event.requestid, correlationId: event.correlationid, causationId: event.id,
        };
        // The facts the event states, by their source. One nobody offers to the index cannot be checked for a reader,
        // so its facts are not kept.
        const stated = ontology.facts(event).filter(entry => types.has(entry.resource.type));
        const withFacts = new Set<string>();
        for (const { resource, facts } of stated) {
          withFacts.add(JSON.stringify(resource));
          await tasks.enqueue("knowledge.resource.index", { ...resource, facts }, context, { idempotencyKey: JSON.stringify([event.id, resource]) });
        }
        for (const [type, source] of types) {
          if (!source.events.includes(event.type)) continue;
          for (const ref of await source.affected(event)) {
            if (ref.workspace !== event.workspace || ref.type !== type) throw new Error("The index event named a resource outside its source.");
            // The task that carries a resource's facts indexes it too.
            if (withFacts.has(JSON.stringify(ref))) continue;
            await tasks.enqueue("knowledge.resource.index", ref, context, { idempotencyKey: JSON.stringify([event.id, ref]) });
          }
        }
      },
    });
    const search: Capability<KnowledgeSearchInput & Record<string, unknown>> = { definition: knowledgeCapabilities.search, run: (input, context) => index.search(input, context) };
    const get: Capability<{ id: string }> = { definition: knowledgeCapabilities.get, run: ({ id }, context) => index.get(id, context) };
    const describe: Capability = { definition: knowledgeGraphCapabilities.describe, run: (_input, context) => organization.describe(context) };
    const entity: Capability<EntityReference & Record<string, unknown>> = { definition: knowledgeGraphCapabilities.entity, run: organization.get };
    const entities: Capability<EntitySearchInput & Record<string, unknown>> = { definition: knowledgeGraphCapabilities.search, run: organization.search };
    const related: Capability<EntityRelatedInput & Record<string, unknown>> = { definition: knowledgeGraphCapabilities.related, run: organization.related };
    // Offered only where a model serves the use: an organization that chose none, or turned it off, is not shown it (AI-03).
    const answer: Capability<KnowledgeAnswerInput & Record<string, unknown>> = {
      definition: knowledgeGraphCapabilities.answer, availability: answers.available, run: answers.answer,
    };
    return { capabilities: [search, get, describe, entity, entities, related, answer, ...organization.capabilities] as Capability[] };
  },
};
