import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  ADMIN_EMERGENCY_STOP_RESOURCE,
  ADMIN_INCIDENT_RESOURCE,
  ADMIN_PATROL_RESOURCE,
  aiopsCapabilities,
  aiopsEvents,
  DEFAULT_CORRELATION_WINDOW_MS,
  EMERGENCY_STOP_ROUTE,
  RUNBOOK_REVISION_FAILURE_RATIO,
  RUNBOOK_REVISION_MIN_FAILURES,
  type CorrelateSignalsResult,
  type EmergencyStopState,
  type Incident,
  type IncidentActionRecord,
  type IncidentDiagnosisResult,
  type IncidentEvidenceItem,
  type IncidentRemediationResult,
  type IncidentSeverity,
  type IncidentSignalInput,
  type IncidentState,
  type IncidentTimelineEntry,
  type OpsRunbookSkillId,
  type PatrolCheckResult,
  type PatrolPrediction,
  type PatrolRun,
  type RemediationStepProposal,
  type RunbookEffectivenessStat,
  type SettingExplanation,
  type SettingExplanationLayer,
} from "@open-workspace/core/aiops";
import { privilegeCoversSettingKey } from "@open-workspace/core/admin-roles";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventEnvelope } from "@open-workspace/core/event";
import { administers } from "@open-workspace/core/organization";
import {
  grantedAdminPrivilege,
  isUnrestrictedOrgAdmin,
  type AdminPrivilegeService,
} from "@open-workspace/server-core/admin-roles";
import type {
  AiopsAutomationHealthPort,
  AiopsBackupStatusPort,
  AiopsModelsHealthPort,
  AiopsRepository,
  AiopsSignalIngestionPort,
  EmergencyStopPort,
} from "@open-workspace/server-core/aiops";
import { noteAudit, recordedFirst, Unrecorded, type AuditRepository } from "@open-workspace/server-core/audit";
import { agentCall } from "@open-workspace/server-core/agents";
import { askedInPerson, verifiedConfirmationOf, type Capability, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { fingerprintOf } from "@open-workspace/server-core/idempotency";
import { placesOf, type ConfigContext, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { isModelConfigured, type ModelService } from "@open-workspace/server-core/models";
import type { MonitoringHealthProvider, MonitoringHealthSnapshot } from "@open-workspace/server-core/monitoring";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { Tasks } from "@open-workspace/server-core/tasks";
import { classifySignal, higherSeverity, runbookRegistry } from "./aiops-runbooks.ts";

/*
 * Part O AIOps Service (BP63):
 * - Correlated operational incidents with privilege-based routing via `ADMIN_PRIVILEGES.whoCan`
 * - Read-only runbook diagnosis + human-confirmed remediation with post-action verification & runbook stats
 * - Daily operational patrol & linear disk-full date projections
 * - Organization-wide Emergency Stop (Super admin & Security role only, audited with `recordedFirst`)
 * - Rich Admin setting explanation (`admin.context.explainSetting`)
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_SIGNAL_PAYLOAD_BYTES = 8 * 1024;
const MAX_PROJECTION_DAYS = 3650;

function assertBoundedSignalPayload(signal: IncidentSignalInput): void {
  if (signal.metrics !== undefined) {
    const bytes = Buffer.byteLength(JSON.stringify(signal.metrics), "utf8");
    if (bytes > MAX_SIGNAL_PAYLOAD_BYTES) {
      throw new WorkspaceError("invalid_input", `Signal metrics exceed the ${MAX_SIGNAL_PAYLOAD_BYTES}-byte limit.`);
    }
  }
  if (signal.details !== undefined) {
    const bytes = Buffer.byteLength(JSON.stringify(signal.details), "utf8");
    if (bytes > MAX_SIGNAL_PAYLOAD_BYTES) {
      throw new WorkspaceError("invalid_input", `Signal details exceed the ${MAX_SIGNAL_PAYLOAD_BYTES}-byte limit.`);
    }
  }
}

const aiopsNotificationCatalog = {
  "en-US": {
    "admin.notify.incident.opened": "Operational incident ({severity}): {title}",
    "admin.notify.incident.openedBody": "Component {component} — routed to holders of {privilege}. Open Admin Alert Center to diagnose.",
    "admin.notify.patrol.prediction": "Operational prediction ({severity}): {title}",
    "admin.notify.patrol.predictionBody": "{summary}",
    "admin.notify.emergencyStop.activated": "P0: Organization Emergency Stop activated",
    "admin.notify.emergencyStop.activatedBody": "Activated by {actor}: {reason}. Proactive Workspace Agent wakes and automatic AIOps remediations are paused.",
    "admin.notify.emergencyStop.lifted": "Organization Emergency Stop lifted",
    "admin.notify.emergencyStop.liftedBody": "Lifted by {actor}{note}. Proactive Workspace Agent wakes and AIOps patrols may resume.",
  },
  "zh-CN": {
    "admin.notify.incident.opened": "运维事件（{severity}）：{title}",
    "admin.notify.incident.openedBody": "受影响组件 {component} — 已按权限 {privilege} 定向路由。请在管理控制台警报中心查看诊断。",
    "admin.notify.patrol.prediction": "运维预测预警（{severity}）：{title}",
    "admin.notify.patrol.predictionBody": "{summary}",
    "admin.notify.emergencyStop.activated": "P0：组织级紧急停止已启动",
    "admin.notify.emergencyStop.activatedBody": "由 {actor} 启动：{reason}。主动工作区助手唤醒与自动运维修复已暂停。",
    "admin.notify.emergencyStop.lifted": "组织级紧急停止已解除",
    "admin.notify.emergencyStop.liftedBody": "由 {actor} 解除{note}。主动工作区助手唤醒与每日巡检可恢复运行。",
  },
};

function systemContext(workspace: string, correlationId?: string): ExecutionContext {
  return {
    workspace,
    actor: SYSTEM_ACTOR,
    scopes: ["read", "write", "admin"],
    channel: "automation",
    requestId: randomUUID(),
    ...(correlationId ? { correlationId } : {}),
  };
}

export interface AiopsPostVerifyProbeInput {
  incident: Incident;
  step: RemediationStepProposal;
  beforeSnapshot?: MonitoringHealthSnapshot;
  executionResult?: unknown;
  executionError?: string;
}

export interface AiopsServiceOptions {
  repository?: AiopsRepository;
  adminPrivileges?: AdminPrivilegeService;
  configuration: ConfigurationService;
  events?: Events;
  notifications?: Notifications;
  memberships?: Memberships;
  monitoring?: MonitoringHealthProvider;
  audit?: AuditRepository;
  capabilities?: () => CapabilityRegistry | undefined;
  tasks?: Tasks;
  backupStatus?: AiopsBackupStatusPort;
  automationHealth?: () => AiopsAutomationHealthPort | undefined;
  modelsHealth?: () => AiopsModelsHealthPort | undefined;
  models?: () => ModelService | undefined;
  testing?: boolean;
  /** Optional deterministic probe hook for unit tests; omitted in runtime so real live probes execute. */
  postVerifyProbe?: (input: AiopsPostVerifyProbeInput) => Promise<{ verified: boolean; summary: string }>;
  now?: () => number;
}

export function aiopsService(options: AiopsServiceOptions): {
  capabilities: Capability[];
  emergencyStopPort: EmergencyStopPort;
  signalIngestionPort: AiopsSignalIngestionPort;
  runScheduledPatrol(): Promise<{ ran: number; skipped: number }>;
  serve(app: FastifyInstance, allow: ServerContext["allow"]): void;
} {
  const {
    repository, adminPrivileges, configuration, events, notifications, memberships, monitoring, audit,
    capabilities: capabilitiesProvider, tasks, backupStatus, automationHealth, modelsHealth, models, testing, postVerifyProbe,
  } = options;
  const now = options.now ?? Date.now;

  // Register localized notification templates for incident & patrol routing (K3 + O.6).
  notifications?.catalog("admin", aiopsNotificationCatalog);

  function requireRepo(): AiopsRepository {
    if (!repository) {
      throw new WorkspaceError("not_configured", "AIOps storage is not configured on this server.");
    }
    return repository;
  }

  async function readEmergencyStop(workspaceId: string): Promise<EmergencyStopState> {
    if (!repository) return { workspaceId, active: false, updatedAt: 0 };
    const stored = await repository.getEmergencyStop(workspaceId);
    return stored ?? { workspaceId, active: false, updatedAt: 0 };
  }

  const emergencyStopPort: EmergencyStopPort = {
    async isActive(workspaceId: string): Promise<boolean> {
      return (await readEmergencyStop(workspaceId)).active;
    },
    get: readEmergencyStop,
  };

  /**
   * Resolves the effective declared privilege and every active holder via `ADMIN_PRIVILEGES.whoCan`.
   * Strictly routes ONLY to holders of the required privilege — never broadcasts to all administrators (Part O.6).
   */
  async function resolvePrivilegeRouting(
    workspace: string,
    primaryPrivilege: string,
    fallbackPrivileges: readonly string[] = [],
  ): Promise<{ privilege: string; holderIds: string[]; ownerUserId?: string }> {
    if (!adminPrivileges) {
      return { privilege: primaryPrivilege, holderIds: [] };
    }
    const candidates = [primaryPrivilege, ...fallbackPrivileges];
    const effectivePrivilege = candidates.find((id) => Boolean(adminPrivileges.privilege(id)));
    if (!effectivePrivilege) {
      return { privilege: primaryPrivilege, holderIds: [] };
    }
    try {
      const result = await adminPrivileges.whoCan(workspace, effectivePrivilege);
      // Strictly route org-wide incidents ONLY to holders with organization-wide standing (never department-scoped admins).
      const orgHolders = result.holders.filter((h) => h.scopeKind === "organization");
      const holderIds = [...new Set(orgHolders.map((h) => h.userId))];
      // Prefer a specialist holder assigned via direct/group role when present, else first holder.
      const specialist = orgHolders.find((h) =>
        h.via.some((v) => v.source === "direct" || v.source === "group"),
      );
      const ownerUserId = specialist?.userId ?? holderIds[0];
      return { privilege: effectivePrivilege, holderIds, ownerUserId };
    } catch {
      return { privilege: effectivePrivilege, holderIds: [] };
    }
  }

  async function isCallerUnrestricted(context: ExecutionContext): Promise<boolean> {
    if (isUnrestrictedOrgAdmin(context)) return true;
    if (adminPrivileges) return adminPrivileges.isUnrestrictedAdmin(context);
    return administers(context.role) || context.scopes.includes("admin");
  }

  async function callerOrgWidePrivileges(context: ExecutionContext): Promise<Set<string>> {
    if (!adminPrivileges) return new Set();
    const standing = await adminPrivileges.myStanding(context);
    return new Set(standing.orgWidePrivileges);
  }

  /**
   * Checks whether the caller holds the required privilege for `incident` at organization scope
   * (or is an unrestricted org admin). Enforces Part O.6 strict privilege isolation so unrelated
   * or department-only admins cannot inspect or mutate org-wide incidents.
   */
  async function canAccessIncident(context: ExecutionContext, incident: Incident): Promise<boolean> {
    if (context.delegation && !context.delegation.administer) return false;
    if (await isCallerUnrestricted(context)) return true;
    if (!adminPrivileges) return false;
    const standing = await adminPrivileges.myStanding(context);
    return standing.orgWidePrivileges.includes(incident.requiredPrivilege);
  }

  async function assertCanAccessIncident(context: ExecutionContext, incident: Incident): Promise<void> {
    if (!await canAccessIncident(context, incident)) {
      throw new WorkspaceError(
        "forbidden",
        `Accessing this ${incident.component} incident requires the "${incident.requiredPrivilege}" administrative privilege.`,
      );
    }
  }

  /**
   * Part O.6: Organization-wide Emergency Stop is strictly restricted to Super administrators and the Security role
   * (`admin.emergencystop.manage` or `admin.security.manage` at organization scope).
   * Services, Audit reader, regular members, and delegated apps without `administer` are refused with 403.
   */
  async function assertCanControlEmergencyStop(context: ExecutionContext): Promise<void> {
    if (context.delegation && !context.delegation.administer) {
      throw new WorkspaceError(
        "forbidden",
        "Managing organization-wide Emergency Stop requires a Super administrator or Security administrator (delegated apps require administer).",
      );
    }
    if (await isCallerUnrestricted(context)) return;
    if (adminPrivileges) {
      const scope = await adminPrivileges.scopeForPrivileges(context, [
        "admin.emergencystop.manage",
        "admin.security.manage",
      ]);
      if (scope?.mode === "organization") return;
    }
    throw new WorkspaceError(
      "forbidden",
      "Only Super administrators and the Security role can activate or lift the organization-wide Emergency Stop.",
    );
  }

  async function requireAnyAdminStanding(context: ExecutionContext): Promise<void> {
    if (context.delegation && !context.delegation.administer) {
      throw new WorkspaceError("forbidden", "This connected app was not granted the administer permission.");
    }
    if (await isCallerUnrestricted(context)) return;
    if (adminPrivileges) {
      const standing = await adminPrivileges.myStanding(context);
      if (standing.hasAnyAdminAccess) return;
    }
    throw new WorkspaceError("forbidden", "Only organization administrators can perform this action.");
  }

  /**
   * Core incident correlation engine (Part O.3):
   * Merges related signals arriving within `windowMs` sharing a component/root cause into ONE unified incident,
   * routed strictly to holders of the required privilege (`whoCan`), publishing events inside `atomically(...)`.
   */
  async function ingestAndCorrelateSignals(
    context: ExecutionContext,
    signals: readonly IncidentSignalInput[],
    windowMinutes = 30,
    options?: { systemBypass?: boolean },
  ): Promise<CorrelateSignalsResult> {
    const repo = requireRepo();
    const at = now();
    const windowMs = Math.max(1, windowMinutes) * 60_000;
    const sinceMs = at - windowMs;
    const systemBypass = options?.systemBypass === true;
    const unrestricted = systemBypass || await isCallerUnrestricted(context);
    const orgPrivs = unrestricted ? undefined : await callerOrgWidePrivileges(context);

    for (const signal of signals) {
      assertBoundedSignalPayload(signal);
      if (!systemBypass) {
        if (!unrestricted && (signal.requiredPrivilege !== undefined || signal.correlationKey !== undefined)) {
          throw new WorkspaceError(
            "forbidden",
            "Only unrestricted organization administrators may specify requiredPrivilege or correlationKey overrides.",
          );
        }
        if (signal.requiredPrivilege !== undefined && adminPrivileges && !adminPrivileges.privilege(signal.requiredPrivilege)) {
          throw new WorkspaceError("invalid_input", `Unknown administrative privilege "${signal.requiredPrivilege}".`);
        }
      }
    }

    const batchHasMailSignal = signals.some((s) => {
      const k = s.kind.trim().toLowerCase();
      const c = (s.component ?? "").trim().toLowerCase();
      return k.startsWith("mail.") || c.includes("mail") || /\b(mail|bounce|dkim|spf|dmarc|smtp)\b/i.test(`${s.title} ${s.summary ?? ""}`);
    });
    const canPeekMail = unrestricted || Boolean(orgPrivs?.has("mail.policy.manage") || orgPrivs?.has("outbound.mail.manage"));
    const activeMailIncident = canPeekMail
      ? Boolean(await repo.findCorrelatableIncident(context.workspace, "mail.delivery", sinceMs))
      : false;

    const first = signals[0];
    const primaryClass = classifySignal(first, { batchHasMailSignal, activeMailIncident });
    // If any signal in the batch classifies as mail.delivery, unify the batch on mail.delivery.
    const classifications = signals.map((s) => classifySignal(s, { batchHasMailSignal, activeMailIncident }));
    const unified = classifications.find((c) => c.component === "mail.delivery") ?? primaryClass;

    const routing = await resolvePrivilegeRouting(
      context.workspace,
      unified.requiredPrivilege,
      unified.fallbackPrivileges,
    );

    if (!unrestricted) {
      if (!orgPrivs?.has(routing.privilege)) {
        throw new WorkspaceError(
          "forbidden",
          `Correlating ${unified.component} signals requires the organization-wide "${routing.privilege}" privilege.`,
        );
      }
      for (const cls of classifications) {
        const sigRoute = await resolvePrivilegeRouting(context.workspace, cls.requiredPrivilege, cls.fallbackPrivileges);
        if (!orgPrivs?.has(sigRoute.privilege)) {
          throw new WorkspaceError(
            "forbidden",
            `Correlating ${cls.component} signals requires the organization-wide "${sigRoute.privilege}" privilege.`,
          );
        }
      }
    }

    const evidenceItems: IncidentEvidenceItem[] = signals.map((s) => ({
      id: randomUUID(),
      kind: s.kind.trim(),
      title: s.title.trim(),
      summary: (s.summary ?? s.title).trim(),
      source: s.source?.trim() || "signal",
      observedAt: s.occurredAt ?? at,
      ...(s.alertId ? { alertId: s.alertId } : {}),
      ...(s.metrics ? { metrics: s.metrics } : {}),
      ...(s.details ? { details: s.details } : {}),
    }));

    let batchSeverity: IncidentSeverity = signals[0].severity ?? classifications[0].defaultSeverity;
    for (let i = 1; i < signals.length; i++) {
      const sigSev = signals[i].severity ?? classifications[i].defaultSeverity;
      batchSeverity = higherSeverity(batchSeverity, sigSev);
    }

    const stewardUserIds = [...new Set(
      signals.flatMap((s) => {
        const list = s.details?.stewardUserIds;
        return Array.isArray(list) ? list.filter((id): id is string => typeof id === "string" && id.trim().length > 0) : [];
      }),
    )];
    const routedIds = [...new Set([...routing.holderIds, ...stewardUserIds])];
    const effectiveOwner = routing.ownerUserId ?? stewardUserIds[0];

    const result = await repo.atomically(async (store) => {
      const existing = await store.findCorrelatableIncident(context.workspace, unified.correlationKey, sinceMs);
      if (existing) {
        if (!systemBypass) {
          await assertCanAccessIncident(context, existing);
        }
        const mergedEvidence = [...existing.evidence];
        let addedCount = 0;
        for (const item of evidenceItems) {
          const duplicate = mergedEvidence.some(
            (e) => (item.alertId && e.alertId === item.alertId) || (e.kind === item.kind && e.title === item.title),
          );
          if (!duplicate) {
            mergedEvidence.push(item);
            addedCount++;
          }
        }
        const mergedAlerts = [...new Set([
          ...existing.linkedAlertIds,
          ...signals.map((s) => s.alertId).filter((id): id is string => Boolean(id)),
        ])];
        const nextSeverity = higherSeverity(existing.severity, batchSeverity);
        const timelineEntry: IncidentTimelineEntry = {
          id: randomUUID(),
          at,
          kind: "correlated",
          actorId: context.actor.id,
          summary: `Correlated ${addedCount || signals.length} additional signal(s) into incident (${signals.map((s) => s.title).join("; ")}).`,
          detail: { signalKinds: signals.map((s) => s.kind), addedCount },
        };
        const mergedRouted = [...new Set([...(existing.routedUserIds ?? []), ...routedIds])];
        const updated: Incident = {
          ...existing,
          severity: nextSeverity,
          routedUserIds: mergedRouted,
          ...(!existing.ownerUserId && effectiveOwner ? { ownerUserId: effectiveOwner } : {}),
          evidence: mergedEvidence,
          linkedAlertIds: mergedAlerts,
          timeline: [...existing.timeline, timelineEntry],
          updatedAt: at,
        };
        const saved = await store.saveIncident(updated);
        await events?.publish(context, aiopsEvents.changed.type, {
          id: saved.id,
          change: "correlated",
          state: saved.state,
          severity: saved.severity,
          ...(saved.ownerUserId ? { ownerUserId: saved.ownerUserId } : {}),
          actorId: context.actor.id,
          summary: timelineEntry.summary,
        }, { subject: saved.id });
        return { incident: saved, created: false, correlatedCount: mergedEvidence.length };
      }

      const id = randomUUID();
      const title = signals.length === 1
        ? signals[0].title.trim()
        : unified.component === "mail.delivery"
          ? `Mail delivery incident (${signals.length} correlated signals)`
          : `${unified.component} operational incident (${signals.length} correlated signals)`;
      const timelineEntry: IncidentTimelineEntry = {
        id: randomUUID(),
        at,
        kind: "opened",
        actorId: context.actor.id,
        summary: `Opened ${batchSeverity.toUpperCase()} incident from ${signals.length} correlated signal(s), routed to holders of ${routing.privilege}${stewardUserIds.length ? ` and ${stewardUserIds.length} steward(s)` : ""}.`,
        detail: { signalKinds: signals.map((s) => s.kind), routedUserIds: routedIds },
      };
      const createdIncident: Incident = {
        id,
        workspaceId: context.workspace,
        title,
        severity: batchSeverity,
        state: "open",
        component: unified.component,
        requiredPrivilege: routing.privilege,
        ...(effectiveOwner ? { ownerUserId: effectiveOwner } : {}),
        routedUserIds: routedIds,
        runbookSkill: unified.runbookSkill,
        correlationKey: unified.correlationKey,
        timeline: [timelineEntry],
        evidence: evidenceItems,
        actions: [],
        linkedAlertIds: [...new Set(signals.map((s) => s.alertId).filter((a): a is string => Boolean(a)))],
        createdAt: at,
        updatedAt: at,
      };
      const saved = await store.saveIncident(createdIncident);
      await events?.publish(context, aiopsEvents.opened.type, {
        id: saved.id,
        title: saved.title,
        severity: saved.severity,
        component: saved.component,
        requiredPrivilege: saved.requiredPrivilege,
        ...(saved.ownerUserId ? { ownerUserId: saved.ownerUserId } : {}),
        runbookSkill: saved.runbookSkill,
        correlationKey: saved.correlationKey,
        signalCount: saved.evidence.length,
      }, { subject: saved.id });
      return { incident: saved, created: true, correlatedCount: saved.evidence.length };
    });

    // Notify ONLY holders of the required privilege (plus declared stewards for outside connections) via Notifications port (Part O.6, Y.6).
    let notifiedUserIds: string[] = [];
    if (result.created && routedIds.length > 0 && notifications) {
      const incidentLink = `/#/admin/p/console.alerts?incident=${encodeURIComponent(result.incident.id)}`;
      const firstPlanStep = runbookRegistry[result.incident.runbookSkill]?.diagnose(result.incident).proposedPlan[0];
      const incidentActions = [
        {
          id: "diagnose",
          label: "Diagnose",
          capability: aiopsCapabilities.incidentDiagnose.id,
          input: { id: result.incident.id },
          fingerprint: `incident:${result.incident.id}:diagnose`,
          style: "outlined" as const,
        },
        ...(firstPlanStep ? [{
          id: "remediate",
          label: firstPlanStep.title,
          capability: aiopsCapabilities.incidentRemediate.id,
          input: { id: result.incident.id, stepId: firstPlanStep.stepId, confirmed: true },
          fingerprint: `incident:${result.incident.id}:remediate:${firstPlanStep.stepId}`,
          primary: true,
          style: "primary" as const,
        }] : []),
        {
          id: "resolve",
          label: "Resolve",
          capability: aiopsCapabilities.incidentResolve.id,
          input: { id: result.incident.id },
          fingerprint: `incident:${result.incident.id}:resolve`,
          style: "outlined" as const,
        },
      ];
      const delivered = await notifications.notify(context, {
        recipients: routedIds,
        includeActor: true,
        app: "admin",
        category: "alert",
        key: `admin.incident.opened:${result.incident.id}`,
        link: incidentLink,
        resource: { type: ADMIN_INCIDENT_RESOURCE, id: result.incident.id },
        urgency: result.incident.severity === "p0" ? "high" : "normal",
        title: {
          id: "admin.notify.incident.opened",
          params: { severity: result.incident.severity.toUpperCase(), title: result.incident.title },
        },
        body: {
          id: "admin.notify.incident.openedBody",
          params: { component: result.incident.component, privilege: result.incident.requiredPrivilege },
        },
        attention: {
          kind: "admin.incident",
          level: result.incident.severity === "p0" ? "P0" : result.incident.severity === "p1" ? "P1" : "P2",
          levelReason: `AIOps ${result.incident.severity.toUpperCase()} incident on ${result.incident.component}`,
          decision: true,
          requiresDetailReview: true,
          requiredPrivilege: result.incident.requiredPrivilege,
          actions: incidentActions,
          facts: {
            kind: "request",
            capability: firstPlanStep?.capability ?? aiopsCapabilities.incidentRemediate.id,
            summaryLines: [
              `Component: ${result.incident.component}`,
              `Runbook: ${result.incident.runbookSkill}`,
              `Required privilege: ${result.incident.requiredPrivilege}`,
              `Correlated signals: ${result.incident.evidence.length}`,
            ],
          },
          secondLevelLinks: [{
            kind: "other",
            label: "Inspect incident in Admin Alert Center",
            href: incidentLink,
          }],
        },
      }).catch(() => ({ told: [] as string[] }));
      notifiedUserIds = delivered.told;
    }

    return {
      incident: result.incident,
      created: result.created,
      correlatedCount: result.correlatedCount,
      routedUserIds: routedIds,
      notifiedUserIds,
    };
  }

  // Automatic signal ingestion from Security Alert Center, M.8 model provider degradation, queue dead-letters, and failing flows.
  if (repository) {
    events?.subscribe({
      name: "admin.aiops.incidents",
      types: [
        "admin.alert.raised",
        "models.provider.degraded",
        "workspace.task.failed",
        "automation.flow.failing",
        "automation.datasync.schemadrift",
      ],
      async handle(event: EventEnvelope): Promise<void> {
        const occurredAt = Number.isFinite(Date.parse(event.time)) ? Date.parse(event.time) : now();
        const ctx = systemContext(event.workspace, event.correlationid);
        if (event.type === "admin.alert.raised") {
          const data = (event.data ?? {}) as {
            id?: string;
            kind?: string;
            severity?: string;
            title?: string;
            eventCount?: number;
          };
          if (!data.id || !data.title) return;
          // Only high/critical security alerts escalate into AIOps operational incidents;
          // routine medium/low alerts (such as admin data export requests) stay in Security Alert Center.
          if (data.severity !== "critical" && data.severity !== "high") return;
          const severity: IncidentSeverity = data.severity === "critical" ? "p0" : "p1";
          await ingestAndCorrelateSignals(ctx, [{
            kind: `security.${data.kind ?? "alert"}`,
            component: "identity.signin",
            title: data.title,
            summary: `Security Alert Center raised ${data.kind ?? "security"} alert (${data.eventCount ?? 1} events).`,
            severity,
            alertId: data.id,
            source: "alert_center",
            occurredAt,
          }], undefined, { systemBypass: true });
          return;
        }
        if (event.type === "models.provider.degraded") {
          const data = (event.data ?? {}) as { useId?: string; reason?: string; degradedTo?: string };
          const useId = data.useId ?? "unknown";
          await ingestAndCorrelateSignals(ctx, [{
            kind: "models.provider_degraded",
            component: "models",
            title: `Model providers degraded for ${useId}`,
            summary: data.reason || `All providers failed for ${useId}; degraded to rules-only mode.`,
            severity: "p1",
            source: "models",
            details: { useId, ...(data.degradedTo ? { degradedTo: data.degradedTo } : {}) },
            occurredAt,
          }], undefined, { systemBypass: true });
          return;
        }
        if (event.type === "workspace.task.failed") {
          const data = (event.data ?? {}) as {
            id?: string;
            kind?: string;
            capability?: string;
            error?: { code?: string; message?: string };
          };
          if (!data.id) return;
          const label = data.capability || data.kind || "background_task";
          await ingestAndCorrelateSignals(ctx, [{
            kind: "queue.task_failed",
            component: "queues",
            title: `Background task dead-lettered (${label})`,
            summary: data.error?.message || `Background task ${data.id} (${label}) exhausted retries and failed.`,
            severity: "p1",
            source: "queues",
            details: {
              taskId: data.id,
              ...(data.kind ? { kind: data.kind } : {}),
              ...(data.capability ? { capability: data.capability } : {}),
              ...(data.error?.code ? { errorCode: data.error.code } : {}),
            },
            occurredAt,
          }], undefined, { systemBypass: true });
          return;
        }
        if (event.type === "automation.flow.failing") {
          const data = (event.data ?? {}) as { id?: string; run?: string; code?: string; message?: string };
          if (!data.id) return;
          await ingestAndCorrelateSignals(ctx, [{
            kind: "flow.failing",
            component: "data.sync",
            title: `Automation flow failing (${data.id})`,
            summary: data.message || `Flow ${data.id} entered failing state (${data.code ?? "error"}).`,
            severity: "p1",
            source: "automation",
            details: {
              flowId: data.id,
              ...(data.run ? { runId: data.run } : {}),
              ...(data.code ? { code: data.code } : {}),
            },
            occurredAt,
          }], undefined, { systemBypass: true });
          return;
        }
        if (event.type === "automation.datasync.schemadrift") {
          const data = (event.data ?? {}) as {
            flowId?: string;
            stepKey?: string;
            runId?: string;
            missing?: string[];
            added?: string[];
          };
          if (!data.flowId) return;
          await ingestAndCorrelateSignals(ctx, [{
            kind: "data_sync.schema_drift",
            component: "data.sync",
            title: `Data sync schema drift detected (${data.flowId})`,
            summary: `Data sync flow ${data.flowId} paused due to schema drift (${data.missing?.length ?? 0} missing, ${data.added?.length ?? 0} added columns).`,
            severity: "p1",
            source: "automation",
            details: {
              flowId: data.flowId,
              ...(data.stepKey ? { stepKey: data.stepKey } : {}),
              ...(data.runId ? { runId: data.runId } : {}),
            },
            occurredAt,
          }], undefined, { systemBypass: true });
        }
      },
    });
  }

  const make = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => unknown,
    extra?: Pick<Capability, "alwaysRequireConfirmation">,
  ): Capability => ({
    definition,
    ...(extra ?? {}),
    run: run as Capability["run"],
  });

  type PatrolRunInput = {
    diskSamples?: { at: number; usedBytes: number; totalBytes: number }[];
    certificateDaysRemaining?: number;
    backupAgeHours?: number;
    failedFlows?: number;
    syncErrors?: number;
    budgetUsageRatio?: number;
    openIncidents?: boolean;
  };

  async function executePatrol(
    input: PatrolRunInput,
    context: ExecutionContext,
    patrolOptions?: { systemBypass?: boolean },
  ): Promise<PatrolRun> {
    const systemBypass = patrolOptions?.systemBypass === true;
    if (!systemBypass) {
      await requireAnyAdminStanding(context);
    }
    const repo = requireRepo();
    const ranAt = now();

    // Part O.6: Emergency Stop immediately pauses automatic AIOps patrol actions until lifted.
    if (await emergencyStopPort.isActive(context.workspace)) {
      const pausedRun: PatrolRun = {
        id: randomUUID(),
        workspaceId: context.workspace,
        ranAt,
        checks: [],
        predictions: [],
        incidentsOpened: 0,
        status: "paused_emergency_stop",
      };
      const saved = await repo.savePatrolRun(pausedRun);
      noteAudit(context, { service: "admin", resource: { workspace: context.workspace, type: ADMIN_PATROL_RESOURCE, id: saved.id } });
      return saved;
    }

    const [snapshot, liveBackup, liveAutomation, liveModels] = await Promise.all([
      monitoring ? monitoring.snapshot().catch(() => undefined) : Promise.resolve(undefined),
      input.backupAgeHours === undefined && backupStatus ? backupStatus.latestBackup().catch(() => undefined) : Promise.resolve(undefined),
      (input.failedFlows === undefined || input.syncErrors === undefined)
        ? automationHealth?.()?.summary(context.workspace, ranAt - DAY_MS).catch(() => undefined) ?? Promise.resolve(undefined)
        : Promise.resolve(undefined),
      input.budgetUsageRatio === undefined
        ? modelsHealth?.()?.health(context.workspace, ranAt).catch(() => undefined) ?? Promise.resolve(undefined)
        : Promise.resolve(undefined),
    ]);
    const unrestricted = systemBypass || await isCallerUnrestricted(context);
    const orgPrivs = unrestricted ? undefined : await callerOrgWidePrivileges(context);
    const canDomain = (priv: string) => unrestricted || Boolean(orgPrivs?.has(priv));
    const checks: PatrolCheckResult[] = [];
    const predictions: PatrolPrediction[] = [];
    const patrolSignals: { signal: IncidentSignalInput; requiredPrivilege: string }[] = [];

    // Resolve privilege routing per patrol domain up front so synthetic overrides can be authorized strictly.
    const backupRoute = await resolvePrivilegeRouting(context.workspace, "admin.retention.manage", ["admin.security.manage"]);
    const certRoute = await resolvePrivilegeRouting(context.workspace, "admin.security.manage", ["identity.transport.read"]);
    const storageRoute = await resolvePrivilegeRouting(context.workspace, "admin.storage.manage", ["admin.settings.manage"]);
    const queueRoute = await resolvePrivilegeRouting(context.workspace, "admin.tasks.manage", ["admin.events.read"]);
    const syncRoute = await resolvePrivilegeRouting(context.workspace, "automation.connections.manage", ["automation.flows.manage", "admin.tasks.manage"]);
    const modelRoute = await resolvePrivilegeRouting(context.workspace, "models.connections.manage", ["models.budget.manage", "admin.settings.manage"]);

    if (!unrestricted) {
      const overrideChecks: [boolean, string, string][] = [
        [input.backupAgeHours !== undefined, backupRoute.privilege, "backupAgeHours"],
        [input.certificateDaysRemaining !== undefined, certRoute.privilege, "certificateDaysRemaining"],
        [input.diskSamples !== undefined, storageRoute.privilege, "diskSamples"],
        [input.failedFlows !== undefined || input.syncErrors !== undefined, syncRoute.privilege, "failedFlows/syncErrors"],
        [input.budgetUsageRatio !== undefined, modelRoute.privilege, "budgetUsageRatio"],
      ];
      for (const [supplied, neededPriv, field] of overrideChecks) {
        if (supplied && !canDomain(neededPriv)) {
          throw new WorkspaceError(
            "forbidden",
            `Supplying synthetic patrol override "${field}" requires the organization-wide "${neededPriv}" privilege.`,
          );
        }
      }
    }

    // 1. Backups check (BP44 — real backup manifest / restore status port, never hardcoded 6h!)
    const backupAge = input.backupAgeHours ?? liveBackup?.ageHours;
    const backupHeld = liveBackup?.held === true;
    const backupCheckStatus = backupHeld
      ? "critical"
      : backupAge === undefined
        ? "warning"
        : backupAge > 48
          ? "critical"
          : backupAge > 24
            ? "warning"
            : "ok";
    if (canDomain(backupRoute.privilege)) {
      checks.push({
        id: "patrol.backups",
        area: "backups",
        status: backupCheckStatus,
        title: "Recent verified backups",
        summary: backupHeld
          ? "Server is currently held after a restore; verify and release restore hold."
          : backupAge === undefined
            ? "No verified backup artifact found yet. Configure automated backups or run openworkspace backup."
            : backupCheckStatus === "ok"
              ? `Last verified backup completed ${backupAge}h ago.`
              : `Last verified backup is ${backupAge}h old (exceeds 24h target).`,
        requiredPrivilege: backupRoute.privilege,
        runbookSkill: "ops-backups",
        routedUserIds: backupRoute.holderIds,
        detail: {
          ...(backupAge !== undefined ? { backupAgeHours: backupAge } : { verifiedBackupFound: false }),
          held: backupHeld,
          source: input.backupAgeHours !== undefined ? "override" : (liveBackup?.source ?? "none"),
        },
      });
      if (backupHeld || (backupAge !== undefined && backupAge > 24)) {
        patrolSignals.push({
          requiredPrivilege: backupRoute.privilege,
          signal: {
            kind: "backup.stale",
            component: "backups",
            title: backupHeld
              ? "Restored server held awaiting backup verification"
              : `Backup verification overdue (${backupAge}h)`,
            summary: backupHeld
              ? "Server started held after restore and requires administrator verification."
              : `Last verified backup completed ${backupAge} hours ago.`,
            severity: backupCheckStatus === "critical" ? "p0" : "p1",
            source: "patrol",
          },
        });
      }
    }

    // 2. TLS certificates > 14 days from expiry
    const snapshotMinCertDays = snapshot?.tls.certificates.length
      ? Math.min(...snapshot.tls.certificates.map((c) => c.expiresInSeconds / 86_400))
      : undefined;
    const certDays = input.certificateDaysRemaining ?? snapshotMinCertDays;
    const certStatus = certDays === undefined
      ? "ok"
      : certDays <= 3
        ? "critical"
        : certDays <= 14
          ? "warning"
          : "ok";
    if (canDomain(certRoute.privilege)) {
      checks.push({
        id: "patrol.certificates",
        area: "certificates",
        status: certStatus,
        title: "TLS certificate expiry (> 14 days)",
        summary: certDays === undefined
          ? "No local TLS certificate files monitored on this node."
          : certStatus === "ok"
            ? `Nearest TLS certificate expires in ${Math.round(certDays)} days.`
            : `TLS certificate expires in ${Math.round(certDays)} days (under 14-day threshold).`,
        requiredPrivilege: certRoute.privilege,
        runbookSkill: "ops-certificates",
        routedUserIds: certRoute.holderIds,
        detail: certDays !== undefined ? { daysRemaining: Math.round(certDays) } : { monitoredCertificates: 0 },
      });
      if (certDays !== undefined && certStatus !== "ok") {
        const days = Math.max(0, Math.min(MAX_PROJECTION_DAYS, Math.round(certDays)));
        const projectedAt = new Date(ranAt + days * DAY_MS).toISOString();
        predictions.push({
          id: randomUUID(),
          kind: "certificate_expiry",
          title: "TLS certificate expiry approaching",
          summary: `TLS certificate expires in about ${days} days (${projectedAt.slice(0, 10)}).`,
          daysRemaining: days,
          projectedAt,
          requiredPrivilege: certRoute.privilege,
          runbookSkill: "ops-certificates",
          routedUserIds: certRoute.holderIds,
          severity: certStatus === "critical" ? "p0" : "p1",
        });
        patrolSignals.push({
          requiredPrivilege: certRoute.privilege,
          signal: {
            kind: "certificate.expiring",
            component: "certificates",
            title: `TLS certificate expires in ${days} days`,
            summary: `Certificate expires on ${projectedAt.slice(0, 10)}.`,
            severity: certStatus === "critical" ? "p0" : "p1",
            source: "patrol",
          },
        });
      }
    }

    // 3. Free disk & real linear growth rate prediction from persisted patrol runs (or supplied samples)
    let samples: { at: number; usedBytes: number; totalBytes: number }[];
    if (input.diskSamples && input.diskSamples.length > 0) {
      samples = [...input.diskSamples].sort((a, b) => a.at - b.at);
    } else {
      const priorRuns = await repo.listPatrolRuns(context.workspace, 30);
      const historical: { at: number; usedBytes: number; totalBytes: number }[] = [];
      for (const prior of priorRuns) {
        const diskCheck = prior.checks.find((c) => c.id === "patrol.disk");
        const detail = diskCheck?.detail as { usedBytes?: unknown; totalBytes?: unknown } | undefined;
        if (typeof detail?.usedBytes === "number" && typeof detail?.totalBytes === "number" && detail.totalBytes > 0) {
          historical.push({ at: prior.ranAt, usedBytes: detail.usedBytes, totalBytes: detail.totalBytes });
        }
      }
      if (snapshot?.storage.disk && snapshot.storage.disk.totalBytes > 0) {
        historical.push({
          at: ranAt,
          usedBytes: snapshot.storage.disk.usedBytes,
          totalBytes: snapshot.storage.disk.totalBytes,
        });
      }
      samples = historical.sort((a, b) => a.at - b.at);
    }
    const latestDisk = samples.at(-1)
      ? {
          totalBytes: samples.at(-1)!.totalBytes,
          usedBytes: samples.at(-1)!.usedBytes,
          availableBytes: Math.max(0, samples.at(-1)!.totalBytes - samples.at(-1)!.usedBytes),
          usageRatio: samples.at(-1)!.totalBytes > 0 ? samples.at(-1)!.usedBytes / samples.at(-1)!.totalBytes : 1,
        }
      : snapshot?.storage.disk;
    let diskDaysRemaining: number | undefined;
    let diskProjectedAt: string | undefined;
    if (samples.length >= 2) {
      const firstSample = samples[0];
      const lastSample = samples[samples.length - 1];
      const elapsedDays = (lastSample.at - firstSample.at) / DAY_MS;
      const growthBytes = lastSample.usedBytes - firstSample.usedBytes;
      const available = Math.max(0, lastSample.totalBytes - lastSample.usedBytes);
      if (available === 0) {
        diskDaysRemaining = 0;
        diskProjectedAt = new Date(ranAt).toISOString();
      } else if (elapsedDays > 0 && growthBytes > 0) {
        const bytesPerDay = growthBytes / elapsedDays;
        const rawDays = available / bytesPerDay;
        if (Number.isFinite(rawDays)) {
          diskDaysRemaining = Math.max(1, Math.round(rawDays));
          if (diskDaysRemaining <= MAX_PROJECTION_DAYS) {
            diskProjectedAt = new Date(ranAt + diskDaysRemaining * DAY_MS).toISOString();
          }
        }
      }
    }
    const diskRatio = latestDisk?.usageRatio ?? 0;
    const diskStatus = diskRatio >= 0.95 || (diskDaysRemaining !== undefined && diskDaysRemaining <= 7)
      ? "critical"
      : diskRatio >= 0.8 || (diskDaysRemaining !== undefined && diskDaysRemaining <= 30)
        ? "warning"
        : "ok";
    if (canDomain(storageRoute.privilege)) {
      checks.push({
        id: "patrol.disk",
        area: "disk",
        status: diskStatus,
        title: "Free disk capacity & growth projection",
        summary: diskDaysRemaining !== undefined
          ? `Disk usage at ${Math.round(diskRatio * 100)}%. Disk full in about ${diskDaysRemaining} days at this rate.`
          : `Disk usage at ${Math.round(diskRatio * 100)}%.`,
        requiredPrivilege: storageRoute.privilege,
        runbookSkill: "ops-disk-and-storage",
        routedUserIds: storageRoute.holderIds,
        detail: {
          usageRatio: Number(diskRatio.toFixed(4)),
          ...(latestDisk ? {
            usedBytes: latestDisk.usedBytes,
            totalBytes: latestDisk.totalBytes,
            availableBytes: latestDisk.availableBytes,
          } : {}),
          ...(diskDaysRemaining !== undefined ? { daysRemaining: diskDaysRemaining } : {}),
          ...(diskProjectedAt !== undefined ? { projectedAt: diskProjectedAt } : {}),
        },
      });
      if (diskDaysRemaining !== undefined && diskProjectedAt && diskDaysRemaining <= 60) {
        const predSeverity: IncidentSeverity = diskDaysRemaining <= 7 ? "p0" : diskDaysRemaining <= 30 ? "p1" : "p2";
        const predSummary = `Disk full in about ${diskDaysRemaining} days at this rate (projected ${diskProjectedAt.slice(0, 10)}).`;
        predictions.push({
          id: randomUUID(),
          kind: "disk_full",
          title: `Disk full in about ${diskDaysRemaining} days at this rate`,
          summary: predSummary,
          daysRemaining: diskDaysRemaining,
          projectedAt: diskProjectedAt,
          requiredPrivilege: storageRoute.privilege,
          runbookSkill: "ops-disk-and-storage",
          routedUserIds: storageRoute.holderIds,
          severity: predSeverity,
          detail: { usageRatio: Number(diskRatio.toFixed(4)) },
        });
        patrolSignals.push({
          requiredPrivilege: storageRoute.privilege,
          signal: {
            kind: "disk.exhaustion_predicted",
            component: "storage",
            title: `Disk full in about ${diskDaysRemaining} days at this rate`,
            summary: predSummary,
            severity: predSeverity,
            source: "patrol",
            metrics: { daysRemaining: diskDaysRemaining, usageRatio: diskRatio },
          },
        });
      }
    }

    // 4. Queue depth & outbox lag
    const failedTasks = snapshot?.queues.totalFailed ?? 0;
    const queuedTasks = snapshot?.queues.totalQueued ?? 0;
    const queueStatus = failedTasks >= 10 || queuedTasks >= 500 ? "critical" : failedTasks > 0 || queuedTasks >= 100 ? "warning" : "ok";
    if (canDomain(queueRoute.privilege)) {
      checks.push({
        id: "patrol.queues",
        area: "queues",
        status: queueStatus,
        title: "Task queue depth & worker health",
        summary: `Queues: ${queuedTasks} queued, ${failedTasks} failed.`,
        requiredPrivilege: queueRoute.privilege,
        runbookSkill: "ops-queues-and-workers",
        routedUserIds: queueRoute.holderIds,
        detail: { queuedTasks, failedTasks },
      });
      if (queueStatus !== "ok") {
        patrolSignals.push({
          requiredPrivilege: queueRoute.privilege,
          signal: {
            kind: "queue.depth_high",
            component: "queues",
            title: `Queue backlog detected (${queuedTasks} queued, ${failedTasks} failed)`,
            severity: queueStatus === "critical" ? "p0" : "p1",
            source: "patrol",
          },
        });
      }
    }

    // 5. Failed flows & 6. Data sync errors (BP52 — real automation health port!)
    const failedFlows = input.failedFlows ?? liveAutomation?.failedFlows ?? 0;
    const syncErrors = input.syncErrors ?? liveAutomation?.syncErrors ?? 0;
    const flowStatus = failedFlows >= 10 ? "critical" : failedFlows > 0 ? "warning" : "ok";
    const syncStatus = syncErrors >= 5 ? "critical" : syncErrors > 0 ? "warning" : "ok";
    if (canDomain(syncRoute.privilege)) {
      checks.push({
        id: "patrol.flows",
        area: "flows",
        status: flowStatus,
        title: "Automation flow runs",
        summary: failedFlows === 0 ? "No failed flow runs detected." : `${failedFlows} failed flow run(s) detected.`,
        requiredPrivilege: syncRoute.privilege,
        runbookSkill: "ops-data-sync",
        routedUserIds: syncRoute.holderIds,
        detail: { failedFlows },
      });
      checks.push({
        id: "patrol.data_sync",
        area: "data_sync",
        status: syncStatus,
        title: "Data sync & import pipelines",
        summary: syncErrors === 0 ? "All data sync pipelines healthy." : `${syncErrors} data sync error(s) detected.`,
        requiredPrivilege: syncRoute.privilege,
        runbookSkill: "ops-data-sync",
        routedUserIds: syncRoute.holderIds,
        detail: { syncErrors },
      });
      if (failedFlows > 0 || syncErrors > 0) {
        patrolSignals.push({
          requiredPrivilege: syncRoute.privilege,
          signal: {
            kind: "data_sync.error",
            component: "data.sync",
            title: `Data sync / flow failures (${failedFlows} failed flows, ${syncErrors} sync errors)`,
            severity: flowStatus === "critical" || syncStatus === "critical" ? "p0" : "p1",
            source: "patrol",
          },
        });
      }
    }

    // 7. Model spend vs budgets (real models health port — never hardcoded 0.25!)
    const budgetRatio = input.budgetUsageRatio ?? liveModels?.usageRatio;
    const degradedProviders = liveModels?.degradedProviders ?? 0;
    const modelStatus = (budgetRatio !== undefined && budgetRatio >= 1.0)
      ? "critical"
      : (budgetRatio !== undefined && budgetRatio >= 0.85) || degradedProviders > 0
        ? "warning"
        : "ok";
    if (canDomain(modelRoute.privilege)) {
      const spentUsd = liveModels ? (liveModels.spentMicros / 1_000_000).toFixed(2) : "0.00";
      checks.push({
        id: "patrol.models_budget",
        area: "models",
        status: modelStatus,
        title: "Model provider spend vs monthly budget",
        summary: budgetRatio !== undefined
          ? `Current model spend is ${Math.round(budgetRatio * 100)}% of monthly budget.${degradedProviders > 0 ? ` ${degradedProviders} degraded provider(s).` : ""}`
          : degradedProviders > 0
            ? `${degradedProviders} model provider(s) degraded; monthly spend $${spentUsd} (no budget cap set).`
            : `Model spend this month: $${spentUsd} (no monthly budget cap configured).`,
        requiredPrivilege: modelRoute.privilege,
        runbookSkill: "ops-model-providers",
        routedUserIds: modelRoute.holderIds,
        detail: {
          ...(budgetRatio !== undefined ? { budgetUsageRatio: budgetRatio } : { budgetConfigured: false }),
          ...(liveModels ? {
            spentMicros: liveModels.spentMicros,
            ...(liveModels.limitMicros !== undefined ? { limitMicros: liveModels.limitMicros } : {}),
            degradedProviders,
            totalConnections: liveModels.totalConnections,
          } : {}),
        },
      });
      if (budgetRatio !== undefined && budgetRatio >= 0.85) {
        const daysLeft = budgetRatio >= 1 ? 0 : Math.max(1, Math.min(MAX_PROJECTION_DAYS, Math.round((1 - budgetRatio) * 30)));
        const projectedAt = new Date(ranAt + daysLeft * DAY_MS).toISOString();
        predictions.push({
          id: randomUUID(),
          kind: "budget_exhaustion",
          title: "Model monthly budget nearing exhaustion",
          summary: `Model spend at ${Math.round(budgetRatio * 100)}% of budget; exhaustion projected in about ${daysLeft} days.`,
          daysRemaining: daysLeft,
          projectedAt,
          requiredPrivilege: modelRoute.privilege,
          runbookSkill: "ops-model-providers",
          routedUserIds: modelRoute.holderIds,
          severity: budgetRatio >= 1 ? "p0" : "p1",
        });
        patrolSignals.push({
          requiredPrivilege: modelRoute.privilege,
          signal: {
            kind: "model.budget_threshold",
            component: "models",
            title: `Model spend reached ${Math.round(budgetRatio * 100)}% of budget`,
            severity: budgetRatio >= 1 ? "p0" : "p1",
            source: "patrol",
          },
        });
      } else if (degradedProviders > 0) {
        patrolSignals.push({
          requiredPrivilege: modelRoute.privilege,
          signal: {
            kind: "model.provider_degraded",
            component: "models",
            title: `${degradedProviders} AI model provider connection(s) degraded`,
            severity: "p1",
            source: "patrol",
          },
        });
      }
    }

    // Emit `admin.patrol.prediction` notifications to privilege-routed holders whenever a prediction with date is raised.
    if (notifications && predictions.length > 0) {
      const dayKey = new Date(ranAt).toISOString().slice(0, 10);
      for (const pred of predictions) {
        if (!pred.projectedAt || pred.routedUserIds.length === 0) continue;
        await notifications.notify(context, {
          recipients: pred.routedUserIds,
          includeActor: true,
          app: "admin",
          category: "alert",
          key: `admin.patrol.prediction:${context.workspace}:${pred.kind}:${dayKey}`,
          link: "/#/admin/p/console.alerts",
          resource: { type: ADMIN_PATROL_RESOURCE, id: pred.id },
          urgency: pred.severity === "p0" ? "high" : "normal",
          title: {
            id: "admin.notify.patrol.prediction",
            params: { severity: pred.severity.toUpperCase(), title: pred.title },
          },
          body: {
            id: "admin.notify.patrol.predictionBody",
            params: { summary: pred.summary },
          },
            attention: {
              kind: "admin.patrol.prediction",
              level: pred.severity === "p0" ? "P0" : pred.severity === "p1" ? "P1" : "P2",
              levelReason: `Daily patrol predicted ${pred.kind} on ${pred.projectedAt.slice(0, 10)}`,
              decision: false,
              requiredPrivilege: pred.requiredPrivilege,
              facts: {
                kind: "request",
                summaryLines: [
                  `Projected date: ${pred.projectedAt.slice(0, 10)}`,
                  `Days remaining: ${pred.daysRemaining}`,
                  `Runbook: ${pred.runbookSkill}`,
                  `Required privilege: ${pred.requiredPrivilege}`,
                ],
              },
              secondLevelLinks: [{
                kind: "other",
                label: "Inspect patrol predictions in Admin Alert Center",
                href: "/#/admin/p/console.alerts",
              }],
            },
        }).catch(() => undefined);
      }
    }

    let incidentsOpened = 0;
    if (input.openIncidents !== false) {
      for (const { signal, requiredPrivilege } of patrolSignals) {
        if (!canDomain(requiredPrivilege)) continue;
        const corr = await ingestAndCorrelateSignals(context, [signal], undefined, { systemBypass });
        if (corr.created) incidentsOpened++;
      }
    }

    const hasWarnings = checks.some((c) => c.status !== "ok") || predictions.length > 0;
    const run: PatrolRun = {
      id: randomUUID(),
      workspaceId: context.workspace,
      ranAt,
      checks,
      predictions,
      incidentsOpened,
      status: incidentsOpened > 0 ? "incidents_opened" : hasWarnings ? "warnings" : "ok",
    };
    const saved = await repo.savePatrolRun(run);
    noteAudit(context, { service: "admin", resource: { workspace: context.workspace, type: ADMIN_PATROL_RESOURCE, id: saved.id } });
    return saved;
  }

  async function runScheduledPatrol(): Promise<{ ran: number; skipped: number }> {
    if (!repository) return { ran: 0, skipped: 0 };
    let targets: string[];
    if (backupStatus?.listWorkspaces) {
      try {
        targets = await backupStatus.listWorkspaces();
      } catch {
        return { ran: 0, skipped: 0 };
      }
      if (targets.length === 0) return { ran: 0, skipped: 0 };
    } else {
      targets = ["default"];
    }
    let ran = 0;
    let skipped = 0;
    for (const ws of targets) {
      try {
        if (await emergencyStopPort.isActive(ws)) {
          skipped++;
          continue;
        }
        await executePatrol({ openIncidents: true }, systemContext(ws), { systemBypass: true });
        ran++;
      } catch {
        skipped++;
      }
    }
    return { ran, skipped };
  }

  const capabilities: Capability[] = [
    make<{ state?: IncidentState; severity?: IncidentSeverity; component?: string; ownerUserId?: string; limit?: number }>(
      aiopsCapabilities.incidentList,
      async (input, context) => {
        await requireAnyAdminStanding(context);
        const repo = requireRepo();
        if (await isCallerUnrestricted(context)) {
          return repo.listIncidents(context.workspace, input);
        }
        const standing = adminPrivileges ? await adminPrivileges.myStanding(context) : undefined;
        const orgWidePrivileges = standing?.orgWidePrivileges ?? [];
        if (orgWidePrivileges.length === 0) return [];
        return repo.listIncidents(context.workspace, { ...input, requiredPrivileges: orgWidePrivileges });
      },
    ),

    make<{ id: string }>(
      aiopsCapabilities.incidentGet,
      async ({ id }, context) => {
        await requireAnyAdminStanding(context);
        const repo = requireRepo();
        const incident = await repo.getIncident(context.workspace, id);
        if (!incident) throw new WorkspaceError("not_found", "There is no such operational incident in this organization.");
        await assertCanAccessIncident(context, incident);
        const runbookStats = await repo.getRunbookStat(context.workspace, incident.runbookSkill);
        return { incident, ...(runbookStats ? { runbookStats } : {}) };
      },
    ),

    make<{ id: string; note?: string }>(
      aiopsCapabilities.incidentAcknowledge,
      async ({ id, note }, context) => {
        const repo = requireRepo();
        const existing = await repo.getIncident(context.workspace, id);
        if (!existing) throw new WorkspaceError("not_found", "There is no such operational incident in this organization.");
        await assertCanAccessIncident(context, existing);
        const at = now();
        const updated = await repo.atomically(async (store) => {
          const current = await store.getIncident(context.workspace, id);
          if (!current) throw new WorkspaceError("not_found", "There is no such operational incident in this organization.");
          const nextState: IncidentState = current.state === "open" ? "investigating" : current.state;
          const summary = note?.trim()
            ? `Acknowledged by ${context.actor.name}: ${note.trim()}`
            : `Acknowledged by ${context.actor.name}.`;
          const saved = await store.saveIncident({
            ...current,
            state: nextState,
            ownerUserId: current.ownerUserId ?? context.actor.id,
            timeline: [...current.timeline, {
              id: randomUUID(),
              at,
              kind: "acknowledged",
              actorId: context.actor.id,
              summary,
            }],
            updatedAt: at,
          });
          await events?.publish(context, aiopsEvents.changed.type, {
            id: saved.id,
            change: "acknowledged",
            state: saved.state,
            severity: saved.severity,
            ...(saved.ownerUserId ? { ownerUserId: saved.ownerUserId } : {}),
            actorId: context.actor.id,
            summary,
          }, { subject: saved.id });
          return saved;
        });
        noteAudit(context, { service: "admin", resource: { workspace: context.workspace, type: ADMIN_INCIDENT_RESOURCE, id: updated.id } });
        return updated;
      },
    ),

    make<{ id: string; ownerUserId: string; note?: string }>(
      aiopsCapabilities.incidentAssign,
      async ({ id, ownerUserId, note }, context) => {
        const repo = requireRepo();
        const existing = await repo.getIncident(context.workspace, id);
        if (!existing) throw new WorkspaceError("not_found", "There is no such operational incident in this organization.");
        await assertCanAccessIncident(context, existing);
        const targetUser = ownerUserId.trim();
        if (memberships?.memberIds) {
          const members = await memberships.memberIds(context.workspace);
          if (!members.includes(targetUser)) {
            throw new WorkspaceError("invalid_input", "The incident owner must be an active member of this organization.");
          }
        }
        if (adminPrivileges) {
          if (!adminPrivileges.privilege(existing.requiredPrivilege)) {
            throw new WorkspaceError(
              "forbidden",
              `Cannot assign this incident: required privilege "${existing.requiredPrivilege}" is not registered.`,
            );
          }
          const who = await adminPrivileges.whoCan(context.workspace, existing.requiredPrivilege);
          if (!who.holders.some((h) => h.scopeKind === "organization" && h.userId === targetUser)) {
            throw new WorkspaceError(
              "forbidden",
              `Cannot assign this incident to ${targetUser}: they do not hold the organization-wide "${existing.requiredPrivilege}" privilege.`,
            );
          }
        }
        const at = now();
        const updated = await repo.atomically(async (store) => {
          const current = await store.getIncident(context.workspace, id);
          if (!current) throw new WorkspaceError("not_found", "There is no such operational incident in this organization.");
          const summary = note?.trim()
            ? `Assigned to ${targetUser} by ${context.actor.name}: ${note.trim()}`
            : `Assigned to ${targetUser} by ${context.actor.name}.`;
          const saved = await store.saveIncident({
            ...current,
            ownerUserId: targetUser,
            timeline: [...current.timeline, {
              id: randomUUID(),
              at,
              kind: "assigned",
              actorId: context.actor.id,
              summary,
              detail: { ownerUserId: targetUser },
            }],
            updatedAt: at,
          });
          await events?.publish(context, aiopsEvents.changed.type, {
            id: saved.id,
            change: "assigned",
            state: saved.state,
            severity: saved.severity,
            ownerUserId: targetUser,
            actorId: context.actor.id,
            summary,
          }, { subject: saved.id });
          return saved;
        });
        noteAudit(context, { service: "admin", resource: { workspace: context.workspace, type: ADMIN_INCIDENT_RESOURCE, id: updated.id } });
        return updated;
      },
    ),

    make<{ id: string; state?: "mitigated" | "resolved"; summary?: string }>(
      aiopsCapabilities.incidentResolve,
      async ({ id, state = "resolved", summary }, context) => {
        const repo = requireRepo();
        const existing = await repo.getIncident(context.workspace, id);
        if (!existing) throw new WorkspaceError("not_found", "There is no such operational incident in this organization.");
        await assertCanAccessIncident(context, existing);
        const at = now();
        const noteText = summary?.trim() || (state === "resolved" ? "Incident resolved." : "Incident mitigated.");
        const updated = await repo.atomically(async (store) => {
          const current = await store.getIncident(context.workspace, id);
          if (!current) throw new WorkspaceError("not_found", "There is no such operational incident in this organization.");
          const saved = await store.saveIncident({
            ...current,
            state,
            ...(state === "resolved" ? { resolvedAt: at, resolvedBy: context.actor.id } : {}),
            timeline: [...current.timeline, {
              id: randomUUID(),
              at,
              kind: state === "resolved" ? "resolved" : "mitigated",
              actorId: context.actor.id,
              summary: noteText,
            }],
            updatedAt: at,
          });
          if (state === "resolved") {
            await events?.publish(context, aiopsEvents.resolved.type, {
              id: saved.id,
              component: saved.component,
              runbookSkill: saved.runbookSkill,
              resolvedBy: context.actor.id,
              resolvedAt: at,
              summary: noteText,
            }, { subject: saved.id });
          } else {
            await events?.publish(context, aiopsEvents.changed.type, {
              id: saved.id,
              change: "mitigated",
              state: saved.state,
              severity: saved.severity,
              ...(saved.ownerUserId ? { ownerUserId: saved.ownerUserId } : {}),
              actorId: context.actor.id,
              summary: noteText,
            }, { subject: saved.id });
          }
          return saved;
        });
        noteAudit(context, { service: "admin", resource: { workspace: context.workspace, type: ADMIN_INCIDENT_RESOURCE, id: updated.id } });
        return updated;
      },
    ),

    make<{ signals: IncidentSignalInput[]; windowMinutes?: number }>(
      aiopsCapabilities.incidentCorrelate,
      async ({ signals, windowMinutes }, context): Promise<CorrelateSignalsResult> => {
        await requireAnyAdminStanding(context);
        const correlated = await ingestAndCorrelateSignals(
          context,
          signals,
          windowMinutes ?? Math.round(DEFAULT_CORRELATION_WINDOW_MS / 60_000),
        );
        noteAudit(context, {
          service: "admin",
          resource: { workspace: context.workspace, type: ADMIN_INCIDENT_RESOURCE, id: correlated.incident.id },
        });
        return correlated;
      },
    ),

    make<{ id: string }>(
      aiopsCapabilities.incidentDiagnose,
      async ({ id }, context): Promise<IncidentDiagnosisResult> => {
        const repo = requireRepo();
        const existing = await repo.getIncident(context.workspace, id);
        if (!existing) throw new WorkspaceError("not_found", "There is no such operational incident in this organization.");
        await assertCanAccessIncident(context, existing);
        const descriptor = runbookRegistry[existing.runbookSkill];
        const snapshot = monitoring ? await monitoring.snapshot().catch(() => undefined) : undefined;
        const { readOnlyChecks, likelyCauses, proposedPlan } = descriptor.diagnose(existing, snapshot);
        const modelConfigured = await isModelConfigured(models?.(), context.workspace);
        const secretaryDiagnosisAvailable = modelConfigured;
        const secretaryDiagnosisNote = modelConfigured
          ? undefined
          : "Secretary diagnosis is absent because no AI model is configured. Configure a model connection in Admin › Apps › AI models to enable AI-assisted diagnosis; deterministic runbook checks remain available.";
        const diagnosisSummary = `Runbook ${existing.runbookSkill}: ${likelyCauses.join(" ")} (${readOnlyChecks.filter((c) => c.status === "fail").length} failed check(s); ${proposedPlan.length} confirmed remediation step(s) proposed).`;
        // Strictly read-only query: never mutates incident state, timeline, updatedAt, or emits outbox events.
        const runbookStats = await repo.getRunbookStat(context.workspace, existing.runbookSkill);
        return {
          incident: { ...existing, diagnosisSummary },
          runbookSkill: existing.runbookSkill,
          requiredPrivilege: existing.requiredPrivilege,
          readOnlyChecks,
          likelyCauses,
          proposedPlan,
          modelConfigured,
          secretaryDiagnosisAvailable,
          ...(secretaryDiagnosisNote ? { secretaryDiagnosisNote } : {}),
          ...(runbookStats ? { runbookStats } : {}),
        };
      },
    ),

    make<{
      id: string;
      stepId: string;
      confirmed: boolean;
      note?: string;
      stepInput?: Record<string, unknown>;
      verificationOutcome?: "auto" | "pass" | "fail";
    }>(
      aiopsCapabilities.incidentRemediate,
      async (input, context): Promise<IncidentRemediationResult> => {
        // Autonomous agents, background agent wakes, and service accounts may NEVER execute mutating remediations.
        if (context.actor.kind === "agent" || context.actor.kind === "service" || context.actor.agent?.onItsOwn === true) {
          throw new WorkspaceError(
            "forbidden",
            "Autonomous agents and service accounts cannot execute mutating incident remediations without interactive human confirmation.",
          );
        }
        const repo = requireRepo();
        const existing = await repo.getIncident(context.workspace, input.id);
        if (!existing) throw new WorkspaceError("not_found", "There is no such operational incident in this organization.");
        await assertCanAccessIncident(context, existing);

        // Part O.6: Emergency Stop blocks all remediation executions immediately until lifted.
        if (await emergencyStopPort.isActive(context.workspace)) {
          throw new WorkspaceError(
            "conflict",
            "Organization-wide emergency stop is active; remediation actions are blocked until an administrator lifts it.",
            { detail: { emergencyStopActive: true } },
          );
        }

        // Fail closed before any mutation or capability dispatch when audit is required first.
        if (recordedFirst(context) && !audit) {
          throw new Unrecorded();
        }

        if (input.confirmed !== true) {
          throw new WorkspaceError(
            "precondition_failed",
            "Mutating remediation steps must be proposed via ask_for_plan and executed only after explicit human confirmation (confirmed: true).",
          );
        }

        // For any agent or delegated-app call, require server-verified human confirmation attached by the capability
        // pipeline (approved confirmation request or approved ask_for_plan step) — never trust caller input alone.
        let confirmedBy = context.actor.id;
        let verifiedConfirm: ReturnType<typeof verifiedConfirmationOf> | undefined;
        if (agentCall(context)) {
          verifiedConfirm = verifiedConfirmationOf(context);
          if (!verifiedConfirm) {
            throw new WorkspaceError(
              "precondition_failed",
              "Agent or delegated remediation calls require server-verified human confirmation (confirmation request or approved ask_for_plan).",
            );
          }
          confirmedBy = verifiedConfirm.confirmedBy ?? context.actor.id;
        }

        const descriptor = runbookRegistry[existing.runbookSkill];
        const beforeSnapshot = monitoring ? await monitoring.snapshot().catch(() => undefined) : undefined;
        const { proposedPlan } = descriptor.diagnose(existing, beforeSnapshot);
        const stepIndex = proposedPlan.findIndex((p) => p.stepId === input.stepId);
        const step = stepIndex >= 0 ? proposedPlan[stepIndex] : undefined;
        if (!step) {
          throw new WorkspaceError(
            "invalid_input",
            `Unknown remediation step "${input.stepId}" for runbook ${existing.runbookSkill}. Run admin.incident.diagnose first to inspect valid stepIds.`,
          );
        }

        const at = now();
        const registry = capabilitiesProvider?.();
        const stepInput = input.stepInput ?? {};
        // Forward caller identity & scopes into the inner capability call (dropping idempotencyKey to avoid outer collision).
        // When an agent/delegated-app call passed server-verified human confirmation on the outer remediation step,
        // propagate single-step in-person confirmation for that declared capability while keeping recordedFirst auditing intact.
        const buildInnerCtx = (capId: string, capInput: Record<string, unknown>, confirmedStep = false): ExecutionContext => {
          const { idempotencyKey: _outerKey, ...restCtx } = context;
          const inner: ExecutionContext = {
            ...restCtx,
            requestId: randomUUID(),
            correlationId: context.correlationId ?? context.requestId,
          };
          if (confirmedStep && verifiedConfirm && agentCall(inner)) {
            return askedInPerson(inner, fingerprintOf(capId, capInput));
          }
          return inner;
        };

        // Snapshot domain-specific state before executing so post-verification can compare before vs after.
        const beforeAutomation = existing.runbookSkill === "ops-data-sync"
          ? await automationHealth?.()?.summary(context.workspace, at - DAY_MS).catch(() => undefined)
          : undefined;

        let executionResult: unknown;
        let executionError: string | undefined;
        let dispatchedCapability: string | undefined;

        const runInner = async (capId: string, capInput: Record<string, unknown>) => {
          if (!registry) {
            throw new WorkspaceError("not_configured", `Capability registry is unavailable to execute ${capId}.`);
          }
          dispatchedCapability = capId;
          return registry.execute(capId, capInput, buildInnerCtx(capId, capInput, true));
        };

        const runProbeInner = async (capId: string, capInput: Record<string, unknown>) => {
          if (!registry) {
            throw new WorkspaceError("not_configured", `Capability registry is unavailable to execute ${capId}.`);
          }
          return registry.execute(capId, capInput, buildInnerCtx(capId, capInput, false));
        };

        // Real remediation capability execution (Part O.4): only declared runbook step capabilities may run.
        const testOutcomeOverride = testing === true && (input.verificationOutcome === "pass" || input.verificationOutcome === "fail")
          ? input.verificationOutcome
          : undefined;

        if (!testOutcomeOverride && step.capability && registry) {
          try {
            switch (step.stepId) {
              case "queues.retry-stalled": {
                if (typeof stepInput.id === "string" && stepInput.id.trim()) {
                  executionResult = await runInner("admin.task.retry", { id: stepInput.id.trim() });
                } else if (tasks) {
                  const failed = await tasks.list({ workspace: context.workspace, states: ["failed"], limit: 25 });
                  const retriedIds: string[] = [];
                  for (const task of failed) {
                    await runInner("admin.task.retry", { id: task.id });
                    retriedIds.push(task.id);
                  }
                  executionResult = { retriedIds, count: retriedIds.length };
                } else {
                  executionResult = { retriedIds: [], count: 0 };
                }
                break;
              }
              case "mail.restore-dns-dkim": {
                let to = typeof stepInput.to === "string" && stepInput.to.trim() ? stepInput.to.trim() : undefined;
                if (!to && memberships?.memberProfiles) {
                  const profiles = await memberships.memberProfiles(context.workspace, [context.actor.id]).catch(() => undefined);
                  to = profiles?.get(context.actor.id)?.email;
                }
                if (!to) to = "ops-verification@example.invalid";
                executionResult = await runInner("outbound.message.test", { to });
                break;
              }
              case "storage.reclaim-and-adjust": {
                if (Object.keys(stepInput).length > 0) {
                  executionResult = await runInner("admin.storage.limits.set", stepInput);
                } else {
                  executionResult = await runInner("admin.storage.limits.get", {});
                }
                break;
              }
              case "datasync.pause-and-retest": {
                const reason = input.note?.trim() || "Paused by AIOps confirmed remediation";
                if (typeof stepInput.id === "string" && stepInput.id.trim()) {
                  executionResult = await runInner("automation.admin.flow.pause", { id: stepInput.id.trim(), reason });
                } else {
                  const ids = beforeAutomation?.failingFlowIds ?? [];
                  const pausedIds: string[] = [];
                  for (const flowId of ids) {
                    await runInner("automation.admin.flow.pause", { id: flowId, reason });
                    pausedIds.push(flowId);
                  }
                  executionResult = { pausedIds, count: pausedIds.length };
                }
                break;
              }
              case "outside-connections.probe-and-recover": {
                let incidentConnectionId: string | undefined;
                for (let i = existing.evidence.length - 1; i >= 0; i -= 1) {
                  const candidate = existing.evidence[i]?.details?.connectionId;
                  if (typeof candidate === "string" && candidate.trim()) {
                    incidentConnectionId = candidate.trim();
                    break;
                  }
                }
                const providedConnectionId = typeof stepInput.connectionId === "string" && stepInput.connectionId.trim()
                  ? stepInput.connectionId.trim()
                  : undefined;
                if (incidentConnectionId && providedConnectionId && providedConnectionId !== incidentConnectionId) {
                  throw new WorkspaceError(
                    "forbidden",
                    `Runbook step "${step.stepId}" may only probe connection "${incidentConnectionId}" for this incident, not "${providedConnectionId}".`,
                  );
                }
                const targetConnectionId = incidentConnectionId ?? providedConnectionId;
                if (!targetConnectionId) {
                  executionError = "Incident evidence does not specify a connectionId to probe.";
                } else {
                  executionResult = await runInner("automation.health.probe", {
                    connectionId: targetConnectionId,
                    force: true,
                    ...(testing === true && (stepInput.simulatedOutcome === "ok" || stepInput.simulatedOutcome === "error")
                      ? { simulatedOutcome: stepInput.simulatedOutcome }
                      : {}),
                  });
                }
                break;
              }
              case "models.switch-fallback": {
                if (typeof stepInput.id === "string" && stepInput.id.trim()) {
                  executionResult = await runInner("models.connection.test", { id: stepInput.id.trim() });
                } else {
                  const mh = await modelsHealth?.()?.health(context.workspace, at).catch(() => undefined);
                  const targetIds = mh?.unhealthyConnectionIds ?? [];
                  if (targetIds.length > 0) {
                    const results: unknown[] = [];
                    for (const connId of targetIds) {
                      results.push(await runInner("models.connection.test", { id: connId }));
                    }
                    executionResult = results;
                  } else {
                    const listed = await runInner("models.connection.list", {}) as { id: string; enabled?: boolean }[];
                    const firstEnabled = Array.isArray(listed) ? listed.find((c) => c.enabled !== false) : undefined;
                    if (!firstEnabled) {
                      executionError = "No enabled AI model connection is configured to test.";
                    } else {
                      executionResult = await runInner("models.connection.test", { id: firstEnabled.id });
                    }
                  }
                }
                break;
              }
              case "signin.revoke-sessions-enforce-mfa": {
                if (typeof stepInput.key === "string" && stepInput.key.trim()) {
                  const targetKey = stepInput.key.trim();
                  if (!/^(identity|security|admin)\./.test(targetKey)) {
                    throw new WorkspaceError("forbidden", `Runbook step "${step.stepId}" may only modify identity/security/admin settings, not "${targetKey}".`);
                  }
                  executionResult = await runInner("admin.setting.change", stepInput);
                } else {
                  executionResult = await runInner("admin.security.posture.get", {});
                }
                break;
              }
              default: {
                if (Object.keys(stepInput).length > 0) {
                  executionResult = await runInner(step.capability, stepInput);
                }
                break;
              }
            }
          } catch (err) {
            if (err instanceof WorkspaceError && err.code === "forbidden") {
              throw err;
            }
            executionError = err instanceof Error ? err.message : String(err);
          }
        } else if (!testOutcomeOverride && step.stepId === "upgrades.verify-or-rollback" && beforeSnapshot?.worker.state === "held" && registry) {
          try {
            const report = await runInner("workspace.restore.get", {}) as { id?: string; state?: string } | undefined;
            if (report?.id && report.state === "held") {
              executionResult = await runInner("workspace.restore.release", { id: report.id });
            }
          } catch (err) {
            if (err instanceof WorkspaceError && err.code === "forbidden") throw err;
            executionError = err instanceof Error ? err.message : String(err);
          }
        }

        // Real live post-verification probe comparing before vs after state (Part O.4).
        let verified: boolean;
        let verificationSummary: string;
        if (testOutcomeOverride) {
          verified = testOutcomeOverride === "pass";
          verificationSummary = verified
            ? `Post-action verification passed (test probe): ${step.verifyCheck}`
            : `Post-action verification failed (test probe): ${step.verifyCheck}`;
        } else if (postVerifyProbe) {
          const probe = await postVerifyProbe({
            incident: existing,
            step,
            beforeSnapshot,
            executionResult,
            executionError,
          });
          verified = probe.verified;
          verificationSummary = probe.summary;
        } else if (executionError) {
          verified = false;
          verificationSummary = `Remediation capability ${dispatchedCapability ?? step.capability ?? step.stepId} failed: ${executionError}`;
        } else {
          const afterSnapshot = monitoring ? await monitoring.snapshot().catch(() => undefined) : undefined;
          switch (existing.runbookSkill) {
            case "ops-queues-and-workers": {
              const beforeFailed = beforeSnapshot?.queues.totalFailed ?? 0;
              const afterFailed = afterSnapshot?.queues.totalFailed ?? 0;
              const afterQueued = afterSnapshot?.queues.totalQueued ?? 0;
              const afterLag = afterSnapshot?.outbox.lagSeconds ?? 0;
              const workerHeld = afterSnapshot?.worker.state === "held";
              verified = !workerHeld && (
                (afterFailed === 0 && afterQueued < 100 && afterLag <= 60)
                || (beforeFailed > 0 && afterFailed < beforeFailed)
              );
              verificationSummary = verified
                ? `Live queue probe verified recovery: ${afterFailed} failed (was ${beforeFailed}), ${afterQueued} queued, outbox lag ${Math.round(afterLag)}s.`
                : `Live queue probe did not confirm recovery: ${afterFailed} failed (was ${beforeFailed}), ${afterQueued} queued, outbox lag ${Math.round(afterLag)}s${workerHeld ? ", worker held" : ""}.`;
              break;
            }
            case "ops-mail-delivery": {
              const certs = afterSnapshot?.tls.certificates ?? [];
              const expiring = certs.filter((c) => c.expiresInSeconds <= 14 * 86_400);
              let senderReady = false;
              let senderReason: string | undefined;
              if (registry) {
                try {
                  const sender = await runProbeInner("outbound.sender.get", {}) as { state?: string; reason?: string };
                  senderReady = sender?.state === "ready";
                  senderReason = sender?.reason ?? (sender?.state && sender.state !== "ready" ? sender.state : undefined);
                } catch (err) {
                  senderReason = err instanceof Error ? err.message : String(err);
                }
              }
              if (step.stepId === "mail.restore-dns-dkim") {
                verified = senderReady && expiring.length === 0;
                verificationSummary = verified
                  ? "Live mail probe verified outbound sender is ready, test delivery queued cleanly, and no TLS certificate expires within 14 days."
                  : `Live mail probe did not confirm recovery (${!senderReady ? `outbound sender not ready${senderReason ? `: ${senderReason}` : ""}` : `${expiring.length} TLS cert(s) expiring within 14 days`}).`;
              } else {
                verified = certs.length > 0 ? expiring.length === 0 : senderReady;
                verificationSummary = verified
                  ? "Live TLS probe verified active transport certificates exceed the 14-day threshold."
                  : `Live TLS probe did not confirm certificate renewal (${expiring.length > 0 ? `${expiring.length} certificate(s) still expire within 14 days` : "no active TLS certificate or ready mail transport found"}).`;
              }
              break;
            }
            case "ops-disk-and-storage": {
              const beforeDisk = beforeSnapshot?.storage.disk;
              const afterDisk = afterSnapshot?.storage.disk;
              if (!afterDisk) {
                verified = false;
                verificationSummary = "Live disk probe could not read host storage usage.";
              } else {
                const freed = beforeDisk ? afterDisk.availableBytes > beforeDisk.availableBytes : false;
                verified = afterDisk.usageRatio < 0.85 || (freed && afterDisk.usageRatio < 0.95);
                verificationSummary = verified
                  ? `Live disk probe confirmed safe storage capacity (${Math.round(afterDisk.usageRatio * 100)}% used).`
                  : `Live disk probe shows disk usage remains high at ${Math.round(afterDisk.usageRatio * 100)}% with no reclaimed space.`;
              }
              break;
            }
            case "ops-certificates": {
              const certs = afterSnapshot?.tls.certificates ?? [];
              const expiring = certs.filter((c) => c.expiresInSeconds <= 14 * 86_400);
              verified = expiring.length === 0 && (certs.length > 0 || afterSnapshot?.ready === true);
              verificationSummary = verified
                ? "Live TLS certificate probe confirmed all monitored certificates expire in more than 14 days."
                : `Live TLS certificate probe found ${expiring.length} certificate(s) still expiring within 14 days.`;
              break;
            }
            case "ops-backups": {
              const bStatus = await backupStatus?.latestBackup().catch(() => undefined);
              verified = Boolean(bStatus && !bStatus.held && bStatus.ageHours !== undefined && bStatus.ageHours <= 24);
              verificationSummary = verified
                ? `Live backup probe verified fresh backup artifact (${bStatus!.ageHours}h old).`
                : `Live backup probe did not confirm a recent verified backup (${bStatus?.ageHours !== undefined ? `last backup ${bStatus.ageHours}h old` : "no verified backup artifact found"}${bStatus?.held ? ", server held" : ""}).`;
              break;
            }
            case "ops-data-sync": {
              const afterAuto = await automationHealth?.()?.summary(context.workspace, at - DAY_MS).catch(() => undefined);
              const improved = Boolean(
                beforeAutomation && afterAuto && afterAuto.failingFlowIds.length < beforeAutomation.failingFlowIds.length,
              );
              verified = afterAuto !== undefined && ((afterAuto.failedFlows === 0 && afterAuto.syncErrors === 0) || improved);
              verificationSummary = verified
                ? `Live data-sync probe verified recovery (${afterAuto!.failedFlows} failed flows, ${afterAuto!.syncErrors} sync errors).`
                : `Live data-sync probe did not confirm recovery (${afterAuto ? `${afterAuto.failedFlows} failed flows, ${afterAuto.syncErrors} sync errors` : "automation health port unavailable"}).`;
              break;
            }
            case "ops-outside-connections": {
              const probeRes = executionResult as { ok?: boolean; health?: { breakerState?: string }; resumedRunsCount?: number } | undefined;
              verified = Boolean(probeRes && probeRes.ok === true && probeRes.health?.breakerState === "closed");
              verificationSummary = verified
                ? `Live outside-connection probe verified recovery (breaker closed, ${probeRes?.resumedRunsCount ?? 0} held run(s) resumed).`
                : "Live outside-connection probe did not confirm recovery; circuit breaker remains open to protect flows.";
              break;
            }
            case "ops-model-providers": {
              const afterModels = await modelsHealth?.()?.health(context.workspace, at).catch(() => undefined);
              const testOk = Array.isArray(executionResult)
                ? executionResult.every((r) => (r as { ok?: boolean })?.ok === true)
                : (executionResult as { ok?: boolean } | undefined)?.ok !== false;
              verified = Boolean(afterModels && afterModels.totalConnections > 0 && afterModels.degradedProviders === 0 && testOk);
              verificationSummary = verified
                ? `Live model provider probe verified ${afterModels!.totalConnections} enabled connection(s) healthy and 0 degraded providers.`
                : `Live model provider probe did not confirm recovery (${afterModels ? `${afterModels.degradedProviders} degraded provider(s), ${afterModels.totalConnections} connection(s)` : "models health port unavailable"}).`;
              break;
            }
            case "ops-sign-in-anomalies": {
              type PostureProbe = {
                summary?: { highRiskOpen?: number };
                checks?: { status?: string; severity?: string }[];
              };
              let posture: PostureProbe | undefined;
              let postureError: string | undefined;
              if (dispatchedCapability === "admin.security.posture.get") {
                posture = executionResult as PostureProbe | undefined;
              } else if (registry) {
                try {
                  posture = await runProbeInner("admin.security.posture.get", {}) as PostureProbe | undefined;
                } catch (err) {
                  postureError = err instanceof Error ? err.message : String(err);
                }
              }
              if (!posture || !Array.isArray(posture.checks)) {
                verified = false;
                verificationSummary = `Live security posture probe could not verify sign-in posture${postureError ? ` (${postureError})` : " (security posture checks unavailable)"}.`;
              } else {
                const failingHighChecks = posture.checks.filter((c) => c.status === "action_needed" && c.severity === "high").length;
                const highRiskOpen = Math.max(
                  failingHighChecks,
                  typeof posture.summary?.highRiskOpen === "number" ? posture.summary.highRiskOpen : 0,
                );
                verified = highRiskOpen === 0;
                verificationSummary = verified
                  ? "Live security posture probe verified sign-in hardening with 0 open high-severity posture checks."
                  : `Live security posture probe found ${highRiskOpen} high-severity security check(s) still needing action; apply targeted sign-in policy or activate Emergency Stop.`;
              }
              break;
            }
            case "ops-collaboration": {
              verified = Boolean(afterSnapshot?.ready === true && afterSnapshot.database.state === "up");
              verificationSummary = verified
                ? "Live collaboration probe confirmed readiness and healthy database connectivity."
                : `Live collaboration probe did not confirm recovery (ready=${String(afterSnapshot?.ready)}, db=${afterSnapshot?.database.state ?? "unknown"}).`;
              break;
            }
            case "ops-upgrades": {
              verified = Boolean(afterSnapshot?.ready === true && afterSnapshot.worker.state !== "held");
              verificationSummary = verified
                ? `Live upgrade probe confirmed server readiness (version ${afterSnapshot!.version}, worker ${afterSnapshot!.worker.state}).`
                : `Live upgrade probe did not confirm recovery (ready=${String(afterSnapshot?.ready)}, worker=${afterSnapshot?.worker.state ?? "unknown"}).`;
              break;
            }
          }
        }

        const nextPlanStep = proposedPlan[stepIndex + 1];
        const fallbackNextStep = nextPlanStep
          ? `Next runbook step (${nextPlanStep.stepId}): ${nextPlanStep.title}. Fallback: ${step.fallbackNextStep}`
          : step.fallbackNextStep;

        if (!verified && !verificationSummary.includes("Recommended next step")) {
          verificationSummary = `${verificationSummary} Recommended next step: ${fallbackNextStep}`;
        }

        const action: IncidentActionRecord = {
          id: randomUUID(),
          at,
          actorId: context.actor.id,
          runbookSkill: existing.runbookSkill,
          stepId: step.stepId,
          title: step.title,
          confirmedBy,
          status: verified ? "verified" : "failed",
          effectPreview: step.effectPreview,
          verified,
          verificationSummary,
          ...(!verified ? {
            fallbackNextStep,
            error: executionError ?? "Live post-action recovery probe did not confirm recovery.",
          } : {}),
        };

        const outcome = await repo.atomically(async (store) => {
          const current = await store.getIncident(context.workspace, input.id);
          if (!current) throw new WorkspaceError("not_found", "There is no such operational incident in this organization.");

          const prevStats = await store.getRunbookStat(context.workspace, current.runbookSkill);
          const attempts = (prevStats?.attempts ?? 0) + 1;
          const successes = (prevStats?.successes ?? 0) + (verified ? 1 : 0);
          const failures = (prevStats?.failures ?? 0) + (verified ? 0 : 1);
          const failureRatio = attempts > 0 ? failures / attempts : 0;
          const shouldProposeRevision = !verified
            && failures >= RUNBOOK_REVISION_MIN_FAILURES
            && failureRatio >= RUNBOOK_REVISION_FAILURE_RATIO;
          const revisionProposedAt = prevStats?.revisionProposedAt ?? (shouldProposeRevision ? at : undefined);

          const savedStats: RunbookEffectivenessStat = await store.saveRunbookStat({
            workspaceId: context.workspace,
            runbookSkill: current.runbookSkill,
            attempts,
            successes,
            failures,
            successRate: attempts > 0 ? Number((successes / attempts).toFixed(4)) : 1,
            ...(revisionProposedAt !== undefined ? { revisionProposedAt } : {}),
            updatedAt: at,
          });

          const nextState: IncidentState = current.state === "resolved"
            ? "resolved"
            : verified
              ? "mitigated"
              : "investigating";

          const timelineEntries: IncidentTimelineEntry[] = [
            {
              id: randomUUID(),
              at,
              kind: "remediation_executed",
              actorId: context.actor.id,
              summary: `Executed confirmed remediation step "${step.title}"${dispatchedCapability ? ` via ${dispatchedCapability}` : ""}${input.note?.trim() ? ` (${input.note.trim()})` : ""}.`,
              detail: {
                stepId: step.stepId,
                runbookSkill: current.runbookSkill,
                ...(dispatchedCapability ? { capability: dispatchedCapability } : {}),
                ...(executionError ? { error: executionError } : {}),
              },
            },
            {
              id: randomUUID(),
              at: at + 1,
              kind: "verified",
              actorId: context.actor.id,
              summary: verificationSummary,
              detail: {
                verified,
                ...(!verified ? { fallbackNextStep } : {}),
                ...(revisionProposedAt ? { revisionProposedAt } : {}),
              },
            },
          ];

          const savedIncident = await store.saveIncident({
            ...current,
            state: nextState,
            actions: [...current.actions, action],
            timeline: [...current.timeline, ...timelineEntries],
            updatedAt: at + 1,
          });

          await events?.publish(context, aiopsEvents.changed.type, {
            id: savedIncident.id,
            change: "remediated",
            state: savedIncident.state,
            severity: savedIncident.severity,
            ...(savedIncident.ownerUserId ? { ownerUserId: savedIncident.ownerUserId } : {}),
            actorId: context.actor.id,
            summary: verificationSummary,
          }, { subject: savedIncident.id });

          return {
            incident: savedIncident,
            runbookStats: savedStats,
            revisionProposed: Boolean(revisionProposedAt),
          };
        });

        noteAudit(context, {
          service: "admin",
          resource: { workspace: context.workspace, type: ADMIN_INCIDENT_RESOURCE, id: outcome.incident.id },
        });

        return {
          incident: outcome.incident,
          action,
          verified,
          verificationSummary,
          ...(!verified ? { fallbackNextStep } : {}),
          runbookStats: outcome.runbookStats,
          revisionProposed: outcome.revisionProposed,
        };
      },
      { alwaysRequireConfirmation: true },
    ),

    make<PatrolRunInput>(
      aiopsCapabilities.patrolRun,
      (input, context) => executePatrol(input, context),
    ),

    make<{ limit?: number }>(
      aiopsCapabilities.patrolList,
      async ({ limit }, context) => {
        await requireAnyAdminStanding(context);
        const runs = await requireRepo().listPatrolRuns(context.workspace, limit ?? 20);
        if (await isCallerUnrestricted(context)) return runs;
        const orgPrivs = await callerOrgWidePrivileges(context);
        return runs.map((run) => ({
          ...run,
          checks: run.checks.filter((c) => orgPrivs.has(c.requiredPrivilege)),
          predictions: run.predictions.filter((p) => orgPrivs.has(p.requiredPrivilege)),
        }));
      },
    ),

    make<Record<string, never>>(
      aiopsCapabilities.emergencyStopGet,
      async (_input, context) => {
        await requireAnyAdminStanding(context);
        return readEmergencyStop(context.workspace);
      },
    ),

    make<{ reason: string }>(
      aiopsCapabilities.emergencyStopActivate,
      async ({ reason }, context): Promise<EmergencyStopState> => {
        await assertCanControlEmergencyStop(context);
        const trimmed = reason.trim();
        if (!trimmed) {
          throw new WorkspaceError("invalid_input", "Provide a clear reason for activating Emergency Stop.");
        }
        if (recordedFirst(context) && !audit) {
          throw new Unrecorded();
        }
        const at = now();
        const repo = requireRepo();
        const saved = await repo.saveEmergencyStop({
          workspaceId: context.workspace,
          active: true,
          reason: trimmed,
          activatedBy: context.actor.id,
          activatedAt: at,
          updatedAt: at,
        });
        noteAudit(context, {
          service: "admin",
          resource: { workspace: context.workspace, type: ADMIN_EMERGENCY_STOP_RESOURCE, id: context.workspace },
          ruleExecution: {
            engine: "security_alert",
            ruleId: "emergency_stop",
            ruleName: "Organization-wide Emergency Stop",
            trigger: "admin.emergencystop.activate",
            targetType: ADMIN_EMERGENCY_STOP_RESOURCE,
            targetId: context.workspace,
            action: "activate",
            outcome: "done",
          },
        });
        await events?.publish(context, aiopsEvents.emergencyStopChanged.type, {
          active: true,
          at,
        }, { subject: context.workspace }).catch(() => undefined);
        if (notifications) {
          const routing = await resolvePrivilegeRouting(context.workspace, "admin.emergencystop.manage", ["admin.security.manage"]);
          const recipients = [...new Set([...routing.holderIds, ...(context.actor.kind === "person" ? [context.actor.id] : [])])];
          if (recipients.length > 0) {
            await notifications.notify(context, {
              recipients,
              includeActor: true,
              app: "admin",
              category: "alert",
              key: `admin.emergencystop.activated:${context.workspace}:${at}`,
              link: "/#/admin/p/console.alerts",
              resource: { type: ADMIN_EMERGENCY_STOP_RESOURCE, id: context.workspace },
              urgency: "high",
              title: { id: "admin.notify.emergencyStop.activated" },
              body: {
                id: "admin.notify.emergencyStop.activatedBody",
                params: { actor: context.actor.name || context.actor.id, reason: trimmed },
              },
              attention: {
                kind: "admin.emergencystop",
                level: "P0",
                levelReason: "Organization-wide emergency stop activated",
                decision: false,
                requiredPrivilege: "admin.emergencystop.manage",
                facts: {
                  kind: "request",
                  summaryLines: [
                    "Status: Active",
                    `Activated by: ${context.actor.name || context.actor.id}`,
                    `Reason: ${trimmed}`,
                  ],
                },
                secondLevelLinks: [{
                  kind: "other",
                  label: "Manage Emergency Stop in Admin Alert Center",
                  href: "/#/admin/p/console.alerts",
                }],
              },
            }).catch(() => undefined);
          }
        }
        return saved;
      },
    ),

    make<{ note?: string }>(
      aiopsCapabilities.emergencyStopLift,
      async ({ note }, context): Promise<EmergencyStopState> => {
        await assertCanControlEmergencyStop(context);
        if (recordedFirst(context) && !audit) {
          throw new Unrecorded();
        }
        const at = now();
        const repo = requireRepo();
        const prev = await readEmergencyStop(context.workspace);
        const saved = await repo.saveEmergencyStop({
          workspaceId: context.workspace,
          active: false,
          ...(note?.trim() ? { reason: note.trim() } : prev.reason ? { reason: prev.reason } : {}),
          ...(prev.activatedBy ? { activatedBy: prev.activatedBy } : {}),
          ...(prev.activatedAt !== undefined ? { activatedAt: prev.activatedAt } : {}),
          liftedBy: context.actor.id,
          liftedAt: at,
          updatedAt: at,
        });
        noteAudit(context, {
          service: "admin",
          resource: { workspace: context.workspace, type: ADMIN_EMERGENCY_STOP_RESOURCE, id: context.workspace },
          ruleExecution: {
            engine: "security_alert",
            ruleId: "emergency_stop",
            ruleName: "Organization-wide Emergency Stop",
            trigger: "admin.emergencystop.lift",
            targetType: ADMIN_EMERGENCY_STOP_RESOURCE,
            targetId: context.workspace,
            action: "lift",
            outcome: "done",
          },
        });
        await events?.publish(context, aiopsEvents.emergencyStopChanged.type, {
          active: false,
          at,
        }, { subject: context.workspace }).catch(() => undefined);
        if (notifications) {
          const routing = await resolvePrivilegeRouting(context.workspace, "admin.emergencystop.manage", ["admin.security.manage"]);
          const recipients = [...new Set([...routing.holderIds, ...(context.actor.kind === "person" ? [context.actor.id] : [])])];
          if (recipients.length > 0) {
            await notifications.notify(context, {
              recipients,
              includeActor: true,
              app: "admin",
              category: "alert",
              key: `admin.emergencystop.lifted:${context.workspace}:${at}`,
              link: "/#/admin/p/console.alerts",
              resource: { type: ADMIN_EMERGENCY_STOP_RESOURCE, id: context.workspace },
              urgency: "high",
              title: { id: "admin.notify.emergencyStop.lifted" },
              body: {
                id: "admin.notify.emergencyStop.liftedBody",
                params: {
                  actor: context.actor.name || context.actor.id,
                  note: note?.trim() ? ` (${note.trim()})` : "",
                },
              },
              attention: {
                kind: "admin.emergencystop",
                level: "P0",
                levelReason: "Organization-wide emergency stop lifted",
                decision: false,
                requiredPrivilege: "admin.emergencystop.manage",
                facts: {
                  kind: "request",
                  summaryLines: [
                    "Status: Lifted",
                    `Lifted by: ${context.actor.name || context.actor.id}`,
                    ...(note?.trim() ? [`Note: ${note.trim()}`] : []),
                  ],
                },
                secondLevelLinks: [{
                  kind: "other",
                  label: "Open Admin Alert Center",
                  href: "/#/admin/p/console.alerts",
                }],
              },
            }).catch(() => undefined);
          }
        }
        return saved;
      },
    ),

    make<{
      key: string;
      scope?: "organization" | "department" | "group" | "user";
      departmentId?: string;
      groupId?: string;
      userId?: string;
    }>(
      aiopsCapabilities.explainSetting,
      async (input, context): Promise<SettingExplanation> => {
        await requireAnyAdminStanding(context);
        const key = input.key.trim();
        const definition = configuration.definition(key);
        if (!definition) {
          throw new WorkspaceError("not_found", `${key} is not a setting of this server.`);
        }
        // Deployment-only settings (environment/file only) are strictly restricted to deployment administrators.
        if (!definition.scopes.length && !context.scopes.includes("admin")) {
          throw new WorkspaceError("forbidden", `Deployment-only setting "${key}" can only be inspected by deployment administrators.`);
        }

        const deptId = input.departmentId?.trim() || undefined;
        const groupId = input.groupId?.trim() || undefined;
        const userId = input.userId?.trim() || undefined;
        const targetScope: "organization" | "department" | "group" | "user" = input.scope
          ?? (deptId ? "department" : groupId ? "group" : userId ? "user" : "organization");

        const unrestricted = await isCallerUnrestricted(context);
        const grant = grantedAdminPrivilege(context);
        if (!unrestricted) {
          if (!grant) {
            throw new WorkspaceError("forbidden", `Your administrative privileges do not cover setting "${key}".`);
          }
          if (grant.mode === "department") {
            if (!deptId || targetScope !== "department" || groupId || userId) {
              throw new WorkspaceError(
                "forbidden",
                "Department-scoped administrators may only inspect department-scoped settings for their assigned departments.",
              );
            }
            if (!definition.scopes.includes("department")) {
              throw new WorkspaceError(
                "forbidden",
                `Setting "${key}" is not department-scoped and cannot be inspected by department-scoped administrators.`,
              );
            }
            if (memberships?.departmentExists && !await memberships.departmentExists(context.workspace, deptId)) {
              throw new WorkspaceError("not_found", "There is no such department in this organization.");
            }
            const deptPrefixes = adminPrivileges
              ? await adminPrivileges.settingPrefixesFor(context, { scope: "department", departmentId: deptId })
              : grant.settingPrefixes;
            if (!deptPrefixes || !privilegeCoversSettingKey({ settingPrefixes: deptPrefixes }, key)) {
              throw new WorkspaceError("forbidden", `Your department administrative privileges do not cover setting "${key}".`);
            }
          } else {
            const orgPrefixes = adminPrivileges
              ? await adminPrivileges.settingPrefixesFor(context, { scope: "organization" })
              : grant.settingPrefixes;
            if (!orgPrefixes || !privilegeCoversSettingKey({ settingPrefixes: orgPrefixes }, key)) {
              throw new WorkspaceError("forbidden", `Your administrative privileges do not cover setting "${key}".`);
            }
          }
        }

        if (deptId && memberships?.departmentExists && !await memberships.departmentExists(context.workspace, deptId)) {
          throw new WorkspaceError("not_found", "There is no such department in this organization.");
        }
        if (groupId && memberships?.groupExists && !await memberships.groupExists(context.workspace, groupId)) {
          throw new WorkspaceError("not_found", "There is no such group in this organization.");
        }
        if (userId && memberships?.memberIds) {
          const members = await memberships.memberIds(context.workspace);
          if (!members.includes(userId)) {
            throw new WorkspaceError("not_found", "There is no such member in this organization.");
          }
        }

        const at: ConfigContext = {
          organization: context.workspace,
          ...(deptId ? { department: deptId } : {}),
          ...(groupId ? { group: groupId } : {}),
          ...(userId ? { user: userId } : targetScope === "user" ? { user: context.actor.id } : {}),
        };
        const effective = await configuration.resolve(key, at);
        const isSecret = definition.type === "secret";

        const layers: SettingExplanationLayer[] = [];
        layers.push({
          layer: "default",
          ...(isSecret ? { set: definition.default !== undefined } : definition.default !== undefined ? { value: definition.default } : {}),
          active: effective.source === "default",
          note: effective.source === "default" ? "Active default value." : "Built-in default.",
        });
        if (effective.source === "file" || effective.source === "environment") {
          layers.push({
            layer: effective.source,
            ...(isSecret ? { set: effective.set } : { value: effective.value }),
            active: true,
            note: `Deployment ${effective.source} layer sets the effective value.`,
          });
        }
        const orgStored = definition.scopes.includes("organization")
          ? await configuration.stored(key, "organization", placesOf(context.workspace))
          : undefined;
        if (orgStored && (orgStored.value !== undefined || orgStored.set || orgStored.lock)) {
          layers.push({
            layer: "organization",
            scopeId: context.workspace,
            ...(isSecret ? { set: orgStored.set } : orgStored.value !== undefined ? { value: orgStored.value } : {}),
            ...(orgStored.lock ? { lock: orgStored.lock } : {}),
            active: effective.source === "organization",
            note: orgStored.lock
              ? `Locked at organization layer: ${orgStored.lock}`
              : effective.source === "organization"
                ? "Active organization value."
                : "Configured at organization layer.",
          });
        }
        let own = orgStored;
        if (deptId && definition.scopes.includes("department")) {
          const deptStored = await configuration.stored(key, "department", { organization: context.workspace, department: deptId });
          if (targetScope === "department") own = deptStored;
          if (deptStored.value !== undefined || deptStored.set || deptStored.lock) {
            layers.push({
              layer: "department",
              scopeId: deptId,
              ...(isSecret ? { set: deptStored.set } : deptStored.value !== undefined ? { value: deptStored.value } : {}),
              ...(deptStored.lock ? { lock: deptStored.lock } : {}),
              active: effective.source === "department" && effective.sourceDepartment === deptId,
              note: deptStored.lock
                ? `Locked at department ${deptId}: ${deptStored.lock}`
                : effective.source === "department" && effective.sourceDepartment === deptId
                  ? "Active department policy value."
                  : "Configured at department layer.",
            });
          }
        }
        if (groupId && definition.scopes.includes("group")) {
          const groupStored = await configuration.stored(key, "group", { organization: context.workspace, group: groupId });
          if (targetScope === "group") own = groupStored;
          if (groupStored.value !== undefined || groupStored.set || groupStored.lock) {
            layers.push({
              layer: "group",
              scopeId: groupId,
              ...(isSecret ? { set: groupStored.set } : groupStored.value !== undefined ? { value: groupStored.value } : {}),
              ...(groupStored.lock ? { lock: groupStored.lock } : {}),
              active: effective.source === "group" && Boolean(effective.sourceGroups?.includes(groupId)),
              note: groupStored.lock
                ? `Locked at group ${groupId}: ${groupStored.lock}`
                : effective.source === "group" && effective.sourceGroups?.includes(groupId)
                  ? "Active group exception value."
                  : "Configured at group layer.",
            });
          }
        }
        if ((userId || targetScope === "user") && definition.scopes.includes("user")) {
          const targetUserId = userId ?? context.actor.id;
          const userStored = await configuration.stored(key, "user", { organization: context.workspace, user: targetUserId });
          if (targetScope === "user") own = userStored;
          if (userStored.value !== undefined || userStored.set) {
            layers.push({
              layer: "user",
              scopeId: targetUserId,
              ...(isSecret ? { set: userStored.set } : userStored.value !== undefined ? { value: userStored.value } : {}),
              active: effective.source === "user",
              note: effective.source === "user" ? "Active personal preference." : "Stored personal preference (overridden by higher layer or lock).",
            });
          }
        }

        const locked = Boolean(effective.locked);
        const lockLayer = effective.locked?.by;
        const lockReason = effective.locked?.reason;
        const ownValue = isSecret ? undefined : own?.value;
        const effectiveValue = isSecret ? undefined : effective.value;
        const shownEffective = isSecret ? (effective.set ? "[secret set]" : "[not set]") : JSON.stringify(effectiveValue);
        const overridden = Boolean(
          (locked && lockLayer !== targetScope)
          || (ownValue !== undefined && JSON.stringify(ownValue) !== JSON.stringify(effectiveValue))
          || (effective.source !== targetScope && (effective.source === "environment" || effective.source === "file" || effective.source === "organization" || effective.source === "department")),
        );

        let reason: string;
        if (locked && lockLayer && lockLayer !== targetScope) {
          reason = `Setting "${key}" does not apply at the ${targetScope} layer because it is locked by the ${lockLayer} layer${lockReason ? ` ("${lockReason}")` : ""}. Effective value is ${shownEffective} from ${effective.source}.`;
        } else if (locked && lockLayer) {
          reason = `Setting "${key}" is set to ${shownEffective} from the ${effective.source} layer and locked at the ${lockLayer} layer${lockReason ? ` ("${lockReason}")` : ""}, preventing lower layers from overriding it.`;
        } else if ((definition.floor || definition.narrows) && ownValue !== undefined && JSON.stringify(ownValue) !== JSON.stringify(effectiveValue)) {
          reason = `Setting "${key}" is a ${definition.floor ? "safety floor" : "narrowing limit"}: the ${targetScope} value (${JSON.stringify(ownValue)}) cannot loosen the stricter effective value ${shownEffective} from the ${effective.source} layer.`;
        } else if (effective.source !== targetScope) {
          reason = `Setting "${key}" currently inherits its effective value ${shownEffective} from the ${effective.source} layer${effective.sourceDepartment ? ` (department ${effective.sourceDepartment})` : ""}${effective.sourceGroups?.length ? ` (group ${effective.sourceGroups.join(", ")})` : ""}.`;
        } else {
          reason = `Setting "${key}" applies directly from the ${effective.source} layer with effective value ${shownEffective}.`;
        }

        return {
          key: definition.key,
          label: definition.label,
          description: definition.description,
          module: definition.key.split(".")[0],
          scope: targetScope,
          ...(isSecret ? { effectiveSet: Boolean(effective.set) } : effectiveValue !== undefined ? { effectiveValue } : {}),
          effectiveSource: effective.source,
          ...(effective.sourceDepartment ? { sourceDepartment: effective.sourceDepartment } : {}),
          ...(effective.sourceGroups ? { sourceGroups: effective.sourceGroups } : {}),
          ...(effective.sourceGroupRank !== undefined ? { sourceGroupRank: effective.sourceGroupRank } : {}),
          locked,
          ...(lockLayer ? { lockLayer } : {}),
          ...(lockReason ? { lockReason } : {}),
          ...(effective.locked?.departmentId ? { lockDepartmentId: effective.locked.departmentId } : {}),
          ...(effective.locked?.groupId ? { lockGroupId: effective.locked.groupId } : {}),
          floor: Boolean(definition.floor),
          narrows: Boolean(definition.narrows),
          ...(ownValue !== undefined ? { ownValue } : {}),
          ...(own?.version !== undefined ? { ownVersion: own.version } : {}),
          overridden,
          reason,
          layers,
        };
      },
    ),
  ];

  const signalIngestionPort: AiopsSignalIngestionPort = {
    async correlateSystemSignal(workspaceId, signal) {
      const correlated = await ingestAndCorrelateSignals(
        systemContext(workspaceId),
        [signal],
        30,
        { systemBypass: true },
      );
      return { incidentId: correlated.incident.id, created: correlated.created };
    },
    async appendSystemNote(workspaceId, incidentId, summary, opts) {
      if (!repository) return;
      const at = now();
      const ctx = systemContext(workspaceId);
      await repository.atomically(async (store) => {
        const current = await store.getIncident(workspaceId, incidentId);
        if (!current) return;
        const shouldResolve = Boolean(opts?.resolve) && current.state !== "resolved";
        const nextState: IncidentState = shouldResolve ? "resolved" : current.state;
        const entry: IncidentTimelineEntry = {
          id: randomUUID(),
          at,
          kind: shouldResolve ? "resolved" : "note",
          actorId: SYSTEM_ACTOR.id,
          summary,
        };
        const saved = await store.saveIncident({
          ...current,
          state: nextState,
          timeline: [...current.timeline, entry],
          updatedAt: at,
          ...(shouldResolve ? { resolvedAt: at, resolvedBy: SYSTEM_ACTOR.id } : {}),
        });
        if (shouldResolve) {
          await events?.publish(ctx, aiopsEvents.resolved.type, {
            id: saved.id,
            component: saved.component,
            runbookSkill: saved.runbookSkill,
            resolvedBy: SYSTEM_ACTOR.id,
            resolvedAt: at,
            summary,
          }, { subject: saved.id });
        } else {
          await events?.publish(ctx, aiopsEvents.changed.type, {
            id: saved.id,
            change: "mitigated",
            state: saved.state,
            severity: saved.severity,
            ...(saved.ownerUserId ? { ownerUserId: saved.ownerUserId } : {}),
            actorId: SYSTEM_ACTOR.id,
            summary,
          }, { subject: saved.id });
        }
      });
    },
  };

  return {
    capabilities,
    emergencyStopPort,
    signalIngestionPort,
    runScheduledPatrol,
    serve(app: FastifyInstance, allow: ServerContext["allow"]) {
      app.get(EMERGENCY_STOP_ROUTE, {
        preHandler: allow("read"),
        schema: {
          summary: "Organization Emergency Stop status for the workspace shell banner",
          tags: ["admin"],
        },
      }, async (request) => {
        const workspace = request.principal?.workspace;
        if (!workspace?.id) {
          throw new WorkspaceError("forbidden", "An active organization is required.");
        }
        if (workspace.role === "guest") {
          return { workspaceId: workspace.id, active: false, updatedAt: 0 };
        }
        const state = await readEmergencyStop(workspace.id);
        // Minimize disclosure on the workspace-wide banner route: never expose actor IDs or historical post-lift reasons.
        return {
          workspaceId: workspace.id,
          active: state.active,
          ...(state.active && state.reason ? { reason: state.reason } : {}),
          updatedAt: state.updatedAt,
        };
      });
    },
  };
}
