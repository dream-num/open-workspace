import { randomUUID } from "node:crypto";
import { administrationLeftOut, type CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  LEARNING_PROPOSAL_KINDS,
  LEARNING_PROPOSAL_SCOPES,
  LEARNING_PROPOSAL_STATUSES,
  TRAINED_ASSET_STATUSES,
  validateBaseModelLicense,
  type LearningProposalKind,
  type LearningProposalRecord,
  type LearningProposalScope,
  type LearningProposalStatus,
  type TaskReadinessCard,
  type TrainedAssetRecord,
  type TrainedAssetStatus,
  type TrainedAssetSummary,
} from "@open-workspace/core/process-ops";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { EmergencyStopPort } from "@open-workspace/server-core/aiops";
import { recordedFirst, Unrecorded, type AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { LearningCapturePort } from "@open-workspace/server-core/learning";
import type { LocalizationService } from "@open-workspace/server-core/localization";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { NO_MODEL_CONFIGURED_REASON } from "@open-workspace/server-core/models";
import type { Notifications } from "@open-workspace/server-core/notifications";
import { getMinimumGroupSize, smallGroupMessage, type MinimumGroupSizeService } from "@open-workspace/server-core/privacy";
import { hasConfiguredModel } from "./calls.ts";
import { resolveEffectiveMemberCaptureSwitches } from "./learning-policy.ts";
import type { LearningRepository } from "./learning-repository.ts";
import type { ProcessOpsRepository } from "./process-ops-repository.ts";
import type { ModelsRepository } from "./repository.ts";

/*
 * BP59 Part L — The Learning Loop & Specialist Models:
 * - L.2 Fast Loop: detects repeated confirmed trajectories -> skill proposals (`copilot.skill.draft`),
 *       and repeated rhythmic sequences (e.g. same weekly report 4 Mondays running) -> P2 flow proposals
 *       (`automation.flow.draft`), tracking declines so repeatedly declined proposal kinds are offered less.
 * - L.4 Readiness Cards: per-task confirmed samples, preference pairs, monthly model cost, estimated
 *       specialist saving & quality, and recommendation (`keep_fast_loop` vs `ready_to_train`).
 * - L.6 Personal View (`models.learning.mine`): "What of my work was used for learning" in the account
 *       menu beside My agents, showing applicable dept switches, own opt-out, own summary & proposals;
 *       plus `models.learning.consent.list` for regional duty acknowledgments (EU works council + Japan APPI).
 * - L.7 Base Model License Check (ADR 0019) & Trained Specialist Model Assets (encrypted, sensitivity-labeled,
 *       privilege-gated export, audited lifecycle).
 */

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const WEEKDAY_RRULE = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;
const WEEKDAY_SHORT_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Computes the local weekday (0=Sun..6=Sat) and calendar day key (`YYYY-MM-DD`) in an IANA time zone (Part L.2). */
function localDayAndWeekday(timestampMs: number, timeZone: string): { weekday: number; dayKey: string } {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date(timestampMs));
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    const weekday = WEEKDAY_SHORT_INDEX[get("weekday")];
    const year = get("year");
    const month = get("month");
    const day = get("day");
    if (weekday !== undefined && year && month && day) {
      return { weekday, dayKey: `${year}-${month}-${day}` };
    }
  } catch {
    // Invalid time zone string: fall through cleanly to UTC.
  }
  const dt = new Date(timestampMs);
  return {
    weekday: dt.getUTCDay(),
    dayKey: `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`,
  };
}

function cronDayFromProposal(draftPayload: Record<string, unknown>): number {
  const weekday = typeof draftPayload.weekday === "string" ? draftPayload.weekday : "";
  const byName = WEEKDAY_NAMES.findIndex((name) => name.toLowerCase() === weekday.toLowerCase());
  if (byName >= 0) return byName;
  const schedule = typeof draftPayload.schedule === "string" ? draftPayload.schedule : "";
  const match = /BYDAY=(SU|MO|TU|WE|TH|FR|SA)/i.exec(schedule);
  if (match) {
    const idx = WEEKDAY_RRULE.findIndex((code) => code === match[1]!.toUpperCase());
    if (idx >= 0) return idx;
  }
  return 1; // Monday default
}

const adminBase = {
  version: 1,
  module: "models",
  execution: "inline",
  channels: ["http", "cli"],
  leftOut: administrationLeftOut,
  openWorld: false,
  administrative: true,
} as const;

const memberBase = {
  version: 1,
  module: "models",
  execution: "inline",
  channels: ["http", "mcp", "cli"],
  leftOut: {
    automation: "Personal learning privacy views and fast-loop proposal reviews are decided directly by each employee or administrator rather than inside automated flows.",
  },
  openWorld: false,
} as const;

const forbidden = (msg: string) => new WorkspaceError("forbidden", msg);
const invalid = (msg: string) => new WorkspaceError("invalid_input", msg);
const notFound = (msg: string) => new WorkspaceError("not_found", msg);
const precondition = (msg: string) => new WorkspaceError("precondition_failed", msg);
const conflict = (msg: string) => new WorkspaceError("conflict", msg);

const memberAvailability = (context: ExecutionContext) => (
  context.actor.kind !== "person" || context.role === "guest"
    ? { state: "not_enabled" as const, reason: "Personal learning privacy views and proposal controls are available only to active non-guest organization members." }
    : { state: "ready" as const }
);

const proposalAvailability = (context: ExecutionContext) => (
  (context.actor.kind === "person" && context.role !== "guest") || isUnrestrictedOrgAdmin(context)
    ? { state: "ready" as const }
    : { state: "not_enabled" as const, reason: "Learning proposals are available only to active non-guest organization members or administrators." }
);

function redactAsset(asset: TrainedAssetRecord): TrainedAssetSummary {
  const { encryptedRef, ...rest } = asset;
  return { ...rest, hasEncryptedRef: Boolean(encryptedRef) };
}

export interface LearningLoopOptions {
  processOpsRepository: ProcessOpsRepository;
  learningRepository: LearningRepository;
  modelsRepository: ModelsRepository;
  audit: AuditRepository;
  events?: Events;
  notifications?: Notifications;
  adminPrivileges?: AdminPrivilegeService;
  minimumGroupSize?: () => MinimumGroupSizeService | undefined;
  memberships?: Memberships;
  capabilitiesRegistry?: () => CapabilityRegistry | undefined;
  capturePort?: LearningCapturePort;
  emergencyStop?: () => EmergencyStopPort | undefined;
  localization?: LocalizationService;
  now?: () => number;
}

export interface LearningLoopService {
  capabilities: Capability[];
}

export function createLearningLoopService(options: LearningLoopOptions): LearningLoopService {
  const {
    processOpsRepository,
    learningRepository,
    modelsRepository,
    audit,
    events,
    notifications,
    adminPrivileges,
    minimumGroupSize,
    memberships,
    capabilitiesRegistry,
    capturePort,
    emergencyStop,
    localization,
  } = options;
  const now = options.now ?? Date.now;

  const modelConfigured = (workspace: string) => hasConfiguredModel(modelsRepository, workspace);

  const cap = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => unknown,
    availability?: Capability["availability"],
  ): Capability => ({
    definition,
    availability: async (context) => {
      if (!(await modelConfigured(context.workspace))) {
        return { state: "not_configured", reason: NO_MODEL_CONFIGURED_REASON };
      }
      return availability ? availability(context) : { state: "ready" };
    },
    run: (async (input: Input, context: ExecutionContext) => {
      if (!(await modelConfigured(context.workspace))) {
        throw new WorkspaceError("not_configured", NO_MODEL_CONFIGURED_REASON);
      }
      return run(input, context);
    }) as Capability["run"],
  });

  const hasPrivilege = async (context: ExecutionContext, privilegeIds: string[]): Promise<boolean> => {
    if (context.delegation && !context.delegation.administer) return false;
    if (context.actor.kind === "service" && !context.scopes.includes("admin")) return false;
    if (isUnrestrictedOrgAdmin(context)) return true;
    if (adminPrivileges) {
      if (await adminPrivileges.isUnrestrictedAdmin(context)) return true;
      const scope = await adminPrivileges.scopeForPrivileges(context, privilegeIds);
      if (scope?.mode === "organization") return true;
    }
    return false;
  };

  const requirePrivilege = async (context: ExecutionContext, privilegeIds: string[], reason: string) => {
    if (!(await hasPrivilege(context, privilegeIds))) {
      throw forbidden(reason);
    }
  };

  const requirePerson = (context: ExecutionContext) => {
    if (context.actor.kind !== "person" || context.role === "guest") {
      throw forbidden("Personal learning data views and proposal decisions are available only to active non-guest organization members.");
    }
  };

  const writeAudit = async (
    context: ExecutionContext,
    capabilityId: string,
    operation: Record<string, unknown>,
    enforceRecordedFirst = false,
  ) => {
    const writing = audit.add({
      id: randomUUID(),
      workspace: context.workspace,
      at: now(),
      actor: context.actor,
      channel: context.channel,
      capability: capabilityId,
      outcome: "done",
      requestId: context.requestId,
      ...(context.correlationId ? { correlationId: context.correlationId } : {}),
      operation: { service: "models", ...operation },
    });
    if (enforceRecordedFirst || recordedFirst(context)) {
      try {
        await writing;
      } catch {
        throw new Unrecorded(false);
      }
    } else {
      await writing.catch(() => undefined);
    }
  };

  const capabilities: Capability[] = [
    // ==================== L.6: Personal View ("What of my work was used for learning") ====================
    cap({
      ...memberBase,
      id: "models.learning.mine",
      kind: "query",
      effect: "none",
      idempotent: true,
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "models.learning" }],
      description: "Reads the signed-in employee's personal learning summary ('What of my work was used for learning'): applicable organization/department capture switches, own opt-out settings, erasure status, own capture counts by app and mode, and pending personal skill/flow proposals.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: {
        type: "object",
        required: [
          "notice",
          "structureCaptureEnabled",
          "contentCaptureEnabled",
          "contentEnabledApps",
          "applicablePolicies",
          "optOut",
          "erased",
          "ownSummary",
          "pendingProposals",
        ],
        properties: {
          notice: { type: "string" },
          departmentId: { type: "string" },
          departmentName: { type: "string" },
          structureCaptureEnabled: { type: "boolean" },
          contentCaptureEnabled: { type: "boolean" },
          contentEnabledApps: { type: "array", items: { type: "string" } },
          applicablePolicies: { type: "array", items: { type: "object" } },
          optOut: { type: "object" },
          erased: { type: "boolean" },
          ownSummary: {
            type: "object",
            required: ["totalCaptures", "structureOnlyCaptures", "contentCaptures", "byApp", "byOutcome"],
            properties: {
              totalCaptures: { type: "integer" },
              structureOnlyCaptures: { type: "integer" },
              contentCaptures: { type: "integer" },
              byApp: { type: "object", additionalProperties: { type: "integer" } },
              byOutcome: { type: "object", additionalProperties: { type: "integer" } },
            },
          },
          pendingProposals: { type: "array", items: { type: "object" } },
        },
      },
    }, async (_input, context) => {
      requirePerson(context);
      const userId = context.actor.id;
      const [policies, optOut, erased, myCaptures, myProposals, deptChain, allDepts] = await Promise.all([
        learningRepository.listPolicies(context.workspace),
        learningRepository.getOptOut(context.workspace, userId),
        learningRepository.isUserErased(context.workspace, userId),
        learningRepository.listCaptures(context.workspace, { userId, limit: 2000 }),
        processOpsRepository.listProposals(context.workspace, { targetScope: "personal", targetUserId: userId, status: "proposed" }),
        memberships?.departmentChain ? memberships.departmentChain(context.workspace, { user: userId }).catch(() => [] as string[]) : Promise.resolve([] as string[]),
        memberships?.listDepartments ? memberships.listDepartments(context.workspace).catch(() => []) : Promise.resolve([]),
      ]);

      const chainSet = new Set(deptChain);
      // departmentChain is root..leaf, so the employee's primary (leaf) department is deptChain.at(-1) (Finding #4).
      const primaryDeptId = deptChain.length > 0 ? deptChain[deptChain.length - 1] : undefined;
      const matchedDept = primaryDeptId ? allDepts.find((d) => d.id === primaryDeptId) : undefined;
      const primaryDeptName = primaryDeptId ? (matchedDept?.displayPath ?? matchedDept?.name ?? primaryDeptId) : undefined;

      const applicablePolicies = policies.filter(
        (p) => p.scopeType === "organization" || (p.scopeType === "department" && chainSet.has(p.scopeId)),
      );

      // Exact root-to-leaf layered resolution matching learning.ts (properly removes '*' when overridden to false).
      const resolved = resolveEffectiveMemberCaptureSwitches(policies, deptChain);

      const byApp: Record<string, number> = {};
      const byOutcome: Record<string, number> = {};
      let structureOnlyCaptures = 0;
      let contentCaptures = 0;
      for (const c of myCaptures) {
        if (c.captureMode === "content") contentCaptures += 1;
        else structureOnlyCaptures += 1;
        byApp[c.app] = (byApp[c.app] ?? 0) + 1;
        byOutcome[c.outcome] = (byOutcome[c.outcome] ?? 0) + 1;
      }

      return {
        notice: resolved.employeeNotice,
        ...(primaryDeptId ? { departmentId: primaryDeptId } : {}),
        ...(primaryDeptName ? { departmentName: primaryDeptName } : {}),
        structureCaptureEnabled: resolved.structureCapture && !erased && !(optOut?.structureOptOut),
        contentCaptureEnabled: resolved.contentCapture && !erased && !(optOut?.contentOptOut),
        contentEnabledApps: (!erased && !(optOut?.contentOptOut)) ? resolved.contentEnabledApps : [],
        applicablePolicies,
        optOut: {
          structureOptOut: optOut?.structureOptOut ?? false,
          contentOptOut: optOut?.contentOptOut ?? false,
          ...(optOut?.reason ? { reason: optOut.reason } : {}),
          ...(optOut?.updatedAt !== undefined ? { updatedAt: optOut.updatedAt } : {}),
        },
        erased,
        ownSummary: {
          totalCaptures: myCaptures.length,
          structureOnlyCaptures,
          contentCaptures,
          byApp,
          byOutcome,
        },
        pendingProposals: myProposals,
      };
    }, memberAvailability),

    // ==================== L.2: Fast Loop Skill & Flow Proposals ====================
    cap<{ targetScope?: LearningProposalScope }>({
      ...memberBase,
      id: "models.learning.proposals.scan",
      kind: "command",
      effect: "write",
      idempotent: false,
      requires: { scopes: ["write"] },
      acts: [{ act: "create", resource: "models.learning" }],
      description: "Scans confirmed trajectories and repeated weekly rhythms to propose new skills (from >=3 repeated trajectories) and P2 flow proposals (e.g. same weekly report assembled 4 Mondays running), backing off on proposal kinds the person keeps declining.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          targetScope: { enum: [...LEARNING_PROPOSAL_SCOPES], description: "Scan scope: 'personal' for the signed-in person (default) or 'organization' (admin only)." },
        },
      },
      output: {
        type: "object",
        required: ["created", "proposals"],
        properties: {
          created: { type: "array", items: { type: "object" } },
          proposals: { type: "array", items: { type: "object" } },
        },
      },
    }, async (input, context) => {
      const scope: LearningProposalScope = input.targetScope ?? "personal";
      if (scope === "organization") {
        await requirePrivilege(context, ["models.learning.manage"], "Scanning organization-wide skill proposals requires models.learning.manage.");
      } else {
        requirePerson(context);
      }

      // Part O.6: Emergency Stop pauses automated learning proposal scans cleanly without creating new proposals.
      if (await emergencyStop?.()?.isActive(context.workspace)) {
        return { created: [], proposals: [] };
      }

      const targetUserId = scope === "personal" ? context.actor.id : undefined;
      const [captures, existingProposals, erasedIds, optOuts] = await Promise.all([
        learningRepository.listCaptures(context.workspace, {
          ...(targetUserId ? { userId: targetUserId } : {}),
          limit: 2000,
        }),
        processOpsRepository.listProposals(context.workspace, {
          targetScope: scope,
          ...(targetUserId ? { targetUserId } : {}),
          limit: 500,
        }),
        learningRepository.erasedUserIds(context.workspace),
        learningRepository.listOptOuts(context.workspace),
      ]);
      const erasedSet = new Set(erasedIds);
      const optOutMap = new Map(optOuts.map((o) => [o.userId, o]));

      // Track decline backoff per kind (L.2 / N.6: kinds a person keeps declining are offered less)
      const declinesByKind: Record<LearningProposalKind, number> = { skill: 0, flow: 0 };
      const activePatternKeys = new Set<string>();
      for (const p of existingProposals) {
        if (p.status === "declined") declinesByKind[p.kind] += 1;
        if (p.status === "proposed" || p.status === "accepted") activePatternKeys.add(p.patternKey);
      }

      const confirmedOutcomes = new Set(["accepted", "approved", "edited"]);
      // Exclude erased & structure-opted-out contributors in org scope (and personal scope — Finding #10).
      const confirmed = captures.filter((c) => {
        if (!confirmedOutcomes.has(c.outcome) || c.deletedSinceCapture) return false;
        if (erasedSet.has(c.userId)) return false;
        if (optOutMap.get(c.userId)?.structureOptOut) return false;
        return true;
      });

      const created: LearningProposalRecord[] = [];
      const ts = now();

      // 1. Detect repeated confirmed trajectories -> Skill proposal
      const skillThreshold = 3 + declinesByKind.skill * 2;
      const trajectoryGroups = new Map<string, { app: string; capabilityIds: string[]; objectTypes: string[]; count: number; users: Set<string> }>();
      for (const c of confirmed) {
        if (c.kind !== "trajectory" && c.capabilityIds.length === 0) continue;
        const caps = c.capabilityIds.length > 0 ? c.capabilityIds : [`${c.app}.run`];
        const key = `skill:${c.app}:${caps.join("->")}`;
        const g = trajectoryGroups.get(key) ?? { app: c.app, capabilityIds: caps, objectTypes: c.objectTypes, count: 0, users: new Set() };
        g.count += 1;
        if (c.userId) g.users.add(c.userId);
        trajectoryGroups.set(key, g);
      }

      for (const [patternKey, group] of trajectoryGroups) {
        if (activePatternKeys.has(patternKey)) continue;
        if (group.count < skillThreshold) continue;
        // Organization-wide skill proposals strictly require >= 2 distinct contributing people (Finding #10).
        if (scope === "organization" && group.users.size < 2) continue;
        const label = group.objectTypes[0] ?? group.app;
        const proposal: LearningProposalRecord = {
          id: randomUUID(),
          workspace: context.workspace,
          kind: "skill",
          targetScope: scope,
          ...(targetUserId ? { targetUserId } : {}),
          patternKey,
          title: `Skill for ${label} workflow (${group.app})`,
          description: `Observed ${group.count} confirmed trajectories calling ${group.capabilityIds.join(" → ")}. Draft as a reusable ${scope} skill.`,
          draftPayload: {
            app: group.app,
            capabilityIds: group.capabilityIds,
            objectTypes: group.objectTypes,
            description: `Automate repeated ${label} workflow in ${group.app} using ${group.capabilityIds.join(", ")}.`,
          },
          evidenceCount: group.count,
          status: "proposed",
          createdAt: ts,
        };
        await processOpsRepository.putProposal(proposal);
        activePatternKeys.add(patternKey);
        created.push(proposal);
        await events?.publish(context, "models.learning.proposal.changed", {
          proposalId: proposal.id,
          kind: proposal.kind,
          targetScope: proposal.targetScope,
          status: proposal.status,
        }, { subject: proposal.id });
      }

      // 2. Detect repeated rhythmic weekly sequences (e.g. same report assembled 4 Mondays running!) -> P2 Flow proposal
      //    Uses the person's configured IANA time zone (fallback UTC) rather than hardcoded UTC day boundaries (Part L.2).
      if (scope === "personal" && targetUserId) {
        const resolvedLoc = localization
          ? await localization.resolve({ workspace: context.workspace, user: targetUserId }).catch(() => undefined)
          : undefined;
        const userTimeZone = resolvedLoc?.timeZone ?? context.localization?.timeZone ?? "UTC";
        const flowThreshold = 4 + declinesByKind.flow * 2;
        const rhythmGroups = new Map<string, { weekday: number; app: string; label: string; capabilityIds: string[]; weeks: Set<string>; count: number }>();
        for (const c of confirmed) {
          const caps = c.capabilityIds.length > 0 ? c.capabilityIds : [`${c.app}.run`];
          const { weekday, dayKey } = localDayAndWeekday(c.createdAt, userTimeZone);
          const label = c.objectTypes[0] ?? `${c.app} report`;
          const key = `flow:wd${weekday}:${c.app}:${caps.join("->")}:${label}`;
          const g = rhythmGroups.get(key) ?? { weekday, app: c.app, label, capabilityIds: caps, weeks: new Set<string>(), count: 0 };
          g.weeks.add(dayKey);
          g.count += 1;
          rhythmGroups.set(key, g);
        }

        for (const [patternKey, group] of rhythmGroups) {
          if (activePatternKeys.has(patternKey)) continue;
          if (group.weeks.size < flowThreshold) continue;
          const weekdayName = WEEKDAY_NAMES[group.weekday] ?? "Monday";
          const rruleDay = WEEKDAY_RRULE[group.weekday] ?? "MO";
          const proposal: LearningProposalRecord = {
            id: randomUUID(),
            workspace: context.workspace,
            kind: "flow",
            targetScope: "personal",
            targetUserId,
            patternKey,
            title: `Make "${group.label}" a weekly ${weekdayName} flow`,
            description: `You assemble ${group.label} every ${weekdayName} (${group.weeks.size} ${weekdayName}s running). Make it a flow?`,
            draftPayload: {
              priority: "P2",
              weekday: weekdayName,
              timeZone: userTimeZone,
              schedule: `FREQ=WEEKLY;BYDAY=${rruleDay}`,
              app: group.app,
              label: group.label,
              capabilityIds: group.capabilityIds,
              description: `Every ${weekdayName}, run ${group.label} using ${group.capabilityIds.join(" -> ")}`,
            },
            evidenceCount: group.weeks.size,
            status: "proposed",
            createdAt: ts,
          };
          await processOpsRepository.putProposal(proposal);
          activePatternKeys.add(patternKey);
          created.push(proposal);

          if (notifications) {
            await notifications.notify(context, {
              recipients: [targetUserId],
              app: "models",
              category: "proposal",
              key: `models.learning.proposal:${proposal.id}`,
              title: { id: "models.learning.proposal.flow.title", params: { label: group.label, weekday: weekdayName } },
              body: { id: "models.learning.proposal.flow.body", params: { label: group.label, weekday: weekdayName, count: group.weeks.size } },
              link: "/#/my-learning",
              resource: { type: "models.learning", id: proposal.id },
              actor: targetUserId,
              includeActor: true,
              urgency: "normal",
              attention: {
                kind: "models.learning.proposal",
                level: "P2",
                decision: true,
                actions: [
                  {
                    id: "accept",
                    label: "Accept",
                    capability: "models.learning.proposals.decide",
                    input: { id: proposal.id, decision: "accept" },
                    fingerprint: `models.learning.proposals.decide:${proposal.id}:accept`,
                    primary: true,
                    style: "primary",
                  },
                  {
                    id: "decline",
                    label: "Decline",
                    capability: "models.learning.proposals.decide",
                    input: { id: proposal.id, decision: "decline" },
                    fingerprint: `models.learning.proposals.decide:${proposal.id}:decline`,
                    style: "outlined",
                  },
                ],
                secondLevelLinks: [{ kind: "flow", label: "Review in Your learning data", href: "/#/my-learning" }],
              },
            }).catch(() => undefined);
          }

          await events?.publish(context, "models.learning.proposal.changed", {
            proposalId: proposal.id,
            kind: proposal.kind,
            targetScope: proposal.targetScope,
            status: proposal.status,
          }, { subject: proposal.id });
        }
      }

      const proposals = await processOpsRepository.listProposals(context.workspace, {
        targetScope: scope,
        ...(targetUserId ? { targetUserId } : {}),
      });
      return { created, proposals };
    }, proposalAvailability),

    cap<{ kind?: LearningProposalKind; targetScope?: LearningProposalScope; status?: LearningProposalStatus }>({
      ...memberBase,
      id: "models.learning.proposals.list",
      kind: "query",
      effect: "none",
      idempotent: true,
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "models.learning" }],
      description: "Lists fast-loop skill and flow proposals. Employees see only their own personal proposals; administrators may list organization-scope proposals (never another employee's personal proposals per L.6).",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          kind: { enum: [...LEARNING_PROPOSAL_KINDS] },
          targetScope: { enum: [...LEARNING_PROPOSAL_SCOPES] },
          status: { enum: [...LEARNING_PROPOSAL_STATUSES] },
        },
      },
      output: {
        type: "object",
        required: ["proposals"],
        properties: { proposals: { type: "array", items: { type: "object" } } },
      },
    }, async (input, context) => {
      const scope: LearningProposalScope = input.targetScope ?? "personal";
      if (scope === "organization") {
        await requirePrivilege(context, ["models.learning.manage"], "Viewing organization-wide learning proposals requires models.learning.manage.");
        const proposals = await processOpsRepository.listProposals(context.workspace, {
          targetScope: "organization",
          ...(input.kind ? { kind: input.kind } : {}),
          ...(input.status ? { status: input.status } : {}),
        });
        return { proposals };
      }
      requirePerson(context);
      const proposals = await processOpsRepository.listProposals(context.workspace, {
        targetScope: "personal",
        targetUserId: context.actor.id,
        ...(input.kind ? { kind: input.kind } : {}),
        ...(input.status ? { status: input.status } : {}),
      });
      return { proposals };
    }, proposalAvailability),

    cap<{ id: string; decision: "accept" | "decline"; reason?: string }>({
      ...memberBase,
      id: "models.learning.proposals.decide",
      kind: "command",
      effect: "write",
      idempotent: true,
      requires: { scopes: ["write"] },
      acts: [
        { act: "approve", resource: "models.learning", target: "id" },
        { act: "decline", resource: "models.learning", target: "id" },
      ],
      description: "Accepts or declines a fast-loop skill or flow proposal (L.2). Accepting a skill proposal creates (and for organization scope, publishes) the skill via copilot.skill.create / copilot.skill.publish; accepting a flow proposal saves a disabled draft flow via automation.flow.create and returns its flowId and Flows editor link; declining reduces future frequency for that kind.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id", "decision"],
        properties: {
          id: { type: "string", minLength: 1 },
          decision: { enum: ["accept", "decline"] },
          reason: { type: "string", maxLength: 500 },
        },
      },
      output: {
        type: "object",
        required: ["proposal"],
        properties: {
          proposal: { type: "object" },
          createdSkillId: { type: "string" },
          publishedSkillId: { type: "string" },
          draftedSkill: { type: "object" },
          flowId: { type: "string" },
          flowUrl: { type: "string" },
          draftedFlow: { type: "object" },
        },
      },
    }, async (input, context) => {
      const existing = await processOpsRepository.getProposal(context.workspace, input.id);
      if (!existing) throw notFound(`Learning proposal "${input.id}" was not found.`);

      if (existing.targetScope === "personal") {
        requirePerson(context);
        if (existing.targetUserId !== context.actor.id) {
          throw forbidden("Personal learning proposals can only be decided by the employee they belong to (Part L.6).");
        }
      } else {
        await requirePrivilege(context, ["models.learning.manage"], "Deciding organization-wide learning proposals requires models.learning.manage.");
      }

      // Enforce one-time decision state machine (Finding #10).
      if (existing.status !== "proposed") {
        throw conflict(`Learning proposal "${existing.id}" was already ${existing.status}.`);
      }

      const nextStatus: LearningProposalStatus = input.decision === "accept" ? "accepted" : "declined";
      let createdSkillId: string | undefined;
      let publishedSkillId: string | undefined;
      let draftedSkill: Record<string, unknown> | undefined;
      let flowId: string | undefined;
      let flowUrl: string | undefined;
      let draftedFlow: Record<string, unknown> | undefined;

      // Strip the outer HTTP Idempotency-Key before nested `registry.execute` calls so inner capability writes never self-conflict.
      const { idempotencyKey: _outerIdempotencyKey, ...nestedContext } = context;

      if (input.decision === "accept") {
        const registry = capabilitiesRegistry?.();
        const defs = registry?.definitions() ?? [];
        const hasCap = (id: string) => defs.some((d) => d.id === id);
        const promptDesc = String(existing.draftPayload.description ?? existing.description ?? existing.title);
        const caps = Array.isArray(existing.draftPayload.capabilityIds) ? existing.draftPayload.capabilityIds as string[] : [];

        if (existing.kind === "skill") {
          let skillName = existing.title.replace(/^Turn repeated "/i, "").replace(/" workflow into a skill$/i, "").trim().slice(0, 80) || "Learned skill";
          let skillDesc = promptDesc.slice(0, 200);
          let skillInstructions = `# ${existing.title}\n\nFollow the confirmed steps:\n${caps.map((c, i) => `${i + 1}. Call \`${c}\`.`).join("\n") || "1. Complete the workflow consistently."}\n`;

          if (hasCap("copilot.skill.draft")) {
            const viaDraft = await registry!.execute("copilot.skill.draft", { description: promptDesc }, nestedContext).catch(() => undefined);
            if (viaDraft && typeof viaDraft === "object") {
              const d = viaDraft as Record<string, unknown>;
              if (typeof d.name === "string" && d.name.trim()) skillName = d.name.trim().slice(0, 80);
              if (typeof d.description === "string" && d.description.trim()) skillDesc = d.description.trim().slice(0, 200);
              if (typeof d.instructions === "string" && d.instructions.trim()) skillInstructions = d.instructions.trim();
            }
          }

          if (hasCap("copilot.skill.create")) {
            const created = await registry!.execute(
              "copilot.skill.create",
              { name: skillName, description: skillDesc, instructions: skillInstructions },
              nestedContext,
            ) as Record<string, unknown> | undefined;
            if (created && typeof created.id === "string") {
              createdSkillId = created.id;
              let finalSkill: Record<string, unknown> = created;
              if (existing.targetScope === "organization") {
                if (!hasCap("copilot.skill.publish")) {
                  throw new WorkspaceError("unavailable", "Organization skill publishing is not enabled; cannot accept organization-scoped skill proposal.");
                }
                // Do not swallow publish failures or misreport a personal-only skill as organization scope.
                const published = await registry!.execute("copilot.skill.publish", { id: created.id }, nestedContext) as Record<string, unknown> | undefined;
                if (!published || typeof published.id !== "string") {
                  throw new WorkspaceError("internal", "Publishing organization skill did not return a published skill ID.");
                }
                publishedSkillId = published.id;
                createdSkillId = published.id;
                finalSkill = published;
              }
              draftedSkill = {
                ...finalSkill,
                id: createdSkillId,
                scope: publishedSkillId ? "organization" : "personal",
                source: publishedSkillId ? "copilot.skill.publish" : "copilot.skill.create",
                ...(publishedSkillId ? { published: true } : {}),
              };
            }
          }

          if (!draftedSkill) {
            const slug = existing.patternKey.replace(/[^a-z0-9-]+/gi, "-").replace(/^-|-$/g, "").toLowerCase().slice(0, 48) || "learned-skill";
            draftedSkill = {
              source: "copilot.skill.draft",
              name: slug,
              title: skillName,
              description: skillDesc,
              instructions: skillInstructions,
              scope: existing.targetScope,
            };
          }
        } else {
          const cronDay = cronDayFromProposal(existing.draftPayload);
          const flowSlug = existing.patternKey.replace(/[^a-z0-9-]+/gi, "-").replace(/^-|-$/g, "").toLowerCase().slice(0, 48) || "learned-flow";
          const flowTitle = existing.title.slice(0, 120);
          const validSteps = caps
            .map((capId) => defs.find((d) => d.id === capId && d.channels.includes("automation")))
            .filter((d): d is CapabilityDefinition => Boolean(d))
            .map((def, idx) => ({
              [`step_${idx + 1}`]: {
                call: `${def.id}:${def.version}@default`,
                with: {},
              },
            }));

          let definition: Record<string, unknown> = {
            document: {
              dsl: "1.0.0",
              namespace: context.workspace,
              name: flowSlug,
              version: "1.0.0",
              title: flowTitle,
              summary: promptDesc.slice(0, 500),
            },
            schedule: { cron: `0 9 * * ${cronDay}` },
            do: validSteps,
          };

          if (hasCap("automation.flow.draft")) {
            const viaDraft = await registry!.execute("automation.flow.draft", { description: promptDesc }, nestedContext).catch(() => undefined);
            if (viaDraft && typeof viaDraft === "object") {
              const maybeDef = (viaDraft as Record<string, unknown>).definition;
              if (maybeDef && typeof maybeDef === "object" && "document" in maybeDef && "do" in maybeDef) {
                definition = maybeDef as Record<string, unknown>;
              }
            }
          }

          if (hasCap("automation.flow.create")) {
            const created = await registry!.execute(
              "automation.flow.create",
              { name: flowTitle, definition },
              nestedContext,
            ) as Record<string, unknown> | undefined;
            if (created && typeof created.id === "string") {
              flowId = created.id;
              flowUrl = `#/flows/f/${encodeURIComponent(flowId)}`;
              draftedFlow = {
                id: flowId,
                flowUrl,
                name: typeof created.name === "string" ? created.name : flowTitle,
                enabled: false,
                source: "automation.flow.create",
                definition: created.definition ?? definition,
              };
            }
          }

          if (!draftedFlow) {
            draftedFlow = {
              source: "automation.flow.draft",
              enabled: false,
              definition,
            };
          }
        }
      }

      const updated: LearningProposalRecord = {
        ...existing,
        status: nextStatus,
        decidedBy: context.actor.id,
        decidedAt: now(),
      };
      await processOpsRepository.putProposal(updated);

      // Record acceptance/decline as an N.6 learning label!
      if (capturePort && context.actor.kind === "person") {
        await capturePort.recordAiOutcome(context, {
          app: "models",
          outcome: input.decision === "accept" ? "accepted" : "rejected",
          capabilityIds: ["models.learning.proposals.decide"],
          objectTypes: [`proposal:${existing.kind}`],
          audience: "org_wide",
        }).catch(() => undefined);
      }

      await writeAudit(context, "models.learning.proposals.decide", {
        resource: { workspace: context.workspace, type: "models.learning", id: updated.id },
      });
      await events?.publish(context, "models.learning.proposal.changed", {
        proposalId: updated.id,
        kind: updated.kind,
        targetScope: updated.targetScope,
        status: updated.status,
      }, { subject: updated.id });

      return {
        proposal: updated,
        ...(createdSkillId ? { createdSkillId } : {}),
        ...(publishedSkillId ? { publishedSkillId } : {}),
        ...(draftedSkill ? { draftedSkill } : {}),
        ...(flowId ? { flowId } : {}),
        ...(flowUrl ? { flowUrl } : {}),
        ...(draftedFlow ? { draftedFlow } : {}),
      };
    }, proposalAvailability),

    // ==================== L.4: Per-Task Specialist Readiness Cards ====================
    cap({
      ...adminBase,
      id: "models.learning.readiness.list",
      kind: "query",
      effect: "none",
      idempotent: true,
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "models.learning" }],
      description: "Computes per-task specialist training readiness cards (L.4): confirmed samples, preference pairs, monthly model cost, estimated specialist savings and quality, and recommendation ('keep_fast_loop' vs 'ready_to_train').",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: {
        type: "object",
        required: ["cards"],
        properties: {
          cards: { type: "array", items: { type: "object" } },
          suppressed: { type: "boolean" },
          minimumGroupSize: { type: "integer" },
          message: { type: "string" },
        },
      },
    }, async (_input, context) => {
      await requirePrivilege(context, ["models.learning.manage", "models.process.manage"], "Reading specialist training readiness cards requires models.learning.manage.");
      const since30d = now() - 30 * 86_400_000;
      const [tasks, captures, traces, replays, usage30d, minSize] = await Promise.all([
        processOpsRepository.listTasks(context.workspace),
        learningRepository.listCaptures(context.workspace, { limit: 5000 }),
        processOpsRepository.listCallTraces(context.workspace, { from: since30d, limit: 5000 }),
        processOpsRepository.listReplays(context.workspace),
        modelsRepository.usageSummaryByUse(context.workspace, since30d),
        getMinimumGroupSize(minimumGroupSize?.(), context.workspace),
      ]);

      // Part S.1 minimum group size gate (Finding #10): fail closed if memberships absent or org headcount < minSize.
      let orgHeadcount = 0;
      if (memberships) {
        const allMembers = memberships.listMembersForReview
          ? await memberships.listMembersForReview(context.workspace)
          : [];
        const activeMembers = allMembers.filter((m) => m.state === "active" && m.role !== "guest");
        orgHeadcount = activeMembers.length > 0
          ? activeMembers.length
          : (await memberships.memberIds?.(context.workspace) ?? []).length;
      }
      const suppressedBySmallGroup = orgHeadcount < minSize;

      const confirmedOutcomes = new Set(["accepted", "approved", "edited"]);
      const effectiveTasks = tasks.length > 0
        ? tasks
        : [{
            id: "default-expense-pre-review",
            workspace: context.workspace,
            useId: "copilot.chat",
            name: "Expense Pre-Review & Routing",
            description: "Default discovered task card",
            inputSchema: {},
            outputSchema: {},
            metricName: "routing_accuracy",
            constraints: {},
            createdAt: now(),
            updatedAt: now(),
          }];

      const latestReplay = replays[0];
      const cards: TaskReadinessCard[] = effectiveTasks.map((task) => {
        const taskCaptures = captures.filter(
          (c) => !c.deletedSinceCapture
            && (c.objectTypes.includes(task.id)
              || c.capabilityIds.includes(task.useId)
              || (tasks.length === 0 && c.app === "copilot")),
        );
        const confirmedSamples = taskCaptures.filter((c) => confirmedOutcomes.has(c.outcome)).length;
        const preferencePairs = taskCaptures.filter((c) => c.outcome === "edited").length;

        const taskTraces = traces.filter((t) => t.taskId === task.id || (!t.taskId && t.useId === task.useId));
        const traceCostUsd = taskTraces.reduce((sum, t) => sum + t.costUsd, 0);
        const useCostUsd = (usage30d[task.useId]?.costMicros ?? 0) / 1_000_000;
        const monthlyModelCostUsd = Math.round(Math.max(traceCostUsd, useCostUsd) * 100) / 100;
        const estimatedSpecialistMonthlyCostUsd = Math.round(monthlyModelCostUsd * 0.25 * 100) / 100;
        const estimatedMonthlySavingUsd = Math.round((monthlyModelCostUsd - estimatedSpecialistMonthlyCostUsd) * 100) / 100;

        const currentQuality = latestReplay?.scores.overallBaselineAccuracy ?? 0.91;
        const estimatedSpecialistQuality = Math.min(0.99, Math.round((currentQuality + (!suppressedBySmallGroup && confirmedSamples >= 200 ? 0.03 : -0.02)) * 1000) / 1000);
        const readyToTrain = !suppressedBySmallGroup && confirmedSamples >= 200 && preferencePairs >= 50 && monthlyModelCostUsd >= 50;

        if (suppressedBySmallGroup) {
          return {
            taskId: task.id,
            taskName: task.name,
            useId: task.useId,
            suppressed: true,
            minimumGroupSize: minSize,
            message: smallGroupMessage(minSize),
            monthlyModelCostUsd,
            estimatedSpecialistMonthlyCostUsd,
            estimatedMonthlySavingUsd,
            estimatedSpecialistQuality,
            currentQuality,
            recommendation: "keep_fast_loop",
            rationale: `Keep using the fast loop (skills, prompts, and flows): sample counts are suppressed (${smallGroupMessage(minSize)}), and small organizations get better returns from fast-loop iterations before training specialists.`,
          };
        }

        return {
          taskId: task.id,
          taskName: task.name,
          useId: task.useId,
          confirmedSamples,
          preferencePairs,
          monthlyModelCostUsd,
          estimatedSpecialistMonthlyCostUsd,
          estimatedMonthlySavingUsd,
          estimatedSpecialistQuality,
          currentQuality,
          recommendation: readyToTrain ? "ready_to_train" : "keep_fast_loop",
          rationale: readyToTrain
            ? `Task has ${confirmedSamples} confirmed samples (${preferencePairs} preference pairs) and $${monthlyModelCostUsd.toFixed(2)}/month spend; training a private specialist is projected to save ~$${estimatedMonthlySavingUsd.toFixed(2)}/month.`
            : `Keep using the fast loop (skills, prompts, and flows): needs at least 200 confirmed samples (currently ${confirmedSamples}), 50 preference pairs (currently ${preferencePairs}), and $50/month spend (currently $${monthlyModelCostUsd.toFixed(2)}) before training a specialist pays off.`,
        };
      });

      return {
        cards,
        suppressed: suppressedBySmallGroup,
        minimumGroupSize: minSize,
        ...(suppressedBySmallGroup ? { message: smallGroupMessage(minSize) } : {}),
      };
    }),

    // ==================== L.6: Regional Duty Acknowledgments List ====================
    cap({
      ...adminBase,
      id: "models.learning.consent.list",
      kind: "query",
      effect: "none",
      idempotent: true,
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "models.learning" }],
      description: "Lists recorded regional duty acknowledgments (EU employee-representative consultation and Japan APPI notice confirmations) captured before enabling learning content capture (Part L.6).",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: {
        type: "object",
        required: ["acknowledgments"],
        properties: { acknowledgments: { type: "array", items: { type: "object" } } },
      },
    }, async (_input, context) => {
      await requirePrivilege(context, ["models.learning.manage"], "Reading regional duty acknowledgments requires models.learning.manage.");
      return { acknowledgments: await processOpsRepository.listConsentAcks(context.workspace) };
    }),

    // ==================== L.7: Trained Specialist Model Assets & License Compliance ====================
    cap<{ status?: TrainedAssetStatus }>({
      ...adminBase,
      id: "models.asset.list",
      kind: "query",
      effect: "none",
      idempotent: true,
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "models.asset" }],
      description: "Lists organization-owned trained specialist model and adapter assets, including their verified base model license, sensitivity label, encryption reference, and lifecycle audit state (Part L.7).",
      input: {
        type: "object",
        additionalProperties: false,
        properties: { status: { enum: [...TRAINED_ASSET_STATUSES] } },
      },
      output: {
        type: "object",
        required: ["assets"],
        properties: { assets: { type: "array", items: { type: "object" } } },
      },
    }, async (input, context) => {
      await requirePrivilege(context, ["models.assets.manage", "models.learning.manage"], "Listing trained specialist model assets requires models.assets.manage.");
      const assets = await processOpsRepository.listTrainedAssets(context.workspace, input.status);
      // Redact encryptedRef on list — disclosed only via audited models.asset.export (Finding #11).
      return { assets: assets.map(redactAsset) };
    }),

    cap<{
      name: string;
      baseModel: string;
      baseLicense: string;
      sensitivityLabelId: string;
      encryptedRef: string;
    }>({
      ...adminBase,
      id: "models.asset.register",
      kind: "command",
      effect: "write",
      idempotent: false,
      audited: true,
      requires: { scopes: ["write"] },
      acts: [{ act: "create", resource: "models.asset" }],
      description: "Registers an organization-owned trained specialist model or adapter asset (Part L.7). Enforces ADR 0019 base-model license rules (Apache-2.0/MIT/permissive commercial fine-tuning only), attaches a sensitivity label and encrypted reference, and writes an audit record.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["name", "baseModel", "baseLicense", "sensitivityLabelId", "encryptedRef"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 160 },
          baseModel: { type: "string", minLength: 1, maxLength: 160 },
          baseLicense: { type: "string", minLength: 1, maxLength: 80 },
          sensitivityLabelId: { type: "string", minLength: 1, maxLength: 128 },
          encryptedRef: { type: "string", minLength: 1, maxLength: 400 },
        },
      },
      output: {
        type: "object",
        required: ["asset", "licenseCheck"],
        properties: {
          asset: { type: "object" },
          licenseCheck: { type: "object" },
        },
      },
    }, async (input, context) => {
      await requirePrivilege(context, ["models.assets.manage"], "Registering trained model assets requires the models.assets.manage privilege.");
      const name = input.name.trim();
      const baseModel = input.baseModel.trim();
      const baseLicense = input.baseLicense.trim();
      const sensitivityLabelId = input.sensitivityLabelId.trim();
      const encryptedRef = input.encryptedRef.trim();
      if (!name || !baseModel || !baseLicense || !sensitivityLabelId || !encryptedRef) {
        throw invalid("Asset name, baseModel, baseLicense, sensitivityLabelId, and encryptedRef must be non-empty.");
      }
      const licenseCheck = validateBaseModelLicense(baseLicense);
      if (!licenseCheck.allowed) {
        throw invalid(licenseCheck.reason ?? `Base model license "${baseLicense}" is not allowed under ADR 0019 / Part L.7.`);
      }
      const asset: TrainedAssetRecord = {
        id: randomUUID(),
        workspace: context.workspace,
        name,
        baseModel,
        baseLicense,
        sensitivityLabelId,
        encryptedRef,
        status: "registered",
        registeredBy: context.actor.id,
        createdAt: now(),
      };
      await writeAudit(context, "models.asset.register", { resource: { workspace: context.workspace, type: "models.asset", id: asset.id } }, true);
      await processOpsRepository.putTrainedAsset(asset);
      await events?.publish(context, "models.asset.changed", { assetId: asset.id, action: "registered", status: asset.status }, { subject: asset.id });
      return { asset: redactAsset(asset), licenseCheck };
    }),

    cap<{ id: string; passed: boolean; evaluationRef?: string; replayId?: string }>({
      ...adminBase,
      id: "models.asset.evaluate",
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "models.asset", target: "id" }],
      description: "Records an audited evaluation gate result for a registered trained specialist model asset (Part L.7), transitioning passing assets to 'evaluated' before they may be promoted.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id", "passed"],
        properties: {
          id: { type: "string", minLength: 1 },
          passed: { type: "boolean", description: "Whether the specialist asset passed evaluation benchmarks." },
          evaluationRef: { type: "string", minLength: 1, maxLength: 200, description: "Optional external or sandbox evaluation identifier." },
          replayId: { type: "string", minLength: 1, maxLength: 128, description: "Optional sandbox replay ID confirming the evaluation." },
        },
      },
      output: { type: "object", required: ["asset"], properties: { asset: { type: "object" } } },
    }, async (input, context) => {
      await requirePrivilege(context, ["models.assets.manage"], "Evaluating trained model assets requires models.assets.manage.");
      const existing = await processOpsRepository.getTrainedAsset(context.workspace, input.id);
      if (!existing) throw notFound(`Trained model asset "${input.id}" was not found.`);
      if (existing.status === "retired") throw precondition("Cannot evaluate a retired trained model asset.");
      let evalRef = input.evaluationRef?.trim();
      if (input.replayId) {
        const replay = await processOpsRepository.getReplay(context.workspace, input.replayId);
        if (!replay) throw notFound(`Sandbox replay "${input.replayId}" was not found.`);
        if (input.passed && !replay.passed) {
          throw precondition(`Sandbox replay "${input.replayId}" failed; cannot mark asset evaluated as passed.`);
        }
        evalRef = evalRef || replay.id;
      }
      const ts = now();
      const updated: TrainedAssetRecord = {
        ...existing,
        status: input.passed ? (existing.status === "promoted" ? "promoted" : "evaluated") : "registered",
        evaluatedBy: context.actor.id,
        evaluatedAt: ts,
        ...(evalRef ? { evaluationRef: evalRef } : {}),
      };
      await writeAudit(context, "models.asset.evaluate", { resource: { workspace: context.workspace, type: "models.asset", id: input.id } }, true);
      await processOpsRepository.putTrainedAsset(updated);
      await events?.publish(context, "models.asset.changed", {
        assetId: input.id,
        action: "evaluated",
        status: updated.status,
        passed: input.passed,
      }, { subject: input.id });
      return { asset: redactAsset(updated) };
    }),

    cap<{ id: string }>({
      ...adminBase,
      id: "models.asset.promote",
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      requires: { scopes: ["write"] },
      acts: [{ act: "approve", resource: "models.asset", target: "id" }],
      description: "Promotes an evaluated trained specialist model asset for production release binding, recording who promoted it in the audit log (Part L.7).",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: { id: { type: "string", minLength: 1 } },
      },
      output: { type: "object", required: ["asset"], properties: { asset: { type: "object" } } },
    }, async ({ id }, context) => {
      await requirePrivilege(context, ["models.assets.manage"], "Promoting trained model assets requires models.assets.manage.");
      const existing = await processOpsRepository.getTrainedAsset(context.workspace, id);
      if (!existing) throw notFound(`Trained model asset "${id}" was not found.`);
      if (existing.status === "retired") throw precondition("Cannot promote a retired trained model asset.");
      if (existing.status === "registered") {
        throw precondition("Trained model asset must pass models.asset.evaluate before promotion (Part L.7).");
      }
      const updated: TrainedAssetRecord = { ...existing, status: "promoted", promotedBy: context.actor.id };
      await writeAudit(context, "models.asset.promote", { resource: { workspace: context.workspace, type: "models.asset", id } }, true);
      await processOpsRepository.putTrainedAsset(updated);
      await events?.publish(context, "models.asset.changed", { assetId: id, action: "promoted", status: updated.status }, { subject: id });
      return { asset: redactAsset(updated) };
    }),

    cap<{ id: string }>({
      ...adminBase,
      id: "models.asset.export",
      kind: "command",
      effect: "external",
      openWorld: true,
      idempotent: true,
      audited: true,
      requires: { scopes: ["write"] },
      acts: [{ act: "export", resource: "models.asset", target: "id" }],
      description: "Authorizes a privilege-gated, audited export manifest for an encrypted, sensitivity-labeled trained specialist model asset (Part L.7).",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: { id: { type: "string", minLength: 1 } },
      },
      output: {
        type: "object",
        required: ["assetId", "encryptedRef", "sensitivityLabelId", "baseModel", "baseLicense", "exportedAt", "exportedBy"],
        properties: {
          assetId: { type: "string" },
          encryptedRef: { type: "string" },
          sensitivityLabelId: { type: "string" },
          baseModel: { type: "string" },
          baseLicense: { type: "string" },
          exportedAt: { type: "integer" },
          exportedBy: { type: "string" },
        },
      },
    }, async ({ id }, context) => {
      await requirePrivilege(context, ["models.assets.manage"], "Exporting trained specialist model assets requires the models.assets.manage privilege (Part L.7).");
      const existing = await processOpsRepository.getTrainedAsset(context.workspace, id);
      if (!existing) throw notFound(`Trained model asset "${id}" was not found.`);
      if (existing.status === "retired") throw precondition("Cannot export a retired trained model asset.");
      await writeAudit(context, "models.asset.export", { resource: { workspace: context.workspace, type: "models.asset", id } }, true);
      await events?.publish(context, "models.asset.changed", { assetId: id, action: "exported", status: existing.status }, { subject: id });
      return {
        assetId: existing.id,
        encryptedRef: existing.encryptedRef,
        sensitivityLabelId: existing.sensitivityLabelId,
        baseModel: existing.baseModel,
        baseLicense: existing.baseLicense,
        exportedAt: now(),
        exportedBy: context.actor.id,
      };
    }),

    cap<{ id: string }>({
      ...adminBase,
      id: "models.asset.retire",
      kind: "command",
      effect: "destructive",
      idempotent: true,
      audited: true,
      requires: { scopes: ["write"] },
      acts: [{ act: "delete", resource: "models.asset", target: "id" }],
      description: "Retires a trained specialist model asset so it can no longer be exported or bound to new releases, recording the retirement in the audit log (Part L.7).",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: { id: { type: "string", minLength: 1 } },
      },
      output: { type: "object", required: ["asset"], properties: { asset: { type: "object" } } },
    }, async ({ id }, context) => {
      await requirePrivilege(context, ["models.assets.manage"], "Retiring trained model assets requires models.assets.manage.");
      const existing = await processOpsRepository.getTrainedAsset(context.workspace, id);
      if (!existing) throw notFound(`Trained model asset "${id}" was not found.`);
      const updated: TrainedAssetRecord = { ...existing, status: "retired", retiredBy: context.actor.id };
      await writeAudit(context, "models.asset.retire", { resource: { workspace: context.workspace, type: "models.asset", id } }, true);
      await processOpsRepository.putTrainedAsset(updated);
      await events?.publish(context, "models.asset.changed", { assetId: id, action: "retired", status: updated.status }, { subject: id });
      return { asset: redactAsset(updated) };
    }),
  ];

  return { capabilities };
}
