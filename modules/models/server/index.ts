import { featureName } from "./refusals.ts";
import { allowanceCapabilitiesOf, allowanceLimitFor } from "./allowances.ts";
import { budgetOf, combinedPolicy, limitsForCall, monthStart, organizationPolicy, policyKeys, policySettings, refOfKey, withPrivateConnections } from "./policy.ts";
import { policyCapabilitiesOf, policyEvents, tellPolicyChanges } from "./policies.ts";
import { translateSettings } from "@open-workspace/core/configuration";
import { SYSTEM_ACTOR } from "@open-workspace/core/context";
import { learningEvents } from "@open-workspace/core/learning";
import { aiDisclosureEvents } from "@open-workspace/core/ai-disclosure";
import { processOpsEvents } from "@open-workspace/core/process-ops";
import { processStandardsEvents } from "@open-workspace/core/process-standards";
import { ADMIN_PRIVILEGES } from "@open-workspace/server-core/admin-roles";
import { AI_DISCLOSURE_PORT } from "@open-workspace/server-core/ai-disclosure";
import { AI_FEEDBACK_PORT } from "@open-workspace/server-core/ai-feedback";
import { AIOPS_MODELS_HEALTH_PORT, EMERGENCY_STOP_PORT } from "@open-workspace/server-core/aiops";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { CAPABILITIES } from "@open-workspace/server-core/capabilities";
import { SECRETS } from "@open-workspace/server-core/config/secrets";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import { DOCUMENTS } from "@open-workspace/server-core/documents";
import { DECISION_EVIDENCE_PORT, DECISION_TRACE_EXPORT_PORT, DECISIONS_PORT } from "@open-workspace/server-core/decisions";
import { EVENTS } from "@open-workspace/server-core/events";
import { FEATURE_SUITES } from "@open-workspace/server-core/feature-suites";
import { BITEMPORAL_KNOWLEDGE_PORT, KNOWLEDGE_ERASURE_PORT } from "@open-workspace/server-core/knowledge";
import { LEARNING_CAPTURE, LEARNING_GOVERNANCE, LEARNING_S3_UPLOADER, ONTOLOGY_INFO } from "@open-workspace/server-core/learning";
import { LOCALIZATION } from "@open-workspace/server-core/localization";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { MODEL_ROLES_PORT, MODELS, translateFeatures } from "@open-workspace/server-core/models";
import {
  CROSS_SYSTEM_OUTCOMES_REPOSITORY,
  OUTCOME_LABELS_PORT,
  STAGE_METRICS_PORT,
} from "@open-workspace/server-core/outcomes-stages";
import {
  memoryProcessStandards,
  PROCESS_CONTEXT_PORT,
  PROCESS_STANDARDS_REPOSITORY,
} from "@open-workspace/server-core/process-standards";
import { CROSS_SYSTEM_TRACES_REPOSITORY } from "@open-workspace/server-core/trace-propagation";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { ATTENTION_METRICS_PORT, NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { MINIMUM_GROUP_SIZE } from "@open-workspace/server-core/privacy";
import { RETENTION_PORT } from "@open-workspace/server-core/retention";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { SKILLS } from "@open-workspace/server-core/skills";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import { BLOB_STORAGE } from "@open-workspace/server-core/storage";
import { TASKS } from "@open-workspace/server-core/tasks";
import { SETUP, SETUP_PROBES } from "@open-workspace/server-core/setup";
import { deriveSteps, setupCapabilitiesOf, setupSteps } from "./setup.ts";
import { modelCapabilitiesOf, modelEvents } from "./admin.ts";
import { macProxy } from "./mac-proxy.ts";
import { modelNetwork } from "./network.ts";
import { createCalls, type DeclaredUse } from "./calls.ts";
import { createFeatures, declaredFeatures, featureEvents, featureSettings } from "./features.ts";
import { createLearningService } from "./learning.ts";
import { createLearningLoopService } from "./learning-loop.ts";
import { LEARNING_REPOSITORY, memoryLearning } from "./learning-repository.ts";
import { createProcessOpsService, processOpsSettings } from "./process-ops.ts";
import { PROCESS_OPS_REPOSITORY, memoryProcessOps } from "./process-ops-repository.ts";
import { processStandardsCapabilitiesOf } from "./process-standards-capabilities.ts";
import { createProcessStandardsService } from "./process-standards-service.ts";
import { createAiDisclosureService, DISCLOSURE_PRIVILEGE_ID } from "./disclosure.ts";
import { AI_DISCLOSURE_REPOSITORY, memoryAiDisclosure } from "./disclosure-repository.ts";
import { createOutcomeLabelsService } from "./outcome-labels.ts";
import { MODELS_REPOSITORY } from "./repository.ts";
import { createRoles } from "./roles.ts";
import { reading } from "./speech.ts";
import { tidyFeature, tidying, tidyUse } from "./tidy.ts";
import { LIVE_MAX_SECONDS, readingChoices, voiceKeys, voicePolicy, voiceSettings } from "./voice-settings.ts";
import { serveVoice } from "./voice.ts";
import settingsZhCN from "./settings.zh-CN.ts";
import featuresZhCN from "./features.zh-CN.ts";

/*
 * The only place in the workspace that calls a model (decision 0018; docs/design/models.md). It provides the
 * `ModelService` every other module asks by use, keeps the deployment's connections to providers with their sealed
 * keys and the models they offer, and each organization's choice of model for every use the loaded modules declare.
 * Admin › Apps › AI models is its client side (modules/models/client). Voice input is speech recognition through it
 * (V1; docs/design/voice-input.md): the voice endpoint streams what a person says to the model of a use and the text
 * back, for the one VoiceInput every composer shares (platform/client-core/src/voice). With V5 it also tidies what was
 * said, where an organization turned that on (tidy.ts), and reads text aloud through a use of the kind speech, or says
 * that the person's device may (speech.ts).
 */
export const models: ServerModule = {
  manifest: {
    id: "models", version: "0.1.0", platform: PLATFORM_API,
    requires: [MODELS_REPOSITORY, SECRETS, TASKS, CONFIGURATION, AUDIT_LOG],
    optional: [EVENTS, FEATURE_SUITES, REGION_POLICY, SERVER_SKILLS, SETUP, SETUP_PROBES, NOTIFICATIONS, LOCALIZATION, { ...ATTENTION_METRICS_PORT, lookup: "on-use" }, { ...EMERGENCY_STOP_PORT, lookup: "on-use" }, { ...SKILLS, lookup: "on-use" }, { ...BITEMPORAL_KNOWLEDGE_PORT, lookup: "on-use" }, { ...KNOWLEDGE_ERASURE_PORT, lookup: "on-use" }, { ...AI_FEEDBACK_PORT, lookup: "on-use" }, { ...DECISION_TRACE_EXPORT_PORT, lookup: "on-use" }, { ...DECISIONS_PORT, lookup: "on-use" }, { ...DECISION_EVIDENCE_PORT, lookup: "on-use" }, ADMIN_PRIVILEGES, MINIMUM_GROUP_SIZE, LEARNING_REPOSITORY, PROCESS_OPS_REPOSITORY, PROCESS_STANDARDS_REPOSITORY, AI_DISCLOSURE_REPOSITORY, CROSS_SYSTEM_OUTCOMES_REPOSITORY, CROSS_SYSTEM_TRACES_REPOSITORY, { ...STAGE_METRICS_PORT, lookup: "on-use" }, CAPABILITIES, MEMBERSHIPS, RETENTION_PORT, ONTOLOGY_INFO, LEARNING_GOVERNANCE, BLOB_STORAGE, LEARNING_S3_UPLOADER, { ...DOCUMENTS, lookup: "on-use" }],
    provides: [MODELS, LEARNING_CAPTURE, MODEL_ROLES_PORT, AIOPS_MODELS_HEALTH_PORT, AI_DISCLOSURE_PORT, OUTCOME_LABELS_PORT, PROCESS_CONTEXT_PORT],
    events: [...modelEvents, ...policyEvents, ...featureEvents, ...learningEvents, ...processOpsEvents, ...processStandardsEvents, ...aiDisclosureEvents],
    configuration: translateSettings([...voiceSettings, ...policySettings, ...featureSettings, ...processOpsSettings], { "zh-CN": settingsZhCN }),
    // The module's own use: the fast text model that tidies what was said, where an organization turned that on (V5).
    models: [tidyUse],
    aiFeatures: translateFeatures([tidyFeature], { "zh-CN": featuresZhCN }),
    privileges: [
      {
        id: "models.connections.manage",
        name: "AI model connections",
        description: "Creates, updates, tests, and removes AI model provider connections and model entries.",
        acts: ["read", "create", "edit", "delete", "test_connection"],
        resourceKinds: ["models.connection", "models.model"],
        departmentScopable: false,
      },
      {
        id: "models.budget.manage",
        name: "AI model policies & budgets",
        description: "Configures model roles, default model assignments, use routing, model usage reports, and AI budget policies.",
        acts: ["read", "edit", "set_policy"],
        resourceKinds: ["models.policy", "models.usage", "models.use"],
        settingPrefixes: ["models."],
        departmentScopable: false,
      },
      {
        id: "models.features.manage",
        name: "AI features governance",
        description: "Enables, disables, and acknowledges organization AI features.",
        acts: ["read", "edit", "enable", "disable"],
        resourceKinds: ["models.feature"],
        departmentScopable: false,
      },
      {
        id: "models.learning.manage",
        name: "Learning data, evaluations, AI feedback & model rollouts",
        description: "Configures learning data capture policies, curates and approves dataset releases, exports training packages, manages AI output feedback requests and evaluation candidates, reviews aggregate feedback metrics, runs model evaluations, and manages gradual model rollouts.",
        acts: ["read", "create", "edit", "delete", "set_policy", "approve", "decline", "export", "run_once", "restore"],
        resourceKinds: ["models.learning", "copilot.feedback", "copilot.feedback_request"],
        capabilities: [
          "copilot.feedbackRequest.create",
          "copilot.feedbackRequest.list",
          "copilot.feedbackRequest.get",
          "copilot.feedbackRequest.stop",
          "copilot.feedback.stats",
          "copilot.feedback.candidates.list",
          "copilot.feedback.candidates.decide",
        ],
        departmentScopable: false,
      },
      {
        id: "models.release.promote",
        name: "AI configuration releases & rollouts",
        description: "Proposes AI configuration releases, runs isolated sandbox replays, manages department and A/B rollouts with guardrails, promotes releases organization-wide, and rolls back changes.",
        acts: ["read", "create", "edit", "approve", "publish", "restore", "run_once"],
        resourceKinds: ["models.release"],
        departmentScopable: false,
      },
      {
        id: "models.trace.read",
        name: "Redacted AI call trace inspection",
        description: "Reads automatic ontology-redacted model call traces for process diagnosis and specialist task evaluation with audited access and zero per-person queries.",
        acts: ["read"],
        resourceKinds: ["models.trace"],
        departmentScopable: false,
      },
      {
        id: "models.process.manage",
        name: "Process catalog, SLOs & AI task cards",
        description: "Discovers and registers business processes, configures process SLOs, views Process Maps, imports/exports OCEL 2.0/XES/BPMN 2.0 standards, and manages AI task cards and specialist overrides.",
        acts: ["read", "create", "edit", "delete", "export", "run_once", "set_policy"],
        resourceKinds: ["models.process", "models.task"],
        departmentScopable: false,
      },
      {
        id: "models.assets.manage",
        name: "Trained specialist model assets",
        description: "Registers, validates licenses for, promotes, exports, and retires organization-owned trained specialist model and adapter assets.",
        acts: ["read", "create", "edit", "approve", "export", "delete"],
        resourceKinds: ["models.asset"],
        departmentScopable: false,
      },
      {
        id: DISCLOSURE_PRIVILEGE_ID,
        name: "AI content disclosure & provenance",
        description: "Configures organization AI-generated content labeling policies and styles under regional legal rules, inspects provenance metadata, and reviews disclosure audit logs.",
        acts: ["read", "set_policy"],
        resourceKinds: ["models.disclosure"],
        departmentScopable: false,
      },
    ],
    resourceRoles: [
      { resourceKind: "models.model", label: "AI model", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "models.connection", label: "AI model connection", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "models.use", label: "AI model use", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "models.feature", label: "Workspace AI feature", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "models.policy", label: "AI model policy", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "models.budget", label: "AI spending budget", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "models.usage", label: "AI model usage", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "models.preference", label: "Personal model preference", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "models.learning", label: "Learning data & model rollouts", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "models.release", label: "AI configuration release", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "models.trace", label: "Redacted AI model call trace", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "models.task", label: "AI model task card", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "models.process", label: "Workspace business process", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "models.asset", label: "Trained specialist model asset", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "models.disclosure", label: "AI content disclosure policy & provenance", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
    ],
    attentionKinds: [
      {
        id: "models.release.guardrail.breach",
        defaultLevel: "P0",
        decision: false,
        p0Criteria: "Always P0 when a live process or attention guardrail breaches and triggers an automatic department rollout rollback.",
        description: "An automatic rollout rollback triggered by a process or attention guardrail breach.",
      },
      {
        id: "models.learning.proposal",
        defaultLevel: "P2",
        decision: true,
        defaultActions: ["models.learning.proposals.decide"],
        p0Criteria: "Never P0; proactive skill or recurring flow suggestion from repeated confirmed trajectories.",
        description: "A learning loop proposal offering to turn a repeated pattern into a reusable skill or scheduled flow.",
      },
      {
        id: "models.provider.degraded",
        defaultLevel: "P1",
        decision: false,
        p0Criteria: "Never P0; informational notice that model providers for a use failed and workspace degraded cleanly to rules-only routines.",
        description: "Notice that model providers are unavailable and routines degraded cleanly to rules-only mode.",
      },
      {
        id: "models.learning.erasure",
        defaultLevel: "P1",
        decision: false,
        p0Criteria: "Never P0; compliance notice that a contributor requested erasure of learning data included in exported dataset releases.",
        description: "Notice to administrators that a contributor erasure affects exported learning dataset releases.",
      },
    ],
    // Its steps of the first set-up (FR1): a model that works, one for speech where something listens, the features.
    setup: setupSteps,
  },
  start(context, services) {
    // Its skills for agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("models", new URL("../skills/", import.meta.url));
    const { config, modules = [], now } = context;
    const repository = services.get(MODELS_REPOSITORY);
    const secrets = services.get(SECRETS);
    const tasks = services.get(TASKS);
    // Every use the loaded modules declare, read once: the manifests do not change while the server runs.
    // Each knows the inside agent's line its feature is metered in, if its feature names one (AGP-073).
    const uses = new Map<string, DeclaredUse>(modules.flatMap((manifest) => (manifest.models ?? []).map((declaration) => {
      const meter = manifest.aiFeatures?.find((feature) => feature.uses.includes(declaration.id))?.meter;
      return [declaration.id, { declaration, module: manifest.id, ...(meter ? { meter } : {}) }] as const;
    })));
    const configuration = services.get(CONFIGURATION);
    const region = services.find(REGION_POLICY);
    const audit = services.get(AUDIT_LOG);
    const events = services.find(EVENTS);
    const notifications = services.find(NOTIFICATIONS);
    notifications?.catalog("models", {
      "en-US": {
        "models.learning.erasure.notify.title": "Learning data erasure affects exported dataset releases",
        "models.learning.erasure.notify.body": "A contributor requested erasure of learning data included in {count, plural, one {# exported release} other {# exported releases}} ({releases}). Future releases exclude them; external trained models require retraining.",
        "models.release.guardrail.breach.title": "P0: AI release {release} automatically rolled back",
        "models.release.guardrail.breach.body": "A process or attention guardrail was breached and the department rollout was rolled back in one step: {reason}.",
        "models.learning.proposal.flow.title": "You assemble {label} every {weekday}. Make it a flow?",
        "models.learning.proposal.flow.body": "Observed {count} consecutive {weekday}s running {label}. Review and accept in Your learning data to draft a scheduled Flow.",
        "models.provider.degraded.title": "AI model unavailable — degraded to rules-only mode",
        "models.provider.degraded.body": "Model providers for {use} are currently unavailable ({reason}). Routine rules continue running without AI models.",
      },
      "zh-CN": {
        "models.learning.erasure.notify.title": "学习数据删除请求涉及已导出的数据集版本",
        "models.learning.erasure.notify.body": "一位贡献者请求删除其学习数据，涉及 {count} 个已导出发布版本（{releases}）。后续构建将自动排除该用户；已训练的外部模型需重新训练。",
        "models.release.guardrail.breach.title": "P0：AI 发布版本 {release} 已自动回滚",
        "models.release.guardrail.breach.body": "触发流程或注意力护栏阈值，部门灰度发布已一步回滚：{reason}。",
        "models.learning.proposal.flow.title": "你每逢{weekday}都会整理 {label}，是否生成自动化流程？",
        "models.learning.proposal.flow.body": "已连续 {count} 个{weekday}检测到 {label} 的重复操作，可在“我的学习数据”中接受并生成流程草稿。",
        "models.provider.degraded.title": "AI 模型暂不可用 — 已降级为仅规则模式",
        "models.provider.degraded.body": "用途 {use} 的模型服务商暂不可用（{reason}），工作区已平稳降级为仅规则例程。",
      },
    });
    let evaluateModelRef: ((
      ref: { connection: string; model: string },
      input: Parameters<typeof calls.evaluateModel>[1],
      caller: Parameters<typeof calls.evaluateModel>[2],
      evalOptions?: Parameters<typeof calls.evaluateModel>[3],
    ) => ReturnType<typeof calls.evaluateModel>) | undefined;
    const declaredFeatureMap = declaredFeatures(modules);
    const roles = createRoles({
      repository,
      uses,
      features: declaredFeatureMap,
      configuration,
      events,
      adminPrivileges: services.find(ADMIN_PRIVILEGES),
      ...(now ? { now } : {}),
    });
    services.provide(MODEL_ROLES_PORT, roles.port);
    const learningRepo = services.find(LEARNING_REPOSITORY) ?? memoryLearning();
    const processOpsRepo = services.find(PROCESS_OPS_REPOSITORY) ?? memoryProcessOps();
    const processStandardsRepo = services.find(PROCESS_STANDARDS_REPOSITORY) ?? memoryProcessStandards();
    const processStandards = createProcessStandardsService({
      repository: processStandardsRepo,
      processOpsRepository: processOpsRepo,
      crossSystemTraces: services.find(CROSS_SYSTEM_TRACES_REPOSITORY),
      crossSystemOutcomes: services.find(CROSS_SYSTEM_OUTCOMES_REPOSITORY),
      decisions: () => services.find(DECISIONS_PORT),
      decisionEvidence: () => services.find(DECISION_EVIDENCE_PORT),
      ontology: () => services.find(ONTOLOGY_INFO),
      capabilities: () => services.find(CAPABILITIES),
      adminPrivileges: services.find(ADMIN_PRIVILEGES),
      memberships: services.find(MEMBERSHIPS),
      audit,
      events,
      ...(now ? { now } : {}),
    });
    services.provide(PROCESS_CONTEXT_PORT, processStandards.processContextPort);
    const disclosureRepo = services.find(AI_DISCLOSURE_REPOSITORY) ?? memoryAiDisclosure();
    const disclosure = createAiDisclosureService({
      repository: disclosureRepo,
      audit,
      events,
      region,
      adminPrivileges: services.find(ADMIN_PRIVILEGES),
      documents: () => services.find(DOCUMENTS),
      blobs: () => services.find(BLOB_STORAGE),
      ...(now ? { now } : {}),
    });
    services.provide(AI_DISCLOSURE_PORT, disclosure.port);
    const network = modelNetwork(config.modelNetwork?.(), macProxy);
    const learning = createLearningService({
      network,
      repository: learningRepo,
      modelsRepository: repository,
      secrets,
      tasks,
      audit,
      events,
      notifications,
      featureSuites: services.find(FEATURE_SUITES),
      adminPrivileges: services.find(ADMIN_PRIVILEGES),
      minimumGroupSize: () => services.find(MINIMUM_GROUP_SIZE),
      memberships: services.find(MEMBERSHIPS),
      retention: services.find(RETENTION_PORT),
      ontology: () => services.find(ONTOLOGY_INFO),
      governance: services.find(LEARNING_GOVERNANCE),
      knowledgeErasure: () => services.find(KNOWLEDGE_ERASURE_PORT),
      aiFeedback: () => services.find(AI_FEEDBACK_PORT),
      decisionTraceExport: () => services.find(DECISION_TRACE_EXPORT_PORT),
      blobs: services.find(BLOB_STORAGE),
      s3Uploader: services.find(LEARNING_S3_UPLOADER),
      declaredUses: uses,
      roleModelForUse: roles.roleModelForUse,
      evaluateModel: (ref, input, caller) => evaluateModelRef!(ref, input, caller),
      recordConsentAck: (ack) => processOpsRepo.putConsentAck(ack),
      runsQueues: config.worker !== "off",
      testing: Boolean(config.testing),
      ...(now ? { now } : {}),
    });
    services.provide(LEARNING_CAPTURE, learning.capturePort);
    const outcomeLabels = createOutcomeLabelsService({
      modelsRepository: repository,
      crossSystemOutcomes: services.find(CROSS_SYSTEM_OUTCOMES_REPOSITORY),
      processOpsRepository: processOpsRepo,
      learningRepository: learningRepo,
      capturePort: learning.capturePort,
      adminPrivileges: services.find(ADMIN_PRIVILEGES),
      memberships: services.find(MEMBERSHIPS),
      aiFeedback: () => services.find(AI_FEEDBACK_PORT),
      ...(now ? { now } : {}),
    });
    services.provide(OUTCOME_LABELS_PORT, outcomeLabels.port);
    learning.serve(context);
    const processOps = createProcessOpsService({
      repository: processOpsRepo,
      modelsRepository: repository,
      learningRepository: learningRepo,
      rolesPort: roles.port,
      configuration,
      audit,
      events,
      notifications,
      adminPrivileges: services.find(ADMIN_PRIVILEGES),
      minimumGroupSize: () => services.find(MINIMUM_GROUP_SIZE),
      memberships: services.find(MEMBERSHIPS),
      retention: services.find(RETENTION_PORT),
      ontology: () => services.find(ONTOLOGY_INFO),
      governance: services.find(LEARNING_GOVERNANCE),
      bitemporalKnowledge: () => services.find(BITEMPORAL_KNOWLEDGE_PORT),
      aiFeedback: () => services.find(AI_FEEDBACK_PORT),
      capturePort: learning.capturePort,
      attentionMetrics: () => services.find(ATTENTION_METRICS_PORT),
      stageMetrics: () => services.find(STAGE_METRICS_PORT),
      emergencyStop: () => services.find(EMERGENCY_STOP_PORT),
      skills: () => services.find(SKILLS),
      capabilitiesRegistry: () => services.find(CAPABILITIES),
      declaredUses: uses,
      evaluateModel: (ref, input, caller, evalOptions) => evaluateModelRef!(ref, input, caller, evalOptions),
      ...(now ? { now } : {}),
    });
    const learningLoop = createLearningLoopService({
      processOpsRepository: processOpsRepo,
      learningRepository: learningRepo,
      modelsRepository: repository,
      audit,
      events,
      notifications,
      adminPrivileges: services.find(ADMIN_PRIVILEGES),
      minimumGroupSize: () => services.find(MINIMUM_GROUP_SIZE),
      memberships: services.find(MEMBERSHIPS),
      capabilitiesRegistry: () => services.find(CAPABILITIES),
      capturePort: learning.capturePort,
      emergencyStop: () => services.find(EMERGENCY_STOP_PORT),
      localization: services.find(LOCALIZATION),
      ...(now ? { now } : {}),
    });
    // The organization's policy (A2) beside voice input's own (V1): the first refusal holds, every warning is told.
    const policy = withPrivateConnections(combinedPolicy(voicePolicy(configuration, repository), organizationPolicy({ configuration, repository, region, ...(now ? { now } : {}) })), configuration);
    // A use is served only while its feature is on (A6, decision 0054): the calls ask the features before the policy.
    let featureRefusal: ReturnType<typeof createFeatures>["refusal"] = async () => undefined;
    let featureOf: ReturnType<typeof createFeatures>["featureOf"] = () => undefined;
    const calls = createCalls({
      network,
      repository, secrets, tasks, uses, runsQueues: config.worker !== "off", policy, audit, ...(now ? { now } : {}),
      resolveBinding: (workspace, useId, caller, hints) => processOps.resolveBindingForCall(workspace, useId, caller, hints),
      rollout: (use, caller) => learning.resolveRollout(use, caller),
      onCallTrace: async (trace) => { await processOps.recordCallTrace(trace); },
      onFallbackSucceeded: async (fallback) => { await processOps.handleModelFallback(fallback); },
      onProviderUnavailable: async (caller, useId, reason) => { await processOps.notifyProviderDegraded(caller, useId, reason); },
      onMediaGenerated: (generated) => disclosure.onModelMediaGenerated(generated),
      onTextGenerated: (generated) => disclosure.onModelTextGenerated(generated),
      budgetLimits: (caller, meter, priority, place) => limitsForCall(configuration, caller, meter, priority, place),
      allowanceLimit: (caller, allowance, at) => allowanceLimitFor(configuration, caller.workspace, allowance, at),
      reading: (caller) => readingChoices(configuration, caller), feature: (use, context) => featureRefusal(use, context),
      useName(use, context) {
        const feature = featureOf(use.declaration.id);
        return feature ? featureName(feature.declaration, context, use.declaration.label) : use.declaration.label;
      },
      liveMaxSeconds: async () => await configuration.value<number>(voiceKeys.liveMaxSeconds) ?? LIVE_MAX_SECONDS,
      async personal(context) {
        const ref = refOfKey(await configuration.value<string>(policyKeys.personalModel, placesOf(context.workspace, context.actor.id)) ?? "");
        if (!ref) return undefined;
        const may = await configuration.value<boolean>(policyKeys.personalChoice, placesOf(context.workspace));
        return { ref, ...(may === false ? { refused: "is set aside: your organization no longer lets people choose their own model." } : {}) };
      },
    });
    evaluateModelRef = calls.evaluateModel;
    // Where the deployment's connections compute an organization's data, for the region module's view of providers.
    region?.declareProviders("models", async () => (await repository.connections()).map((connection) => ({
      id: `models.${connection.id}`, name: connection.name, kind: "model", ...(connection.region ? { region: connection.region } : {}),
      stores: false, processes: true, private: connection.private,
    })));
    if (events) tellPolicyChanges(configuration, events);
    const features = createFeatures({ repository, uses, features: declaredFeatureMap, configuration, calls, audit, events, runsQueues: config.worker !== "off", setup: () => services.find(SETUP), roleModelForUse: roles.roleModelForUse });
    deriveSteps(services.find(SETUP_PROBES), repository);
    featureRefusal = features.refusal;
    featureOf = features.featureOf;
    const tidy = tidying({ models: calls.service, uses, configuration });
    const speech = reading({ models: calls.service, uses, configuration });
    const voice = serveVoice(context, { calls, uses, repository, configuration, audit, tidies: tidy.on });
    services.provide(MODELS, { ...calls.service, registerSetupCheck: features.registerSetupCheck });
    // Periodic Part M.5 automated guardrail evaluator (skipped when worker is off or Emergency Stop is active).
    let guardrailRunning = false;
    const guardrailTimer = config.worker !== "off"
      ? setInterval(() => {
        if (guardrailRunning) return;
        guardrailRunning = true;
        void processOps.checkAllActiveRollouts()
          .catch(() => undefined)
          .finally(() => { guardrailRunning = false; });
      }, 60_000)
      : undefined;
    guardrailTimer?.unref();
    services.provide(AIOPS_MODELS_HEALTH_PORT, {
      async health(workspace: string, nowMs: number) {
        const month = monthStart(nowMs);
        const sysCtx = {
          workspace,
          role: "owner" as const,
          actor: SYSTEM_ACTOR,
          scopes: ["read"],
          channel: "automation" as const,
          requestId: `aiops-models-health-${nowMs}`,
        };
        const [budget, lines, connections, degradedTraces] = await Promise.all([
          budgetOf(configuration, repository, sysCtx, nowMs),
          repository.spentByMeter(workspace, month),
          repository.connections(),
          processOpsRepo.listCallTraces(workspace, { status: "degraded_rules_only", from: nowMs - 3_600_000, limit: 20 }),
        ]);
        const spentMicros = Object.values(lines).reduce((sum, micros) => sum + micros, 0);
        const limitMicros = budget.limitMicros;
        const usageRatio = limitMicros !== undefined && limitMicros > 0
          ? Number((spentMicros / limitMicros).toFixed(4))
          : undefined;
        const enabledConnections = connections.filter((c) => c.enabled);
        const unhealthyConnectionIds = enabledConnections
          .filter((c) => c.health && c.health.ok === false)
          .map((c) => c.id);
        const degradedProviders = unhealthyConnectionIds.length + (degradedTraces.length > 0 && unhealthyConnectionIds.length === 0 ? 1 : 0);
        return {
          spentMicros,
          ...(limitMicros !== undefined ? { limitMicros } : {}),
          ...(usageRatio !== undefined ? { usageRatio } : {}),
          degradedProviders,
          totalConnections: enabledConnections.length,
          unhealthyConnectionIds,
        };
      },
    });
    // Each connection's queue is there before a task of it is taken, also one left over from before a restart.
    // Features are introduced before anything is served, followed by Part R's one-time use-to-role reconciliation.
    const ready = repository.connections()
      .then((connections) => { for (const connection of connections) calls.queue(connection); })
      .then(() => features.introduce())
      .then(() => roles.introduce());
    return ready.then(() => ({
      capabilities: [
        ...modelCapabilitiesOf({ network, repository, secrets, events, calls, uses, featureOf: features.featureOf, roleModelForUse: roles.roleModelForUse, ...(now ? { now } : {}) }),
        ...roles.capabilities,
        ...features.capabilities,
        ...setupCapabilitiesOf({ repository, secrets, calls, ...(events ? { events } : {}), ...(now ? { now } : {}) }),
        ...voice.capabilities,
        ...tidy.capabilities,
        ...speech.capabilities,
        ...policyCapabilitiesOf({ configuration, repository, calls, uses, policy, ...(now ? { now } : {}) }),
        ...allowanceCapabilitiesOf({ configuration, repository, ...(now ? { now } : {}) }),
        ...learning.capabilities,
        ...outcomeLabels.capabilities,
        ...processOps.capabilities,
        ...processStandardsCapabilitiesOf(processStandards),
        ...learningLoop.capabilities,
        ...disclosure.capabilities,
      ],
      close: () => {
        if (guardrailTimer) clearInterval(guardrailTimer);
        voice.close();
        return network.close();
      },
    }));
  },
};
