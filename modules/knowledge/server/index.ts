import { createHash } from "node:crypto";
import { join } from "node:path";
import { createSearchEngine } from "@open-workspace/engine-search";
import { redactSearchQuery } from "@open-workspace/core/audit-families";
import { translateSettings } from "@open-workspace/core/configuration";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import {
  indexingTargetProperties, knowledgeAnswerUse, knowledgeBackendCapabilities, knowledgeCapabilities, knowledgeEvidenceExtractionFeature, knowledgeEvidenceExtractUse, knowledgeOcrSettings as ocrKeys, knowledgeOcrTest, knowledgeEmbeddingUse, knowledgeExtractionUse, knowledgeGraphCapabilities, ontologySuggestionSetting, searchBackendSettings as backendKeys,
  type EntityReference, type EntityRelatedInput, type EntitySearchInput, type GraphContextInput, type KnowledgeAnswerInput, type KnowledgeSearchInput,
} from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import { administers } from "@open-workspace/core/organization";
import { PRIVATE_DATA_SETTING } from "@open-workspace/server-core/data-policy";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import { ADMIN_PRIVILEGES } from "@open-workspace/server-core/admin-roles";
import { AUDIT_LOG, noteAudit } from "@open-workspace/server-core/audit";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { IDENTITY, LOCAL_USER } from "@open-workspace/server-core/identity";
import { CAPABILITIES, type Capability } from "@open-workspace/server-core/capabilities";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { secretKey } from "@open-workspace/server-core/config/secrets";
import { EVENTS } from "@open-workspace/server-core/events";
import { FEATURE_SUITES } from "@open-workspace/server-core/feature-suites";
import { MODELS, MODEL_ROLES_PORT, translateFeatures } from "@open-workspace/server-core/models";
import { PROJECT_RECORDS_PORT, DECISION_EVIDENCE_PORT, DECISION_SOURCE_PORT } from "@open-workspace/server-core/projects";
import { DOCUMENTS, EDITOR_SNAPSHOTS } from "@open-workspace/server-core/documents";
import { DECISION_EXTRACTION_INTAKE_PORT, EVIDENCE_EXTRACTION_REPOSITORY } from "@open-workspace/server-core/evidence-extraction";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { AUDIENCES } from "@open-workspace/server-core/audiences";
import { AUDIENCE_ANSWERS, BITEMPORAL_KNOWLEDGE_PORT, INDEXING_CONTROLS, KNOWLEDGE_ERASURE_PORT, OFFICE_UPLOAD_PASSAGES, PASSAGE_SOURCES, PDF_PASSAGES, SHARED_FILE_ANSWERS, UPLOAD_PASSAGES } from "@open-workspace/server-core/knowledge";
import { LEARNING_GOVERNANCE, ONTOLOGY_INFO, type CitedQaCandidate } from "@open-workspace/server-core/learning";
import { PLATFORM_API, SERVICE_LABELS, type ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { RetryLater, TASKS } from "@open-workspace/server-core/tasks";
import { createBitemporalKnowledge, resolveBitemporalWindow } from "./bitemporal.ts";
import { knowledgeExtraction, type ExtractionJob } from "./extraction.ts";
import { expertiseCapabilities, knowledgeProfile } from "./expertise.ts";
import { openSearch } from "./opensearch.ts";
import { searchRankers } from "./ranker.ts";
import { SEARCH_REPLICAS } from "@open-workspace/server-core/search-replicas";
import { replicaRanking } from "./replicas.ts";
import { tantivy } from "./tantivy.ts";
import { knowledgeAnswers, sharedRead } from "./answer.ts";
import { audienceAnswers, passageReader } from "./audience.ts";
import { KNOWLEDGE_REPOSITORY, type GraphFact } from "./repository.ts";
import { indexingControls } from "./controls.ts";
import { businessContext } from "./business-context.ts";
import { knowledgeGraph } from "./graph.ts";
import { ontologyOf } from "./ontology.ts";
import { organizationOntology } from "./organization-ontology.ts";
import { ocrOrigin, ocrSettings, uploadText } from "./upload-text.ts";
import { knowledgeService } from "./service.ts";
import { workspaceSearch } from "./workspace-search.ts";
import { passageSources } from "./sources.ts";
import { knowledgeNotebooks } from "./notebooks.ts";
import { memoryEvidenceExtractionRepository } from "./evidence-extraction-repository.ts";
import { createEvidenceExtractionService, evidenceExtractionEvents, registerKnowledgeEvidenceExtractionRoutes } from "./evidence-extraction.ts";
import settingsZhCN from "./settings.zh-CN.ts";
import featuresZhCN from "./features.zh-CN.ts";

const extractionSources = [
  { type: "minutes.summary", module: "minutes", setting: "knowledge.extractMeetings" },
  { type: "chat.message", module: "chat", setting: "knowledge.extractChatTopics" },
] as const;

export const knowledge: ServerModule = {
  manifest: {
    id: "knowledge", version: "0.1.0", platform: PLATFORM_API,
    requires: [KNOWLEDGE_REPOSITORY, TASKS, EVENTS, CONFIGURATION], optional: [SEARCH_REPLICAS, MODELS, { ...MODEL_ROLES_PORT, lookup: "on-use" }, EVIDENCE_EXTRACTION_REPOSITORY, { ...PROJECT_RECORDS_PORT, lookup: "on-use" }, { ...DECISION_SOURCE_PORT, lookup: "on-use" }, { ...DECISION_EVIDENCE_PORT, lookup: "on-use" }, { ...DECISION_EXTRACTION_INTAKE_PORT, lookup: "on-use" }, { ...DOCUMENTS, lookup: "on-use" }, { ...EDITOR_SNAPSHOTS, lookup: "on-use" }, MEMBERSHIPS, ADMIN_PRIVILEGES, SERVER_SKILLS, CAPABILITIES, FEATURE_SUITES, AUTHORIZATION, AUDIENCES, IDENTITY, REGION_POLICY, OFFICE_UPLOAD_PASSAGES, PDF_PASSAGES, SERVICE_LABELS, LEARNING_GOVERNANCE, AUDIT_LOG, NOTIFICATIONS], provides: [UPLOAD_PASSAGES, PASSAGE_SOURCES, INDEXING_CONTROLS, SHARED_FILE_ANSWERS, AUDIENCE_ANSWERS, ONTOLOGY_INFO, BITEMPORAL_KNOWLEDGE_PORT, KNOWLEDGE_ERASURE_PORT],
    privileges: [
      {
        id: "knowledge.ontology.manage",
        name: "Knowledge ontology, conflicts & OCR",
        description: "Views the organization ontology graph, configures knowledge ontology mappings, reviews and resolves knowledge conflicts, executes person knowledge erasure, previews entity extraction, and tests OCR connectivity.",
        acts: ["read", "edit", "delete", "set_policy"],
        resourceKinds: ["knowledge.source", "knowledge.ontology", "knowledge.entity", "knowledge.conflict"],
        settingPrefixes: ["knowledge."],
        departmentScopable: false,
      },
    ],
    resourceRoles: [
      { resourceKind: "knowledge.profile", label: "Expertise profile", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "knowledge.notebook", label: "Research notebook", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "knowledge.source", label: "Indexed knowledge source", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "knowledge.passage", label: "Knowledge passage", roles: [{ role: "viewer", coreRole: "viewer" }] },
      { resourceKind: "knowledge.summary", label: "Knowledge summary", roles: [{ role: "viewer", coreRole: "viewer" }] },
      { resourceKind: "knowledge.entity", label: "Knowledge graph entity", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "knowledge.ontology", label: "Knowledge ontology", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "knowledge.conflict", label: "Knowledge fact conflict", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
    ],
    attentionKinds: [
      {
        id: "knowledge.conflict",
        defaultLevel: "P2",
        decision: true,
        defaultActions: ["knowledge.conflict.resolve"],
        p0Criteria: "Never P0; conflicting knowledge facts over overlapping valid time route to the entity type owner or knowledge administrators as P2 review items.",
        description: "Two sources asserted differing values for the same logical knowledge fact over overlapping valid time and await human resolution.",
      },
      {
        id: "knowledge.source.review",
        defaultLevel: "P2",
        decision: false,
        p0Criteria: "Never P0; user feedback flagging out-of-date or missing knowledge sources routes to entity type owners or knowledge administrators before model tuning.",
        description: "User feedback reported that cited knowledge sources may be out of date or incomplete, triggering a Part U validity and conflict check.",
      },
    ],
    events: [{ type: "knowledge.expertise.changed", version: 1, resource: knowledgeProfile, audience: "actor", flowSubjectRead: true, description: "An employee changed their own expertise suggestions. No names or source text travel in the event.",
      data: { type: "object", required: ["hidden"], properties: { hidden: { type: "boolean" } } } }, { type: "knowledge.indexing.changed", version: 1, description: "An organization changed the indexing of a module or place.", data: {
      type: "object", required: ["module", "enabled", "version"], properties: { module: { type: "string" }, enabled: { type: "boolean" }, version: { type: "integer" }, place: indexingTargetProperties.place },
    } }, { type: "knowledge.ontology.changed", version: 1, description: "The organization saved, published or restored a set of knowledge mappings.",
      data: { type: "object", required: ["revision", "published", "action"], properties: { revision: { type: "integer" }, published: { type: "integer" }, action: { enum: ["draft", "publish", "restore"] } } } },
    { type: "knowledge.notebook.created", version: 1, resource: "knowledge.notebook", audience: "actor", flowSubjectRead: true,
      description: "A member created a personal research notebook in their organization.",
      data: { type: "object", required: ["notebookId", "title"], properties: { notebookId: { type: "string" }, title: { type: "string" } } } },
    { type: "knowledge.notebook.updated", version: 1, resource: "knowledge.notebook", audience: "actor", flowSubjectRead: true,
      description: "A member updated the title or description of one of their research notebooks.",
      data: { type: "object", required: ["notebookId", "version"], properties: { notebookId: { type: "string" }, version: { type: "integer" } } } },
    { type: "knowledge.notebook.deleted", version: 1, resource: "knowledge.notebook", audience: "actor", flowSubjectRead: true,
      description: "A member deleted one of their research notebooks and its saved notes.",
      data: { type: "object", required: ["notebookId"], properties: { notebookId: { type: "string" } } } },
    { type: "knowledge.notebook.source.changed", version: 1, resource: "knowledge.notebook", audience: "actor", flowSubjectRead: true,
      description: "A member added or removed a source in one of their research notebooks.",
      data: { type: "object", required: ["notebookId", "sourceId", "action"], properties: {
        notebookId: { type: "string" }, sourceId: { type: "string" }, action: { enum: ["added", "removed"] },
        kind: { enum: ["resource", "note"] }, resourceType: { type: "string" },
      } } },
    { type: "knowledge.notebook.answered", version: 1, resource: "knowledge.notebook", audience: "actor", flowSubjectRead: true,
      description: "A research notebook produced a grounded answer or saved a cited briefing note.",
      data: { type: "object", required: ["notebookId", "mode", "found", "citationCount"], properties: {
        notebookId: { type: "string" }, mode: { enum: ["ask", "brief"] }, found: { type: "boolean" },
        citationCount: { type: "integer" }, noteId: { type: "string" },
      } } },
    { type: "knowledge.conflict.raised", version: 1, resource: "knowledge.conflict",
      description: "Two sources asserted differing values for the same logical knowledge fact over overlapping valid time.",
      data: { type: "object", required: ["conflictId", "factKey", "entityId", "entityType", "predicate", "factIds"], properties: {
        conflictId: { type: "string" }, factKey: { type: "string" }, entityId: { type: "string" },
        entityType: { type: "string" }, predicate: { type: "string" },
        factIds: { type: "array", items: { type: "string" } }, assignedToOwnerId: { type: "string" },
      } } },
    { type: "knowledge.conflict.resolved", version: 1, resource: "knowledge.conflict",
      description: "An entity type owner or knowledge administrator resolved an open knowledge conflict without overwriting history.",
      data: { type: "object", required: ["conflictId", "factKey", "entityId", "entityType", "predicate", "winningFactId", "resolvedBy"], properties: {
        conflictId: { type: "string" }, factKey: { type: "string" }, entityId: { type: "string" },
        entityType: { type: "string" }, predicate: { type: "string" },
        winningFactId: { type: "string" }, resolvedBy: { type: "string" },
      } } },
    { type: "knowledge.search.rebuilding", version: 1,
      description: "An administrator requested a rebuild of the organization's derived local search index.",
      data: { type: "object", required: ["workspaceId"], properties: { workspaceId: { type: "string" } }, additionalProperties: false } },
    { type: "knowledge.person.erased", version: 1,
      description: "Every bitemporal version of knowledge facts about or attributed to a person was physically erased without retaining erased content.",
      data: { type: "object", required: ["userId", "factsDeleted", "relationsDeleted", "conflictsCleaned", "exclusionsDeleted"], properties: {
        userId: { type: "string" }, factsDeleted: { type: "integer" }, relationsDeleted: { type: "integer" },
        conflictsCleaned: { type: "integer" }, exclusionsDeleted: { type: "integer" },
      } } },
    ...evidenceExtractionEvents],
    configuration: translateSettings([...ocrSettings, { key: "knowledge.privateEmbeddings", version: 1, type: "boolean", default: true, scopes: ["organization"], effect: "live",
      label: "Keep knowledge embeddings private", description: "Send index text and semantic search queries only to connections marked private." },
      { key: "knowledge.extractMeetings", version: 1, type: "boolean", default: false, scopes: ["organization"], effect: "live",
        label: "Extract decisions and actions from meeting minutes", description: "Use the configured knowledge extraction model to index cited observations from meeting minutes. Turning this off removes its observations." },
      { key: backendKeys.enabled, version: 1, type: "boolean", retainResetVersion: true, default: false, scopes: ["organization"], effect: "live",
        label: "Use OpenSearch for keyword searches", description: "Use the deployment-approved cluster after synchronization. The workspace database serves searches while the cluster is offline or catching up." },
      { key: backendKeys.address, version: 1, type: "url", retainResetVersion: true, scopes: ["organization"], effect: "live", label: "OpenSearch cluster URL",
        description: "Deployment administrators set the cluster origin. The workspace creates its own organization-specific index." },
      { key: backendKeys.region, version: 1, type: "string", retainResetVersion: true, scopes: ["organization"], effect: "live", label: "OpenSearch processing region",
        description: "Deployment administrators declare the cluster's region for residency checks." },
      { key: backendKeys.user, version: 1, type: "string", retainResetVersion: true, scopes: ["organization"], effect: "live", label: "OpenSearch username",
        description: "Optional user for HTTP Basic authentication. Leave empty to use a bearer credential or the connection's network identity." },
      { key: backendKeys.password, version: 1, type: "secret", retainResetVersion: true, scopes: ["organization"], effect: "live", label: "OpenSearch credential",
        description: "An optional secret set by the deployment administrator for this cluster. Clear it before changing the URL." },
      { key: ontologySuggestionSetting, version: 1, type: "boolean", default: false, scopes: ["organization"], effect: "live",
        label: "Suggest recurring topics as types", description: "Offer editable ontology drafts for topics found in at least three distinct shared messages the reviewing administrator can read." },
      { key: "knowledge.expertise", version: 1, type: "boolean", retainResetVersion: true, default: false, scopes: ["organization"], effect: "live",
        label: "Find colleagues by their contributions", description: "Suggest colleagues using cited sources the person asking may read. Employees can hide or restore their own contributions." },
      { key: "knowledge.extractChatTopics", version: 1, type: "boolean", default: false, scopes: ["organization"], effect: "live",
        label: "Extract topics from shared Chat spaces", description: "Index cited projects, customers and topics from messages in internal spaces where their manager enables extraction." },
      { key: "knowledge.privateExtraction", version: 1, type: "boolean", default: true, scopes: ["organization"], effect: "live",
        label: "Keep knowledge extraction private", description: "Send passages for knowledge extraction only to connections marked private." }], { "zh-CN": settingsZhCN }),
    models: [
      { privateConnectionSetting: "knowledge.privateEmbeddings", id: knowledgeEmbeddingUse, kind: "embedding", label: "Knowledge embeddings", description: "Represents indexed passages for search by meaning.", priority: "batch", sends: ["files"] },
      { privateConnectionSetting: "knowledge.privateExtraction", id: knowledgeExtractionUse, kind: "chat", needs: ["structured-output"], priority: "batch",
        label: "Knowledge extraction", description: "Identifies cited decisions and actions in meeting minutes and named subjects in authorized Chat messages.", sends: ["recordings", "documents", "messages"] },
      { privateConnectionSetting: "knowledge.privateExtraction", id: knowledgeEvidenceExtractUse, kind: "chat", needs: ["structured-output"], priority: "batch",
        label: "Decision evidence extraction", description: "Extracts forward-only inferred decision evidence proposals from Office comments, Chat, Mail, meeting transcripts, and minutes created or changed after activation.", sends: ["recordings", "documents", "messages", "files"] },
      { id: knowledgeAnswerUse, kind: "chat", needs: ["structured-output"], label: "Knowledge answers", description: "Answers a person's question from the passages they may read, and names the passages the answer rests on.", sends: ["typed", "documents", "messages", "recordings"] },
    ],
    // Decision 0054. Indexing runs by itself on every change, so the quick set-up never proposes it ticked; the
    // organization's `knowledge.privateEmbeddings` still keeps its text on private connections once it is on.
    aiFeatures: translateFeatures([
      { id: "knowledge.index", name: "Search by meaning", uses: [knowledgeEmbeddingUse], runs: "itself",
        description: "Indexes the passages of files and messages with an embedding model as they change, so that search finds them by meaning." },
      { id: "knowledge.meetingFacts", name: "Cited facts from meetings and shared Chat", uses: [knowledgeExtractionUse], runs: "itself",
        description: "Extracts cited observations from sources the organization separately enables in Knowledge settings." },
      { id: knowledgeEvidenceExtractionFeature, name: "Forward-only decision evidence extraction", uses: [knowledgeEvidenceExtractUse], runs: "itself",
        description: "Extracts inferred decision evidence proposals strictly from content created or changed after activation (zero retroactive mining)." },
      { id: "knowledge.answers", name: "Answers from your workspace", uses: [knowledgeAnswerUse], runs: "asked", proposed: true,
        description: "Answers a person's question from the passages they may read, sending the question and those passages." },
    ], { "zh-CN": featuresZhCN }),
  },
  start(host, services) {
    // Its runbooks for administrators' agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("knowledge", new URL("../skills/", import.meta.url));
    const { port, types, queries } = passageSources();
    port.snapshotSaved = async (resource, revision) => {
      if (!types.has(resource.type) || !await host.isOn(resource.workspace, { fresh: true })) return;
      const key = JSON.stringify(["knowledge.snapshot", resource, revision]);
      await scheduleResources([{ input: { ...resource, rebuild: true }, key }], syncContext(resource.workspace, key), "batch");
    };
    services.provide(PASSAGE_SOURCES, port);
    const store = services.get(KNOWLEDGE_REPOSITORY);
    // The ontology: the core's and what the loaded modules declare in their manifests, checked before anything started.
    const manifests = host.modules ?? [];
    const ontology = ontologyOf(manifests, services.find(SERVICE_LABELS));
    // The modules an organization turned off (EXT-11) add nothing to what its people see of the graph. The ones
    // everything stands on cannot be turned off, whatever the setting holds, as the host reads it.
    const essential = new Set(manifests.filter(manifest => manifest.essential).map(manifest => manifest.id));
    const off = async (workspace: string): Promise<ReadonlySet<string>> =>
      new Set((await services.get(CONFIGURATION).value<string[]>("workspace.servicesOff", { organization: workspace }) ?? []).filter(id => !essential.has(id)));
    const key = () => secretKey(host.config.secretKey, join(host.config.data, "secret.key"));
    const authorization = services.find(AUTHORIZATION);
    authorization?.registerSearchInvalidation?.(async resource => {
      if (types.has(resource.type)) await store.refreshSearchAcl(resource);
    });
    const backend = openSearch(store, services.get(CONFIGURATION), key, workspace => host.isOn(workspace, { fresh: true }), services.find(REGION_POLICY), authorization);
    const replicas = services.find(SEARCH_REPLICAS);
    const embedded = replicas?.serving || !replicas && host.config.searchEngine !== "database" && host.config.searchEngine !== "replicas";
    const engine = !embedded ? undefined : createSearchEngine({ directory: join(host.config.data, "search-index") });
    const local = tantivy(store, engine, authorization, host.config.database === "postgres" ? host.config.data : undefined);
    const ranking = searchRankers(authorization, backend, replicas ? replicaRanking(replicas, store, local) : local);
    const uploads = uploadText(services.get(CONFIGURATION), services.find(REGION_POLICY), () => services.find(PDF_PASSAGES)?.read, store,
      async (workspace, places) => await host.isOn(workspace, { fresh: true }) && await store.enabled(workspace, "drive", places),
      async (resource, version, pending) => {
        const runAfter = Date.now() + (pending ? 30_000 : 60_000);
        // A pending operation has a durable provider receipt. An outage schedules only one extra attempt per source revision.
        const id = JSON.stringify(["ocr.retry", resource.id, version, pending ? Math.floor(runAfter / 30_000) : "outage"]);
        await services.get(TASKS).enqueue("knowledge.resource.index", { ...resource, rebuild: true }, syncContext(resource.workspace, id), { idempotencyKey: id, runAfter });
      }, host.config.localOcr, () => services.find(OFFICE_UPLOAD_PASSAGES));
    services.provide(UPLOAD_PASSAGES, uploads.port);
    const now = host.now ?? Date.now;
    let bitemporalRef: ReturnType<typeof createBitemporalKnowledge> | undefined;
    const index = knowledgeService(store, types, key, services.find(MODELS), (id, context) => graph.require(id, context), ranking, now, () => bitemporalRef, authorization);
    async function extractionEnabled(workspace: string, type: string) {
      const source = extractionSources.find(entry => entry.type === type);
      return Boolean(source && await host.isOn(workspace, { fresh: true }) && await services.get(CONFIGURATION).value<boolean>(source.setting, { organization: workspace }));
    }
    const extractionTypes = async (workspace: string) => new Set((await Promise.all(extractionSources.map(async source =>
      await extractionEnabled(workspace, source.type) ? source.type : undefined))).filter(type => type !== undefined));
    const expertiseEnabled = async (workspace: string) => await host.isOn(workspace, { fresh: true }) &&
      await services.get(CONFIGURATION).value<boolean>("knowledge.expertise", { organization: workspace }) === true;
    const graph = knowledgeGraph({ store, sources: types, ontology, visiblePassages: index.visible, people: services.find(MEMBERSHIPS), off, extractionTypes, expertise: expertiseEnabled, now,
      async blocked(context, resource) {
        const acl = await authorization?.indexTokensFor?.(resource);
        return !acl || !!context.delegation?.rules?.blockedSensitivityLabels?.some(label => acl.labels.includes("label:" + label.trim().toLowerCase()));
      },
    });
    const memberships = services.find(MEMBERSHIPS);
    const adminPrivileges = services.find(ADMIN_PRIVILEGES);
    const notifications = services.find(NOTIFICATIONS);
    notifications?.catalog("knowledge", {
      "en-US": {
        "knowledge.notify.conflict.title": "Conflicting knowledge facts for {entityType} ({predicate})",
        "knowledge.notify.conflict.body": "{count} sources disagree on {factKey} over overlapping valid time. Review and choose the authoritative value in Admin › Apps › Knowledge.",
        "knowledge.notify.sourceReview.title": "Knowledge source review requested ({reason})",
        "knowledge.notify.sourceReview.body": "User feedback flagged {count, plural, one {# knowledge source} other {# knowledge sources}} as {reason} ({conflicts, plural, one {# staleness or conflict finding} other {# staleness or conflict findings}}). Check source validity in Admin › Apps › Knowledge before tuning models.",
      },
      "zh-CN": {
        "knowledge.notify.conflict.title": "{entityType}（{predicate}）存在冲突的知识事实",
        "knowledge.notify.conflict.body": "有 {count} 个来源在重叠的有效时间内对 {factKey} 给出了不同值。请在“管理 › 应用 › 知识”中审核并确认权威值。",
        "knowledge.notify.sourceReview.title": "知识来源待核查（{reason}）",
        "knowledge.notify.sourceReview.body": "用户反馈指出 {count} 个知识来源可能存在问题（{reason}，检测到 {conflicts} 处过期或冲突）。请先在“管理 › 应用 › 知识”核查来源有效性，再考虑调整模型。",
      },
    });
    const bitemporal = createBitemporalKnowledge({
      authorization,
      async eraseIndexedPassages(workspace, ids) {
        await local.erase(workspace, ids);
        await scheduleSearch(workspace);
      },
      store,
      sources: types,
      off,
      events: services.get(EVENTS),
      audit: services.find(AUDIT_LOG),
      notifications,
      memberships,
      adminPrivileges,
      now,
    });
    bitemporalRef = bitemporal;
    services.provide(KNOWLEDGE_ERASURE_PORT, {
      erasePerson: (ctx, userId, options) => bitemporal.erasePerson(ctx, userId, { ...options, trusted: true }),
    });
    services.provide(BITEMPORAL_KNOWLEDGE_PORT, {
      async searchAsKnown(context, input) {
        const window = resolveBitemporalWindow({ asOf: input.asOf ?? input.knownAt, knownAt: input.knownAt }, now());
        const page = await index.search({
          query: input.query,
          asOf: window.validAt,
          knownAt: window.knownAt,
          limit: input.limit ?? 10,
        }, context);
        const related = page.passages.map(p => p.resource);
        if (input.expandEntities && page.passages.length) {
          const targets = await graph.clueTargets(page.passages, context, window);
          const refs = targets.flatMap(target => [...target.resources.values()]).filter(ref => !types.get(ref.type)?.private);
          related.push(...await index.readableResources(context, refs.slice(0, 10)));
        }
        const factData = await bitemporal.factsForQuery(input.query, context, window, related);
        return {
          passages: page.passages,
          facts: factData.facts,
          conflicts: factData.conflicts,
        };
      },
      flagSourceReview: (workspace, input) => bitemporal.flagSourceReview(workspace, input),
      recordFact: (context, input) => bitemporal.recordFact(input, context, { fromModule: true }),
    });
    async function ownProfile(context: ExecutionContext) {
      if (context.actor.kind !== "person" || !memberships) return false;
      const local = context.actor.id === LOCAL_USER && services.find(IDENTITY)?.methods().some(method => method.kind === "local");
      const membership = local ? await memberships.local() : (await memberships.of(context.actor.id)).find(m => m.id === context.workspace);
      return membership?.id === context.workspace && membership.role !== "guest";
    }
    services.find(AUTHORIZATION)?.register({ type: knowledgeProfile, async resolve(workspace, ids, context) {
      return workspace === context.workspace && ids.includes(context.actor.id) && await ownProfile(context) ? new Map([[context.actor.id, { owner: context.actor.id, parents: [] }]]) : new Map();
    } });
    services.find(AUTHORIZATION)?.register({ type: "knowledge.notebook", async resolve(workspace, ids, context) {
      if (workspace !== context.workspace) return new Map();
      const resolved = new Map<string, { owner: string; parents: [] }>();
      for (const id of ids) {
        if (id === context.actor.id || await store.getNotebook(workspace, context.actor.id, id)) {
          resolved.set(id, { owner: context.actor.id, parents: [] });
        }
      }
      return resolved;
    } });
    const expertise = expertiseCapabilities(graph, index, store, memberships, services.get(EVENTS), expertiseEnabled, ownProfile);
    const organization = organizationOntology(store, graph, services.find(MEMBERSHIPS), services.get(EVENTS), services.find(CAPABILITIES), async workspace =>
      await extractionEnabled(workspace, "chat.message") && await services.get(CONFIGURATION).value<boolean>(ontologySuggestionSetting, { organization: workspace }) === true, adminPrivileges);
    // BP54: expose active published ontology version, entity types, and org-wide cited Q&A candidates to `modules/models` without cross-module imports.
    services.provide(ONTOLOGY_INFO, {
      async activeVersion(workspace) {
        const state = await store.mappingState(workspace);
        const described = ontology.describe(await off(workspace));
        const published = state.published > 0 ? (await store.publishedMappings(workspace))?.mappings ?? [] : [];
        return {
          version: state.published,
          types: [...new Set([...described.types.map((t) => t.id), ...published.filter((m) => m.kind === "type").map((m) => m.id)])],
        };
      },
      async citedQaCandidates(context, options) {
        const governance = services.find(LEARNING_GOVERNANCE);
        if (!governance?.isFileOrgWide) return [];
        const limit = Math.min(Math.max(options?.limit ?? 100, 1), 250);
        const deptFilter = options?.departments?.length ? new Set(options.departments) : undefined;
        const changes = await store.searchChanges(context.workspace, { version: 0, key: "" }, Math.min(limit * 3, 500));
        const passageIds: string[] = [];
        for (const change of changes) {
          if (passageIds.length >= limit * 4) break;
          const exported = await store.searchExport(context.workspace, change.key, "", 4);
          for (const entry of exported) {
            if (entry.type === "drive.file" || entry.type === "file") passageIds.push(entry.id);
          }
        }
        if (!passageIds.length) return [];
        const rows = await store.searchPassages(context.workspace, passageIds);
        const passages = rows.map((r) => r.passage);
        const visibleIds = await index.visible(context, passages);
        const orgWideCache = new Map<string, boolean>();
        const ownerCache = new Map<string, string | undefined>();
        const results: CitedQaCandidate[] = [];
        for (const passage of passages) {
          if (results.length >= limit) break;
          if (!visibleIds.has(passage.id)) continue;
          const resType = passage.resource.type;
          const resId = passage.resource.id;
          if (resType !== "drive.file" && resType !== "file") continue;
          let isOrgWide = orgWideCache.get(resId);
          if (isOrgWide === undefined) {
            isOrgWide = await governance.isFileOrgWide(context.workspace, resId);
            orgWideCache.set(resId, isOrgWide);
          }
          if (!isOrgWide) continue;
          const text = passage.text.trim();
          if (text.length < 24) continue;
          const contributors = new Set<string>(passage.people ?? []);
          if (governance.fileOwner) {
            let owner = ownerCache.get(resId);
            if (!ownerCache.has(resId)) {
              owner = await governance.fileOwner(context.workspace, resId);
              ownerCache.set(resId, owner);
            }
            if (owner) contributors.add(owner);
          }
          let departmentId: string | undefined;
          if (contributors.size && memberships?.departmentChain) {
            for (const personId of contributors) {
              const chain = await memberships.departmentChain(context.workspace, { user: personId }).catch(() => []);
              const primary = chain.at(-1);
              if (primary) {
                departmentId = primary;
                if (!deptFilter || deptFilter.has(primary)) break;
              }
            }
          }
          if (deptFilter && (!departmentId || !deptFilter.has(departmentId))) continue;
          const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? "";
          const title = firstLine.length > 0 && firstLine.length <= 80 ? firstLine : `Document ${resId}`;
          results.push({
            id: `kg-qa-${passage.id}`,
            question: `What does "${title}" state regarding this organization topic?`,
            answer: text.slice(0, 1200),
            ...(departmentId ? { departmentId } : {}),
            ...(contributors.size ? { contributorIds: [...contributors] } : {}),
            audience: "org_wide",
            citations: [{ resourceType: resType, resourceId: resId, quote: text.slice(0, 320) }],
            sourceResourceType: resType,
            sourceResourceId: resId,
            createdAt: passage.updatedAt,
          });
        }
        return results;
      },
    });
    const federated = workspaceSearch(index, queries, key, off, (workspace, module, places) => store.enabled(workspace, module, places),
      async (ids, { entity, ...filters }, context, shared) => {
        if (!ids.length) return [];
        if (entity) await graph.require(entity, context);
        const filter = await index.entityFilter(filters.entityType, context);
        const rows = await store.searchPassages(context.workspace, ids, { ...filters, entityType: filter.type, about: entity });
        const passages = rows.map(row => row.passage);
        const allowed = await index.visible(context, passages, shared?.passages, undefined, filter.type);
        const matches = await filter.matches(passages.filter(p => allowed.has(p.id)).map(p => p.resource));
        const result = [];
        for (const hit of passages) if (allowed.has(hit.id) && matches(hit.resource, hit.id) && (!shared || await sharedRead(shared, hit.resource))) result.push(hit);
        return result;
      });
    const searchSources = { ...federated, async search(...args: Parameters<typeof federated.search>) {
      const [input, context, shared] = args;
      const page = await federated.search(...args);
      if (input.expandEntities && !shared && !input.cursor && input.asOf === undefined && input.knownAt === undefined && page.passages.length) {
        const seeds = page.passages.filter(passage => !passage.id.startsWith("source."));
        if (seeds.length) page.relatedClues = await index.clues(input, context, seeds, await graph.clueTargets(seeds, context));
      }
      return page;
    } };
    // Audience safety (AX2): for one person present in a shared place, which indexed passages they may read now, as
    // each source's own module answers it.
    services.find(AUDIENCES)?.registerReader(passageReader(
      async (workspace, ids) => (await store.searchPassages(workspace, ids, {})).map(row => row.passage).filter(publicSource), index.visible, workspace => host.isOn(workspace, { fresh: true })));
    const answers = knowledgeAnswers(searchSources, services.find(MODELS), { bitemporal: () => bitemporal, now });
    const sharedAccess = (service: ExecutionContext, shared: NonNullable<Parameters<typeof answers.answer>[3]>) =>
      async (candidates?: readonly string[]) => {
        if (!await host.isOn(service.workspace, { fresh: true })) throw new WorkspaceError("not_enabled", "Knowledge is unavailable.");
        return shared(candidates);
      };
    services.provide(SHARED_FILE_ANSWERS, { async search(input, service, shared) {
      return answers.search(input, service, sharedAccess(service, shared));
    }, async answer(question, service, shared, signal, persona, options) {
      const available = await answers.available(service);
      if (available.state !== "ready") throw new WorkspaceError("not_enabled", available.reason ?? "Knowledge answers are unavailable.");
      const { skill, extraInstructions, tone, ...answerOptions } = options ?? {};
      const guidance = skill || extraInstructions || tone ? { ...(skill ? { skill } : {}), ...(extraInstructions ? { extraInstructions } : {}), ...(tone ? { tone } : {}) } : undefined;
      return answers.answer({ ...answerOptions, question }, service, signal, sharedAccess(service, shared), persona, guidance);
    } });
    // Answers given where others hear or read them (AX2): only what everyone present in the place may read.
    // Without the audience service no place has an audience, so nothing is answered there.
    const audiences = services.find(AUDIENCES) ?? { register() {}, registerReader() {}, of: async () => undefined, readable: async () => [] };
    function publicSource(passage: { resource: ResourceRef }) { return !types.get(passage.resource.type)?.private; }
    services.provide(AUDIENCE_ANSWERS, audienceAnswers({ async search(input, context) {
      const page = await index.search(input, context);
      return { passages: page.passages.filter(publicSource) };
    }, async expand(input, context, seeds, common) {
      const targets = await graph.clueTargets(seeds, context, undefined, common);
      const clues = await index.clues(input, context, seeds, targets);
      return clues.map(clue => clue.passage).filter(publicSource);
    }, shareable: publicSource, get: searchSources.get, visible: index.visible }, audiences, services.find(MODELS), async reader => {
      if (!await host.isOn(reader.workspace, { fresh: true })) throw new WorkspaceError("not_enabled", "Knowledge is unavailable.");
    }));
    const tasks = services.get(TASKS);
    const timings = { index_jobs: 0, index_queue_ms: 0, index_run_ms: 0 };
    // Let one page of independent originals reach a bulk publisher. SQLite and
    // adapters that publish one at a time keep their original scheduler.
    const pageSize = store.publish && tasks.enqueuePage ? 8 : 1;
    tasks.defineQueue({ name: "knowledge.index", concurrency: 2 * pageSize, organizationShare: pageSize, sharesDatabase: true,
      ...(pageSize > 1 && {
        backgroundShare: 1,
        serialKey(kind: string, input: unknown) {
          if (kind !== "knowledge.resource.index" && kind !== "knowledge.acl.refresh") return;
          const ref = input as ResourceRef;
          return JSON.stringify([ref.type, ref.id, ref.source?.connection, ref.source?.id]);
        },
      }),
      pageCompletions: true, timeoutMs: 60_000, maxWaiting: 10_000, maxWaitingPerOrganization: 1000 });
    tasks.defineQueue({ name: "knowledge.search-sync", concurrency: 1, organizationShare: 1, timeoutMs: 180_000, maxWaiting: 1000, maxWaitingPerOrganization: 10 });
    const syncContext = (workspace: string, requestId: string): ExecutionContext => ({ workspace, actor: SYSTEM_ACTOR, scopes: ["read"], channel: "automation", requestId });
    // A page of committed resources needs one checkpoint scan. Detach the group before
    // reading it so any later commit schedules a fresh scan, even while this one is in flight.
    const scans = new Map<string, Promise<void>>();
    function scheduleSearch(workspace: string) {
      const pending = scans.get(workspace);
      if (pending) return pending;
      const scan = new Promise<void>(resolve => setImmediate(resolve)).then(() => {
        scans.delete(workspace);
        return scanSearch(workspace);
      });
      scans.set(workspace, scan);
      return scan;
    }
    async function scanSearch(workspace: string) {
      await local.schedule(workspace);
      const work = await backend.next(workspace);
      if (!work) return;
      const key = JSON.stringify(["search.sync.v1", work.b.target, work.changes[0]]);
      const task = await tasks.enqueue("knowledge.search.sync", {}, syncContext(workspace, key), { idempotencyKey: key });
      if (task.state === "failed") await tasks.retry(task.id);
    }
    tasks.define({ kind: "knowledge.acl.refresh", queue: "knowledge.index", description: "Refresh the access filters of one indexed resource.",
      async run(resource: ResourceRef, { context }) {
        if (context.actor.kind !== "system" || context.workspace !== resource.workspace) throw new WorkspaceError("forbidden", "A worker in the source organization is required.");
        await store.refreshSearchAcl(resource);
        await scheduleSearch(resource.workspace);
      } });
    tasks.define({ kind: "knowledge.search.sync", queue: "knowledge.search-sync", waitForService: true, description: "Synchronize the workspace's opaque search terms with its approved cluster.",
      async run(_input, { context, signal }) {
        if (context.actor.kind !== "system") throw new WorkspaceError("forbidden", "Only the knowledge worker updates the search index.");
        await backend.sync(context, signal);
        await scheduleSearch(context.workspace);
      } });
    const models = services.find(MODELS);
    const extract = knowledgeExtraction(store, types, models, extractionEnabled, now);
    tasks.defineQueue({ name: "knowledge.extract", concurrency: 2, organizationShare: 1, timeoutMs: 10 * 60_000, maxWaiting: 1000, maxWaitingPerOrganization: 50 });
    tasks.define({ kind: "knowledge.resource.extract", queue: "knowledge.extract", description: "Index cited observations from the current source revision.",
      async run(input: ExtractionJob, { context, signal }) {
        await extract(input, context, signal);
        await scheduleSearch(context.workspace);
      } });
    async function indexResource(resource: ResourceRef, context: ExecutionContext, signal: AbortSignal, facts: GraphFact[], incremental: boolean) {
      const job = await index.index(resource, context, signal, facts, incremental);
      await scheduleSearch(resource.workspace);
      if (!job || !models || !await extractionEnabled(resource.workspace, resource.type)) return;
      const generation = await store.extractionGeneration(resource, job.revision);
      if (generation === undefined || (await models.available(knowledgeExtractionUse, context)).state !== "ready") return;
      const task = await tasks.enqueue("knowledge.resource.extract", { ...job, generation }, context, { idempotencyKey: JSON.stringify(["knowledge.extract.v1", resource, generation]) });
      if (task.state === "failed") await tasks.retry(task.id);
    }
    type IndexInput = ResourceRef & { facts?: GraphFact[]; rebuild?: boolean };
    tasks.define({ kind: "knowledge.resource.index", queue: "knowledge.index", waitForService: true, description: "Update the passages of a changed resource.",
      // `facts`: what the event that asked for this said for certain, with this resource as its source (KG2).
      async run({ facts = [], rebuild, ...resource }: IndexInput, { context, signal, task }) {
        if (context.actor.kind !== "system" || resource.workspace !== context.workspace) throw new Error("The indexing task does not own this resource.");
        const start = performance.now();
        timings.index_jobs++;
        if (task.attempts === 1 && task.startedAt !== undefined) timings.index_queue_ms += Math.max(0, task.startedAt - task.createdAt);
        try {
          await indexResource(resource, context, signal, facts, !rebuild);
        } catch (error) {
          // Re-read the current source and permissions on a revision race. A text-only task
          // gets one fresh attempt. Facts are unique to this event and keep the queue's retry budget.
          if ((facts.length || task.attempts === 1) && isWorkspaceError(error) && error.code === "precondition_failed") {
            throw new RetryLater(error.message, 250);
          }
          throw error;
        } finally {
          timings.index_run_ms += Math.round(performance.now() - start);
        }
      },
    });
    const backfill = (workspace: string, type: string, version: string, after?: string) => {
      const key = JSON.stringify(["knowledge.backfill.v1", type, version, after]);
      return tasks.enqueue("knowledge.source.backfill", { type, version, after }, {
        workspace, actor: SYSTEM_ACTOR, scopes: ["read"], channel: "automation", requestId: key,
      }, { idempotencyKey: key, waitForCapacity: true });
    };
    // Batch admission only. Each original keeps its own lease, retry key, facts and publication fence.
    async function scheduleResources(entries: { input: IndexInput; key: string; refresh?: boolean }[],
      context: ExecutionContext, priority: "interactive" | "batch", signal?: AbortSignal) {
      const kind = "knowledge.resource.index";
      for (let offset = 0; offset < entries.length; offset += 32) {
        const page = entries.slice(offset, offset + 32);
        signal?.throwIfAborted();
        if (tasks.enqueuePage) {
          await tasks.enqueuePage(kind, page, context, priority);
          continue;
        }
        for (const { input, key } of page) {
          signal?.throwIfAborted();
          const task = await tasks.enqueue(kind, input, context, { idempotencyKey: key, priority, waitForCapacity: true });
          if (priority === "batch" && task.state === "failed") await tasks.retry(task.id);
        }
      }
    }
    tasks.define({ kind: "knowledge.source.backfill", queue: "knowledge.index", description: "Index a source's pre-existing resources.",
      async run({ type, version, after }: { type: string; version: string; after?: string }, { context, signal }) {
        if (context.actor.kind !== "system") throw new Error("The indexing task requires the internal principal.");
        const source = types.get(type);
        if (!source) return;
        const page = await source.existing(context.workspace, after, 32);
        const entries = page.resources.map(resource => {
          if (resource.workspace !== context.workspace || resource.type !== type) throw new Error("The source listed a resource outside its workspace.");
          return { input: { ...resource, rebuild: true }, key: JSON.stringify(["knowledge.backfill.resource", version, resource]) };
        });
        await scheduleResources(entries, context, "batch", signal);
        if (page.nextCursor) await backfill(context.workspace, type, version, page.nextCursor);
      },
    });
    services.provide(INDEXING_CONTROLS, indexingControls(store, () => [...types.values(), ...queries.values()], services.find(MEMBERSHIPS), async (context, target, enabled, version) => {
      await services.get(EVENTS).publish(context, "knowledge.indexing.changed", { ...target, enabled, version });
      await local.schedule(context.workspace);
      if (await services.get(CONFIGURATION).value<boolean>(backendKeys.enabled, { organization: context.workspace })) {
        await tasks.enqueue("knowledge.search.sync", {}, syncContext(context.workspace, "scope:" + version), { idempotencyKey: "scope:" + version });
      }
      if (enabled) {
        for (const [type, source] of types) if (source.module === target.module) await backfill(context.workspace, type, "scope:" + version);
      }
    }, adminPrivileges));
    tasks.define({ kind: "knowledge.extraction.clear", queue: "knowledge.index", description: "Withdraw model observations after the organization turns extraction off.",
      async run({ version, type = "minutes.summary" }: { version: string; type?: string }, { context }) {
        if (context.actor.kind !== "system") throw new WorkspaceError("forbidden", "Only the knowledge worker withdraws observations.");
        const source = extractionSources.find(entry => entry.type === type);
        if (!source) return;
        await store.forgetExtractions(context.workspace, source.module);
        await scheduleSearch(context.workspace);
        if (await extractionEnabled(context.workspace, type)) await backfill(context.workspace, type, version);
      },
    });
    services.get(CONFIGURATION).onChange("knowledge", async (scope, at, changes, reader, context) => {
      if (scope !== "organization" || !at.organization) return;
      const ocrChanges = changes.filter(change => Object.values(ocrKeys).includes(change.key));
      if (ocrChanges.length) {
        if (ocrChanges.some(change => change.key === ocrKeys.enabled) &&
          ((await reader.stored(ocrKeys.mode, "organization", at)).version || (await reader.resolve(ocrKeys.mode, at)).source !== "default"))
          throw new WorkspaceError("conflict", "Use the OCR mode setting for this organization.");
        if (ocrChanges.some(change => [ocrKeys.credential, ocrKeys.region, ocrKeys.address].includes(change.key)) &&
          (context?.actor.kind !== "person" || context.actor.agent || context.delegation || !context.scopes.includes("admin")))
          throw new WorkspaceError("forbidden", "Only a deployment administrator configures an OCR connection.");
        for (const change of ocrChanges) if (change.key === ocrKeys.address && change.state.value) {
          ocrOrigin(change.state.value);
          if ((await reader.resolve(ocrKeys.credential, at)).set) throw new WorkspaceError("conflict", "Clear the old OCR credential before changing the endpoint.");
        }
        if (types.has("drive.file")) await backfill(at.organization, "drive.file", "ocr:" + ocrChanges.map(change => change.key + "." + change.state.version).join(","));
      }
      const expertise = changes.find(change => change.key === "knowledge.expertise");
      if (expertise && types.has("minutes.summary")) await backfill(at.organization, "minutes.summary", "expertise:" + expertise.state.version);
      const endpointChanges = changes.filter(change => Object.values(backendKeys).includes(change.key));
      if (endpointChanges.length) {
        const operator = context?.actor.kind === "person" && !context.actor.agent && !context.delegation && context.scopes.includes("admin");
        if (endpointChanges.some(change => change.key !== backendKeys.enabled) && !operator) throw new WorkspaceError("forbidden", "Only a deployment administrator can configure the OpenSearch connection.");
        for (const change of endpointChanges) if (change.key === backendKeys.address && change.state.value) {
          const url = new URL(String(change.state.value));
          if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new WorkspaceError("invalid_input", "Use an HTTP(S) cluster URL without credentials, query parameters or a fragment.");
          if ((await reader.resolve(backendKeys.password, at)).set) throw new WorkspaceError("conflict", "Clear the old OpenSearch credential before changing the cluster URL.");
        }
        if ((await reader.resolve(backendKeys.enabled, at)).value) {
          const key = "settings:" + endpointChanges.map(change => change.key + ":" + change.state.version).join(",");
          await tasks.enqueue("knowledge.search.sync", {}, syncContext(at.organization, key), { idempotencyKey: key });
        }
      }
      const privacy = changes.find(change => change.key === "knowledge.privateEmbeddings");
      if (privacy) for (const type of types.keys()) await backfill(at.organization, type, "privacy:" + privacy.state.version);
      for (const source of extractionSources) {
        const extraction = changes.find(change => change.key === source.setting || change.key === "knowledge.privateExtraction");
        if (!extraction || !types.has(source.type)) continue;
        const version = source.type + ":" + extraction.key + ":" + extraction.state.version + ":" + (context?.requestId ?? extraction.state.changedAt);
        if ((await reader.resolve(source.setting, at)).value === true) await backfill(at.organization, source.type, version);
        else await tasks.enqueue("knowledge.extraction.clear", { version, type: source.type }, { workspace: at.organization, actor: SYSTEM_ACTOR, scopes: ["read"], channel: "automation", requestId: version },
          { idempotencyKey: version });
      }
    });
    type InstallSource = { type: string; version: string };
    // A bulk import can fill the index before a restart. The worker cannot
    // drain it until startup completes. Persist one handoff in the sync queue
    // and let the normal idempotent backfill retry under its capacity limit.
    tasks.define({ kind: "knowledge.source.resume", queue: "knowledge.search-sync",
      description: "Resume installation of search sources after a full indexing queue.",
      async run({ sources }: { sources: InstallSource[] }, { context }) {
        if (context.actor.kind !== "system") throw new WorkspaceError("forbidden", "Only the knowledge worker installs search sources.");
        for (const { type, version } of sources) {
          if (types.has(type)) await backfill(context.workspace, type, version);
        }
      },
    });
    host.app.addHook("onReady", async () => {
      const unchecked = ontology.sourceTypes().filter(type => !types.has(type));
      if (unchecked.length) host.app.log.warn(`Facts taken from ${unchecked.join(", ")} are not kept: no module offers these resources to the content index, so nobody could be told whether they may read them.`);
      for (const workspace of await store.workspaceIds()) {
        await local.ensure(workspace);
        await scheduleSearch(workspace);
        const sources: InstallSource[] = [];
        for (const [type, source] of types) {
          if (!(await source.existing(workspace, undefined, 1)).resources.length) continue;
          const version = source.projectionVersion ? "install:322:" + source.projectionVersion : "install:322";
          try {
            await backfill(workspace, type, version);
          } catch (error) {
            if (!isWorkspaceError(error) || error.code !== "rate_limited") throw error;
            sources.push({ type, version });
          }
        }
        if (sources.length) {
          const key = "knowledge.install:" + createHash("sha256").update(JSON.stringify(sources)).digest("hex");
          const job = await tasks.enqueue("knowledge.source.resume", { sources }, syncContext(workspace, key), { idempotencyKey: key });
          if (job.state === "failed") await tasks.retry(job.id);
        }
      }
    });
    services.get(EVENTS).subscribe({
      name: "knowledge.models", types: ["models.use.changed", "models.connection.changed", "models.feature.changed", "models.policy.changed"],
      wants(event) {
        const data = event.data as { use?: string; kind?: string; change?: string; fields?: string[]; feature?: string; scope?: string };
        if (event.type === "models.policy.changed") return data.scope === "organization";
        if (event.type === "models.feature.changed") return data.feature === "knowledge.meetingFacts" && data.change === "enabled";
        return event.type === "models.use.changed" ? data.use === knowledgeEmbeddingUse || data.use === knowledgeExtractionUse || data.kind === "embedding" || data.kind === "chat"
          : data.change === "removed" || Boolean(data.fields?.some(field => ["private", "address", "enabled", "models"].includes(field)));
      },
      async handle(event) {
        const data = event.data as { use?: string; kind?: string; settings?: string[] };
        const uploadPolicy = event.type === "models.policy.changed" && data.settings?.includes(PRIVATE_DATA_SETTING);
        const connection = event.type === "models.connection.changed";
        const shared = connection || Boolean(data.kind);
        const embeddings = connection || data.kind === "embedding" || data.use === knowledgeEmbeddingUse;
        for (const workspace of shared ? await store.workspaceIds() : [event.workspace]) {
          const extraction = connection || event.type === "models.feature.changed" || event.type === "models.policy.changed" || data.kind === "chat" || data.use === knowledgeExtractionUse;
          for (const [type, source] of types) {
            if ((embeddings || uploadPolicy && source.module === "drive" || extraction && await extractionEnabled(workspace, type)) && (await source.existing(workspace, undefined, 1)).resources.length)
              await backfill(workspace, type, event.id);
          }
        }
      },
    });
    services.get(EVENTS).subscribe({
      name: "knowledge.acl", types: ["authorization.access.changed", "drive.file.label.changed", "todos.list.shared", "calendar.access.changed", "calendar.calendar.updated"],
      async handle(event) {
        const data = event.data as { type?: string; resource?: string; fileId?: string; list?: string; calendar?: string };
        const type = data.fileId ? "drive.file" : data.list ? "todos.list" : data.calendar ? "calendar.calendar" : data.type;
        const id = data.fileId ?? data.list ?? data.calendar ?? data.resource;
        if (!type || !id || !types.has(type) && !["todos.list", "calendar.calendar"].includes(type)) return;
        if (event.type === "authorization.access.changed" && authorization?.registerSearchInvalidation && types.has(type)) {
          await scheduleSearch(event.workspace);
          return;
        }
        await tasks.enqueue("knowledge.acl.refresh", { type, id, workspace: event.workspace }, syncContext(event.workspace, event.id),
          { priority: "interactive", idempotencyKey: event.id, waitForCapacity: true });
      },
    });
    services.get(EVENTS).subscribe({
      name: "knowledge.index", types: ["*"],
      wants: event => ontology.feeds(event.type) || [...types.values()].some(source => source.events.includes(event.type)),
      project(event) {
        // A single original can go straight into the same durable worker queue. Expansions,
        // container changes and deletions still need the ordinary subscriber.
        let original: ResourceRef | undefined;
        for (const [type, source] of types) {
          if (!source.events.includes(event.type)) continue;
          if (original || source.affectedPlaces) return;
          original = source.directOriginal?.(event);
          if (!original || original.workspace !== event.workspace || original.type !== type) return;
        }
        if (!original) return;
        const key = JSON.stringify([event.id, original]);
        const facts: GraphFact[] = [];
        for (const entry of ontology.facts(event)) {
          if (!types.has(entry.resource.type)) continue;
          if (JSON.stringify([event.id, entry.resource]) !== key) return;
          facts.push(...entry.facts);
        }
        // Facts describe a particular event. Only duplicate requests to read current text
        // may collapse, on this page or while an identical refresh still awaits its first lease.
        return { kind: "knowledge.resource.index", key, input: facts.length ? { ...original, facts } : original,
          ...(!facts.length && { replace: JSON.stringify(original) }) };
      },
      async handle(event) {
        const context: ExecutionContext = {
          workspace: event.workspace, actor: SYSTEM_ACTOR, scopes: ["read"], channel: "automation",
          requestId: event.requestid, correlationId: event.correlationid, causationId: event.id,
        };
        // The facts the event states, by their source. One nobody offers to the index cannot be checked for a reader,
        // so its facts are not kept.
        const stated = ontology.facts(event).filter(entry => types.has(entry.resource.type));
        const entries = new Map<string, { input: IndexInput; refresh?: boolean }>();
        for (const { resource, facts } of stated) {
          const key = JSON.stringify([event.id, resource]);
          const previous = entries.get(key)?.input;
          entries.set(key, { input: { ...resource, facts: previous?.facts ? [...previous.facts, ...facts] : facts } });
        }
        for (const [type, source] of types) {
          if (!source.events.includes(event.type)) continue;
          const direct = !source.affectedPlaces && source.directOriginal?.(event);
          const refs = direct ? [direct] : [...await source.affected(event)];
          for (const place of source.affectedPlaces?.(event) ?? []) {
            refs.push(...(await store.resourcesInPlace(event.workspace, place)).filter(ref => ref.type === type));
          }
          for (const ref of refs) {
            if (ref.workspace !== event.workspace || ref.type !== type) throw new Error("The index event named a resource outside its source.");
            // The task that carries a resource's facts indexes it too.
            const key = JSON.stringify([event.id, ref]);
            if (!entries.has(key)) entries.set(key, { input: ref, refresh: !!direct });
          }
        }
        await scheduleResources([...entries].map(([key, entry]) => ({ key, ...entry })), context, "interactive");
      },
    });
    const sourceList: Capability = { definition: knowledgeCapabilities.sources, async run(_input, context) {
      const disabled = await off(context.workspace);
      const sources: { module: string; type: string }[] = [];
      for (const [type, { module }] of new Map<string, { module: string }>([...queries, ...types])) {
        if (!disabled.has(module) && await store.enabled(context.workspace, module, [])) sources.push({ type, module });
      }
      return { sources: sources.sort((a, b) => a.type.localeCompare(b.type)) };
    } };
    const searchHashOf = (text: string) => createHash("sha256").update(text.trim().toLowerCase()).digest("hex").slice(0, 16);
    const searchScopeOf = (input: { module?: string; type?: string; place?: ResourceRef; entity?: string }) => {
      const scopes: string[] = [];
      if (input.module) scopes.push(input.module);
      if (input.type) scopes.push(input.type);
      if (input.place) scopes.push(input.place.type);
      if (input.entity) scopes.push("entity");
      return scopes.length ? [...new Set(scopes)] : ["all"];
    };
    const search: Capability<KnowledgeSearchInput & Record<string, unknown>> = {
      definition: knowledgeCapabilities.search,
      async run(input, context) {
        const result = await searchSources.search(input, context);
        const { queryPreview, redacted } = redactSearchQuery(input.query);
        noteAudit(context, {
          service: "knowledge",
          search: {
            queryPreview,
            queryHash: searchHashOf(input.query),
            ...(redacted ? { redacted: true } : {}),
            scope: searchScopeOf(input),
            resultCount: result.passages.length,
            ...(input.ranking ? { ranking: input.ranking } : {}),
          },
        });
        return result;
      },
    };
    const get: Capability<{ id: string }> = { definition: knowledgeCapabilities.get, run: ({ id }, context) => searchSources.get(id, context) };
    const registry = services.find(CAPABILITIES);
    const explore: Capability<GraphContextInput & Record<string, unknown>> = {
      definition: knowledgeGraphCapabilities.context,
      async run(input, context) {
        if (!registry) throw new WorkspaceError("not_configured", "No capability registry is available.");
        return businessContext(registry, input, context, (decisions, watched) => organization.connected(context, decisions, watched));
      },
    };
    const describe: Capability = { definition: knowledgeGraphCapabilities.describe, run: (_input, context) => organization.describe(context) };
    const entity: Capability<EntityReference & Record<string, unknown>> = { definition: knowledgeGraphCapabilities.entity, run: organization.get };
    const entities: Capability<EntitySearchInput & Record<string, unknown>> = {
      definition: knowledgeGraphCapabilities.search,
      async run(input, context) {
        const result = await organization.search(input, context);
        const { queryPreview, redacted } = redactSearchQuery(input.query);
        noteAudit(context, {
          service: "knowledge",
          search: {
            queryPreview,
            queryHash: searchHashOf(input.query),
            ...(redacted ? { redacted: true } : {}),
            scope: input.type ? ["entity", input.type] : ["entity"],
            resultCount: result.entities.length,
          },
        });
        return result;
      },
    };
    const related: Capability<EntityRelatedInput & Record<string, unknown>> = { definition: knowledgeGraphCapabilities.related, run: organization.related };
    // Offered only where a model serves the use: an organization that chose none, or turned it off, is not shown it (AI-03).
    const answer: Capability<KnowledgeAnswerInput & Record<string, unknown>> = {
      definition: knowledgeGraphCapabilities.answer,
      availability: answers.available,
      async run(input, context, signal) {
        const result = await answers.answer(input, context, signal);
        const { queryPreview, redacted } = redactSearchQuery(input.question);
        noteAudit(context, {
          service: "knowledge",
          search: {
            queryPreview,
            queryHash: searchHashOf(input.question),
            ...(redacted ? { redacted: true } : {}),
            scope: searchScopeOf(input),
            resultCount: result.sources.length,
          },
        });
        return result;
      },
    };
    const searchAdministration: Capability[] = [
      { definition: knowledgeOcrTest, async run(_input, context) {
        if (context.actor.kind !== "person" || context.actor.agent || context.delegation || !context.scopes.includes("admin"))
          throw new WorkspaceError("forbidden", "Only a deployment administrator tests the OCR connection.");
        return uploads.test(context);
      } },
      { definition: knowledgeBackendCapabilities.status, async run(_input, context) {
        if (!context.scopes.includes("admin") && !administers(context.role)) throw new WorkspaceError("forbidden", "Only organization administrators inspect their index.");
        return { ...await backend.state(context.workspace), local: await local.status(context.workspace) };
      } },
      { definition: knowledgeBackendCapabilities.rebuild, async run(_input, context) {
        if (!context.scopes.includes("admin") && !administers(context.role)) throw new WorkspaceError("forbidden", "Only organization administrators rebuild their index.");
        if (!local.available) throw new WorkspaceError("not_enabled", "The embedded search engine is unavailable.");
        await local.rebuild(context.workspace);
        await services.get(EVENTS).publish(context, "knowledge.search.rebuilding", { workspaceId: context.workspace });
        return { queued: true };
      } },
      { definition: knowledgeBackendCapabilities.test, async run(_input, context) {
        if (context.actor.kind !== "person" || context.actor.agent || context.delegation || !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only a deployment administrator can test the OpenSearch connection.");
        const result = await backend.test(context);
        if (result.ok) await scheduleSearch(context.workspace);
        return result;
      } },
    ];
    const notebooks = knowledgeNotebooks({
      store, types, queries, index, searchSources, off, models,
      events: services.get(EVENTS), capabilities: services.find(CAPABILITIES), authorization: services.find(AUTHORIZATION),
    });
    const evidenceExtraction = createEvidenceExtractionService({
      extractionStore: services.find(EVIDENCE_EXTRACTION_REPOSITORY) ?? memoryEvidenceExtractionRepository(),
      knowledgeStore: store,
      types,
      queries,
      off,
      models,
      modelRoles: () => services.find(MODEL_ROLES_PORT),
      events: services.get(EVENTS),
      decisions: () => services.find(PROJECT_RECORDS_PORT),
      decisionSources: () => services.find(DECISION_SOURCE_PORT),
      decisionEvidence: () => services.find(DECISION_EVIDENCE_PORT),
      extractionIntake: () => services.find(DECISION_EXTRACTION_INTAKE_PORT),
      documents: () => services.find(DOCUMENTS),
      editorSnapshots: () => services.find(EDITOR_SNAPSHOTS),
      authorization: services.find(AUTHORIZATION),
      adminPrivileges,
      capabilities: () => services.find(CAPABILITIES),
      featureSuites: () => services.find(FEATURE_SUITES),
      isOn: workspace => host.isOn(workspace, { fresh: true }),
      now,
    });
    if (host.app) {
      registerKnowledgeEvidenceExtractionRoutes({
        app: host.app,
        allow: host.allow,
        capabilities: () => services.find(CAPABILITIES),
      });
    }
    return { close: local.close, measures() {
      const { state, docs, lag, diskBytes } = local.summary();
      return { ...timings, ...index.measures(), search_active: Number(state === "active"), search_catching_up: Number(state === "catching_up"),
        search_fallback_database: Number(state === "fallback_database"), search_documents: docs, search_lag: lag, search_disk_bytes: diskBytes };
    }, capabilities: [sourceList, search, get, ...searchAdministration, explore, describe, entity, entities, related, answer, ...expertise, ...organization.capabilities, ...notebooks, ...bitemporal.capabilities, ...evidenceExtraction.capabilities] as Capability[] };
  },
};
