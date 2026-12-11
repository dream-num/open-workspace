import {
  adminReportCapabilities, appOfCapability, escapeCsvCell, reportApps,
  type ActivityRoleFilter, type ActorActivityRow, type AppAdoptionReport, type AppAdoptionRow,
  type DepartmentAiAdoptionRow, type MemberActivityReport, type OrganizationTrendReport,
  type ReportAppId, type ReportCohortFilter, type TrendBucket, type TrendMetrics,
} from "@open-workspace/core/admin-reports";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import type { AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { AuditFilter, AuditRecord, AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { applyComplementarySuppression, getMinimumGroupSize, smallGroupMessage, suppressSmallGroup, type MinimumGroupSizeService } from "@open-workspace/server-core/privacy";

/*
 * Organization reporting capabilities (BP16):
 *   - `admin.report.trends`: daily and period-wide organization trends
 *   - `admin.report.apps`: organization-level app adoption breakdown
 *   - `admin.report.activity`: member and administrator activity report + OWASP-safe CSV export
 *
 * Strictly scoped to `context.workspace` and organization/deployment administrators. Uses an injectable
 * wall clock (`now`) so date ranges and UTC day buckets are deterministic in production and tests.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DAYS = 90;
const SCAN_LIMIT = 20_000;

function administering(context: ExecutionContext) {
  if (!administers(context.role) && !context.scopes.includes("admin")) {
    throw new WorkspaceError("forbidden", "Only the organization's administrators see its reports.");
  }
}

function utcDayStart(ms: number): number {
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function utcDateString(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function resolveRange(
  input: { days?: number; from?: number; to?: number },
  defaultDays: number,
  nowMs: number,
): { from: number; to: number; days: number } {
  const days = input.days ?? defaultDays;
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    throw new WorkspaceError("invalid_input", `days must be an integer between 1 and ${MAX_DAYS}.`);
  }
  const to = input.to ?? nowMs;
  const from = input.from ?? (utcDayStart(to) - (days - 1) * DAY_MS);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to < 0 || from >= to) {
    throw new WorkspaceError("invalid_input", "The reporting period must have finite timestamps with from < to.");
  }
  const spanDays = Math.ceil((to - from) / DAY_MS);
  if (spanDays > MAX_DAYS + 1) {
    throw new WorkspaceError("invalid_input", `The reporting period cannot exceed ${MAX_DAYS} days.`);
  }
  const firstDay = utcDayStart(from);
  const lastDay = utcDayStart(Math.max(from, to - 1));
  const dayCount = Math.floor((lastDay - firstDay) / DAY_MS) + 1;
  return { from, to, days: Math.max(1, dayCount) };
}

async function scanAudit(
  audit: AuditRepository,
  filter: Omit<AuditFilter, "before" | "limit">,
  cap = SCAN_LIMIT,
): Promise<{ records: AuditRecord[]; truncated: boolean }> {
  const records: AuditRecord[] = [];
  let before: string | undefined;
  while (records.length <= cap) {
    const page = await audit.list({ ...filter, ...(before ? { before } : {}), limit: 500 });
    records.push(...page);
    if (page.length < 500) break;
    before = page[page.length - 1].id;
  }
  const truncated = records.length > cap;
  if (truncated) records.length = cap;
  return { records, truncated };
}

const FILE_CREATE_CAPS = new Set([
  "drive.file.create", "drive.folder.create", "drive.upload.start", "drive.file.copy", "office.document.create",
]);
const FILE_SHARE_CAPS = new Set([
  "drive.access.grant", "drive.admin.access.grant", "drive.drive.member.add", "drive.access.settings.update", "drive.drive.create",
]);
const FILE_DOWNLOAD_CAPS = new Set(["drive.file.download", "office.document.export", "media.image.export"]);
const MEETING_CAPS = new Set(["meet.meeting.create", "meet.session.start", "rtc.call.start", "rtc.call.join"]);
const MESSAGE_CAPS = new Set(["chat.message.send", "chat.message.post", "mail.message.send"]);

function isSignInCapability(capability: string): boolean {
  if (!capability.startsWith("identity.")) return false;
  return capability.includes("signin") || capability.includes("sign_in")
    || capability.startsWith("identity.session.") || capability.startsWith("identity.saml.")
    || capability.startsWith("identity.passkey.") || capability.startsWith("identity.secondstep.");
}

function isFailedSignIn(record: AuditRecord): boolean {
  if (record.capability === "identity.saml.signin.failed") return true;
  if (record.outcome === "done") return false;
  return isSignInCapability(record.capability) || record.capability.startsWith("identity.password.");
}

function isSucceededSignIn(record: AuditRecord): boolean {
  if (record.capability === "identity.saml.signin.succeeded" || record.capability === "identity.oidc.signin.succeeded") return true;
  if (record.outcome !== "done") return false;
  return record.capability === "identity.account.signin"
    || record.capability === "identity.session.create"
    || record.capability === "identity.passkey.verify"
    || record.capability.startsWith("identity.signin.");
}

function isAiRun(record: AuditRecord): boolean {
  if (record.outcome !== "done") return false;
  return record.capability.startsWith("copilot.")
    || record.capability.startsWith("models.")
    || record.capability === "knowledge.answer"
    || record.capability.startsWith("translation.");
}

function isAdminAction(capability: string): boolean {
  return capability.startsWith("admin.")
    || capability.startsWith("drive.admin.")
    || capability.startsWith("organization.member.")
    || capability.startsWith("organization.invitation.")
    || capability.startsWith("organization.domain.")
    || capability.startsWith("organization.trusteddomain.")
    || capability.startsWith("identity.sso.")
    || capability.startsWith("identity.client.")
    || capability.startsWith("authorization.protection.");
}

function emptyMetrics(): TrendMetrics {
  return {
    totalEvents: 0, activeUsers: 0, filesCreated: 0, filesShared: 0, filesDownloaded: 0,
    meetingsHeld: 0, messagesSent: 0, signIns: 0, failedSignIns: 0, aiRuns: 0, adminActions: 0,
  };
}

function accumulate(target: TrendMetrics, users: Set<string>, record: AuditRecord) {
  target.totalEvents++;
  if (record.actor.kind !== "system") users.add(record.actor.id);
  const cap = record.capability;
  if (record.outcome === "done") {
    if (FILE_CREATE_CAPS.has(cap)) target.filesCreated++;
    if (FILE_SHARE_CAPS.has(cap)) target.filesShared++;
    // An export is recorded when it is asked for and when its task has made the copy: the second is the download.
    if (FILE_DOWNLOAD_CAPS.has(cap) && !record.operation?.queued) target.filesDownloaded++;
    if (MEETING_CAPS.has(cap)) target.meetingsHeld++;
    if (MESSAGE_CAPS.has(cap)) target.messagesSent++;
  }
  if (isSucceededSignIn(record)) target.signIns++;
  if (isFailedSignIn(record)) target.failedSignIns++;
  if (isAiRun(record)) target.aiRuns++;
  if (isAdminAction(cap)) target.adminActions++;
}

const ACTIVITY_CSV_COLUMNS = [
  "actor_id", "actor_name", "actor_kind", "role",
  "total_actions", "succeeded_actions", "refused_actions", "admin_actions",
  "apps_used", "last_active_at",
];

export function activityCsv(rows: readonly ActorActivityRow[]): string {
  const lines = rows.map((row) => [
    row.actorId, row.actorName, row.actorKind, row.role,
    row.totalActions, row.succeededActions, row.refusedActions, row.adminActions,
    row.appsUsed.join(";"), new Date(row.lastActiveAt).toISOString(),
  ].map(escapeCsvCell).join(","));
  return [ACTIVITY_CSV_COLUMNS.join(","), ...lines].join("\r\n") + "\r\n";
}

export function reportCapabilities(options: {
  audit?: AuditRepository;
  memberships?: Memberships;
  adminPrivileges?: AdminPrivilegeService;
  minimumGroupSize?: () => MinimumGroupSizeService | undefined;
  now?: () => number;
}): Capability[] {
  const { audit, memberships, adminPrivileges, minimumGroupSize } = options;
  if (!audit) return [];
  const now = options.now ?? Date.now;
  const make = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({
    definition,
    run: run as Capability["run"],
  });

  const reportScope = async (context: ExecutionContext): Promise<{ allowedActors?: Set<string>; allowedDepartmentIds?: Set<string> }> => {
    if (administers(context.role) || context.scopes.includes("admin")) return {};
    if (adminPrivileges) {
      const privScope = await adminPrivileges.scopeForPrivileges(context, ["admin.reports.read", "reports.read"]);
      if (privScope?.mode === "organization") return {};
      if (privScope?.mode === "department") {
        const [byPrivilege, deptIds] = await Promise.all([
          adminPrivileges.scopedMemberIdsForPrivilege(context.workspace, context.actor.id, ["admin.reports.read", "reports.read"]),
          adminPrivileges.activeScopedDepartmentIds(context.workspace, context.actor.id, ["admin.reports.read", "reports.read"]),
        ]);
        if (byPrivilege) {
          return { allowedActors: new Set(byPrivilege), allowedDepartmentIds: deptIds ?? new Set() };
        }
      }
    }
    const scoped = await memberships?.scopedMemberIds?.(context.workspace, context.actor.id, "reports.read");
    if (!scoped) throw new WorkspaceError("forbidden", "Only the organization's administrators or department administrators with reports.read see reports.");
    return { allowedActors: new Set(scoped), allowedDepartmentIds: new Set() };
  };

  /**
   * Resolves the effective people population for trends/apps (Part S.1):
   * starts from active non-guest members, intersects with `allowedActors` (when department-scoped),
   * and intersects with any explicit cohort filters (`departmentId`, `groupId`, `role`).
   */
  const resolvePopulation = async (
    workspace: string,
    input: { departmentId?: string; includeDescendants?: boolean; groupId?: string; role?: ActivityRoleFilter },
    allowedActors: Set<string> | undefined,
    allowedDepartmentIds: Set<string> | undefined,
  ): Promise<{ cohort?: ReportCohortFilter; userIds?: Set<string> }> => {
    const departmentId = input.departmentId?.trim() || undefined;
    const groupId = input.groupId?.trim() || undefined;
    const roleFilter: ActivityRoleFilter | undefined = input.role && input.role !== "all" ? input.role : undefined;
    const includeDescendants = departmentId ? (input.includeDescendants ?? true) : undefined;
    const cohort: ReportCohortFilter | undefined = (departmentId || groupId || roleFilter)
      ? {
          ...(departmentId ? { departmentId, includeDescendants } : {}),
          ...(groupId ? { groupId } : {}),
          ...(roleFilter ? { role: roleFilter } : {}),
        }
      : undefined;

    if (!memberships && !allowedActors) {
      return { cohort, userIds: undefined };
    }

    const allMembers = memberships?.listMembersForReview
      ? await memberships.listMembersForReview(workspace)
      : [];
    const activeMembers = allMembers.filter((m) => m.state === "active" && m.role !== "guest");
    let pool = new Set<string>(
      activeMembers.length > 0
        ? activeMembers.map((m) => m.userId)
        : (await memberships?.memberIds?.(workspace) ?? []),
    );
    if (allowedActors) {
      pool = pool.size > 0
        ? new Set([...pool].filter((id) => allowedActors.has(id)))
        : new Set(allowedActors);
    }
    if (departmentId) {
      if (allowedDepartmentIds && !allowedDepartmentIds.has(departmentId)) {
        throw new WorkspaceError("forbidden", "You may read reports only for departments within your assigned scope.");
      }
      if (memberships?.departmentExists && !(await memberships.departmentExists(workspace, departmentId))) {
        throw new WorkspaceError("not_found", `Department "${departmentId}" does not exist or is archived.`);
      }
      const deptUsers = new Set(await memberships?.departmentMemberUserIds?.(workspace, departmentId, includeDescendants) ?? []);
      pool = new Set([...pool].filter((id) => deptUsers.has(id)));
    }
    if (groupId) {
      if (memberships?.groupExists && !(await memberships.groupExists(workspace, groupId))) {
        throw new WorkspaceError("not_found", `Group "${groupId}" does not exist in this organization.`);
      }
      const groupUsers = new Set(await memberships?.groupMemberUsers?.(workspace, groupId) ?? []);
      pool = new Set([...pool].filter((id) => groupUsers.has(id)));
    }
    if (roleFilter) {
      const roleByUser = new Map(activeMembers.map((m) => [m.userId, m.role]));
      pool = new Set([...pool].filter((id) => {
        const r = roleByUser.get(id);
        const isAdmin = r === "owner" || r === "admin";
        return roleFilter === "admins" ? isAdmin : !isAdmin;
      }));
    }
    return { cohort, userIds: pool };
  };

  return [
    make<{
      days?: number; from?: number; to?: number;
      departmentId?: string; includeDescendants?: boolean; groupId?: string; role?: ActivityRoleFilter;
    }>(adminReportCapabilities.trends, async (input, context): Promise<OrganizationTrendReport> => {
      const { allowedActors, allowedDepartmentIds } = await reportScope(context);
      const { from, to, days } = resolveRange(input, 7, now());
      const { cohort, userIds: populationIds } = await resolvePopulation(context.workspace, input, allowedActors, allowedDepartmentIds);
      const minSize = populationIds !== undefined
        ? await getMinimumGroupSize(minimumGroupSize?.(), context.workspace)
        : undefined;
      if (populationIds !== undefined && minSize !== undefined) {
        const gate = suppressSmallGroup(populationIds.size, minSize, {});
        if (gate.suppressed) {
          return {
            workspace: context.workspace,
            from,
            to,
            days,
            truncated: false,
            ...(cohort ? { cohort } : {}),
            headcount: gate.headcount,
            suppressed: true,
            minimumGroupSize: gate.minimumGroupSize,
            message: gate.message,
          };
        }
      }

      const { records: rawRecords, truncated } = await scanAudit(audit, { workspace: context.workspace, from, to });
      const effectiveActors = (cohort || allowedActors) ? populationIds : undefined;
      const records = effectiveActors ? rawRecords.filter((r) => effectiveActors.has(r.actor.id)) : rawRecords;

      const firstDay = utcDayStart(from);
      const buckets = new Map<string, { metrics: TrendMetrics; users: Set<string> }>();
      for (let i = 0; i < days; i++) {
        const key = utcDateString(firstDay + i * DAY_MS);
        buckets.set(key, { metrics: emptyMetrics(), users: new Set() });
      }
      const totals = emptyMetrics();
      const totalUsers = new Set<string>();

      for (const record of records) {
        accumulate(totals, totalUsers, record);
        const dayKey = utcDateString(record.at);
        let bucket = buckets.get(dayKey);
        if (!bucket) {
          bucket = { metrics: emptyMetrics(), users: new Set() };
          buckets.set(dayKey, bucket);
        }
        accumulate(bucket.metrics, bucket.users, record);
      }

      totals.activeUsers = totalUsers.size;
      const series: TrendBucket[] = [...buckets.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([date, { metrics, users }]) => ({ date, ...metrics, activeUsers: users.size }));

      return {
        workspace: context.workspace,
        from,
        to,
        days: series.length,
        truncated,
        ...(cohort ? { cohort } : {}),
        ...(populationIds !== undefined && minSize !== undefined ? {
          headcount: populationIds.size,
          suppressed: false,
          minimumGroupSize: minSize,
        } : {}),
        totals,
        series,
      };
    }),

    make<{
      days?: number; from?: number; to?: number;
      departmentId?: string; includeDescendants?: boolean; groupId?: string; role?: ActivityRoleFilter; byDepartment?: boolean;
    }>(adminReportCapabilities.apps, async (input, context): Promise<AppAdoptionReport> => {
      const { allowedActors, allowedDepartmentIds } = await reportScope(context);
      const { from, to } = resolveRange(input, 30, now());
      const { cohort, userIds: populationIds } = await resolvePopulation(context.workspace, input, allowedActors, allowedDepartmentIds);
      const minSize = (populationIds !== undefined || input.byDepartment)
        ? await getMinimumGroupSize(minimumGroupSize?.(), context.workspace)
        : undefined;

      const { records: rawRecords, truncated } = await scanAudit(audit, { workspace: context.workspace, from, to });

      let byDepartment: DepartmentAiAdoptionRow[] | undefined;
      if (input.byDepartment && memberships?.listDepartments) {
        const allDepts = await memberships.listDepartments(context.workspace);
        const scopedDepts = allowedDepartmentIds
          ? allDepts.filter((dept) => allowedDepartmentIds.has(dept.id))
          : allDepts;
        const sortedDepts = [...scopedDepts].sort((a, b) => (a.displayPath || a.name).localeCompare(b.displayPath || b.name));
        const rawEntries: { row: DepartmentAiAdoptionRow; userIds: Set<string>; suppress: () => DepartmentAiAdoptionRow }[] = [];
        for (const dept of sortedDepts) {
          const deptUsersRaw = await memberships.departmentMemberUserIds?.(context.workspace, dept.id, input.includeDescendants ?? true) ?? [];
          const deptUserSet = new Set(
            populationIds ? deptUsersRaw.filter((u) => populationIds.has(u)) : deptUsersRaw,
          );
          const deptRecords = rawRecords.filter((r) => deptUserSet.has(r.actor.id));
          const aiUsers = new Set<string>();
          const activeUsers = new Set<string>();
          let aiActions = 0;
          for (const rec of deptRecords) {
            if (rec.actor.kind !== "system") activeUsers.add(rec.actor.id);
            if (isAiRun(rec) || appOfCapability(rec.capability) === "copilot") {
              aiActions++;
              if (rec.actor.kind !== "system") aiUsers.add(rec.actor.id);
            }
          }
          const denom = deptUserSet.size;
          const deptName = dept.displayPath || dept.name;
          const gated = suppressSmallGroup(denom, minSize!, {
            aiActiveUsers: aiUsers.size,
            aiAdoptionRate: denom > 0 ? Math.min(1, Math.round((aiUsers.size / denom) * 10_000) / 10_000) : 0,
            aiActions,
            totalActiveUsers: activeUsers.size,
            totalAdoptionRate: denom > 0 ? Math.min(1, Math.round((activeUsers.size / denom) * 10_000) / 10_000) : 0,
          });
          rawEntries.push({
            row: { departmentId: dept.id, departmentName: deptName, ...gated },
            userIds: deptUserSet,
            suppress: () => ({
              departmentId: dept.id,
              departmentName: deptName,
              headcount: denom,
              suppressed: true,
              minimumGroupSize: minSize!,
              message: smallGroupMessage(minSize!),
            }),
          });
        }
        byDepartment = applyComplementarySuppression(populationIds ?? new Set(), minSize!, rawEntries);
      }

      if (populationIds !== undefined && minSize !== undefined) {
        const gate = suppressSmallGroup(populationIds.size, minSize, {});
        if (gate.suppressed) {
          return {
            workspace: context.workspace,
            from,
            to,
            totalMembers: gate.headcount,
            truncated: false,
            ...(cohort ? { cohort } : {}),
            headcount: gate.headcount,
            suppressed: true,
            minimumGroupSize: gate.minimumGroupSize,
            message: gate.message,
            ...(byDepartment ? { byDepartment } : {}),
          };
        }
      }

      const effectiveActors = (cohort || allowedActors) ? populationIds : undefined;
      const records = effectiveActors ? rawRecords.filter((r) => effectiveActors.has(r.actor.id)) : rawRecords;

      const stats = new Map<ReportAppId, { users: Set<string>; total: number; succeeded: number; refused: number; lastAt?: number }>();
      for (const app of reportApps) {
        stats.set(app, { users: new Set(), total: 0, succeeded: 0, refused: 0 });
      }
      const activeOverall = new Set<string>();

      for (const record of records) {
        const app = appOfCapability(record.capability);
        const entry = stats.get(app)!;
        entry.total++;
        if (record.outcome === "done") entry.succeeded++;
        else entry.refused++;
        if (record.actor.kind !== "system") {
          entry.users.add(record.actor.id);
          activeOverall.add(record.actor.id);
        }
        if (entry.lastAt === undefined || record.at > entry.lastAt) entry.lastAt = record.at;
      }

      const totalMembers = populationIds !== undefined ? populationIds.size : activeOverall.size;
      const denominator = Math.max(totalMembers, activeOverall.size);
      const apps: AppAdoptionRow[] = reportApps
        .map((app): AppAdoptionRow => {
          const entry = stats.get(app)!;
          const adoptionRate = denominator > 0
            ? Math.min(1, Math.round((entry.users.size / denominator) * 10_000) / 10_000)
            : 0;
          return {
            app,
            activeUsers: entry.users.size,
            adoptionRate,
            totalActions: entry.total,
            succeededActions: entry.succeeded,
            refusedActions: entry.refused,
            ...(entry.lastAt !== undefined ? { lastActivityAt: entry.lastAt } : {}),
          };
        })
        .sort((left, right) => right.activeUsers - left.activeUsers || right.totalActions - left.totalActions || left.app.localeCompare(right.app));

      return {
        workspace: context.workspace,
        from,
        to,
        totalMembers,
        activeMembers: activeOverall.size,
        truncated,
        ...(cohort ? { cohort } : {}),
        ...(populationIds !== undefined && minSize !== undefined ? {
          headcount: populationIds.size,
          suppressed: false,
          minimumGroupSize: minSize,
        } : {}),
        apps,
        ...(byDepartment ? { byDepartment } : {}),
      };
    }),

    make<{
      days?: number; from?: number; to?: number;
      actor?: string; role?: ActivityRoleFilter; kind?: string; format?: "json" | "csv"; limit?: number;
    }>(adminReportCapabilities.activity, async (input, context): Promise<MemberActivityReport> => {
      const { allowedActors } = await reportScope(context);
      const { from, to } = resolveRange(input, 30, now());
      const roleFilter: ActivityRoleFilter = input.role ?? "all";
      const limit = input.limit ?? 100;
      const scanned = allowedActors && input.actor && !allowedActors.has(input.actor)
        ? { records: [] as AuditRecord[], truncated: false }
        : await scanAudit(audit, {
          workspace: context.workspace,
          from,
          to,
          ...(input.actor ? { actor: input.actor } : {}),
          ...(input.kind ? { kind: input.kind } : {}),
        });
      const records = allowedActors ? scanned.records.filter((r) => allowedActors.has(r.actor.id)) : scanned.records;
      const truncated = scanned.truncated;

      const byActor = new Map<string, {
        actorId: string;
        actorName: string;
        actorKind: string;
        totalActions: number;
        succeededActions: number;
        refusedActions: number;
        adminActions: number;
        apps: Set<ReportAppId>;
        lastActiveAt: number;
        capabilities: Map<string, number>;
      }>();

      for (const record of records) {
        let entry = byActor.get(record.actor.id);
        if (!entry) {
          entry = {
            actorId: record.actor.id,
            actorName: record.actor.name,
            actorKind: record.actor.kind,
            totalActions: 0,
            succeededActions: 0,
            refusedActions: 0,
            adminActions: 0,
            apps: new Set(),
            lastActiveAt: record.at,
            capabilities: new Map(),
          };
          byActor.set(record.actor.id, entry);
        }
        entry.totalActions++;
        if (record.outcome === "done") entry.succeededActions++;
        else entry.refusedActions++;
        if (isAdminAction(record.capability)) entry.adminActions++;
        entry.apps.add(appOfCapability(record.capability));
        if (record.at > entry.lastActiveAt) {
          entry.lastActiveAt = record.at;
          if (record.actor.name) entry.actorName = record.actor.name;
        }
        entry.capabilities.set(record.capability, (entry.capabilities.get(record.capability) ?? 0) + 1);
      }

      const actorIds = [...byActor.keys()];
      const [rolesMap, adminIds] = await Promise.all([
        actorIds.length && memberships?.roles ? memberships.roles(context.workspace, actorIds) : Promise.resolve(new Map<string, string>()),
        memberships?.administrators ? memberships.administrators(context.workspace) : Promise.resolve<string[]>([]),
      ]);
      const adminSet = new Set(adminIds);

      const allRows: ActorActivityRow[] = [];
      for (const entry of byActor.values()) {
        const orgRole = rolesMap.get(entry.actorId);
        const isAdmin = orgRole !== undefined
          ? (orgRole === "owner" || orgRole === "admin")
          : adminSet.has(entry.actorId) || (rolesMap.size === 0 && adminSet.size === 0 && entry.adminActions > 0);
        const role = orgRole ?? (adminSet.has(entry.actorId) ? "admin" : entry.actorKind);
        if (roleFilter === "admins" && !isAdmin) continue;
        if (roleFilter === "members" && (isAdmin || entry.actorKind === "system")) continue;
        const topCapabilities = [...entry.capabilities.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 5)
          .map(([capability, count]) => ({ capability, count }));
        allRows.push({
          actorId: entry.actorId,
          actorName: entry.actorName,
          actorKind: entry.actorKind,
          role,
          totalActions: entry.totalActions,
          succeededActions: entry.succeededActions,
          refusedActions: entry.refusedActions,
          adminActions: entry.adminActions,
          appsUsed: [...entry.apps].sort(),
          lastActiveAt: entry.lastActiveAt,
          topCapabilities,
        });
      }

      allRows.sort((left, right) =>
        right.totalActions - left.totalActions || right.lastActiveAt - left.lastActiveAt || left.actorId.localeCompare(right.actorId));
      const rows = allRows.slice(0, limit);

      const result: MemberActivityReport = {
        workspace: context.workspace,
        from,
        to,
        role: roleFilter,
        truncated,
        rows,
      };
      if (input.format === "csv") {
        result.csv = activityCsv(rows);
        result.filename = `activity-${utcDateString(from)}-${utcDateString(Math.max(from, to - 1))}.csv`;
        result.mediaType = "text/csv";
      }
      return result;
    }),
  ];
}
