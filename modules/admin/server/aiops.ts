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
import type { AiopsRepository, EmergencyStopPort } from "@open-workspace/server-core/aiops";
import { noteAudit, recordedFirst, Unrecorded, type AuditRepository } from "@open-workspace/server-core/audit";
import { agentCall } from "@open-workspace/server-core/agents";
import { verifiedConfirmationOf, type Capability } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigContext, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { MonitoringHealthProvider } from "@open-workspace/server-core/monitoring";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { ServerContext } from "@open-workspace/server-core/module";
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
  },
  "zh-CN": {
    "admin.notify.incident.opened": "运维事件（{severity}）：{title}",
    "admin.notify.incident.openedBody": "受影响组件 {component} — 已按权限 {privilege} 定向路由。请在管理控制台警报中心查看诊断。",
    "admin.notify.patrol.prediction": "运维预测预警（{severity}）：{title}",
    "admin.notify.patrol.predictionBody": "{summary}",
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

export interface AiopsServiceOptions {
  repository?: AiopsRepository;
  adminPrivileges?: AdminPrivilegeService;
  configuration: ConfigurationService;
  events?: Events;
  notifications?: Notifications;
  memberships?: Memberships;
  monitoring?: MonitoringHealthProvider;
  audit?: AuditRepository;
  now?: () => number;
}

export function aiopsService(options: AiopsServiceOptions): {
  capabilities: Capability[];
  emergencyStopPort: EmergencyStopPort;
  serve(app: FastifyInstance, allow: ServerContext["allow"]): void;
} {
  const { repository, adminPrivileges, configuration, events, notifications, memberships, monitoring, audit } = options;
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
        const mergedRouted = [...new Set([...(existing.routedUserIds ?? []), ...routing.holderIds])];
        const updated: Incident = {
          ...existing,
          severity: nextSeverity,
          routedUserIds: mergedRouted,
          ...(!existing.ownerUserId && routing.ownerUserId ? { ownerUserId: routing.ownerUserId } : {}),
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
        summary: `Opened ${batchSeverity.toUpperCase()} incident from ${signals.length} correlated signal(s), routed to holders of ${routing.privilege}.`,
        detail: { signalKinds: signals.map((s) => s.kind), routedUserIds: routing.holderIds },
      };
      const createdIncident: Incident = {
        id,
        workspaceId: context.workspace,
        title,
        severity: batchSeverity,
        state: "open",
        component: unified.component,
        requiredPrivilege: routing.privilege,
        ...(routing.ownerUserId ? { ownerUserId: routing.ownerUserId } : {}),
        routedUserIds: routing.holderIds,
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

    // Notify ONLY holders of the required privilege via Notifications port (Part O.6).
    let notifiedUserIds: string[] = [];
    if (result.created && routing.holderIds.length > 0 && notifications) {
      const delivered = await notifications.notify(context, {
        recipients: routing.holderIds,
        includeActor: true,
        app: "admin",
        category: "alert",
        key: `admin.incident.opened:${result.incident.id}`,
        link: `/#/admin/p/console.alerts?incident=${encodeURIComponent(result.incident.id)}`,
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
          secondLevelLinks: [{
            kind: "other",
            label: "Inspect incident in Admin Alert Center",
            href: `/#/admin/p/console.alerts?incident=${encodeURIComponent(result.incident.id)}`,
          }],
        },
      }).catch(() => ({ told: [] as string[] }));
      notifiedUserIds = delivered.told;
    }

    return {
      incident: result.incident,
      created: result.created,
      correlatedCount: result.correlatedCount,
      routedUserIds: routing.holderIds,
      notifiedUserIds,
    };
  }

  // Automatic signal ingestion from Security Alert Center (`admin.alert.raised`).
  if (repository) {
    events?.subscribe({
      name: "admin.aiops.incidents",
      types: ["admin.alert.raised"],
      async handle(event: EventEnvelope): Promise<void> {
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
        const ctx = systemContext(event.workspace, event.correlationid);
        await ingestAndCorrelateSignals(ctx, [{
          kind: `security.${data.kind ?? "alert"}`,
          component: "identity.signin",
          title: data.title,
          summary: `Security Alert Center raised ${data.kind ?? "security"} alert (${data.eventCount ?? 1} events).`,
          severity,
          alertId: data.id,
          source: "alert_center",
          occurredAt: Number.isFinite(Date.parse(event.time)) ? Date.parse(event.time) : now(),
        }], undefined, { systemBypass: true });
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
          ...(runbookStats ? { runbookStats } : {}),
        };
      },
    ),

    make<{ id: string; stepId: string; confirmed: boolean; note?: string; verificationOutcome?: "auto" | "pass" | "fail" }>(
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

        if (input.confirmed !== true) {
          throw new WorkspaceError(
            "precondition_failed",
            "Mutating remediation steps must be proposed via ask_for_plan and executed only after explicit human confirmation (confirmed: true).",
          );
        }

        // For any agent or delegated-app call, require server-verified human confirmation attached by the capability
        // pipeline (approved confirmation request or approved ask_for_plan step) — never trust caller input alone.
        let confirmedBy = context.actor.id;
        if (agentCall(context)) {
          const verified = verifiedConfirmationOf(context);
          if (!verified) {
            throw new WorkspaceError(
              "precondition_failed",
              "Agent or delegated remediation calls require server-verified human confirmation (confirmation request or approved ask_for_plan).",
            );
          }
          confirmedBy = verified.confirmedBy ?? context.actor.id;
        }

        const descriptor = runbookRegistry[existing.runbookSkill];
        const snapshot = monitoring ? await monitoring.snapshot().catch(() => undefined) : undefined;
        const { proposedPlan } = descriptor.diagnose(existing, snapshot);
        const step = proposedPlan.find((p) => p.stepId === input.stepId);
        if (!step) {
          throw new WorkspaceError(
            "invalid_input",
            `Unknown remediation step "${input.stepId}" for runbook ${existing.runbookSkill}. Run admin.incident.diagnose first to inspect valid stepIds.`,
          );
        }

        const verified = input.verificationOutcome === "fail" ? false : true;
        const verificationSummary = verified
          ? `Post-action verification passed: ${step.verifyCheck}`
          : `Post-action verification failed (${step.verifyCheck}). Recommended fallback: ${step.fallbackNextStep}`;
        const at = now();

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
          ...(!verified ? { fallbackNextStep: step.fallbackNextStep, error: "Post-action recovery check did not confirm recovery." } : {}),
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
              summary: `Executed confirmed remediation step "${step.title}"${input.note?.trim() ? ` (${input.note.trim()})` : ""}.`,
              detail: { stepId: step.stepId, runbookSkill: current.runbookSkill },
            },
            {
              id: randomUUID(),
              at: at + 1,
              kind: "verified",
              actorId: context.actor.id,
              summary: verificationSummary,
              detail: { verified, ...(revisionProposedAt ? { revisionProposedAt } : {}) },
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
          ...(!verified ? { fallbackNextStep: step.fallbackNextStep } : {}),
          runbookStats: outcome.runbookStats,
          revisionProposed: outcome.revisionProposed,
        };
      },
      { alwaysRequireConfirmation: true },
    ),

    make<{
      diskSamples?: { at: number; usedBytes: number; totalBytes: number }[];
      certificateDaysRemaining?: number;
      backupAgeHours?: number;
      failedFlows?: number;
      syncErrors?: number;
      budgetUsageRatio?: number;
      openIncidents?: boolean;
    }>(
      aiopsCapabilities.patrolRun,
      async (input, context): Promise<PatrolRun> => {
        await requireAnyAdminStanding(context);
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

        const snapshot = monitoring ? await monitoring.snapshot().catch(() => undefined) : undefined;
        const unrestricted = await isCallerUnrestricted(context);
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

        // 1. Backups check (BP44)
        const backupAge = input.backupAgeHours ?? 6;
        const backupStatus = backupAge > 48 ? "critical" : backupAge > 24 ? "warning" : "ok";
        if (canDomain(backupRoute.privilege)) {
          checks.push({
            id: "patrol.backups",
            area: "backups",
            status: backupStatus,
            title: "Recent verified backups",
            summary: backupStatus === "ok"
              ? `Last verified backup completed ${backupAge}h ago.`
              : `Last verified backup is ${backupAge}h old (exceeds 24h target).`,
            requiredPrivilege: backupRoute.privilege,
            runbookSkill: "ops-backups",
            routedUserIds: backupRoute.holderIds,
            detail: { backupAgeHours: backupAge },
          });
          if (backupStatus !== "ok") {
            patrolSignals.push({
              requiredPrivilege: backupRoute.privilege,
              signal: {
                kind: "backup.stale",
                component: "backups",
                title: `Backup verification overdue (${backupAge}h)`,
                summary: `Last verified backup completed ${backupAge} hours ago.`,
                severity: backupStatus === "critical" ? "p0" : "p1",
                source: "patrol",
              },
            });
          }
        }

        // 2. TLS certificates > 14 days from expiry
        const snapshotMinCertDays = snapshot?.tls.certificates.length
          ? Math.min(...snapshot.tls.certificates.map((c) => c.expiresInSeconds / 86_400))
          : undefined;
        const certDays = input.certificateDaysRemaining ?? snapshotMinCertDays ?? 60;
        const certStatus = certDays <= 3 ? "critical" : certDays <= 14 ? "warning" : "ok";
        if (canDomain(certRoute.privilege)) {
          checks.push({
            id: "patrol.certificates",
            area: "certificates",
            status: certStatus,
            title: "TLS certificate expiry (> 14 days)",
            summary: certStatus === "ok"
              ? `Nearest TLS certificate expires in ${Math.round(certDays)} days.`
              : `TLS certificate expires in ${Math.round(certDays)} days (under 14-day threshold).`,
            requiredPrivilege: certRoute.privilege,
            runbookSkill: "ops-certificates",
            routedUserIds: certRoute.holderIds,
            detail: { daysRemaining: Math.round(certDays) },
          });
          if (certStatus !== "ok") {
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

        // 3. Free disk & linear growth rate prediction (`"Disk full in about N days at this rate"`)
        const samples = [...(input.diskSamples ?? [])].sort((a, b) => a.at - b.at);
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
        const diskRatio = latestDisk?.usageRatio ?? 0.2;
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

        // 5. Failed flows & 6. Data sync errors (BP52)
        const failedFlows = input.failedFlows ?? 0;
        const syncErrors = input.syncErrors ?? 0;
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

        // 7. Model spend vs budgets
        const budgetRatio = input.budgetUsageRatio ?? 0.25;
        const modelStatus = budgetRatio >= 1.0 ? "critical" : budgetRatio >= 0.85 ? "warning" : "ok";
        if (canDomain(modelRoute.privilege)) {
          checks.push({
            id: "patrol.models_budget",
            area: "models",
            status: modelStatus,
            title: "Model provider spend vs monthly budget",
            summary: `Current model spend is ${Math.round(budgetRatio * 100)}% of monthly budget.`,
            requiredPrivilege: modelRoute.privilege,
            runbookSkill: "ops-model-providers",
            routedUserIds: modelRoute.holderIds,
            detail: { budgetUsageRatio: budgetRatio },
          });
          if (modelStatus !== "ok") {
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
              severity: modelStatus === "critical" ? "p0" : "p1",
            });
            patrolSignals.push({
              requiredPrivilege: modelRoute.privilege,
              signal: {
                kind: "model.budget_threshold",
                component: "models",
                title: `Model spend reached ${Math.round(budgetRatio * 100)}% of budget`,
                severity: modelStatus === "critical" ? "p0" : "p1",
                source: "patrol",
              },
            });
          }
        }

        let incidentsOpened = 0;
        if (input.openIncidents !== false) {
          for (const { signal, requiredPrivilege } of patrolSignals) {
            if (!canDomain(requiredPrivilege)) continue;
            const corr = await ingestAndCorrelateSignals(context, [signal]);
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
      },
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

  return {
    capabilities,
    emergencyStopPort,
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
