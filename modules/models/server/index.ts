import { allowanceCapabilitiesOf, allowanceLimitFor } from "./allowances.ts";
import { combinedPolicy, limitsForCall, organizationPolicy, policyKeys, policySettings, refOfKey, withPrivateConnections } from "./policy.ts";
import { policyCapabilitiesOf, policyEvents, tellPolicyChanges } from "./policies.ts";
import { translateSettings } from "@open-workspace/core/configuration";
import { learningEvents } from "@open-workspace/core/learning";
import { ADMIN_PRIVILEGES } from "@open-workspace/server-core/admin-roles";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { SECRETS } from "@open-workspace/server-core/config/secrets";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import { EVENTS } from "@open-workspace/server-core/events";
import { LEARNING_CAPTURE, LEARNING_GOVERNANCE, LEARNING_S3_UPLOADER, ONTOLOGY_INFO } from "@open-workspace/server-core/learning";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { MODEL_ROLES_PORT, MODELS, translateFeatures } from "@open-workspace/server-core/models";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { MINIMUM_GROUP_SIZE } from "@open-workspace/server-core/privacy";
import { RETENTION_PORT } from "@open-workspace/server-core/retention";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import { BLOB_STORAGE } from "@open-workspace/server-core/storage";
import { TASKS } from "@open-workspace/server-core/tasks";
import { SETUP, SETUP_PROBES } from "@open-workspace/server-core/setup";
import { deriveSteps, setupCapabilitiesOf, setupSteps } from "./setup.ts";
import { modelCapabilitiesOf, modelEvents } from "./admin.ts";
import { createCalls, type DeclaredUse } from "./calls.ts";
import { createFeatures, declaredFeatures, featureEvents, featureSettings } from "./features.ts";
import { createLearningService } from "./learning.ts";
import { LEARNING_REPOSITORY, memoryLearning } from "./learning-repository.ts";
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
    optional: [EVENTS, REGION_POLICY, SERVER_SKILLS, SETUP, SETUP_PROBES, NOTIFICATIONS, ADMIN_PRIVILEGES, MINIMUM_GROUP_SIZE, LEARNING_REPOSITORY, MEMBERSHIPS, RETENTION_PORT, ONTOLOGY_INFO, LEARNING_GOVERNANCE, BLOB_STORAGE, LEARNING_S3_UPLOADER],
    provides: [MODELS, LEARNING_CAPTURE, MODEL_ROLES_PORT],
    events: [...modelEvents, ...policyEvents, ...featureEvents, ...learningEvents],
    configuration: translateSettings([...voiceSettings, ...policySettings, ...featureSettings], { "zh-CN": settingsZhCN }),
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
        name: "Learning data, evaluations & model rollouts",
        description: "Configures learning data capture policies, curates and approves dataset releases, exports training packages, runs model evaluations, and manages gradual model rollouts.",
        acts: ["read", "create", "edit", "delete", "set_policy", "approve", "export", "run_once", "restore"],
        resourceKinds: ["models.learning"],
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
      },
      "zh-CN": {
        "models.learning.erasure.notify.title": "学习数据删除请求涉及已导出的数据集版本",
        "models.learning.erasure.notify.body": "一位贡献者请求删除其学习数据，涉及 {count} 个已导出发布版本（{releases}）。后续构建将自动排除该用户；已训练的外部模型需重新训练。",
      },
    });
    let evaluateModelRef: ((ref: { connection: string; model: string }, input: Parameters<typeof calls.evaluateModel>[1], caller: Parameters<typeof calls.evaluateModel>[2]) => ReturnType<typeof calls.evaluateModel>) | undefined;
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
    const learning = createLearningService({
      repository: services.find(LEARNING_REPOSITORY) ?? memoryLearning(),
      modelsRepository: repository,
      secrets,
      tasks,
      audit,
      events,
      notifications,
      adminPrivileges: services.find(ADMIN_PRIVILEGES),
      minimumGroupSize: () => services.find(MINIMUM_GROUP_SIZE),
      memberships: services.find(MEMBERSHIPS),
      retention: services.find(RETENTION_PORT),
      ontology: () => services.find(ONTOLOGY_INFO),
      governance: services.find(LEARNING_GOVERNANCE),
      blobs: services.find(BLOB_STORAGE),
      s3Uploader: services.find(LEARNING_S3_UPLOADER),
      declaredUses: uses,
      roleModelForUse: roles.roleModelForUse,
      evaluateModel: (ref, input, caller) => evaluateModelRef!(ref, input, caller),
      runsQueues: config.worker !== "off",
      testing: Boolean(config.testing),
      ...(now ? { now } : {}),
    });
    services.provide(LEARNING_CAPTURE, learning.capturePort);
    learning.serve(context);
    // The organization's policy (A2) beside voice input's own (V1): the first refusal holds, every warning is told.
    const policy = withPrivateConnections(combinedPolicy(voicePolicy(configuration, repository), organizationPolicy({ configuration, repository, region, ...(now ? { now } : {}) })), configuration);
    // A use is served only while its feature is on (A6, decision 0054): the calls ask the features before the policy.
    let featureRefusal: (use: DeclaredUse, workspace: string) => Promise<string | undefined> = async () => undefined;
    const calls = createCalls({
      repository, secrets, tasks, uses, runsQueues: config.worker !== "off", policy, audit, ...(now ? { now } : {}),
      resolveBinding: (workspace, useId, caller) => roles.resolveBindingForCall(workspace, useId, caller),
      rollout: (use, caller) => learning.resolveRollout(use, caller),
      budgetLimits: (caller, meter, priority, place) => limitsForCall(configuration, caller, meter, priority, place),
      allowanceLimit: (caller, allowance, at) => allowanceLimitFor(configuration, caller.workspace, allowance, at),
      reading: (caller) => readingChoices(configuration, caller), feature: (use, workspace) => featureRefusal(use, workspace),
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
    const features = createFeatures({ repository, uses, features: declaredFeatureMap, configuration, calls, audit, events, setup: () => services.find(SETUP), roleModelForUse: roles.roleModelForUse });
    deriveSteps(services.find(SETUP_PROBES), repository);
    featureRefusal = features.refusal;
    const tidy = tidying({ models: calls.service, uses, configuration });
    const speech = reading({ models: calls.service, uses, configuration });
    const voice = serveVoice(context, { calls, uses, repository, configuration, audit, tidies: tidy.on });
    services.provide(MODELS, calls.service);
    // Each connection's queue is there before a task of it is taken, also one left over from before a restart.
    // Features are introduced before anything is served, followed by Part R's one-time use-to-role reconciliation.
    const ready = repository.connections()
      .then((connections) => { for (const connection of connections) calls.queue(connection); })
      .then(() => features.introduce())
      .then(() => roles.introduce());
    return ready.then(() => ({
      capabilities: [
        ...modelCapabilitiesOf({ repository, secrets, events, calls, uses, featureOf: features.featureOf, roleModelForUse: roles.roleModelForUse, ...(now ? { now } : {}) }),
        ...roles.capabilities,
        ...features.capabilities,
        ...setupCapabilitiesOf({ repository, secrets, calls, ...(events ? { events } : {}), ...(now ? { now } : {}) }),
        ...voice.capabilities,
        ...tidy.capabilities,
        ...speech.capabilities,
        ...policyCapabilitiesOf({ configuration, repository, calls, uses, policy, ...(now ? { now } : {}) }),
        ...allowanceCapabilitiesOf({ configuration, repository, ...(now ? { now } : {}) }),
        ...learning.capabilities,
      ],
      close: () => voice.close(),
    }));
  },
};
