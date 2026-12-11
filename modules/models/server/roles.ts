import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import type { AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import {
  MODEL_ROLE_META, NO_MODEL_CONFIGURED_REASON, isReasoningEffort, modelKinds, modelRoleOrder, reasoningEfforts,
  type ModelKind, type ModelRolesPort, type ReasoningEffort, type ReleaseModelOverride, type ReleaseModelResolver, type ResolvedModelBinding,
} from "@open-workspace/server-core/models";
import { hasConfiguredModel, type DeclaredUse } from "./calls.ts";
import { serves } from "./catalog.ts";
import type { DeclaredFeature } from "./features.ts";
import { policyKeys, refKey } from "./policy.ts";
import type {
  FeatureSetting, KindDefault, ModelConnection, ModelEntry, ModelRef, ModelRoleBinding, ModelsRepository, UseSetting, UseUsageSummary,
} from "./repository.ts";

/*
 * Model roles (Part R, BP61; decision 0078).
 *
 * Each organization binds the eight named roles (`chat` Main model, `fast` Fast model, `vision` Images in,
 * `embedding` Embeddings, `transcription` Voice input, `speech` Reading aloud, `image` Images out,
 * `translation` Translation) to a primary model and an optional fallback model.
 *
 * - Configuring a connection or a role turns NOTHING on (decision 0054, point 1).
 * - Turning an AI feature on proposes "follows <role>" (`followsRole: true`), referencing the role dynamically
 *   instead of copying the model id (decision 0078, superseding decision 0054 point 2).
 * - Changing a role updates every following use in one act, emitting ONE audit record (from the capability
 *   pipeline) and ONE `models.use.changed` event, while explicit overrides keep their own models untouched.
 * - `resolveBindingForCall` accepts registered release resolver hooks (`MODEL_ROLES_PORT.registerReleaseResolver`)
 *   so department rollouts, sandbox replays, and A/B arms (Wave 3 Part M / BP59) resolve role models and
 *   narrow use overrides per caller cleanly.
 */

const USAGE_DAYS = 30;
const UPGRADE = "upgrade";

const same = (left: ModelRef | undefined, right: ModelRef | undefined): boolean =>
  Boolean(left && right && left.connection === right.connection && left.model === right.model);

function dedupeRefs(refs: readonly (ModelRef | undefined)[], exclude?: ModelRef): ModelRef[] {
  const out: ModelRef[] = [];
  for (const ref of refs) {
    if (!ref) continue;
    if (exclude && same(ref, exclude)) continue;
    if (!out.some((existing) => same(existing, ref))) out.push(ref);
  }
  return out;
}

const base = {
  version: 1,
  module: "models",
  execution: "inline",
  channels: ["http", "cli"],
  leftOut: administrationLeftOut,
  openWorld: false,
  administrative: true,
} as const;
const look = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const change = { ...base, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] } } as const;

const refSchema: JsonSchema = {
  type: "object",
  required: ["connection", "model"],
  additionalProperties: false,
  properties: { connection: { type: "string" }, model: { type: "string" } },
};

const roleFeatureSchema: JsonSchema = {
  type: "object",
  required: ["feature", "name", "uses"],
  properties: {
    feature: { type: "string" },
    name: { type: "string" },
    uses: { type: "array", items: { type: "string" } },
  },
};

const roleOverrideSchema: JsonSchema = {
  type: "object",
  required: ["use", "label", "featureEnabled", "model"],
  properties: {
    use: { type: "string" },
    label: { type: "string" },
    feature: { type: "string" },
    featureName: { type: "string" },
    featureEnabled: { type: "boolean" },
    model: refSchema,
    overrideBy: { type: "string" },
    overrideReason: { type: "string" },
    overrideAt: { type: "number" },
  },
};

const roleViewSchema: JsonSchema = {
  type: "object",
  required: [
    "role", "name", "description", "hidden", "source", "version",
    "followingFeatureCount", "followingUseCount", "followingFeatures", "overrides",
    "spend30dMicros", "calls30d",
  ],
  properties: {
    role: { enum: [...modelKinds] },
    name: { type: "string" },
    description: { type: "string" },
    hidden: { type: "boolean", description: "True for vision (Images in) when the Main model already supports images-in and no separate vision model is configured." },
    hiddenReason: { type: "string" },
    mainSupportsVision: { type: "boolean", description: "Present on the chat role when the configured Main model also supports reading images." },
    model: refSchema,
    fallback: refSchema,
    reasoningEffort: { enum: [...reasoningEfforts], description: "Optional reasoning effort level applied to reasoning-capable models following this role." },
    source: { enum: ["organization", "deployment_default", "main_model", "unset"] },
    version: { type: "integer" },
    updatedBy: { type: "string" },
    updatedAt: { type: "number" },
    followingFeatureCount: { type: "integer" },
    followingUseCount: { type: "integer" },
    followingFeatures: { type: "array", items: roleFeatureSchema },
    overrides: { type: "array", items: roleOverrideSchema },
    spend30dMicros: { type: "integer", description: "Estimated spend across uses of this role over the last 30 days, in millionths of a US dollar." },
    calls30d: { type: "integer", description: "Total model calls across uses of this role over the last 30 days." },
    affectedUses: { type: "array", items: { type: "string" }, description: "Present on models.role.update: enabled following uses immediately updated by this change." },
  },
};

const previewSchema: JsonSchema = {
  type: "object",
  required: [
    "role", "name", "affectedFeatureCount", "affectedUseCount", "affectedFeatures",
    "affectedUses", "unaffectedOverrideCount", "unaffectedOverrides",
    "currentCost30dMicros", "priceAvailable",
  ],
  properties: {
    role: { enum: [...modelKinds] },
    name: { type: "string" },
    currentModel: refSchema,
    currentFallback: refSchema,
    proposedModel: refSchema,
    proposedFallback: refSchema,
    affectedFeatureCount: { type: "integer" },
    affectedUseCount: { type: "integer" },
    affectedFeatures: { type: "array", items: roleFeatureSchema },
    affectedUses: {
      type: "array",
      items: {
        type: "object",
        required: ["use", "label", "calls30d", "currentCost30dMicros"],
        properties: {
          use: { type: "string" },
          label: { type: "string" },
          feature: { type: "string" },
          calls30d: { type: "integer" },
          currentCost30dMicros: { type: "integer" },
          projectedCost30dMicros: { type: "integer" },
        },
      },
    },
    unaffectedOverrideCount: { type: "integer" },
    unaffectedOverrides: {
      type: "array",
      items: {
        type: "object",
        required: ["use", "label", "model"],
        properties: {
          use: { type: "string" },
          label: { type: "string" },
          model: refSchema,
          overrideReason: { type: "string" },
        },
      },
    },
    currentCost30dMicros: { type: "integer" },
    projectedCost30dMicros: { type: "integer" },
    estimatedDeltaMicros: { type: "integer" },
    priceAvailable: { type: "boolean" },
  },
};

export interface EffectiveRoleState {
  role: ModelKind;
  model?: ModelRef;
  fallback?: ModelRef;
  reasoningEffort?: ReasoningEffort;
  source: "organization" | "deployment_default" | "main_model" | "unset";
  hidden: boolean;
  hiddenReason?: string;
  mainSupportsVision?: boolean;
  version: number;
  updatedBy?: string;
  updatedAt?: number;
}

export interface RolesService {
  port: ModelRolesPort;
  capabilities: Capability[];
  /** Runs the one-time data-preserving upgrade reconciliation queued by migration 652. */
  introduce(): Promise<void>;
  /** Resolves the effective primary model and fallback for a workspace role. */
  effectiveRole(workspace: string, role: ModelKind, store?: ModelsRepository): Promise<EffectiveRoleState>;
  /** Resolves the effective primary model and fallback for a declared use if it follows its role. */
  roleModelForUse(workspace: string, use: DeclaredUse, store?: ModelsRepository): Promise<{
    model?: ModelRef;
    fallback?: ModelRef;
    reasoningEffort?: ReasoningEffort;
    role: ModelKind;
    source: EffectiveRoleState["source"];
  }>;
  /** Resolves the active primary model and fallback chain for one call, invoking release resolver hooks if registered. */
  resolveBindingForCall(
    workspace: string,
    useId: string,
    callContext?: Pick<ExecutionContext, "workspace"> & Partial<ExecutionContext>,
  ): Promise<ResolvedModelBinding>;
  /** Registers a release-aware model resolver hook (Wave 3 Part M / BP59) and returns an unregister callback. */
  registerReleaseResolver(resolver: ReleaseModelResolver): () => void;
}

export interface RolesOptions {
  repository: ModelsRepository;
  uses: ReadonlyMap<string, DeclaredUse>;
  features: ReadonlyMap<string, DeclaredFeature>;
  configuration?: ConfigurationService;
  events?: Events;
  adminPrivileges?: AdminPrivilegeService;
  now?(): number;
}

interface RoleSnapshot {
  connections: Map<string, ModelConnection>;
  models: Map<string, ModelEntry>;
  defaults: Map<ModelKind, KindDefault>;
  bindings: Map<ModelKind, ModelRoleBinding>;
}

const modelKey = (ref: ModelRef) => `${ref.connection}\u0000${ref.model}`;

export function createRoles(options: RolesOptions): RolesService {
  const { repository, uses, features, configuration, events, adminPrivileges } = options;
  const now = options.now ?? Date.now;
  const releaseResolvers: ReleaseModelResolver[] = [];
  const featureByUse = new Map<string, DeclaredFeature>(
    [...features.values()].flatMap((feature) => feature.declaration.uses.map((useId) => [useId, feature] as const)),
  );

  const requireAdmin = async (context: ExecutionContext) => {
    if (context.delegation && !context.delegation.administer) {
      throw new WorkspaceError("forbidden", "This app grant does not allow administering AI model roles.");
    }
    if (context.actor.kind === "service" && !context.scopes.includes("admin")) {
      throw new WorkspaceError("forbidden", "Service accounts without deployment admin scope cannot administer AI model roles.");
    }
    if (administers(context.role) || context.scopes.includes("admin")) return;
    if (adminPrivileges) {
      if (await adminPrivileges.isUnrestrictedAdmin(context)) return;
      const scope = await adminPrivileges.scopeForPrivileges(context, ["models.budget.manage"]);
      if (scope?.mode === "organization") return;
    }
    throw new WorkspaceError("forbidden", "Only the organization's administrators manage its AI model roles.");
  };

  async function loadSnapshot(workspace: string, store = repository): Promise<RoleSnapshot> {
    const [connections, models, defaults, bindings] = await Promise.all([
      store.connections(),
      store.models(),
      store.defaults(),
      store.roles(workspace),
    ]);
    return {
      connections: new Map(connections.map((entry) => [entry.id, entry])),
      models: new Map(models.map((entry) => [modelKey(entry), entry])),
      defaults: new Map(defaults.map((entry) => [entry.kind, entry])),
      bindings: new Map(bindings.map((entry) => [entry.role, entry])),
    };
  }

  function usableEntry(ref: ModelRef | undefined, snap: RoleSnapshot): ModelEntry | undefined {
    if (!ref) return undefined;
    const conn = snap.connections.get(ref.connection);
    const entry = snap.models.get(modelKey(ref));
    return conn?.enabled && entry?.enabled ? entry : undefined;
  }

  function computeEffectiveRole(role: ModelKind, snap: RoleSnapshot): EffectiveRoleState {
    const own = snap.bindings.get(role);
    const def = snap.defaults.get(role)?.model;

    // Resolve Main model (chat) first to determine whether Images in (vision) is already handled by Main model.
    const chatOwn = snap.bindings.get("chat");
    const chatModel = chatOwn ? chatOwn.model : snap.defaults.get("chat")?.model;
    const chatFallback = chatOwn?.fallback;
    const chatEntry = usableEntry(chatModel, snap);
    const mainSupportsVision = Boolean(chatEntry && serves(chatEntry, "vision"));

    if (role === "vision") {
      // Hide Images in when Main model already reads images and no distinct vision binding/fallback is configured.
      const folded = mainSupportsVision && (!own?.model || same(own.model, chatModel)) && !own?.fallback;
      if (folded && chatModel) {
        const chatFbEntry = usableEntry(chatFallback, snap);
        const visionFallback = chatFbEntry && serves(chatFbEntry, "vision") ? chatFallback : undefined;
        return {
          role,
          model: chatModel,
          ...(visionFallback ? { fallback: visionFallback } : {}),
          ...(own?.reasoningEffort ? { reasoningEffort: own.reasoningEffort } : {}),
          source: own?.model ? "organization" : "main_model",
          hidden: true,
          hiddenReason: "Main model already supports images-in.",
          version: own?.version ?? 0,
          ...(own ? { updatedBy: own.updatedBy, updatedAt: own.updatedAt } : {}),
        };
      }
    }

    if (own) {
      return {
        role,
        ...(own.model ? { model: own.model } : {}),
        ...(own.fallback ? { fallback: own.fallback } : {}),
        ...(own.reasoningEffort ? { reasoningEffort: own.reasoningEffort } : {}),
        source: own.model || own.fallback ? "organization" : "unset",
        hidden: false,
        ...(role === "chat" ? { mainSupportsVision } : {}),
        version: own.version,
        updatedBy: own.updatedBy,
        updatedAt: own.updatedAt,
      };
    }

    if (def) {
      return {
        role,
        model: def,
        source: "deployment_default",
        hidden: false,
        ...(role === "chat" ? { mainSupportsVision } : {}),
        version: 0,
      };
    }

    return {
      role,
      source: "unset",
      hidden: false,
      ...(role === "chat" ? { mainSupportsVision } : {}),
      version: 0,
    };
  }

  function resolveRoleForUseFromSnapshot(use: DeclaredUse, snap: RoleSnapshot) {
    const kind = use.declaration.kind;
    const direct = computeEffectiveRole(kind, snap);
    if (direct.model) {
      return {
        model: direct.model,
        fallback: direct.fallback,
        ...(direct.reasoningEffort ? { reasoningEffort: direct.reasoningEffort } : {}),
        role: kind,
        source: direct.source,
      };
    }
    if (kind === "translation") {
      const secondaryKind: ModelKind = use.declaration.priority === "batch" ? "chat" : "fast";
      const secondary = computeEffectiveRole(secondaryKind, snap);
      const entry = usableEntry(secondary.model, snap);
      if (secondary.model && entry && serves(entry, "translation", use.declaration.needs ?? [])) {
        return {
          model: secondary.model,
          fallback: secondary.fallback,
          ...(secondary.reasoningEffort ? { reasoningEffort: secondary.reasoningEffort } : {}),
          role: kind,
          source: secondary.source,
        };
      }
    }
    return {
      model: undefined,
      fallback: direct.fallback,
      ...(direct.reasoningEffort ? { reasoningEffort: direct.reasoningEffort } : {}),
      role: kind,
      source: direct.source,
    };
  }

  /** Whether a declared use belongs to `role` for reporting, preview, and change-impact calculation. */
  function useMappedToRole(use: DeclaredUse, targetRole: ModelKind, snap: RoleSnapshot): boolean {
    if (use.declaration.kind === targetRole) return true;
    if (targetRole === "chat" && use.declaration.kind === "vision") {
      const visionState = computeEffectiveRole("vision", snap);
      if (visionState.hidden) return true;
    }
    return false;
  }

  async function buildRoleView(
    workspace: string,
    role: ModelKind,
    snap: RoleSnapshot,
    useSettings: Map<string, UseSetting>,
    featureSettings: Map<string, FeatureSetting>,
    usageSummary: Record<string, UseUsageSummary>,
  ) {
    const meta = MODEL_ROLE_META[role];
    const effective = computeEffectiveRole(role, snap);
    const followingByFeature = new Map<string, { feature: string; name: string; uses: string[] }>();
    let followingUseCount = 0;
    const overrides: Array<{
      use: string;
      label: string;
      feature?: string;
      featureName?: string;
      featureEnabled: boolean;
      model: ModelRef;
      overrideBy?: string;
      overrideReason?: string;
      overrideAt?: number;
    }> = [];
    let spend30dMicros = 0;
    let calls30d = 0;

    const sortedUses = [...uses.values()].sort((a, b) => a.declaration.id.localeCompare(b.declaration.id));
    for (const declared of sortedUses) {
      const id = declared.declaration.id;
      const inRole = useMappedToRole(declared, role, snap);
      if (!inRole) continue;

      const summary = usageSummary[id];
      if (summary) {
        spend30dMicros += summary.costMicros;
        calls30d += summary.calls;
      }

      const setting = useSettings.get(id);
      const feat = featureByUse.get(id);
      const featEnabled = feat ? Boolean(featureSettings.get(feat.declaration.id)?.enabled) : true;

      if (setting && !setting.followsRole && setting.model) {
        if (declared.declaration.kind === role) {
          overrides.push({
            use: id,
            label: declared.declaration.label,
            ...(feat ? { feature: feat.declaration.id, featureName: feat.declaration.name } : {}),
            featureEnabled: featEnabled,
            model: setting.model,
            ...(setting.overrideBy ? { overrideBy: setting.overrideBy } : {}),
            ...(setting.overrideReason ? { overrideReason: setting.overrideReason } : {}),
            ...(setting.overrideAt !== undefined ? { overrideAt: setting.overrideAt } : {}),
          });
        }
        continue;
      }

      if (featEnabled && setting?.enabled !== false && setting?.followsRole) {
        followingUseCount += 1;
        if (feat) {
          const entry = followingByFeature.get(feat.declaration.id) ?? {
            feature: feat.declaration.id,
            name: feat.declaration.name,
            uses: [],
          };
          entry.uses.push(id);
          followingByFeature.set(feat.declaration.id, entry);
        }
      }
    }

    const followingFeatures = [...followingByFeature.values()].sort((a, b) => a.feature.localeCompare(b.feature));
    return {
      role,
      name: meta.name,
      description: meta.description,
      hidden: effective.hidden,
      ...(effective.hiddenReason ? { hiddenReason: effective.hiddenReason } : {}),
      ...(effective.mainSupportsVision !== undefined ? { mainSupportsVision: effective.mainSupportsVision } : {}),
      ...(effective.model ? { model: effective.model } : {}),
      ...(effective.fallback ? { fallback: effective.fallback } : {}),
      ...(effective.reasoningEffort ? { reasoningEffort: effective.reasoningEffort } : {}),
      source: effective.source,
      version: effective.version,
      ...(effective.updatedBy ? { updatedBy: effective.updatedBy } : {}),
      ...(effective.updatedAt !== undefined ? { updatedAt: effective.updatedAt } : {}),
      followingFeatureCount: followingFeatures.length,
      followingUseCount,
      followingFeatures,
      overrides,
      spend30dMicros,
      calls30d,
    };
  }

  async function allowedModelsFor(workspace: string): Promise<string[] | undefined> {
    if (!configuration) return undefined;
    return configuration.value<string[]>(policyKeys.allowedModels, placesOf(workspace));
  }

  async function requireValidModelForRole(
    ref: ModelRef,
    role: ModelKind,
    allowedModels: string[] | undefined,
    store = repository,
  ): Promise<ModelEntry> {
    const connection = await store.connection(ref.connection);
    if (!connection) throw new WorkspaceError("not_found", `There is no connection ${ref.connection}.`);
    if (!connection.enabled) {
      throw new WorkspaceError("invalid_input", `The connection ${connection.name} is turned off. Turn it on in Connections first.`);
    }
    const entry = (await store.models(ref.connection)).find((m) => m.model === ref.model);
    if (!entry) throw new WorkspaceError("not_found", `The connection ${ref.connection} offers no model ${ref.model}.`);
    if (!entry.enabled) {
      throw new WorkspaceError("invalid_input", `${entry.name} is turned off. Turn it on in Models first.`);
    }
    if (!serves(entry, role)) {
      throw new WorkspaceError("invalid_input", `${ref.model} cannot serve the ${MODEL_ROLE_META[role].name} (${role}) role. Correct what it can do in Models first, if it can.`);
    }
    if (allowedModels && !allowedModels.includes(refKey(ref))) {
      throw new WorkspaceError("forbidden", `${entry.name} is not among the models your organization allows. An administrator allows it in Admin › Apps › AI models › Policies.`);
    }
    return entry;
  }

  async function resolveReleaseOverride(
    workspace: string,
    useId: string,
    roleKind: ModelKind,
    declared: DeclaredUse,
    snap: RoleSnapshot,
    callContext?: Pick<ExecutionContext, "workspace"> & Partial<ExecutionContext>,
  ): Promise<ReleaseModelOverride | undefined> {
    if (!callContext || releaseResolvers.length === 0) return undefined;
    const visionFolded = roleKind === "vision" && computeEffectiveRole("vision", snap).hidden;
    const translationSecondaryKind: ModelKind | undefined =
      roleKind === "translation" && !computeEffectiveRole("translation", snap).model
        ? (declared.declaration.priority === "batch" ? "chat" : "fast")
        : undefined;
    for (let i = releaseResolvers.length - 1; i >= 0; i -= 1) {
      const result = await releaseResolvers[i]({
        workspace,
        useId,
        roleKind,
        context: callContext as ExecutionContext,
      });
      if (
        result && (
          result.uses?.[useId]
          || result.roles?.[roleKind]
          || (visionFolded && result.roles?.chat)
          || (translationSecondaryKind && result.roles?.[translationSecondaryKind])
        )
      ) {
        return result;
      }
    }
    return undefined;
  }

  async function resolveBindingForCall(
    workspace: string,
    useId: string,
    callContext?: Pick<ExecutionContext, "workspace"> & Partial<ExecutionContext>,
  ): Promise<ResolvedModelBinding> {
    const declared = uses.get(useId);
    if (!declared) throw new WorkspaceError("not_found", `No module declares the use ${useId}.`);
    const roleKind = declared.declaration.kind;
    const [setting, snap] = await Promise.all([
      repository.use(workspace, useId),
      loadSnapshot(workspace),
    ]);
    const followsRole = Boolean(setting?.followsRole);
    const baseRole = resolveRoleForUseFromSnapshot(declared, snap);
    const release = await resolveReleaseOverride(workspace, useId, roleKind, declared, snap, callContext);

    // 1. Narrow release use override (single-use experiment or specialist override, Part R.2 & M.7).
    const releaseUse = release?.uses?.[useId];
    if (releaseUse) {
      const releaseRoleFallback = release?.roles?.[roleKind]?.fallback;
      const effort = releaseUse.reasoningEffort ?? setting?.reasoningEffort ?? baseRole.reasoningEffort;
      return {
        source: "release_use",
        roleKind,
        followsRole,
        primary: releaseUse.model,
        fallbacks: dedupeRefs(
          [...(releaseUse.fallbacks ?? []), releaseRoleFallback, baseRole.fallback, ...(setting?.fallbacks ?? [])],
          releaseUse.model,
        ),
        ...(effort ? { reasoningEffort: effort } : {}),
        ...(release?.releaseId ? { releaseId: release.releaseId } : {}),
        ...(release?.arm ? { arm: release.arm } : {}),
      };
    }

    // 2. Role-following use: check release role override first (department rollout / A/B arm / replay), then org role binding.
    if (followsRole) {
      let releaseRole = release?.roles?.[roleKind];
      if (!releaseRole && roleKind === "vision") {
        const visionState = computeEffectiveRole("vision", snap);
        const releaseChat = release?.roles?.chat;
        if (visionState.hidden && releaseChat) {
          const entry = usableEntry(releaseChat.model, snap);
          if (entry && serves(entry, "vision")) releaseRole = releaseChat;
        }
      }
      if (!releaseRole && roleKind === "translation" && !computeEffectiveRole("translation", snap).model) {
        const secondaryKind: ModelKind = declared.declaration.priority === "batch" ? "chat" : "fast";
        const releaseSecondary = release?.roles?.[secondaryKind];
        if (releaseSecondary) {
          const entry = usableEntry(releaseSecondary.model, snap);
          if (entry && serves(entry, "translation", declared.declaration.needs ?? [])) releaseRole = releaseSecondary;
        }
      }
      if (releaseRole) {
        const effort = setting?.reasoningEffort ?? releaseRole.reasoningEffort ?? baseRole.reasoningEffort;
        return {
          source: "release_role",
          roleKind,
          followsRole: true,
          primary: releaseRole.model,
          fallbacks: dedupeRefs(
            [releaseRole.fallback, !releaseRole.fallback ? baseRole.fallback : undefined, ...(setting?.fallbacks ?? [])],
            releaseRole.model,
          ),
          ...(effort ? { reasoningEffort: effort } : {}),
          ...(release?.releaseId ? { releaseId: release.releaseId } : {}),
          ...(release?.arm ? { arm: release.arm } : {}),
        };
      }
      const effort = setting?.reasoningEffort ?? baseRole.reasoningEffort;
      return {
        source: baseRole.model ? "role" : "none",
        roleKind,
        followsRole: true,
        ...(baseRole.model ? { primary: baseRole.model } : {}),
        fallbacks: dedupeRefs([baseRole.fallback, ...(setting?.fallbacks ?? [])], baseRole.model),
        ...(effort ? { reasoningEffort: effort } : {}),
      };
    }

    // 3. Explicit per-use override (untouched by role changes or role-only releases).
    if (setting?.model) {
      const effort = setting.reasoningEffort ?? baseRole.reasoningEffort;
      return {
        source: "use_override",
        roleKind,
        followsRole: false,
        primary: setting.model,
        fallbacks: dedupeRefs(declared.declaration.roleFallback ? [...setting.fallbacks, baseRole.model, baseRole.fallback] : setting.fallbacks, setting.model),
        ...(effort ? { reasoningEffort: effort } : {}),
      };
    }

    // 4. Unconfigured / not yet enabled use (decision 0054 point 1: configuring a role turns nothing on).
    return {
      source: "none",
      roleKind,
      followsRole: false,
      fallbacks: dedupeRefs(setting?.fallbacks ?? []),
      ...(setting?.reasoningEffort ? { reasoningEffort: setting.reasoningEffort } : {}),
    };
  }

  function registerReleaseResolver(resolver: ReleaseModelResolver): () => void {
    releaseResolvers.push(resolver);
    return () => {
      const idx = releaseResolvers.lastIndexOf(resolver);
      if (idx >= 0) releaseResolvers.splice(idx, 1);
    };
  }

  /**
   * Data-preserving upgrade reconciliation queued by migration 652 (Part R, R.2):
   * - Seeds `models_role_bindings` for the workspace from `models_defaults` where absent.
   * - Marks any existing use whose bound model matches its kind's default as `followsRole: true` (0 overrides).
   * - Leaves any existing use whose bound model differs from its kind's default as `followsRole: false` (explicit override).
   * Zero existing organizations change which model serves any use on upgrade.
   */
  async function introduce(): Promise<void> {
    for (const workspace of await repository.pendingRoleMoves()) {
      await repository.atomically(async (store) => {
        if (!(await store.pendingRoleMoves()).includes(workspace)) return;
        const [snap, useRows] = await Promise.all([
          loadSnapshot(workspace, store),
          store.uses(workspace),
        ]);
        const roleMap = new Map(snap.bindings);
        const defaultMap = new Map(snap.defaults);
        const at = now();
        const chatModel = roleMap.get("chat")?.model ?? defaultMap.get("chat")?.model;
        const chatEntry = usableEntry(chatModel, snap);
        const chatSupportsVision = Boolean(chatEntry && serves(chatEntry, "vision"));

        // Prune a redundant upgrade-seeded vision binding when Main model already handles images-in,
        // so later Main model swaps keep vision folded cleanly.
        const existingVision = roleMap.get("vision");
        if (
          existingVision
          && existingVision.updatedBy === UPGRADE
          && !existingVision.fallback
          && chatSupportsVision
          && chatModel
          && same(existingVision.model, chatModel)
        ) {
          await store.removeRole(workspace, "vision");
          roleMap.delete("vision");
        }

        for (const [kind, def] of defaultMap) {
          if (kind === "vision" && chatSupportsVision && chatModel && same(def.model, chatModel)) continue;
          if (!roleMap.has(kind)) {
            const seeded: ModelRoleBinding = {
              workspace,
              role: kind,
              model: def.model,
              version: 1,
              updatedBy: UPGRADE,
              updatedAt: def.changedAt || at,
            };
            await store.putRole(seeded);
            roleMap.set(kind, seeded);
          }
        }

        for (const row of useRows) {
          if (row.followsRole || !row.model) continue;
          const declared = uses.get(row.use);
          if (!declared) continue;
          const kind = declared.declaration.kind;
          const defaultModel =
            roleMap.get(kind)?.model
            ?? defaultMap.get(kind)?.model
            ?? (kind === "vision" && chatSupportsVision ? chatModel : undefined);
          if (defaultModel && same(row.model, defaultModel)) {
            await store.putUse({
              workspace: row.workspace,
              use: row.use,
              enabled: row.enabled,
              followsRole: true,
              fallbacks: row.fallbacks,
              ...(row.reasoningEffort ? { reasoningEffort: row.reasoningEffort } : {}),
              version: row.version,
              changedAt: row.changedAt,
              changedBy: row.changedBy,
            });
          } else {
            await store.putUse({
              ...row,
              followsRole: false,
              overrideBy: row.overrideBy ?? row.changedBy,
              overrideAt: row.overrideAt ?? row.changedAt,
            });
          }
        }

        await store.roleMoved(workspace);
      });
    }
  }

  const modelConfigured = (workspace: string) => hasConfiguredModel(repository, workspace);

  const capability = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => unknown,
  ): Capability => ({
    definition,
    availability: async (context) => (await modelConfigured(context.workspace))
      ? { state: "ready" }
      : { state: "not_configured", reason: NO_MODEL_CONFIGURED_REASON },
    run: (async (input: Input, context: ExecutionContext) => {
      if (!(await modelConfigured(context.workspace))) {
        throw new WorkspaceError("not_configured", NO_MODEL_CONFIGURED_REASON);
      }
      return run(input, context);
    }) as Capability["run"],
  });

  const capabilities: Capability[] = [
    capability({
      ...look,
      id: "models.role.list",
      acts: [{ act: "read", resource: "models.use" }],
      description: "Lists the eight named AI model roles for the caller's organization (Main model, Fast model, Images in, Embeddings, Voice input, Reading aloud, Images out, Translation), with each role's current model, fallback, count of following features, explicit use overrides, 30-day estimated spend, and whether Images in is hidden because the Main model already supports reading images.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: {
        type: "object",
        required: ["roles"],
        properties: { roles: { type: "array", items: roleViewSchema } },
      },
    }, async (_input, context) => {
      await requireAdmin(context);
      const since = now() - USAGE_DAYS * 86_400_000;
      const [snap, useList, featureList, usageSummary] = await Promise.all([
        loadSnapshot(context.workspace),
        repository.uses(context.workspace),
        repository.features(context.workspace),
        repository.usageSummaryByUse(context.workspace, since),
      ]);
      const useMap = new Map(useList.map((entry) => [entry.use, entry]));
      const featureMap = new Map(featureList.map((entry) => [entry.feature, entry]));
      const roles = await Promise.all(
        modelRoleOrder.map((role) => buildRoleView(context.workspace, role, snap, useMap, featureMap, usageSummary)),
      );
      return { roles };
    }),

    capability<{ role: ModelKind }>({
      ...look,
      id: "models.role.get",
      acts: [{ act: "read", resource: "models.use" }],
      description: "Reads one named AI model role for the caller's organization, including its current primary model, fallback model, following features, explicit overrides with who set them and why, and 30-day estimated spend.",
      input: {
        type: "object",
        required: ["role"],
        additionalProperties: false,
        properties: { role: { enum: [...modelKinds], description: "The model role kind (chat, fast, vision, embedding, transcription, speech, image, translation)." } },
      },
      output: roleViewSchema,
    }, async ({ role }, context) => {
      await requireAdmin(context);
      const since = now() - USAGE_DAYS * 86_400_000;
      const [snap, useList, featureList, usageSummary] = await Promise.all([
        loadSnapshot(context.workspace),
        repository.uses(context.workspace),
        repository.features(context.workspace),
        repository.usageSummaryByUse(context.workspace, since),
      ]);
      const useMap = new Map(useList.map((entry) => [entry.use, entry]));
      const featureMap = new Map(featureList.map((entry) => [entry.feature, entry]));
      return buildRoleView(context.workspace, role, snap, useMap, featureMap, usageSummary);
    }),

    capability<{ role: ModelKind; model?: ModelRef | null; fallback?: ModelRef | null }>({
      ...look,
      id: "models.role.preview",
      acts: [{ act: "read", resource: "models.use" }],
      description: "Previews the impact of changing a model role before saving: lists every enabled feature and use that follows the role, counts explicit overrides that remain unaffected, and estimates the 30-day cost change from the last 30 days of recorded model usage.",
      input: {
        type: "object",
        required: ["role"],
        additionalProperties: false,
        properties: {
          role: { enum: [...modelKinds], description: "The model role kind to preview." },
          model: { oneOf: [refSchema, { type: "null" }], description: "Candidate new primary model for the role, or null to unset." },
          fallback: { oneOf: [refSchema, { type: "null" }], description: "Optional candidate fallback model for the role, or null to clear." },
        },
      },
      output: previewSchema,
    }, async (input, context) => {
      await requireAdmin(context);
      const { role } = input;
      const allowedModels = await allowedModelsFor(context.workspace);
      const candidateModelEntry = input.model ? await requireValidModelForRole(input.model, role, allowedModels) : undefined;
      if (input.fallback) await requireValidModelForRole(input.fallback, role, allowedModels);

      const since = now() - USAGE_DAYS * 86_400_000;
      const [snap, useList, featureList, usageSummary] = await Promise.all([
        loadSnapshot(context.workspace),
        repository.uses(context.workspace),
        repository.features(context.workspace),
        repository.usageSummaryByUse(context.workspace, since),
      ]);
      const effective = computeEffectiveRole(role, snap);
      const proposedModel = input.model !== undefined ? (input.model ?? undefined) : effective.model;
      const proposedFallback = input.fallback !== undefined ? (input.fallback ?? undefined) : effective.fallback;
      const proposedEntry = candidateModelEntry ?? (proposedModel ? snap.models.get(modelKey(proposedModel)) : undefined);

      const useMap = new Map(useList.map((entry) => [entry.use, entry]));
      const featureMap = new Map(featureList.map((entry) => [entry.feature, entry]));
      const affectedByFeature = new Map<string, { feature: string; name: string; uses: string[] }>();
      const affectedUses: Array<{
        use: string;
        label: string;
        feature?: string;
        calls30d: number;
        currentCost30dMicros: number;
        projectedCost30dMicros?: number;
      }> = [];
      const unaffectedOverrides: Array<{ use: string; label: string; model: ModelRef; overrideReason?: string }> = [];

      let currentCost30dMicros = 0;
      let projectedCost30dMicros = 0;
      const priceAvailable = proposedModel === undefined || Boolean(proposedEntry?.price);

      const sortedUses = [...uses.values()].sort((a, b) => a.declaration.id.localeCompare(b.declaration.id));
      for (const declared of sortedUses) {
        if (!useMappedToRole(declared, role, snap)) continue;
        const id = declared.declaration.id;
        const setting = useMap.get(id);
        const feat = featureByUse.get(id);
        const featEnabled = feat ? Boolean(featureMap.get(feat.declaration.id)?.enabled) : true;
        if (!featEnabled || setting?.enabled === false) continue;

        if (setting && !setting.followsRole && setting.model) {
          if (declared.declaration.kind === role) {
            unaffectedOverrides.push({
              use: id,
              label: declared.declaration.label,
              model: setting.model,
              ...(setting.overrideReason ? { overrideReason: setting.overrideReason } : {}),
            });
          }
          continue;
        }

        if (!setting?.followsRole) continue;

        const summary = usageSummary[id] ?? { calls: 0, costMicros: 0, inputTokens: 0, outputTokens: 0 };
        const useCurrent = summary.costMicros;
        currentCost30dMicros += useCurrent;
        let useProjected: number | undefined;
        if (proposedModel === undefined) {
          useProjected = 0;
          projectedCost30dMicros += 0;
        } else if (proposedEntry?.price) {
          useProjected = Math.round(summary.inputTokens * proposedEntry.price.input + summary.outputTokens * proposedEntry.price.output);
          projectedCost30dMicros += useProjected;
        }

        affectedUses.push({
          use: id,
          label: declared.declaration.label,
          ...(feat ? { feature: feat.declaration.id } : {}),
          calls30d: summary.calls,
          currentCost30dMicros: useCurrent,
          ...(useProjected !== undefined ? { projectedCost30dMicros: useProjected } : {}),
        });
        if (feat) {
          const entry = affectedByFeature.get(feat.declaration.id) ?? {
            feature: feat.declaration.id,
            name: feat.declaration.name,
            uses: [],
          };
          entry.uses.push(id);
          affectedByFeature.set(feat.declaration.id, entry);
        }
      }

      const affectedFeatures = [...affectedByFeature.values()].sort((a, b) => a.feature.localeCompare(b.feature));
      return {
        role,
        name: MODEL_ROLE_META[role].name,
        ...(effective.model ? { currentModel: effective.model } : {}),
        ...(effective.fallback ? { currentFallback: effective.fallback } : {}),
        ...(proposedModel ? { proposedModel } : {}),
        ...(proposedFallback ? { proposedFallback } : {}),
        affectedFeatureCount: affectedFeatures.length,
        affectedUseCount: affectedUses.length,
        affectedFeatures,
        affectedUses,
        unaffectedOverrideCount: unaffectedOverrides.length,
        unaffectedOverrides,
        currentCost30dMicros,
        ...(priceAvailable ? { projectedCost30dMicros, estimatedDeltaMicros: projectedCost30dMicros - currentCost30dMicros } : {}),
        priceAvailable,
      };
    }),

    capability<{ role: ModelKind; expectedVersion?: number; model?: ModelRef | null; fallback?: ModelRef | null; reasoningEffort?: ReasoningEffort | null }>({
      ...change,
      id: "models.role.update",
      acts: [{ act: "edit", resource: "models.use" }],
      description: "Updates an organization's primary model, optional fallback model, and optional reasoning effort for one of the eight named model roles in a single act. Every enabled AI feature use following that role immediately resolves to the new model, explicit overrides stay untouched, no off feature is turned on, and one audit record and one models.use.changed event are emitted.",
      input: {
        type: "object",
        required: ["role"],
        additionalProperties: false,
        properties: {
          role: { enum: [...modelKinds], description: "The model role kind to update." },
          expectedVersion: { type: "integer", minimum: 0, description: "Optional version read from models.role.list or models.role.get (0 before first org save)." },
          model: { oneOf: [refSchema, { type: "null" }], description: "New primary model for this role, or null to unset." },
          fallback: { oneOf: [refSchema, { type: "null" }], description: "New fallback model inherited by following uses, or null to clear." },
          reasoningEffort: { oneOf: [{ enum: [...reasoningEfforts] }, { type: "null" }], description: "Optional reasoning effort level for reasoning-capable models (off, low, medium, high), or null to clear." },
        },
      },
      output: roleViewSchema,
    }, async (input, context) => {
      await requireAdmin(context);
      const { role } = input;
      if (input.reasoningEffort !== undefined && input.reasoningEffort !== null && !isReasoningEffort(input.reasoningEffort)) {
        throw new WorkspaceError("invalid_input", `Unsupported reasoning effort: ${String(input.reasoningEffort)}.`);
      }
      const allowedModels = await allowedModelsFor(context.workspace);

      const affectedUses = await repository.atomically(async (store) => {
        const validatedPrimary = input.model ? await requireValidModelForRole(input.model, role, allowedModels, store) : undefined;
        if (input.fallback) await requireValidModelForRole(input.fallback, role, allowedModels, store);

        const snapBefore = await loadSnapshot(context.workspace, store);
        const visionBefore = computeEffectiveRole("vision", snapBefore);
        const chatBefore = computeEffectiveRole("chat", snapBefore);
        const ownVisionBefore = snapBefore.bindings.get("vision");

        const current = snapBefore.bindings.get(role);
        const currentVersion = current?.version ?? 0;
        if (input.expectedVersion !== undefined && currentVersion !== input.expectedVersion) {
          throw new WorkspaceError(
            "conflict",
            `${MODEL_ROLE_META[role].name} was changed by someone else since it was read (version ${currentVersion}, read at ${input.expectedVersion}). Read it again before saving.`,
          );
        }
        const defaultModel = snapBefore.defaults.get(role)?.model;
        const nextModel = input.model !== undefined ? (input.model ?? undefined) : (current ? current.model : defaultModel);
        const nextFallback = input.fallback !== undefined ? (input.fallback ?? undefined) : current?.fallback;
        const nextReasoningEffort = input.reasoningEffort !== undefined ? (input.reasoningEffort ?? undefined) : current?.reasoningEffort;

        if (nextModel && nextFallback && same(nextModel, nextFallback)) {
          throw new WorkspaceError("invalid_input", "The fallback model for a role must be different from its primary model.");
        }

        const next: ModelRoleBinding = {
          workspace: context.workspace,
          role,
          ...(nextModel ? { model: nextModel } : {}),
          ...(nextFallback ? { fallback: nextFallback } : {}),
          ...(nextReasoningEffort ? { reasoningEffort: nextReasoningEffort } : {}),
          version: currentVersion + 1,
          updatedBy: context.actor.id,
          updatedAt: now(),
        };
        await store.putRole(next);

        // When Main model (chat) switches while Images in (vision) was folded into it with a redundant binding,
        // clear the redundant vision binding if the new Main model also supports images-in so vision switches cleanly.
        if (
          role === "chat"
          && visionBefore.hidden
          && ownVisionBefore?.model
          && same(ownVisionBefore.model, chatBefore.model)
          && !ownVisionBefore.fallback
        ) {
          const nextEntry = validatedPrimary ?? (nextModel ? usableEntry(nextModel, snapBefore) : undefined);
          if (nextEntry && serves(nextEntry, "vision")) {
            await store.removeRole(context.workspace, "vision");
          }
        }

        // Compute enabled uses following this role across pre- and post-update mappings so newly-broken folded
        // vision uses are also included when Main model changes from vision-capable to text-only.
        const [snapAfter, useList, featureList] = await Promise.all([
          loadSnapshot(context.workspace, store),
          store.uses(context.workspace),
          store.features(context.workspace),
        ]);
        const useMap = new Map(useList.map((entry) => [entry.use, entry]));
        const featureMap = new Map(featureList.map((entry) => [entry.feature, entry]));
        const affected: string[] = [];
        for (const declared of [...uses.values()].sort((a, b) => a.declaration.id.localeCompare(b.declaration.id))) {
          if (!useMappedToRole(declared, role, snapBefore) && !useMappedToRole(declared, role, snapAfter)) continue;
          const id = declared.declaration.id;
          const setting = useMap.get(id);
          const feat = featureByUse.get(id);
          const featEnabled = feat ? Boolean(featureMap.get(feat.declaration.id)?.enabled) : true;
          if (featEnabled && setting?.enabled !== false && setting?.followsRole) affected.push(id);
        }

        const fields = [
          ...(input.model !== undefined ? ["model"] : []),
          ...(input.fallback !== undefined ? ["fallback"] : []),
          ...(input.reasoningEffort !== undefined ? ["reasoningEffort"] : []),
        ];
        if (!fields.length) fields.push("role");
        await events?.publish(
          context,
          "models.use.changed",
          { role, kind: role, affectedUses: affected, fields },
          { subject: `role:${role}` },
        );
        return affected;
      });

      const since = now() - USAGE_DAYS * 86_400_000;
      const [snap, useList, featureList, usageSummary] = await Promise.all([
        loadSnapshot(context.workspace),
        repository.uses(context.workspace),
        repository.features(context.workspace),
        repository.usageSummaryByUse(context.workspace, since),
      ]);
      const useMap = new Map(useList.map((entry) => [entry.use, entry]));
      const featureMap = new Map(featureList.map((entry) => [entry.feature, entry]));
      const view = await buildRoleView(context.workspace, role, snap, useMap, featureMap, usageSummary);
      return { ...view, affectedUses };
    }),
  ];

  const port: ModelRolesPort = {
    registerReleaseResolver,
    resolveBindingForCall,
    async listRoles(workspace) {
      const snap = await loadSnapshot(workspace);
      return modelRoleOrder.map((role) => {
        const eff = computeEffectiveRole(role, snap);
        return {
          role,
          ...(eff.model ? { model: eff.model } : {}),
          ...(eff.fallback ? { fallback: eff.fallback } : {}),
          ...(eff.reasoningEffort ? { reasoningEffort: eff.reasoningEffort } : {}),
          source: eff.source,
        };
      });
    },
  };

  return {
    port,
    capabilities,
    introduce,
    async effectiveRole(workspace, role, store = repository) {
      return computeEffectiveRole(role, await loadSnapshot(workspace, store));
    },
    async roleModelForUse(workspace, use, store = repository) {
      return resolveRoleForUseFromSnapshot(use, await loadSnapshot(workspace, store));
    },
    resolveBindingForCall,
    registerReleaseResolver,
  };
}
