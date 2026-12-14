import { featureTranslation, refusalMessages } from "./refusals.ts";
import { administrationLeftOut, type Availability, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { Setup } from "@open-workspace/server-core/setup";
import { platformSteps } from "@open-workspace/core/setup";
import { dataKinds } from "@open-workspace/server-core/data-policy";
import { modelKinds, modelRuns, type ModelFeatureDeclaration, type ModelKind } from "@open-workspace/server-core/models";
import type { ModuleManifest } from "@open-workspace/server-core/module";
import type { Calls, DeclaredUse } from "./calls.ts";
import { kindNeeds, liveBindingProblem, serves } from "./catalog.ts";
import type { FeatureSetting, KindDefault, ModelCapability, ModelRef, ModelsRepository, UseSetting } from "./repository.ts";

/*
 * AI features an administrator turns on (A6; decision 0054; docs/design/models.md, sections 2 and 6). A module groups
 * its uses into features in its manifest; a feature is off for an organization until one of its administrators turns
 * it on and confirms the model of each of its uses. A kind's default is what is proposed, by name, and nothing more: a
 * call takes the model confirmed for its use (calls.ts), so changing a default changes no feature that is on.
 *
 * - The quick set-up is a shortcut through the same path: every feature the administrator ticks is turned on with its
 *   proposals, as from the list, with an event and an audit record each.
 * - The deployment says which features an organization may turn on at all (`models.features.withheld`); the
 *   organization turns them on; a person chooses nothing here (CFG-04).
 * - What a feature sends is what its uses send (`sends`, which A2 added for the policy on where data may go): the
 *   administrator decides on the same kinds the policy names.
 * - A feature the deployment did not have when features were introduced arrived later, with a module installed or an
 *   upgrade: it stays off, and each organization's administrators see it marked new until they acknowledge it, turn
 *   it on or turn it off.
 * - The step that introduces features keeps on what was used (point 6): for every organization its migration wrote
 *   down, a feature one of whose uses was on and resolved to a model, by the rules before features, is turned on, and
 *   each such use keeps the model it resolved to, written down. Nothing that did not work starts, and a feature that
 *   runs by itself is kept on only if one of its uses was called: none starts acting on its own with an upgrade.
 *
 * How the switches that were there before map. A feature off is the one reason that turns its uses off for everyone;
 * the settings that narrow a feature keep their meaning inside it:
 * - `models.voice.tidy` (V5) names the voice inputs "Tidying what was said" tidies, once that feature is on.
 * - `automation.researchWeb` (F2) says whether "Research in flows" may read the web, once that feature is on.
 * - `copilot.readAloud` (V5) is a person's choice that each answer is read by itself; "Copilot answers read aloud"
 *   decides whether a speech model may read them. Off, the device's own voice may still read where the organization
 *   allows engines on the device, as before, since no model is called.
 * - A use's own switch (`models.use.update`, `enabled`) stays: it turns one use of a feature that is on off.
 */

/** The organizations' features the deployment does not offer. */
export const FEATURES_WITHHELD = "models.features.withheld";

export const featureSettings: ServerConfigDefinition[] = [{
  key: FEATURES_WITHHELD, version: 1, type: "list", label: "AI features not offered",
  description: "AI features, by id (such as copilot.assistant), that no organization of this deployment may turn on. One that is on stops serving. Every other feature is each organization's to turn on in Admin › Apps › AI models and policies › Features.",
  default: [], scopes: [], effect: "live", minimumItems: 0,
}];

/** A feature as a module declared it, with the module. */
export interface DeclaredFeature { declaration: ModelFeatureDeclaration; module: string }

/** Every feature the loaded modules declare, by id. */
export function declaredFeatures(manifests: readonly Pick<ModuleManifest, "id" | "aiFeatures">[]): Map<string, DeclaredFeature> {
  return new Map(manifests.flatMap((manifest) => (manifest.aiFeatures ?? []).map((declaration) => [declaration.id, { declaration, module: manifest.id }] as const)));
}

/** Who changed a feature in the step that introduced features. */
export const UPGRADE = "upgrade";
/** The usage a feature shows: its calls of the last 30 days, the period Google's Gemini reports count by default. */
const USAGE_DAYS = 30;

export interface FeatureOptions {
  repository: ModelsRepository;
  uses: ReadonlyMap<string, DeclaredUse>;
  features: ReadonlyMap<string, DeclaredFeature>;
  configuration: ConfigurationService;
  calls: Calls;
  runsQueues?: boolean;
  audit: AuditRepository;
  events?: Events;
  /** The set-up's states (FR1): confirming the quick set-up is the features step. Looked up when used. */
  setup?(): Setup | undefined;
  /** Resolves the effective model for a use when it follows its role (Part R, decision 0078). */
  roleModelForUse?(workspace: string, use: DeclaredUse, store?: ModelsRepository): Promise<{ model?: ModelRef; fallback?: ModelRef; role: ModelKind; source: string }>;
  now?(): number;
}

interface UseChoice { use: string; followsRole?: boolean; model?: ModelRef; fallbacks?: ModelRef[]; overrideReason?: string }
const same = (left: ModelRef | undefined, right: ModelRef | undefined) => Boolean(left && right && left.connection === right.connection && left.model === right.model);

const refSchema: JsonSchema = { type: "object", required: ["connection", "model"], additionalProperties: false, properties: { connection: { type: "string" }, model: { type: "string" } } };
const availabilitySchema: JsonSchema = { type: "object", required: ["state"], properties: { state: { type: "string" }, reason: { type: "string" } } };
const featureTranslationSchema: JsonSchema = {
  type: "object",
  properties: { name: { type: "string" }, description: { type: "string" } },
};
const featureSchema: JsonSchema = {
  type: "object", required: ["id", "module", "name", "description", "sends", "runs", "proposed", "enabled", "version", "new", "withheld", "availability", "calls", "uses"],
  properties: {
    id: { type: "string" }, module: { type: "string" }, name: { type: "string" }, description: { type: "string" },
    translations: { type: "object", additionalProperties: featureTranslationSchema },
    sends: { type: "array", items: { enum: [...dataKinds] }, description: "What it sends to its models, as its uses declare it: messages, documents, recordings, what a person typed, file contents read for an index. The kinds an organization's policy may keep on private connections." },
    runs: { enum: [...modelRuns], description: "asked: when a person or a program asks; itself: by itself, on events or a schedule." },
    setupIssue: { type: "string", description: "What prevents this feature from working in quick set-up, even with a proposed model." },
    setupRequires: { type: "array", items: { type: "string" }, description: "Other features that still need to be selected in this set-up." },
    proposed: { type: "boolean", description: "The quick set-up proposes it ticked. Never for a feature that runs by itself." },
    enabled: { type: "boolean" }, version: { type: "integer", description: "The version to name when turning it on or off; 0 before its first change." },
    new: { type: "boolean", description: "It arrived after features were introduced, and the organization's administrators have not acknowledged it yet." },
    withheld: { type: "boolean", description: "The deployment does not offer it (models.features.withheld): it cannot be turned on." },
    changedAt: { type: "number" }, changedBy: { type: "string", description: "Who last turned it on or off; upgrade for the step that kept on what an organization used." },
    availability: availabilitySchema, calls: { type: "integer", description: `Calls of its models in the last ${USAGE_DAYS} days, answered or not.` },
    uses: {
      type: "array", items: {
        type: "object", required: ["id", "label", "description", "kind", "role", "followsRole", "proposalFollowsRole", "needs", "enabled", "fallbacks", "version", "availability"],
        properties: {
          id: { type: "string" }, label: { type: "string" }, description: { type: "string" }, kind: { enum: [...modelKinds] },
          role: { enum: [...modelKinds], description: "The named model role this use follows by default." },
          followsRole: { type: "boolean", description: "True when this use dynamically follows its role's model." },
          proposalFollowsRole: { type: "boolean", description: "True when turning the feature on proposes following the use's role rather than an explicit override." },
          overrideReason: { type: "string", description: "Reason recorded when an administrator explicitly overrode this use's role." },
          overrideBy: { type: "string", description: "Actor id who set the explicit override." },
          overrideAt: { type: "number", description: "Timestamp when the explicit override was set." },
          needs: { type: "array", items: { type: "string" } },
          enabled: { type: "boolean" }, model: refSchema, fallbacks: { type: "array", items: refSchema }, version: { type: "integer" },
          proposal: { ...refSchema, description: "The model proposed when the feature is turned on: its override if kept, else its role's model." }, availability: availabilitySchema,
        },
      },
    },
  },
};
const listSchema: JsonSchema = {
  type: "object", required: ["defaults", "features"],
  properties: {
    defaults: { type: "array", description: "The deployment's default model of each kind: what is proposed, never what a call takes.", items: { type: "object", required: ["kind"], properties: { kind: { enum: [...modelKinds] }, model: refSchema } } },
    features: { type: "array", items: featureSchema },
  },
};
const choicesSchema: JsonSchema = {
  type: "array", maxItems: 20, description: "Per-use binding choices when enabling: set followsRole true to follow the use's role dynamically, or followsRole false with an explicit model and optional overrideReason. A use left out follows its role (or keeps an existing explicit override).",
  items: {
    type: "object", required: ["use"], additionalProperties: false,
    properties: {
      use: { type: "string" },
      followsRole: { type: "boolean" },
      model: refSchema,
      fallbacks: { type: "array", items: refSchema, maxItems: 5 },
      overrideReason: { type: "string", maxLength: 300 },
    },
  },
};

export const featureEvents = [{
  type: "models.feature.changed", version: 1, resource: "models.feature",
  description: "An AI feature was turned on with the models of its uses, or turned off, for an organization; or its administrators acknowledged that it is new. `via` says from where: the list, the quick set-up.",
  data: {
    type: "object" as const, required: ["feature", "change", "via"],
    properties: {
      feature: { type: "string" }, change: { enum: ["enabled", "disabled", "acknowledged"] }, via: { enum: ["list", "setup"] },
      uses: { type: "array", items: { type: "object", required: ["use", "model"], properties: { use: { type: "string" }, model: refSchema } } },
    },
  },
}];

const base = { version: 1, module: "models", execution: "inline", channels: ["http", "cli"], leftOut: administrationLeftOut, openWorld: false, administrative: true } as const;
const administering = (context: ExecutionContext) => {
  if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the organization's administrators turn its AI features on and off.");
};

const MODULE_ORDER = [
  "copilot", "knowledge", "office", "drive", "mail", "calendar",
  "chat", "meet", "minutes", "transcription", "translation",
  "forms", "approvals", "automation",
] as const;
const moduleRank = (module: string) => {
  const index = (MODULE_ORDER as readonly string[]).indexOf(module);
  return index >= 0 ? index : MODULE_ORDER.length;
};
const isProposedFeature = (feature: DeclaredFeature) =>
  Boolean(feature.declaration.proposed) && feature.declaration.runs !== "itself";

export function createFeatures(options: FeatureOptions) {
  const { repository, uses, features, configuration, calls, audit, events } = options;
  const now = options.now ?? Date.now;
  const checks = new Map<string, (context: ExecutionContext) => Promise<Availability>>();
  function registerSetupCheck(feature: string, check: (context: ExecutionContext) => Promise<Availability>) {
    found(feature);
    checks.set(feature, check);
  }

  async function setupIssue(context: ExecutionContext, feature: string) {
    if (options.runsQueues === false) return "Enable the worker on this server to run model requests.";
    const check = checks.get(feature);
    if (!check) return;
    try {
      const result = await check(context);
      if (result.state !== "ready") return result.reason ?? "A required service is unavailable.";
    } catch {
      return "A required service could not be checked.";
    }
  }
  const byUse = new Map<string, DeclaredFeature>([...features.values()].flatMap((feature) => feature.declaration.uses.map((use) => [use, feature] as const)));
  const sorted = [...features.values()].sort((left, right) =>
    (moduleRank(left.module) - moduleRank(right.module))
    || left.module.localeCompare(right.module)
    || (Number(isProposedFeature(right)) - Number(isProposedFeature(left)))
    || ((left.declaration.runs === "asked" ? 0 : 1) - (right.declaration.runs === "asked" ? 0 : 1))
    || left.declaration.id.localeCompare(right.declaration.id),
  );

  /** What a feature sends: what its uses send, in the order of the policy's kinds (A2's `sends`, data-policy.ts). */
  const sendsOf = (declaration: ModelFeatureDeclaration) =>
    dataKinds.filter((kind) => declaration.uses.some((use) => (uses.get(use)?.declaration.sends as readonly string[] | undefined)?.includes(kind)));
  const withheld = async (workspace: string) => new Set(await configuration.value<string[]>(FEATURES_WITHHELD, placesOf(workspace)) ?? []);

  /** Why the use's feature does not serve the organization now, or nothing. What `calls.ts` asks first. */
  async function refusal(use: DeclaredUse, context: ExecutionContext): Promise<string | undefined> {
    const feature = byUse.get(use.declaration.id);
    if (!feature) return undefined;
    const { id } = feature.declaration;
    const hidden = (await withheld(context.workspace)).has(id);
    if (!hidden && (await repository.feature(context.workspace, id))?.enabled) return undefined;
    const t = await refusalMessages(context);
    const translation = featureTranslation(feature.declaration, context);
    const name = translation?.name ?? feature.declaration.name;
    return hidden ? t("models.feature.withheld", { name, id, setting: FEATURES_WITHHELD }) : translation?.off ?? t("models.feature.off", { name });
  }

  /** The model of a kind that can serve the use now, or none. */
  async function usable(ref: ModelRef | undefined, use: DeclaredUse, store = repository) {
    if (!ref) return undefined;
    const connection = await store.connection(ref.connection);
    const model = (await store.models(ref.connection)).find((entry) => entry.model === ref.model);
    return connection?.enabled && model?.enabled && serves(model, use.declaration.kind, use.declaration.needs ?? []) ? ref : undefined;
  }
  /** Resolves the usable role model for a use (honoring explicit org unset without falling back to deployment defaults). */
  async function resolveRoleModel(workspace: string, use: DeclaredUse, defaults: KindDefault[], store = repository): Promise<ModelRef | undefined> {
    if (options.roleModelForUse) {
      const fromRole = await options.roleModelForUse(workspace, use, store);
      return usable(fromRole.model, use, store);
    }
    const of = (kind: ModelKind) => defaults.find((entry) => entry.kind === kind)?.model;
    const kinds: ModelKind[] = use.declaration.kind === "translation" ? ["translation", use.declaration.priority === "batch" ? "chat" : "fast"] : [use.declaration.kind];
    for (const ref of kinds.map(of)) {
      const found = await usable(ref, use, store);
      if (found) return found;
    }
    return undefined;
  }

  /** Explains why a use has no proposal, distinguishing a missing role from a configured model lacking needed capabilities. */
  async function missingProposalMessage(
    workspace: string,
    declaration: ModelFeatureDeclaration,
    use: DeclaredUse,
    defaults: KindDefault[],
    store = repository,
  ): Promise<string> {
    let rawRef: ModelRef | undefined;
    if (options.roleModelForUse) {
      rawRef = (await options.roleModelForUse(workspace, use, store)).model;
    } else {
      const of = (kind: ModelKind) => defaults.find((entry) => entry.kind === kind)?.model;
      const kinds: ModelKind[] = use.declaration.kind === "translation"
        ? ["translation", use.declaration.priority === "batch" ? "chat" : "fast"]
        : [use.declaration.kind];
      rawRef = kinds.map(of).find((ref): ref is ModelRef => ref !== undefined);
    }
    if (rawRef) {
      const connection = await store.connection(rawRef.connection);
      const model = (await store.models(rawRef.connection)).find((entry) => entry.model === rawRef.model);
      if (connection && !connection.enabled) {
        return `${declaration.name} needs a model for ${use.declaration.label}, and the current ${use.declaration.kind} model (${rawRef.model}) belongs to disabled connection ${connection.name}. Enable the connection or choose another model in Admin › Apps › AI models.`;
      }
      if (model && !model.enabled) {
        return `${declaration.name} needs a model for ${use.declaration.label}, and the current ${use.declaration.kind} model (${model.model}) is disabled. Enable it or choose another model in Admin › Apps › AI models.`;
      }
      if (model && !serves(model, use.declaration.kind, use.declaration.needs ?? [])) {
        const required = [
          ...(use.declaration.kind === "translation" && model.capabilities.includes("chat") ? ["chat"] : kindNeeds[use.declaration.kind]),
          ...(use.declaration.needs ?? []),
        ];
        const missing = [...new Set(required)].filter((cap) => !model.capabilities.includes(cap as ModelCapability));
        const missingList = missing.length ? missing.join(", ") : (use.declaration.needs ?? [use.declaration.kind]).join(", ");
        return `${declaration.name} needs ${missingList} for ${use.declaration.label}, which the current ${use.declaration.kind} model (${model.model}) does not declare. Update its capabilities or choose another model in Admin › Apps › AI models.`;
      }
    }
    return `${declaration.name} needs a model for ${use.declaration.label}, and none is proposed: choose one, or configure its ${use.declaration.kind} role first.`;
  }

  /**
   * What is proposed for a use: its explicit override if one was kept, else "follows <role>" with the role's model
   * (decision 0078, Part R).
   */
  async function proposal(workspace: string, use: DeclaredUse, setting: UseSetting | undefined, defaults: KindDefault[], store = repository): Promise<{ model?: ModelRef; followsRole: boolean }> {
    if (setting && !setting.followsRole && setting.model) {
      const kept = await usable(setting.model, use, store);
      if (kept) return { model: kept, followsRole: false };
    }
    const roleModel = await resolveRoleModel(workspace, use, defaults, store);
    if (roleModel) return { model: roleModel, followsRole: true };
    return { followsRole: false };
  }

  async function announce(context: ExecutionContext, data: Record<string, unknown>) {
    if (events) await events.publish(context, "models.feature.changed", data, { subject: data.feature as string });
  }

  async function shown(context: ExecutionContext, declared: DeclaredFeature, setting: FeatureSetting | undefined, extra: {
    defaults: KindDefault[]; arrivals: Map<string, { announced: boolean }>; withheld: Set<string>; calls: Record<string, number>;
  }) {
    const { declaration } = declared;
    const shownUses = await Promise.all(declaration.uses.map(async (id) => {
      const use = uses.get(id)!;
      const own = await repository.use(context.workspace, id);
      const followsRole = Boolean(own?.followsRole);
      const roleResolved = followsRole ? await options.roleModelForUse?.(context.workspace, use) : undefined;
      const effectiveModel = followsRole ? (roleResolved?.model ?? await resolveRoleModel(context.workspace, use, extra.defaults)) : own?.model;
      const proposed = await proposal(context.workspace, use, own, extra.defaults);
      return {
        id, label: use.declaration.label, description: use.declaration.description, kind: use.declaration.kind,
        role: use.declaration.kind, followsRole, proposalFollowsRole: proposed.followsRole,
        ...(!followsRole && own?.overrideReason ? { overrideReason: own.overrideReason } : {}),
        ...(!followsRole && own?.overrideBy ? { overrideBy: own.overrideBy } : {}),
        ...(!followsRole && own?.overrideAt !== undefined ? { overrideAt: own.overrideAt } : {}),
        needs: use.declaration.needs ?? [],
        enabled: own?.enabled ?? true, ...(effectiveModel ? { model: effectiveModel } : {}), fallbacks: own?.fallbacks ?? [], version: own?.version ?? 0,
        ...(proposed.model ? { proposal: proposed.model } : {}), availability: await calls.service.available(id, context),
      };
    }));
    // The feature serves as its first use that is on does; one whose uses are all off is off.
    const live = shownUses.filter((use) => use.enabled);
    const availability: Availability = live.find((use) => use.availability.state !== "ready")?.availability ?? live[0]?.availability
      ?? { state: "not_enabled", reason: (await refusalMessages(context))("models.feature.allOff", { name: featureTranslation(declaration, context)?.name ?? declaration.name }) };
    let issue = await setupIssue(context, declaration.id);
    if (!issue && !setting?.enabled && !extra.withheld.has(declaration.id)) {
      for (const use of live) {
        if (!use.proposal) continue;
        issue = await calls.proposalIssue(uses.get(use.id)!, use.proposal, context);
        if (issue) break;
      }
    }
    return {
      ...(issue ? { setupIssue: issue } : {}),
      id: declaration.id, module: declared.module, name: declaration.name, description: declaration.description,
      ...(declaration.translations ? {
        translations: Object.fromEntries(Object.entries(declaration.translations).map(([tag, { name, description }]) => [tag, { name, description }])),
      } : {}),
      sends: sendsOf(declaration), runs: declaration.runs,
      proposed: Boolean(declaration.proposed) && declaration.runs !== "itself", enabled: setting?.enabled ?? false, version: setting?.version ?? 0,
      new: Boolean(extra.arrivals.get(declaration.id)?.announced) && !setting?.noticed, withheld: extra.withheld.has(declaration.id),
      ...(setting && setting.version > 0 ? { changedAt: setting.changedAt, changedBy: setting.changedBy } : {}),
      availability, calls: declaration.uses.reduce((sum, use) => sum + (extra.calls[use] ?? 0), 0), uses: shownUses,
    };
  }
  async function listed(context: ExecutionContext, only?: string[]) {
    const [defaults, arrivals, settings, held, counts] = await Promise.all([
      repository.defaults(), repository.arrivals(), repository.features(context.workspace), withheld(context.workspace),
      repository.calls(context.workspace, now() - USAGE_DAYS * 86_400_000),
    ]);
    const extra = { defaults, arrivals: new Map(arrivals.map((entry) => [entry.feature, entry])), withheld: held, calls: counts };
    const mine = new Map(settings.map((entry) => [entry.feature, entry]));
    const required = only?.flatMap(id => features.get(id)?.declaration.setupRequires ?? []);
    const rows = await Promise.all(sorted.filter(({ declaration }) => !only || only.includes(declaration.id) || required?.includes(declaration.id))
      .map(feature => shown(context, feature, mine.get(feature.declaration.id), extra)));
    const byId = new Map(rows.map(row => [row.id, row]));
    const items = rows.filter(row => !only || only.includes(row.id)).map(row => {
      const pending: string[] = [];
      let issue = row.setupIssue;
      for (const id of features.get(row.id)?.declaration.setupRequires ?? []) {
        const dependency = byId.get(id);
        const live = dependency?.uses.filter(use => use.enabled);
        if (!dependency || dependency.withheld || !live?.length) {
          issue ??= `Required feature ${id} is unavailable.`;
        } else if (dependency.setupIssue) {
          issue ??= dependency.setupIssue;
        } else if (dependency.enabled) {
          if (dependency.availability.state !== "ready") issue ??= dependency.availability.reason ?? dependency.name;
        } else if (live.every(use => use.proposal)) {
          pending.push(id);
        } else {
          issue ??= `Choose a model for ${dependency.name} first.`;
        }
      }
      // Programs can use the same recommendations as first run without inferring readiness from a saved model.
      const active = row.uses.filter(use => use.enabled);
      const proposed = row.proposed && !row.enabled && !row.withheld && !issue && active.length > 0 && active.every(use => use.proposal);
      return { ...row, proposed, ...(issue ? { setupIssue: issue } : {}), ...(pending.length ? { setupRequires: pending } : {}) };
    });
    return {
      defaults: modelKinds.map((kind) => { const entry = defaults.find((each) => each.kind === kind); return { kind, ...(entry ? { model: entry.model } : {}) }; }),
      features: items,
    };
  }
  function found(id: string) {
    const feature = features.get(id);
    if (!feature) throw new WorkspaceError("not_found", `No module declares the AI feature ${id}.`);
    return feature;
  }

  /**
   * Turns a feature on for the caller's organization in the transaction of `store` (decision 0078, Part R):
   * each enabled use defaults to following its role (`followsRole: true`) dynamically rather than copying a model id,
   * unless an explicit override is chosen or already kept on the use.
   */
  async function turnOn(store: ModelsRepository, context: ExecutionContext, declared: DeclaredFeature, choices: UseChoice[], via: "list" | "setup", current: FeatureSetting | undefined) {
    const { declaration } = declared;
    const defaults = await store.defaults();
    const confirmed: { use: string; model: ModelRef }[] = [];
    for (const choice of choices) {
      if (!declaration.uses.includes(choice.use)) throw new WorkspaceError("invalid_input", `${choice.use} is not a use of ${declaration.name}: its uses are ${declaration.uses.join(", ")}.`);
      if (choice.followsRole === true && choice.model) {
        throw new WorkspaceError("invalid_input", `Cannot specify an explicit model for ${choice.use} when followsRole is true.`);
      }
      if (choice.followsRole === false && !choice.model) {
        throw new WorkspaceError("invalid_input", `Specify a model for ${choice.use} when overriding its role.`);
      }
    }
    const at = now();
    for (const id of declaration.uses) {
      const use = uses.get(id)!;
      const own = await store.use(context.workspace, id);
      if (own && !own.enabled) continue;
      const choice = choices.find((entry) => entry.use === id);
      for (const ref of [...(choice?.model ? [choice.model] : []), ...choice?.fallbacks ?? []]) {
        const model = (await store.models(ref.connection)).find((entry) => entry.model === ref.model);
        if (!model) throw new WorkspaceError("not_found", `The connection ${ref.connection} offers no model ${ref.model}.`);
        const problem = await liveBindingProblem(store, model, use.declaration.needs ?? []);
        if (problem) throw new WorkspaceError("invalid_input", problem);
        if (!serves(model, use.declaration.kind, use.declaration.needs ?? [])) {
          throw new WorkspaceError("invalid_input", `${ref.model} cannot serve ${use.declaration.label}: it needs a ${use.declaration.kind} model${use.declaration.needs?.length ? ` with ${use.declaration.needs.join(" and ")}` : ""}.`);
        }
      }
      const roleModel = await resolveRoleModel(context.workspace, use, defaults, store);
      const keptOverride = own && !own.followsRole && own.model ? await usable(own.model, use, store) : undefined;

      let follow = false;
      let overrideModel: ModelRef | undefined;
      if (choice?.followsRole === true) {
        follow = true;
      } else if (choice?.followsRole === false) {
        follow = false;
        overrideModel = choice.model;
      } else if (choice?.model) {
        if (!choice.overrideReason?.trim() && roleModel && same(choice.model, roleModel)) {
          follow = true;
        } else {
          follow = false;
          overrideModel = choice.model;
        }
      } else if (keptOverride) {
        follow = false;
        overrideModel = keptOverride;
      } else {
        follow = true;
      }

      if (follow) {
        if (!roleModel) {
          throw new WorkspaceError("invalid_input", await missingProposalMessage(context.workspace, declaration, use, defaults, store));
        }
        // Materialize the workspace's role binding from the deployment default if not yet persisted for this organization,
        // without creating a redundant vision role binding when Main model already handles images-in.
        const existingRole = await store.role(context.workspace, use.declaration.kind);
        const kindDefault = defaults.find((entry) => entry.kind === use.declaration.kind)?.model;
        const chatModel = (await store.role(context.workspace, "chat"))?.model ?? defaults.find((entry) => entry.kind === "chat")?.model;
        const redundantVision = use.declaration.kind === "vision" && same(chatModel, roleModel);
        if (!existingRole && !redundantVision && kindDefault && same(kindDefault, roleModel)) {
          await store.putRole({
            workspace: context.workspace,
            role: use.declaration.kind,
            model: roleModel,
            version: 1,
            updatedBy: context.actor.id,
            updatedAt: at,
          });
        }
        const next: UseSetting = {
          workspace: context.workspace, use: id, enabled: true, followsRole: true,
          fallbacks: choice?.fallbacks ?? own?.fallbacks ?? [],
          ...(own?.reasoningEffort ? { reasoningEffort: own.reasoningEffort } : {}),
          version: (own?.version ?? 0) + 1, changedAt: at, changedBy: context.actor.id,
        };
        await store.putUse(next);
        confirmed.push({ use: id, model: roleModel });
      } else {
        if (!overrideModel) {
          throw new WorkspaceError("invalid_input", await missingProposalMessage(context.workspace, declaration, use, defaults, store));
        }
        const reason = choice?.overrideReason?.trim() || (!choice ? own?.overrideReason : undefined);
        const next: UseSetting = {
          workspace: context.workspace, use: id, enabled: true, followsRole: false, model: overrideModel,
          fallbacks: choice?.fallbacks ?? own?.fallbacks ?? [],
          overrideBy: choice ? context.actor.id : (own?.overrideBy ?? context.actor.id),
          overrideAt: choice ? at : (own?.overrideAt ?? at),
          ...(reason ? { overrideReason: reason } : {}),
          ...(own?.reasoningEffort ? { reasoningEffort: own.reasoningEffort } : {}),
          version: (own?.version ?? 0) + 1, changedAt: at, changedBy: context.actor.id,
        };
        await store.putUse(next);
        confirmed.push({ use: id, model: overrideModel });
      }
    }
    if (via === "setup" && !confirmed.length) throw new WorkspaceError("not_enabled", (await refusalMessages(context))("models.feature.allOff", { name: featureTranslation(declaration, context)?.name ?? declaration.name }));
    await store.putFeature({ workspace: context.workspace, feature: declaration.id, enabled: true, noticed: true, version: (current?.version ?? 0) + 1, changedAt: at, changedBy: context.actor.id });
    await announce(context, { feature: declaration.id, change: "enabled", via, uses: confirmed });
    return confirmed;
  }
  async function offered(context: ExecutionContext, declared: DeclaredFeature) {
    if ((await withheld(context.workspace)).has(declared.declaration.id)) {
      throw new WorkspaceError("forbidden", `${declared.declaration.name} is not offered by this deployment, so it cannot be turned on.`);
    }
  }
  function stale(declared: DeclaredFeature, current: FeatureSetting | undefined, expected: number) {
    const version = current?.version ?? 0;
    if (version !== expected) {
      throw new WorkspaceError("conflict", `${declared.declaration.name} was changed by someone else since it was read (version ${version}, read at ${expected}). Read it again before saving.`);
    }
  }

  /**
   * Introduces features, once per organization and once per feature, when the module starts: records the features
   * that arrived since the last start, and keeps on, for every organization the migration wrote down, what it used.
   */
  async function introduce() {
    const known = new Set((await repository.arrivals()).map((entry) => entry.feature));
    // The first start that has features finds none known: those are the deployment's first, not news.
    const first = known.size === 0;
    for (const feature of sorted) {
      if (!known.has(feature.declaration.id)) await repository.putArrival({ feature: feature.declaration.id, arrivedAt: now(), announced: !first });
    }
    for (const workspace of await repository.pendingMoves()) {
      await repository.atomically(async (store) => {
        if (!(await store.pendingMoves()).includes(workspace)) return;
        const defaults = await store.defaults();
        const at = now();
        // Every call the organization made before features, by use, since its first.
        const called = await store.calls(workspace, 0);
        for (const feature of sorted) {
          // A feature that runs by itself starts only if one of its uses was called: one that never ran, such as work
          // that arrived with the upgrade, would otherwise begin to act on its own without anyone turning it on.
          if (feature.declaration.runs === "itself" && !feature.declaration.uses.some((id) => (called[id] ?? 0) > 0)) continue;
          const keep: UseSetting[] = [];
          let used = false;
          for (const id of feature.declaration.uses) {
            const use = uses.get(id)!;
            const own = await store.use(workspace, id);
            if (own && !own.enabled) continue;
            // As a call resolved before features: the use's own model, else its kind's default, then its fallbacks.
            const primary = own?.model ?? defaults.find((entry) => entry.kind === use.declaration.kind)?.model;
            const resolved = [];
            for (const ref of [primary, ...own?.fallbacks ?? []]) if (await usable(ref, use, store)) resolved.push(ref);
            if (!resolved.length) continue;
            used = true;
            if (!own?.model && primary) {
              keep.push({ workspace, use: id, enabled: true, model: primary, fallbacks: own?.fallbacks ?? [], version: (own?.version ?? 0) + 1, changedAt: at, changedBy: UPGRADE });
            }
          }
          if (!used) continue;
          for (const setting of keep) await store.putUse(setting);
          await store.putFeature({ workspace, feature: feature.declaration.id, enabled: true, noticed: true, version: 1, changedAt: at, changedBy: UPGRADE });
        }
        await store.moved(workspace);
      });
    }
  }

  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  const capabilities: Capability[] = [
    capability({
      ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "models.feature.list",
      acts: [{ act: "read", resource: "models.feature" }],
      description: "Lists the AI features of every installed module for the caller's organization: what each does, what it sends to its models, whether it runs when asked or by itself, whether it is on and whether the deployment offers it, whether it is new, each use with its model, fallbacks and the model proposed, whether it would answer now, and its calls of the last 30 days. Then the deployment's defaults by kind, which are only proposals.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: listSchema,
    }, async (_input, context) => {
      administering(context);
      return listed(context);
    }),

    capability<{ feature: string; expectedVersion: number; uses?: UseChoice[] }>({
      ...base, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, id: "models.feature.enable",
      acts: [{ act: "enable", resource: "models.feature" }],
      description: "Turns an AI feature on for the caller's organization, confirming the model of each of its uses: the one given in `uses`, else the one it holds, else its kind's default as proposed. Refused when a use would have no model. Against the version it was read at, 0 before its first change. For the organization's administrators.",
      input: {
        type: "object", required: ["feature", "expectedVersion"], additionalProperties: false,
        properties: { feature: { type: "string", description: "The feature's id, as models.feature.list gives it." }, expectedVersion: { type: "integer", minimum: 0 }, uses: choicesSchema },
      },
      output: featureSchema,
    }, async ({ feature, expectedVersion, uses: choices = [] }, context) => {
      administering(context);
      const declared = found(feature);
      await offered(context, declared);
      await repository.atomically(async (store) => {
        const current = await store.feature(context.workspace, feature);
        stale(declared, current, expectedVersion);
        await turnOn(store, context, declared, choices, "list", current);
      });
      return (await listed(context, [feature])).features[0];
    }),

    capability<{ feature: string; expectedVersion: number }>({
      ...base, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, id: "models.feature.disable",
      acts: [{ act: "disable", resource: "models.feature" }],
      description: "Turns an AI feature off for the caller's organization: its uses are no longer served, and the capabilities built on them say why. The models it held are kept, to be proposed when it is turned on again. Against the version it was read at. For the organization's administrators.",
      input: { type: "object", required: ["feature", "expectedVersion"], additionalProperties: false, properties: { feature: { type: "string" }, expectedVersion: { type: "integer", minimum: 0 } } },
      output: featureSchema,
    }, async ({ feature, expectedVersion }, context) => {
      administering(context);
      const declared = found(feature);
      await repository.atomically(async (store) => {
        const current = await store.feature(context.workspace, feature);
        stale(declared, current, expectedVersion);
        await store.putFeature({ workspace: context.workspace, feature, enabled: false, noticed: true, version: (current?.version ?? 0) + 1, changedAt: now(), changedBy: context.actor.id });
        await announce(context, { feature, change: "disabled", via: "list" });
      });
      return (await listed(context, [feature])).features[0];
    }),

    capability<{ features: string[] }>({
      ...base, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, id: "models.setup.confirm",
      acts: [{ act: "enable", resource: "models.feature" }],
      description: "Confirms the quick set-up: turns on each AI feature named, with the model proposed for each of its uses, each recorded in the audit log. Include the prerequisites in setupRequires and resolve any setupIssue first. A feature already on is left as it is. All or nothing: one that cannot be turned on keeps the others off too. Which to name is the caller's: models.feature.list says which the modules propose.",
      input: { type: "object", required: ["features"], additionalProperties: false, properties: { features: { type: "array", items: { type: "string" }, uniqueItems: true, maxItems: 200 } } },
      output: { type: "object", required: ["enabled"], properties: { enabled: { type: "array", items: { type: "string" }, description: "The features this turned on." } } },
    }, async ({ features: ids }, context) => {
      administering(context);
      const chosen = ids.map(found);
      for (const declared of chosen) await offered(context, declared);
      // Check again on submission. No model request or microphone capture is needed for this check.
      if (ids.length) {
        const plan = await listed(context, ids);
        for (const row of plan.features) {
          if (row.enabled) continue;
          if (row.setupIssue) throw new WorkspaceError("not_configured", row.setupIssue);
          const missing = row.setupRequires?.find(id => !ids.includes(id));
          if (missing) throw new WorkspaceError("invalid_input", `Select ${found(missing).declaration.name} with ${row.name}.`);
        }
      }
      const turned = await repository.atomically(async (store) => {
        const done: { feature: string; uses: { use: string; model: ModelRef }[] }[] = [];
        for (const declared of chosen) {
          const current = await store.feature(context.workspace, declared.declaration.id);
          if (current?.enabled) continue;
          done.push({ feature: declared.declaration.id, uses: await turnOn(store, context, declared, [], "setup", current) });
        }
        return done;
      });
      // Recorded as each would be from the list: the pipeline keeps the set-up's own record beside these.
      for (const { feature, uses: confirmed } of turned) {
        await audit.add({
          id: `${context.requestId}:${feature}`, workspace: context.workspace, at: now(), actor: context.actor, channel: context.channel, capability: "models.feature.enable",
          outcome: "done", requestId: context.requestId, ...(context.correlationId ? { correlationId: context.correlationId } : {}), ...(context.delegation ? { delegation: context.delegation } : {}),
          operation: { service: "models", resource: { workspace: context.workspace, type: "models.feature", id: feature }, ...(confirmed[0] ? { use: confirmed[0].use, model: confirmed[0].model.model, connection: confirmed[0].model.connection } : {}) },
        }, { ifAbsent: true });
      }
      // The quick set-up confirmed is the set-up's features step done, whatever was ticked (FR1, SET-013).
      await options.setup?.()?.done(context, platformSteps.features);
      return { enabled: turned.map((entry) => entry.feature) };
    }),

    capability({
      ...base, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, id: "models.feature.acknowledge",
      acts: [{ act: "edit", resource: "models.feature" }],
      description: "Says that the caller's organization's administrators have seen the AI features that arrived with a module installed or an upgrade: they are no longer marked new, and stay as they are, off until turned on. For the organization's administrators.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: { type: "object", required: ["acknowledged"], properties: { acknowledged: { type: "array", items: { type: "string" } } } },
    }, async (_input, context) => {
      administering(context);
      const announced = new Set((await repository.arrivals()).filter((entry) => entry.announced).map((entry) => entry.feature));
      const acknowledged = await repository.atomically(async (store) => {
        const seen: string[] = [];
        for (const feature of sorted.map((entry) => entry.declaration.id).filter((id) => announced.has(id))) {
          const current = await store.feature(context.workspace, feature);
          if (current?.noticed) continue;
          await store.putFeature({ workspace: context.workspace, feature, enabled: current?.enabled ?? false, noticed: true, version: current?.version ?? 0, changedAt: current?.changedAt ?? now(), changedBy: current?.changedBy ?? context.actor.id });
          await announce(context, { feature, change: "acknowledged", via: "list" });
          seen.push(feature);
        }
        return seen;
      });
      return { acknowledged };
    }),
  ];

  return { refusal, introduce, registerSetupCheck, capabilities, featureOf: (use: string) => byUse.get(use) };
}
