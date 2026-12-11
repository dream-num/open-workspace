import { randomUUID } from "node:crypto";
import { personInPerson } from "@open-workspace/core/agent-delegation";
import {
  ADMIN_ALERT_RESOURCE, securityAlertCapabilities, securityAlertEvents,
  type AlertEvaluationResult, type SecurityAlert, type SecurityAlertKind,
  type SecurityAlertSeverity, type SecurityAlertStatus,
} from "@open-workspace/core/admin-reports";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventEnvelope } from "@open-workspace/core/event";
import { administers } from "@open-workspace/core/organization";
import { SAML_SIGN_IN_FAILED_AUDIT } from "@open-workspace/core/sso";
import { noteAudit, type AuditRecord, type AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { SecurityAlertRepository } from "@open-workspace/server-core/security-alerts";

/*
 * Security Alerts & Alert Center (BP16):
 *   - Durable event subscriber (`admin.security-alerts`) with a strict `wants()` filter so it only handles
 *     security-relevant events (`identity.saml.signin.failed`, admin-role `organization.member.changed`,
 *     `admin.export.requested`) without ever starving the event queue.
 *   - Audit-log evaluation (`admin.alert.evaluate`) detecting threshold & refusal patterns:
 *       * `brute_force_signin`: >= 5 failed sign-ins by one actor in the window
 *       * `saml_sso_failure`: any SAML 2.0 sign-in failure
 *       * `admin_privilege_granted`: member role elevated to owner/admin
 *       * `untrusted_domain_sharing_refused`: external share or guest invite refused (`forbidden`)
 *       * `mass_download`: >= 10 file downloads/exports by one actor in the window
 *       * `data_export_requested`: organization data export job created
 *   - Administrator triage (`admin.alert.update`) requires BOTH organization administrator rights AND
 *     `personInPerson(context)` so delegated apps or agents cannot silently dismiss security alerts.
 */

const BRUTE_FORCE_THRESHOLD = 5;
const MASS_DOWNLOAD_THRESHOLD = 10;
const MAX_EVALUATE_ALERTS = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

function administering(context: ExecutionContext) {
  if (!administers(context.role) && !context.scopes.includes("admin")) {
    throw new WorkspaceError("forbidden", "Only the organization's administrators see or manage security alerts.");
  }
}

function dayBucket(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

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

function isFailedSignInAudit(record: AuditRecord): boolean {
  if (record.capability === SAML_SIGN_IN_FAILED_AUDIT) return true;
  if (record.outcome === "done") return false;
  if (!record.capability.startsWith("identity.")) return false;
  return record.capability.includes("signin")
    || record.capability.includes("sign_in")
    || record.capability.startsWith("identity.password.")
    || record.capability.startsWith("identity.passkey.")
    || record.capability.startsWith("identity.secondstep.")
    || record.capability.startsWith("identity.session.");
}

const SHARING_OR_INVITE_CAPS = new Set([
  "drive.access.grant",
  "drive.drive.member.add",
  "organization.invitation.create",
  "mail.message.send",
]);

const DOWNLOAD_CAPS = new Set(["drive.file.download", "office.document.export", "media.image.export"]);

export interface SecurityAlertServiceOptions {
  repository?: SecurityAlertRepository;
  audit?: AuditRepository;
  events?: Events;
  memberships?: Memberships;
  now?: () => number;
}

export function securityAlertService(options: SecurityAlertServiceOptions): {
  capabilities: Capability[];
} {
  const { repository, audit, events, memberships } = options;
  if (!repository) return { capabilities: [] };
  const now = options.now ?? Date.now;

  async function publishRaised(context: ExecutionContext, alert: SecurityAlert) {
    await events?.publish(context, securityAlertEvents.raised.type, {
      id: alert.id,
      kind: alert.kind,
      severity: alert.severity,
      title: alert.title,
      ...(alert.actorId ? { actorId: alert.actorId } : {}),
      ...(alert.resourceId ? { resourceId: alert.resourceId } : {}),
      eventCount: alert.eventCount,
    }, { subject: alert.id });
  }

  async function raiseAlert(context: ExecutionContext, candidate: SecurityAlert): Promise<{ alert: SecurityAlert; created: boolean }> {
    const result = await repository!.upsert(candidate);
    if (result.created) await publishRaised(context, result.alert);
    return result;
  }

  // Durable subscriber on security-relevant events with a strict `wants()` filter so ordinary events never enqueue work.
  events?.subscribe({
    name: "admin.security-alerts",
    types: [SAML_SIGN_IN_FAILED_AUDIT, "organization.member.changed", "admin.export.requested"],
    wants(event: EventEnvelope): boolean {
      if (event.type === SAML_SIGN_IN_FAILED_AUDIT) return true;
      if (event.type === "admin.export.requested") return true;
      if (event.type === "organization.member.changed") {
        const data = (event.data ?? {}) as { role?: string; removed?: boolean };
        return data.removed !== true && (data.role === "owner" || data.role === "admin");
      }
      return false;
    },
    async handle(event: EventEnvelope): Promise<void> {
      const at = Number.isFinite(Date.parse(event.time)) ? Date.parse(event.time) : now();
      const bucket = dayBucket(at);
      const ctx = systemContext(event.workspace, event.correlationid);
      const data = (event.data ?? {}) as Record<string, unknown>;

      if (event.type === SAML_SIGN_IN_FAILED_AUDIT) {
        const provider = typeof data.provider === "string" ? data.provider : "default";
        const reason = typeof data.reason === "string" ? data.reason : "rejected";
        await raiseAlert(ctx, {
          id: randomUUID(),
          workspace: event.workspace,
          kind: "saml_sso_failure",
          severity: "high",
          status: "open",
          title: "SAML 2.0 sign-in failure",
          summary: `A SAML sign-in attempt through provider ${provider} failed (${reason}).`,
          dedupeKey: `saml_sso_failure:${provider}:${bucket}`,
          resourceType: "identity.ssoprovider",
          resourceId: provider,
          eventCount: 1,
          firstSeenAt: at,
          lastSeenAt: at,
          updatedAt: at,
          auditFilter: { kind: "identity.saml.", resource: provider, from: at - DAY_MS, to: at + 60_000 },
        });
        return;
      }

      if (event.type === "organization.member.changed") {
        const userId = typeof data.userId === "string" ? data.userId : undefined;
        const role = typeof data.role === "string" ? data.role : "admin";
        if (!userId || (role !== "owner" && role !== "admin")) return;
        await raiseAlert(ctx, {
          id: randomUUID(),
          workspace: event.workspace,
          kind: "admin_privilege_granted",
          severity: "high",
          status: "open",
          title: `Administrator privilege granted (${role})`,
          summary: `Member ${userId} was assigned organization role "${role}" by ${event.actorid}.`,
          dedupeKey: `admin_privilege_granted:${userId}:${role}:${bucket}`,
          actorId: event.actorid,
          resourceType: "organization.member",
          resourceId: userId,
          eventCount: 1,
          firstSeenAt: at,
          lastSeenAt: at,
          updatedAt: at,
          auditFilter: { kind: "organization.member.", actor: event.actorid, from: at - DAY_MS, to: at + 60_000 },
        });
        return;
      }

      if (event.type === "admin.export.requested") {
        const exportId = typeof data.id === "string" ? data.id : event.id;
        const apps = Array.isArray(data.apps) ? data.apps.filter((item): item is string => typeof item === "string") : [];
        const requestedBy = typeof data.requestedBy === "string" ? data.requestedBy : event.actorid;
        await raiseAlert(ctx, {
          id: randomUUID(),
          workspace: event.workspace,
          kind: "data_export_requested",
          severity: "medium",
          status: "open",
          title: "Organization data export requested",
          summary: `Export ${exportId} requested by ${requestedBy} covering ${apps.length ? apps.join(", ") : "organization data"}.`,
          dedupeKey: `data_export_requested:${exportId}`,
          actorId: requestedBy,
          resourceType: "admin.export",
          resourceId: exportId,
          eventCount: 1,
          firstSeenAt: at,
          lastSeenAt: at,
          updatedAt: at,
          auditFilter: { kind: "admin.export.", actor: requestedBy, from: at - DAY_MS, to: at + 60_000 },
        });
      }
    },
  });

  const make = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({
    definition,
    run: run as Capability["run"],
  });

  async function scanRecentAudit(workspace: string, from: number, to: number): Promise<AuditRecord[]> {
    if (!audit) return [];
    const records: AuditRecord[] = [];
    let before: string | undefined;
    while (records.length < 10_000) {
      const page = await audit.list({ workspace, from, to, ...(before ? { before } : {}), limit: 500 });
      records.push(...page);
      if (page.length < 500) break;
      before = page[page.length - 1].id;
    }
    return records;
  }

  const capabilities: Capability[] = [
    make<{
      status?: SecurityAlertStatus;
      severity?: SecurityAlertSeverity;
      kind?: SecurityAlertKind;
      actor?: string;
      limit?: number;
    }>(securityAlertCapabilities.list, async (input, context) => {
      administering(context);
      return repository.list(context.workspace, {
        status: input.status,
        severity: input.severity,
        kind: input.kind,
        actorId: input.actor,
        limit: input.limit ?? 50,
      });
    }),

    make<{ id: string }>(securityAlertCapabilities.get, async ({ id }, context) => {
      administering(context);
      const alert = await repository.get(context.workspace, id);
      if (!alert) throw new WorkspaceError("not_found", "There is no such security alert in this organization.");
      return alert;
    }),

    make<{
      id: string;
      status: SecurityAlertStatus;
      assignee?: string;
      resolutionNote?: string;
    }>(securityAlertCapabilities.update, async (input, context) => {
      administering(context);
      if (!personInPerson(context)) {
        throw new WorkspaceError(
          "forbidden",
          "An administrator triages security alerts in person, signed in to the workspace, not through a delegated app or agent.",
          { detail: { resolution: "sign_in" }, retryable: false },
        );
      }
      const existing = await repository.get(context.workspace, input.id);
      if (!existing) throw new WorkspaceError("not_found", "There is no such security alert in this organization.");
      const trimmedAssignee = input.assignee !== undefined ? input.assignee.trim() : undefined;
      if (trimmedAssignee && memberships?.memberIds) {
        const members = await memberships.memberIds(context.workspace);
        if (!members.includes(trimmedAssignee)) {
          throw new WorkspaceError("invalid_input", "The assignee must be a member of this organization.");
        }
      }
      const updatedAt = now();
      const updated = await repository.update(context.workspace, input.id, {
        status: input.status,
        ...(trimmedAssignee !== undefined ? { assignee: trimmedAssignee || null } : {}),
        ...(input.resolutionNote !== undefined ? { resolutionNote: input.resolutionNote.trim() || null } : {}),
        updatedBy: context.actor.id,
        updatedAt,
      });
      if (!updated) throw new WorkspaceError("not_found", "There is no such security alert in this organization.");
      noteAudit(context, {
        service: "admin",
        resource: { workspace: context.workspace, type: ADMIN_ALERT_RESOURCE, id: updated.id },
        ruleExecution: {
          engine: "security_alert",
          ruleId: updated.kind,
          ruleName: updated.title,
          trigger: "alert.triage",
          targetType: ADMIN_ALERT_RESOURCE,
          targetId: updated.id,
          action: `status:${updated.status}`,
          outcome: "done",
        },
      });
      await events?.publish(context, securityAlertEvents.updated.type, {
        id: updated.id,
        kind: updated.kind,
        status: updated.status,
        previousStatus: existing.status,
        ...(updated.assignee ? { assignee: updated.assignee } : {}),
        updatedBy: context.actor.id,
      }, { subject: updated.id });
      return updated;
    }),

    make<{ windowMinutes?: number }>(securityAlertCapabilities.evaluate, async (input, context): Promise<AlertEvaluationResult> => {
      administering(context);
      const windowMinutes = input.windowMinutes ?? 60;
      const evaluatedAt = now();
      const from = evaluatedAt - windowMinutes * 60_000;
      const to = evaluatedAt + 1;
      const bucket = dayBucket(evaluatedAt);
      const records = await scanRecentAudit(context.workspace, from, to);

      const candidates: SecurityAlert[] = [];

      // 1. Brute-force / repeated failed sign-ins per actor.
      const failedSignInsByActor = new Map<string, AuditRecord[]>();
      // 2. SAML/SSO sign-in failures per provider.
      const samlFailuresByProvider = new Map<string, AuditRecord[]>();
      // 3. Untrusted-domain / external sharing refusals per actor.
      const sharingRefusalsByActor = new Map<string, AuditRecord[]>();
      // 4. Mass downloads per actor.
      const downloadsByActor = new Map<string, AuditRecord[]>();
      // 5. Data export requests.
      const dataExports: AuditRecord[] = [];
      // 6. Admin privilege grants.
      const memberChanges: AuditRecord[] = [];

      for (const record of records) {
        if (record.capability === SAML_SIGN_IN_FAILED_AUDIT) {
          const provider = record.operation?.resource?.id ?? "default";
          const list = samlFailuresByProvider.get(provider) ?? [];
          list.push(record);
          samlFailuresByProvider.set(provider, list);
        }
        if (isFailedSignInAudit(record)) {
          const list = failedSignInsByActor.get(record.actor.id) ?? [];
          list.push(record);
          failedSignInsByActor.set(record.actor.id, list);
        }
        if (record.outcome === "forbidden" && SHARING_OR_INVITE_CAPS.has(record.capability)) {
          const list = sharingRefusalsByActor.get(record.actor.id) ?? [];
          list.push(record);
          sharingRefusalsByActor.set(record.actor.id, list);
        }
        // An export is recorded when it is asked for and when its task has made the copy: the second is the download.
        if (record.outcome === "done" && DOWNLOAD_CAPS.has(record.capability) && !record.operation?.queued) {
          const list = downloadsByActor.get(record.actor.id) ?? [];
          list.push(record);
          downloadsByActor.set(record.actor.id, list);
        }
        if (record.outcome === "done" && record.capability === "admin.export.create") {
          dataExports.push(record);
        }
        if (record.outcome === "done" && record.capability === "organization.member.update") {
          memberChanges.push(record);
        }
      }

      for (const [actorId, list] of failedSignInsByActor) {
        if (list.length < BRUTE_FORCE_THRESHOLD) continue;
        const times = list.map((item) => item.at);
        const firstSeenAt = Math.min(...times);
        const lastSeenAt = Math.max(...times);
        const actorName = list[0].actor.name;
        candidates.push({
          id: randomUUID(),
          workspace: context.workspace,
          kind: "brute_force_signin",
          severity: list.length >= BRUTE_FORCE_THRESHOLD * 2 ? "critical" : "high",
          status: "open",
          title: `Repeated failed sign-ins (${list.length})`,
          summary: `${actorName} (${actorId}) recorded ${list.length} failed authentication attempts within ${windowMinutes} minutes.`,
          dedupeKey: `brute_force_signin:${actorId}:${bucket}`,
          actorId,
          actorName,
          eventCount: list.length,
          firstSeenAt,
          lastSeenAt,
          updatedAt: evaluatedAt,
          auditFilter: { kind: "identity.", actor: actorId, from: firstSeenAt, to: lastSeenAt + 1000 },
        });
      }

      for (const [provider, list] of samlFailuresByProvider) {
        const times = list.map((item) => item.at);
        const firstSeenAt = Math.min(...times);
        const lastSeenAt = Math.max(...times);
        candidates.push({
          id: randomUUID(),
          workspace: context.workspace,
          kind: "saml_sso_failure",
          severity: "high",
          status: "open",
          title: "SAML 2.0 sign-in failure",
          summary: `${list.length} SAML sign-in failure(s) detected for provider ${provider}.`,
          dedupeKey: `saml_sso_failure:${provider}:${bucket}`,
          resourceType: "identity.ssoprovider",
          resourceId: provider,
          eventCount: list.length,
          firstSeenAt,
          lastSeenAt,
          updatedAt: evaluatedAt,
          auditFilter: { kind: "identity.saml.", resource: provider, from: firstSeenAt, to: lastSeenAt + 1000 },
        });
      }

      for (const [actorId, list] of sharingRefusalsByActor) {
        const times = list.map((item) => item.at);
        const firstSeenAt = Math.min(...times);
        const lastSeenAt = Math.max(...times);
        const actorName = list[0].actor.name;
        const resourceId = list[0].operation?.resource?.id;
        candidates.push({
          id: randomUUID(),
          workspace: context.workspace,
          kind: "untrusted_domain_sharing_refused",
          severity: "medium",
          status: "open",
          title: "External sharing or invitation refused",
          summary: `${actorName} (${actorId}) had ${list.length} sharing or external invitation attempt(s) refused by policy.`,
          dedupeKey: `untrusted_domain_sharing_refused:${actorId}:${bucket}`,
          actorId,
          actorName,
          ...(resourceId ? { resourceType: list[0].operation?.resource?.type ?? "drive.file", resourceId } : {}),
          eventCount: list.length,
          firstSeenAt,
          lastSeenAt,
          updatedAt: evaluatedAt,
          auditFilter: { actor: actorId, outcome: "forbidden", from: firstSeenAt, to: lastSeenAt + 1000 },
        });
      }

      for (const [actorId, list] of downloadsByActor) {
        if (list.length < MASS_DOWNLOAD_THRESHOLD) continue;
        const times = list.map((item) => item.at);
        const firstSeenAt = Math.min(...times);
        const lastSeenAt = Math.max(...times);
        const actorName = list[0].actor.name;
        candidates.push({
          id: randomUUID(),
          workspace: context.workspace,
          kind: "mass_download",
          severity: list.length >= MASS_DOWNLOAD_THRESHOLD * 3 ? "critical" : "high",
          status: "open",
          title: `Unusual download volume (${list.length} files)`,
          summary: `${actorName} (${actorId}) downloaded or exported ${list.length} files within ${windowMinutes} minutes.`,
          dedupeKey: `mass_download:${actorId}:${bucket}`,
          actorId,
          actorName,
          eventCount: list.length,
          firstSeenAt,
          lastSeenAt,
          updatedAt: evaluatedAt,
          auditFilter: { kind: "drive.file.download", actor: actorId, from: firstSeenAt, to: lastSeenAt + 1000 },
        });
      }

      for (const record of dataExports) {
        const exportId = record.operation?.resource?.id ?? record.id;
        candidates.push({
          id: randomUUID(),
          workspace: context.workspace,
          kind: "data_export_requested",
          severity: "medium",
          status: "open",
          title: "Organization data export requested",
          summary: `${record.actor.name} (${record.actor.id}) requested organization data export ${exportId}.`,
          dedupeKey: `data_export_requested:${exportId}`,
          actorId: record.actor.id,
          actorName: record.actor.name,
          resourceType: "admin.export",
          resourceId: exportId,
          eventCount: 1,
          firstSeenAt: record.at,
          lastSeenAt: record.at,
          updatedAt: evaluatedAt,
          auditFilter: { kind: "admin.export.", actor: record.actor.id, from: record.at - 1000, to: record.at + 1000 },
        });
      }

      if (memberChanges.length && memberships?.roles) {
        const targets = memberChanges
          .map((record) => record.operation?.resource?.id)
          .filter((id): id is string => Boolean(id));
        const roles = targets.length ? await memberships.roles(context.workspace, targets) : new Map<string, string>();
        for (const record of memberChanges) {
          const targetId = record.operation?.resource?.id;
          const role = targetId ? roles.get(targetId) : undefined;
          if (!targetId || (role !== "owner" && role !== "admin")) continue;
          candidates.push({
            id: randomUUID(),
            workspace: context.workspace,
            kind: "admin_privilege_granted",
            severity: "high",
            status: "open",
            title: `Administrator privilege granted (${role})`,
            summary: `${record.actor.name} updated member ${targetId} who holds organization role "${role}".`,
            dedupeKey: `admin_privilege_granted:${targetId}:${role}:${bucket}`,
            actorId: record.actor.id,
            actorName: record.actor.name,
            resourceType: "organization.member",
            resourceId: targetId,
            eventCount: 1,
            firstSeenAt: record.at,
            lastSeenAt: record.at,
            updatedAt: evaluatedAt,
            auditFilter: { kind: "organization.member.", actor: record.actor.id, from: record.at - 1000, to: record.at + 1000 },
          });
        }
      }

      const raised: SecurityAlert[] = [];
      for (const candidate of candidates.slice(0, MAX_EVALUATE_ALERTS)) {
        const { alert } = await raiseAlert(context, candidate);
        raised.push(alert);
      }
      const totalOpen = await repository.countOpen(context.workspace);
      noteAudit(context, {
        service: "admin",
        resource: { workspace: context.workspace, type: ADMIN_ALERT_RESOURCE, id: raised[0]?.id ?? "evaluate" },
        ruleExecution: {
          engine: "security_alert",
          ruleId: raised[0]?.kind ?? "security_alert.evaluate",
          trigger: "alert.evaluate",
          targetType: ADMIN_ALERT_RESOURCE,
          targetId: raised[0]?.id ?? context.workspace,
          action: raised.length > 0 ? "alert_raised" : "no_match",
          outcome: "done",
        },
      });
      return { evaluatedAt, windowMinutes, raised, totalOpen };
    }),
  ];

  return { capabilities };
}
