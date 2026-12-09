import type { EventDefinition } from "./event.ts";

/*
 * Canonical Workspace Feature Suites (BP93):
 *
 * Eight coherent workspace suites organize progressive disclosure across Admin, Apps, Capabilities,
 * MCP toolsets, Copilot tool budgets, and background callbacks:
 *   1. workspace.core       (default ON, locked)
 *   2. automation.flows     (default ON)
 *   3. decisions.core       (default ON)
 *   4. decisions.governance (default OFF, requires: ["decisions.core"])
 *   5. policies             (default OFF)
 *   6. ai.assistant         (default ON, requiresModel: true)
 *   7. ai.operations        (default OFF, requiresModel: true)
 *   8. ai.extraction        (default OFF, requiresModel: true, requires: ["decisions.core"])
 *
 * Pure types, constants, and dependency resolution helpers only — safe for both client and server.
 */

export const FEATURE_SUITES = {
  workspaceCore: "workspace.core",
  automationFlows: "automation.flows",
  decisionsCore: "decisions.core",
  decisionsGovernance: "decisions.governance",
  policies: "policies",
  aiAssistant: "ai.assistant",
  aiOperations: "ai.operations",
  aiExtraction: "ai.extraction",
} as const;

export const FEATURE_SUITE_IDS = [
  FEATURE_SUITES.workspaceCore,
  FEATURE_SUITES.automationFlows,
  FEATURE_SUITES.decisionsCore,
  FEATURE_SUITES.decisionsGovernance,
  FEATURE_SUITES.policies,
  FEATURE_SUITES.aiAssistant,
  FEATURE_SUITES.aiOperations,
  FEATURE_SUITES.aiExtraction,
] as const;

export type FeatureSuiteId = (typeof FEATURE_SUITE_IDS)[number];

export const FEATURE_SUITE_GROUPS = ["workspace", "decisions", "policies", "ai"] as const;
export type FeatureSuiteGroup = (typeof FEATURE_SUITE_GROUPS)[number];

export interface FeatureSuiteDefinition {
  readonly id: FeatureSuiteId;
  readonly group: FeatureSuiteGroup;
  readonly defaultEnabled: boolean;
  readonly locked: boolean;
  readonly requires: readonly FeatureSuiteId[];
  readonly requiresModel: boolean;
  readonly name: string;
  readonly summary: string;
  readonly includes: readonly string[];
}

export const FEATURE_SUITES_CATALOG: readonly FeatureSuiteDefinition[] = [
  {
    id: "workspace.core",
    group: "workspace",
    defaultEnabled: true,
    locked: true,
    requires: [],
    requiresModel: false,
    name: "Core Workspace",
    summary: "Everyday collaboration across Drive, Office, Chat, Mail, Calendar, Tasks, and Meet.",
    includes: [
      "Drive, Shared Drives, and Office editors (Docs, Sheets, Slides, Bases, Boards, PDF)",
      "Chat, Mail, Calendar, Tasks, Contacts, and Meet",
      "Core accounts, organization directory, and workspace permissions",
    ],
  },
  {
    id: "automation.flows",
    group: "workspace",
    defaultEnabled: true,
    locked: false,
    requires: [],
    requiresModel: false,
    name: "Automation & Flows",
    summary: "Approvals, Forms, Flows, External Connections, and Cross-System Traces.",
    includes: [
      "Unified Approvals Hub and Forms bound to smart tables",
      "Workspace Flows, incoming webhooks, and scheduled automations",
      "External Connections and Cross-System Traces",
    ],
  },
  {
    id: "decisions.core",
    group: "decisions",
    defaultEnabled: true,
    locked: false,
    requires: [],
    requiresModel: false,
    name: "Decisions Core",
    summary: "Lightweight working decisions with options, anchored evidence, rationale, precedents, 1-line execution status, and review reminders.",
    includes: [
      "Working decisions, options, rationale, and 'One-off: this case only' scope",
      "Anchored evidence and 'Use as evidence' menus across Chat, Office, Mail, and Meet",
      "Precedent search, 1-line execution status, review reminders, and agent proposals (with review)",
    ],
  },
  {
    id: "decisions.governance",
    group: "decisions",
    defaultEnabled: false,
    locked: false,
    requires: ["decisions.core"],
    requiresModel: false,
    name: "Decisions Governance",
    summary: "Enterprise decision rights matrix, autonomous agent decisions, 11-type catalog, S.1 reporting, legal holds, one-action stances, lineage graph, and bitemporal outcome editor.",
    includes: [
      "Admin › Directory › Decision rights matrix and bounded autonomous agent decisions (without review)",
      "Admin › Apps › Decisions (11-type catalog & BP21 legal holds) and Admin › Reporting › Decisions (S.1)",
      "One-action stances & 7 IM buttons, PROV-O 'Explain lineage', 'My inferred positions', and 'As known at' outcome editor",
    ],
  },
  {
    id: "policies",
    group: "policies",
    defaultEnabled: false,
    locked: false,
    requires: [],
    requiresModel: false,
    name: "Policies in Force",
    summary: "Approved locked policies with effective dates, 'My policies', date-aware assistant answers, and decision policy pinning.",
    includes: [
      "Approved locked policies with effective dates and supersession tracking",
      "Personal 'My policies' view and date-aware assistant answers",
      "Decision policy pinning and exception tracking",
    ],
  },
  {
    id: "ai.assistant",
    group: "ai",
    defaultEnabled: true,
    locked: false,
    requires: [],
    requiresModel: true,
    name: "Everyday AI Assistant",
    summary: "Copilot, Meeting Minutes, Decision Brief, and Rationale Draft. Automatically hidden when no AI model is configured.",
    includes: [
      "Workspace Copilot and personal Workspace Agent",
      "Meeting Minutes synthesis and transcript assistance",
      "1-page AI Decision Brief and Draft Rationale",
    ],
  },
  {
    id: "ai.operations",
    group: "ai",
    defaultEnabled: false,
    locked: false,
    requires: [],
    requiresModel: true,
    name: "AI Operations & Datasets",
    summary: "LLMOps, Learning dashboard, and BP54 TRL JSONL / Croissant decision-trace dataset exports. Automatically hidden when no AI model is configured.",
    includes: [
      "LLMOps configuration releases, sandboxes, and rollouts",
      "Learning dashboard, capture policies, and evaluations",
      "BP54 TRL JSONL and Croissant decision-trace dataset exports",
    ],
  },
  {
    id: "ai.extraction",
    group: "ai",
    defaultEnabled: false,
    locked: false,
    requires: ["decisions.core"],
    requiresModel: true,
    name: "Evidence Extraction",
    summary: "Forward-only AI extraction of inferred evidence proposals across Office comments, Chat, Mail, Transcripts, and Minutes. Automatically hidden when no AI model is configured.",
    includes: [
      "Forward-only evidence extraction (zero retroactive mining)",
      "Batched inferred evidence review banner on decision detail pages",
      "Author-only confirmation and rejection of inferred positions",
    ],
  },
] as const;

const SUITE_BY_ID = new Map<FeatureSuiteId, FeatureSuiteDefinition>(
  FEATURE_SUITES_CATALOG.map((def) => [def.id, def]),
);

export interface FeatureSuiteOverride {
  suiteId: FeatureSuiteId;
  enabled: boolean;
  updatedBy?: string;
  updatedAt?: number;
}

export interface ResolvedFeatureSuite extends FeatureSuiteDefinition {
  /** Effective configured ON/OFF state after enforcing lock and dependency rules. */
  enabled: boolean;
  /** Whether the suite is visibly active for members (respects `requiresModel` when no model is configured). */
  effectiveVisible: boolean;
  /** True when explicitly stored in `workspace_feature_suites`. */
  overridden: boolean;
  /** Suites that depend on this suite (will automatically turn OFF if this suite is turned OFF). */
  dependents: FeatureSuiteId[];
  updatedBy?: string;
  updatedAt?: number;
}

export interface ResolvedFeatureSuitesState {
  workspace: string;
  modelsConfigured: boolean;
  /** Suites effectively visible to members (`enabled && (!requiresModel || modelsConfigured)`). */
  enabledSuites: FeatureSuiteId[];
  /** All 8 suites with resolved state, dependency metadata, and effective visibility. */
  suites: ResolvedFeatureSuite[];
  /** Suite IDs modified by the most recent `admin.featureSuites.set` mutation (including cascaded dependencies). */
  changedSuites?: FeatureSuiteId[];
}

export const FEATURE_SUITE_CAPABILITIES = {
  list: "admin.featureSuites.list",
  set: "admin.featureSuites.set",
} as const;

export const featureSuitesUpdatedEvent: EventDefinition = {
  type: "admin.featureSuites.updated",
  version: 1,
  resource: "workspace.setting",
  description: "An organization administrator updated one or more workspace Feature Suites (including any cascaded dependencies).",
  data: {
    type: "object",
    required: ["suiteId", "enabled", "changedSuites", "enabledSuites"],
    additionalProperties: false,
    properties: {
      suiteId: { type: "string", enum: [...FEATURE_SUITE_IDS], description: "The suite toggled by the administrator." },
      enabled: { type: "boolean", description: "Whether the toggled suite was enabled or disabled." },
      changedSuites: {
        type: "array",
        items: { type: "string", enum: [...FEATURE_SUITE_IDS] },
        description: "All suite IDs whose enabled state changed, including auto-enabled prerequisites or auto-disabled dependents.",
      },
      enabledSuites: {
        type: "array",
        items: { type: "string", enum: [...FEATURE_SUITE_IDS] },
        description: "Effective visible Feature Suites after the update.",
      },
    },
  },
};

export function isFeatureSuiteId(value: string): value is FeatureSuiteId {
  return SUITE_BY_ID.has(value as FeatureSuiteId);
}

export function getFeatureSuiteDefinition(id: FeatureSuiteId): FeatureSuiteDefinition {
  const found = SUITE_BY_ID.get(id);
  if (!found) throw new Error(`Unknown feature suite: ${id}`);
  return found;
}

/** Direct and transitive dependents of `suiteId` (suites that require `suiteId`). */
export function dependentsOfSuite(suiteId: FeatureSuiteId): FeatureSuiteId[] {
  const result = new Set<FeatureSuiteId>();
  const queue: FeatureSuiteId[] = [suiteId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const def of FEATURE_SUITES_CATALOG) {
      if (def.requires.includes(current) && !result.has(def.id)) {
        result.add(def.id);
        queue.push(def.id);
      }
    }
  }
  return [...result];
}

/** Direct and transitive prerequisites of `suiteId`. */
export function prerequisitesOfSuite(suiteId: FeatureSuiteId): FeatureSuiteId[] {
  const result = new Set<FeatureSuiteId>();
  const queue: FeatureSuiteId[] = [suiteId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const def = SUITE_BY_ID.get(current);
    if (!def) continue;
    for (const req of def.requires) {
      if (!result.has(req)) {
        result.add(req);
        queue.push(req);
      }
    }
  }
  return [...result];
}

/** Default enabled suites when no overrides exist (respecting `modelsConfigured`). */
export function defaultEnabledSuites(modelsConfigured = false): FeatureSuiteId[] {
  return FEATURE_SUITES_CATALOG
    .filter((def) => def.defaultEnabled && (!def.requiresModel || modelsConfigured))
    .map((def) => def.id);
}

/**
 * Resolves all 8 workspace Feature Suites from stored per-workspace overrides and live model readiness.
 * Enforces lock (`workspace.core` always ON) and prerequisite integrity (`requires` must be ON).
 */
export function resolveFeatureSuites(
  overrides: ReadonlyMap<FeatureSuiteId, FeatureSuiteOverride> | readonly FeatureSuiteOverride[],
  options: { modelsConfigured?: boolean } = {},
): ResolvedFeatureSuite[] {
  const map: ReadonlyMap<FeatureSuiteId, FeatureSuiteOverride> = "get" in overrides
    ? overrides
    : new Map<FeatureSuiteId, FeatureSuiteOverride>(overrides.map((entry) => [entry.suiteId, entry]));
  const modelsConfigured = Boolean(options.modelsConfigured);

  const rawEnabled = new Map<FeatureSuiteId, boolean>();
  for (const def of FEATURE_SUITES_CATALOG) {
    if (def.locked) {
      rawEnabled.set(def.id, true);
    } else {
      const override = map.get(def.id);
      rawEnabled.set(def.id, override ? override.enabled : def.defaultEnabled);
    }
  }

  // Enforce dependency closure: a suite cannot stay enabled if any prerequisite is disabled.
  let changed = true;
  while (changed) {
    changed = false;
    for (const def of FEATURE_SUITES_CATALOG) {
      if (def.locked) continue;
      if (rawEnabled.get(def.id) && def.requires.some((req) => !rawEnabled.get(req))) {
        rawEnabled.set(def.id, false);
        changed = true;
      }
    }
  }

  return FEATURE_SUITES_CATALOG.map((def) => {
    const override = map.get(def.id);
    const enabled = rawEnabled.get(def.id) ?? def.defaultEnabled;
    const effectiveVisible = enabled && (!def.requiresModel || modelsConfigured);
    return {
      ...def,
      enabled,
      effectiveVisible,
      overridden: Boolean(override),
      dependents: dependentsOfSuite(def.id),
      ...(override?.updatedBy ? { updatedBy: override.updatedBy } : {}),
      ...(override?.updatedAt !== undefined ? { updatedAt: override.updatedAt } : {}),
    };
  });
}

/**
 * Computes the exact set of suite updates needed when toggling `suiteId` to `enabled`:
 *   - Turning OFF a suite cascades OFF to every dependent suite (e.g. `decisions.core` -> `decisions.governance`, `ai.extraction`).
 *   - Turning ON a suite cascades ON to every prerequisite suite (e.g. `decisions.governance` -> `decisions.core`).
 */
export function planFeatureSuiteToggle(
  current: readonly ResolvedFeatureSuite[],
  suiteId: FeatureSuiteId,
  enabled: boolean,
): Array<{ suiteId: FeatureSuiteId; enabled: boolean }> {
  const byId = new Map<FeatureSuiteId, ResolvedFeatureSuite>(current.map((s) => [s.id, s]));
  const updates: Array<{ suiteId: FeatureSuiteId; enabled: boolean }> = [];
  if (enabled) {
    for (const req of prerequisitesOfSuite(suiteId)) {
      if (!byId.get(req)?.enabled) {
        updates.push({ suiteId: req, enabled: true });
      }
    }
    updates.push({ suiteId, enabled: true });
  } else {
    updates.push({ suiteId, enabled: false });
    for (const dep of dependentsOfSuite(suiteId)) {
      if (byId.get(dep)?.enabled) {
        updates.push({ suiteId: dep, enabled: false });
      }
    }
  }
  return updates;
}

/**
 * Central capability -> Feature Suite mapping evaluated by `CapabilityRegistry` across HTTP, MCP,
 * CLI, Automation, and Copilot. Returns `undefined` for capabilities belonging to `workspace.core`
 * or model-free infrastructure (such as `models.connection.*`, `models.disclosure.*`, and
 * `copilot.pendingchange.*`) that must remain unconditionally available.
 */
export function suiteForCapability(capabilityId: string): FeatureSuiteId | undefined {
  if (
    capabilityId.startsWith("decisions.stance.")
    || capabilityId.startsWith("authorization.decisionRights.")
    || capabilityId.startsWith("decisions.type.")
    || capabilityId.startsWith("decisions.measures.")
    || capabilityId.startsWith("decisions.governance.")
    || capabilityId === "decisions.context.completeness"
    || capabilityId === "decisions.rights.list"
    || capabilityId === "decisions.rights.set"
    || capabilityId === "decisions.evidence.explain"
    || capabilityId === "decisions.evidence.mine"
  ) {
    return "decisions.governance";
  }
  if (capabilityId.startsWith("decisions.policy.")) {
    return "policies";
  }
  if (
    capabilityId.startsWith("knowledge.extraction.evidence.")
    || capabilityId.startsWith("decisions.extraction.")
  ) {
    return "ai.extraction";
  }
  if (
    capabilityId.startsWith("models.process.standards.")
    || capabilityId === "copilot.process.context"
    || capabilityId.startsWith("automation.")
    || capabilityId.startsWith("approvals.")
    || capabilityId.startsWith("forms.")
  ) {
    return "automation.flows";
  }
  if (
    capabilityId.startsWith("models.learning.")
    || capabilityId.startsWith("models.asset.")
    || capabilityId.startsWith("models.release.")
    || capabilityId.startsWith("models.trace.")
    || capabilityId.startsWith("models.task.")
    || capabilityId.startsWith("models.process.")
  ) {
    return "ai.operations";
  }
  if (capabilityId.startsWith("decisions.") || capabilityId === "copilot.decisions.route") {
    return "decisions.core";
  }
  if (
    capabilityId.startsWith("copilot.")
    && !capabilityId.startsWith("copilot.pendingchange.")
  ) {
    return "ai.assistant";
  }
  return undefined;
}

/**
 * Returns the disabled Feature Suite blocking `capabilityId`, or `undefined` if allowed under
 * `enabledSuites`. Handles capabilities unlocked by either of two suites (`decisions.evidence.mine`
 * is unlocked whenever `decisions.governance` OR `ai.extraction` is enabled).
 */
export function disabledSuiteForCapability(
  capabilityId: string,
  enabledSuites: ReadonlySet<FeatureSuiteId>,
  declaredSuite?: FeatureSuiteId,
): FeatureSuiteId | undefined {
  if (capabilityId === "decisions.evidence.mine") {
    if (enabledSuites.has("decisions.governance") || enabledSuites.has("ai.extraction")) {
      return undefined;
    }
    return "decisions.governance";
  }
  const suite = declaredSuite ?? suiteForCapability(capabilityId);
  if (suite && !enabledSuites.has(suite)) return suite;
  return undefined;
}

/** Human-readable refusal message naming the disabled suite and where to enable it in Admin. */
export function suiteDisabledReason(suiteId: FeatureSuiteId): string {
  const def = getFeatureSuiteDefinition(suiteId);
  return `The "${def.name}" feature suite (${def.id}) is not enabled for this workspace. An administrator can enable it in Admin › Account › Feature suites.`;
}
