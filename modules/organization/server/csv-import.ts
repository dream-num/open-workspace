import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  CSV_IMPORT_MAX_BYTES, CSV_IMPORT_MAX_ROWS, isFormulaInjectionRisk, memberCsvImportCapability, memberCsvImportedEvent,
  parseCsvTable, type MemberCsvImportInput, type MemberCsvImportResult, type MemberCsvImportRowResult,
} from "@open-workspace/core/csv-import";
import {
  ancestorIdsOf, DEFAULT_DEPARTMENT_DEPTH_LIMIT, departmentSettingKeys, formatDepartmentPath, PROFILE_FIELD_MAX,
} from "@open-workspace/core/departments";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers, workspaceRoles, type MembershipState, type WorkspaceRole } from "@open-workspace/core/organization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { AccountProvisioning } from "@open-workspace/server-core/scim";
import type { MemberNews } from "./index.ts";
import type { OrganizationRepository } from "./repository.ts";
import { ensureDepartmentPath, normalizeDepartmentPathInput } from "./scim-directory.ts";

/*
 * Bulk CSV user onboarding & updates (BP31):
 * `organization.member.import.csv` supports `dryRun: true` (exact preview without mutating DB) and
 * `dryRun: false` (batch create/update users, titles, department paths, groups, roles, active/suspended states)
 * with per-row error reporting, row/size caps, CSV formula-injection defense, and last-owner protection.
 */

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface ParsedRow {
  row: number;
  email: string;
  name?: string;
  role?: WorkspaceRole;
  state?: MembershipState;
  title?: string;
  departmentSegments?: string[];
  departmentDisplay?: string;
  groups?: string[];
  employeeId?: string;
  costCenter?: string;
  managerEmail?: string;
}

function parseState(raw: string): MembershipState | undefined {
  const lower = raw.trim().toLowerCase();
  if (!lower) return undefined;
  if (lower === "active" || lower === "true" || lower === "enabled" || lower === "1") return "active";
  if (lower === "suspended" || lower === "inactive" || lower === "false" || lower === "disabled" || lower === "0") return "suspended";
  return undefined;
}

function columnIndex(headers: readonly string[], aliases: readonly string[]): number {
  for (const alias of aliases) {
    const idx = headers.indexOf(alias);
    if (idx !== -1) return idx;
  }
  return -1;
}

function validateSafeField(value: string, label: string, maxLength = PROFILE_FIELD_MAX): string | undefined {
  if (!value) return undefined;
  if (isFormulaInjectionRisk(value)) {
    return `${label} starts with a spreadsheet formula character ("${value[0]}"), which is rejected for CSV formula-injection safety.`;
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return `${label} contains control characters.`;
  }
  if (value.length > maxLength) {
    return `${label} exceeds the maximum length of ${maxLength} characters.`;
  }
  return undefined;
}

export function memberCsvImportCapabilities(options: {
  repository: OrganizationRepository;
  configuration?: ConfigurationService;
  events?: Events;
  memberNews: MemberNews;
  provisioning: () => AccountProvisioning | undefined;
}): Capability[] {
  const { repository, configuration, events, memberNews, provisioning } = options;

  return [{
    definition: memberCsvImportCapability,
    run: async (rawInput, context: ExecutionContext): Promise<MemberCsvImportResult> => {
      if (!administers(context.role) && !context.scopes.includes("admin")) {
        throw new WorkspaceError("forbidden", "Only organization administrators can run bulk CSV member imports.");
      }
      const input = rawInput as unknown as MemberCsvImportInput;
      const csvBytes = Buffer.byteLength(input.csv ?? "", "utf8");
      if (csvBytes === 0) throw new WorkspaceError("invalid_input", "CSV content cannot be empty.");
      if (csvBytes > CSV_IMPORT_MAX_BYTES) {
        throw new WorkspaceError("invalid_input", `CSV content exceeds the maximum size of ${CSV_IMPORT_MAX_BYTES} bytes.`);
      }
      const parsed = parseCsvTable(input.csv);
      if ("error" in parsed) throw new WorkspaceError("invalid_input", parsed.error);
      if (parsed.rows.length > CSV_IMPORT_MAX_ROWS) {
        throw new WorkspaceError("invalid_input", `CSV contains ${parsed.rows.length} rows, exceeding the maximum of ${CSV_IMPORT_MAX_ROWS} rows per import.`);
      }

      const dryRun = input.dryRun !== false;
      const createDepartments = input.createDepartments !== false;
      const createGroups = input.createGroups !== false;
      const isOwner = context.role === "owner" || context.scopes.includes("admin");

      const emailCol = columnIndex(parsed.headers, ["email", "user_email", "username", "mail"]);
      if (emailCol === -1) throw new WorkspaceError("invalid_input", "CSV header must include an 'email' column.");
      const nameCol = columnIndex(parsed.headers, ["name", "display_name", "full_name"]);
      const roleCol = columnIndex(parsed.headers, ["role", "org_role"]);
      const stateCol = columnIndex(parsed.headers, ["status", "state", "active"]);
      const titleCol = columnIndex(parsed.headers, ["title", "job_title"]);
      const deptCol = columnIndex(parsed.headers, ["department", "department_path", "org_unit", "ou"]);
      const groupsCol = columnIndex(parsed.headers, ["groups", "group"]);
      const empIdCol = columnIndex(parsed.headers, ["employee_id", "employee_number"]);
      const costCenterCol = columnIndex(parsed.headers, ["cost_center", "costcenter"]);
      const managerCol = columnIndex(parsed.headers, ["manager_email", "manager"]);

      const depthLimit = (await configuration?.value<number>(departmentSettingKeys.depthLimit, { organization: context.workspace }).catch(() => undefined))
        ?? DEFAULT_DEPARTMENT_DEPTH_LIMIT;

      const [existingMembers, existingDepartments, existingGroups, existingMemberDepts] = await Promise.all([
        repository.members(context.workspace),
        repository.departments(context.workspace, { includeArchived: false }),
        repository.groups(context.workspace),
        repository.allMemberDepartments(context.workspace),
      ]);

      const memberByEmail = new Map(existingMembers.filter((m) => m.email).map((m) => [m.email!.toLowerCase(), m]));
      const deptById = new Map(existingDepartments.map((d) => [d.id, d]));
      const deptDisplayById = new Map<string, string>();
      const knownDeptPaths = new Set<string>();
      for (const dept of existingDepartments) {
        const display = formatDepartmentPath(ancestorIdsOf(dept.path).map((id) => deptById.get(id)?.name ?? id));
        deptDisplayById.set(dept.id, display);
        knownDeptPaths.add(display.toLowerCase());
      }
      const knownGroupNames = new Map(existingGroups.map((g) => [g.name.toLowerCase(), g]));

      let projectedOwners = existingMembers.filter((m) => m.role === "owner" && m.state === "active").length;
      const seenEmails = new Set<string>();
      const validRows: ParsedRow[] = [];
      const rowResults: MemberCsvImportRowResult[] = [];
      const departmentsToCreate = new Set<string>();
      const groupsToCreate = new Set<string>();

      for (let idx = 0; idx < parsed.rows.length; idx++) {
        const rowNum = idx + 2; // 1-based line number including header
        const cells = parsed.rows[idx];
        const cellAt = (col: number) => (col >= 0 && col < cells.length ? cells[col].trim() : "");
        const rawEmail = cellAt(emailCol);
        const email = rawEmail.toLowerCase();
        const rawName = cellAt(nameCol);

        const recordError = (error: string) => {
          rowResults.push({ row: rowNum, email: rawEmail, ...(rawName ? { name: rawName } : {}), action: "error", changes: [], error });
        };

        if (!email || !EMAIL_PATTERN.test(email) || isFormulaInjectionRisk(rawEmail)) {
          recordError("Invalid or missing email address.");
          continue;
        }
        if (seenEmails.has(email)) {
          recordError(`Duplicate email "${email}" in CSV.`);
          continue;
        }
        seenEmails.add(email);

        const safetyErrors = [
          validateSafeField(rawName, "name"),
          validateSafeField(cellAt(titleCol), "title"),
          validateSafeField(cellAt(empIdCol), "employee_id"),
          validateSafeField(cellAt(costCenterCol), "cost_center"),
          validateSafeField(cellAt(deptCol), "department", 500),
          validateSafeField(cellAt(groupsCol), "groups", 500),
        ].filter((msg): msg is string => Boolean(msg));
        if (safetyErrors.length > 0) {
          recordError(safetyErrors[0]);
          continue;
        }

        const rawRole = cellAt(roleCol).toLowerCase();
        let role: WorkspaceRole | undefined;
        if (rawRole) {
          if (!(workspaceRoles as readonly string[]).includes(rawRole)) {
            recordError(`Unknown role "${rawRole}". Expected one of: ${workspaceRoles.join(", ")}.`);
            continue;
          }
          role = rawRole as WorkspaceRole;
        }

        const rawState = cellAt(stateCol);
        let state: MembershipState | undefined;
        if (rawState) {
          state = parseState(rawState);
          if (!state) {
            recordError(`Invalid status "${rawState}". Expected active or suspended.`);
            continue;
          }
        }

        const existing = memberByEmail.get(email);
        if ((existing?.role === "owner" || role === "owner") && !isOwner) {
          recordError("Only an organization owner can assign or modify the owner role.");
          continue;
        }
        if (existing && existing.role === "owner" && existing.state === "active") {
          const losesOwner = (role !== undefined && role !== "owner") || state === "suspended";
          if (losesOwner) {
            if (projectedOwners <= 1) {
              recordError("Cannot suspend or demote the last active organization owner.");
              continue;
            }
            projectedOwners--;
          }
        } else if ((!existing || existing.role !== "owner" || existing.state !== "active") && role === "owner" && (state ?? existing?.state ?? "active") === "active") {
          projectedOwners++;
        }

        const rawDept = cellAt(deptCol);
        let departmentSegments: string[] | undefined;
        let departmentDisplay: string | undefined;
        if (rawDept) {
          departmentSegments = normalizeDepartmentPathInput(rawDept);
          if (!departmentSegments) {
            recordError(`Invalid department path "${rawDept}".`);
            continue;
          }
          if (departmentSegments.length > depthLimit) {
            recordError(`Department path "${rawDept}" exceeds maximum depth of ${depthLimit}.`);
            continue;
          }
          departmentDisplay = formatDepartmentPath(departmentSegments);
          for (let depth = 1; depth <= departmentSegments.length; depth++) {
            const subPath = formatDepartmentPath(departmentSegments.slice(0, depth));
            if (!knownDeptPaths.has(subPath.toLowerCase())) {
              if (!createDepartments) {
                recordError(`Department "${subPath}" does not exist and createDepartments is disabled.`);
                departmentSegments = undefined;
                break;
              }
              departmentsToCreate.add(subPath);
            }
          }
          if (departmentSegments === undefined) continue;
        }

        const rawGroups = cellAt(groupsCol);
        let groups: string[] | undefined;
        if (rawGroups) {
          groups = [...new Set(rawGroups.split(/[;|]/).map((g) => g.trim()).filter(Boolean))];
          let groupFailed = false;
          for (const g of groups) {
            const err = validateSafeField(g, "group", 120);
            if (err) { recordError(err); groupFailed = true; break; }
            if (!knownGroupNames.has(g.toLowerCase())) {
              if (!createGroups) {
                recordError(`Group "${g}" does not exist and createGroups is disabled.`);
                groupFailed = true;
                break;
              }
              groupsToCreate.add(g);
            }
          }
          if (groupFailed) continue;
        }

        const managerEmail = cellAt(managerCol).toLowerCase() || undefined;
        if (managerEmail && (!EMAIL_PATTERN.test(managerEmail) || managerEmail === email)) {
          recordError(managerEmail === email ? "A member cannot be their own manager." : `Invalid manager_email "${managerEmail}".`);
          continue;
        }

        const entry: ParsedRow = {
          row: rowNum,
          email,
          ...(rawName ? { name: rawName } : {}),
          ...(role ? { role } : {}),
          ...(state ? { state } : {}),
          ...(cellAt(titleCol) ? { title: cellAt(titleCol) } : {}),
          ...(departmentSegments ? { departmentSegments, departmentDisplay } : {}),
          ...(groups ? { groups } : {}),
          ...(cellAt(empIdCol) ? { employeeId: cellAt(empIdCol) } : {}),
          ...(cellAt(costCenterCol) ? { costCenter: cellAt(costCenterCol) } : {}),
          ...(managerEmail ? { managerEmail } : {}),
        };
        validRows.push(entry);

        // Compute preview changes
        const changes: string[] = [];
        if (!existing) {
          changes.push(`create member (${role ?? "member"})`);
          if (departmentDisplay) changes.push(`department: ${departmentDisplay}`);
          if (entry.title) changes.push(`title: ${entry.title}`);
          if (groups?.length) changes.push(`groups: ${groups.join(", ")}`);
          rowResults.push({ row: rowNum, email, name: rawName || email.split("@")[0], action: "create", changes });
        } else {
          if (rawName && rawName !== existing.name) changes.push(`name: ${existing.name} -> ${rawName}`);
          if (role && role !== existing.role) changes.push(`role: ${existing.role} -> ${role}`);
          if (state && state !== existing.state) changes.push(`status: ${existing.state} -> ${state}`);
          if (entry.title && entry.title !== existing.title) changes.push(`title: ${entry.title}`);
          if (entry.employeeId && entry.employeeId !== existing.employeeId) changes.push(`employee_id: ${entry.employeeId}`);
          if (entry.costCenter && entry.costCenter !== existing.costCenter) changes.push(`cost_center: ${entry.costCenter}`);
          const currentDeptId = existingMemberDepts.get(existing.userId)?.primaryDepartmentId;
          const currentDeptDisplay = currentDeptId ? deptDisplayById.get(currentDeptId) : undefined;
          if (departmentDisplay && departmentDisplay.toLowerCase() !== currentDeptDisplay?.toLowerCase()) {
            changes.push(`department: ${departmentDisplay}`);
          }
          if (groups?.length) changes.push(`groups: ${groups.join(", ")}`);
          const action: MemberCsvImportRowResult["action"] =
            state === "suspended" && existing.state === "active" ? "suspend"
            : state === "active" && existing.state === "suspended" ? "reactivate"
            : changes.length > 0 ? "update"
            : "unchanged";
          rowResults.push({ row: rowNum, email, name: rawName || existing.name, action, userId: existing.userId, changes });
        }
      }

      const appliedDepartmentsCreated: string[] = [];
      const appliedGroupsCreated: string[] = [];

      if (!dryRun) {
        const accountPort = provisioning();
        if (!accountPort) throw new WorkspaceError("not_configured", "Account provisioning service is unavailable.");
        const now = Date.now();
        const userIdByEmail = new Map<string, string>(existingMembers.filter((m) => m.email).map((m) => [m.email!.toLowerCase(), m.userId]));
        const resultByRow = new Map(rowResults.map((r) => [r.row, r]));

        // Pass 1: Provision accounts, memberships, departments, profile fields (except manager), and groups.
        for (const item of validRows) {
          const existing = memberByEmail.get(item.email);
          const account = await accountPort.ensureAccount({ email: item.email, name: item.name ?? existing?.name ?? item.email.split("@")[0] }, now);
          if (existing && item.name && item.name !== existing.name) {
            await accountPort.updateAccount(account.userId, { name: item.name }, now);
          }
          userIdByEmail.set(item.email, account.userId);
          const rowResult = resultByRow.get(item.row);
          if (rowResult) rowResult.userId = account.userId;

          const nextRole = item.role ?? existing?.role ?? "member";
          const nextState = item.state ?? existing?.state ?? "active";
          await repository.atomically(async (store) => {
            await store.putMember(context.workspace, account.userId, nextRole, nextState, existing?.source ?? "csv", existing?.joinedAt ?? now);
            const profile: { title?: string; employeeId?: string; costCenter?: string } = {};
            if (item.title !== undefined) profile.title = item.title;
            if (item.employeeId !== undefined) profile.employeeId = item.employeeId;
            if (item.costCenter !== undefined) profile.costCenter = item.costCenter;
            if (Object.keys(profile).length > 0) {
              await store.updateMemberProfile(context.workspace, account.userId, profile);
            }
            if (item.departmentSegments) {
              const { departmentId, createdPaths } = await ensureDepartmentPath(store, context.workspace, item.departmentSegments, depthLimit, now, createDepartments);
              for (const createdPath of createdPaths) {
                if (!appliedDepartmentsCreated.includes(createdPath)) appliedDepartmentsCreated.push(createdPath);
              }
              const currentDepts = await store.memberDepartments(context.workspace, account.userId);
              const secondary = currentDepts.secondaryDepartmentIds.filter((id) => id !== departmentId);
              await store.setMemberDepartments(context.workspace, account.userId, departmentId, secondary, now);
            }
            if (item.groups?.length) {
              const allGroups = await store.groups(context.workspace);
              const groupMap = new Map(allGroups.map((g) => [g.name.toLowerCase(), g]));
              for (const groupName of item.groups) {
                let targetGroup = groupMap.get(groupName.toLowerCase());
                if (!targetGroup && createGroups) {
                  const id = randomUUID();
                  await store.putGroup({ id, workspace: context.workspace, name: groupName, createdAt: now });
                  targetGroup = { id, workspace: context.workspace, name: groupName, createdAt: now, memberCount: 0 };
                  groupMap.set(groupName.toLowerCase(), targetGroup);
                  if (!appliedGroupsCreated.includes(groupName)) appliedGroupsCreated.push(groupName);
                }
                if (targetGroup) {
                  await store.addGroupMember(context.workspace, targetGroup.id, "user", account.userId);
                }
              }
            }
            if (!existing) {
              await memberNews(context, "organization.member.joined", { userId: account.userId, role: nextRole, source: "csv" });
            } else if (nextRole !== existing.role || nextState !== existing.state || item.title || item.departmentSegments) {
              await memberNews(context, "organization.member.changed", {
                userId: account.userId,
                ...(nextRole !== existing.role ? { role: nextRole } : {}),
                ...(nextState !== existing.state ? { state: nextState } : {}),
              });
            }
          });
          if (nextState === "suspended" && (!existing || existing.state === "active")) {
            await accountPort.revokeMemberSessions(context.workspace, account.userId, now);
          }
        }

        // Pass 2: Resolve manager_email references once all accounts in the batch exist.
        for (const item of validRows) {
          if (!item.managerEmail) continue;
          const userId = userIdByEmail.get(item.email);
          const managerId = userIdByEmail.get(item.managerEmail);
          if (userId && managerId && userId !== managerId) {
            await repository.updateMemberProfile(context.workspace, userId, { managerId });
          }
        }
      }

      rowResults.sort((left, right) => left.row - right.row);
      const countOf = (action: MemberCsvImportRowResult["action"]) => rowResults.filter((r) => r.action === action).length;
      const result: MemberCsvImportResult = {
        dryRun,
        totalRows: parsed.rows.length,
        created: countOf("create"),
        updated: countOf("update"),
        suspended: countOf("suspend"),
        reactivated: countOf("reactivate"),
        unchanged: countOf("unchanged"),
        errors: countOf("error"),
        departmentsCreated: dryRun ? [...departmentsToCreate].sort() : appliedDepartmentsCreated.sort(),
        groupsCreated: dryRun ? [...groupsToCreate].sort() : appliedGroupsCreated.sort(),
        rows: rowResults,
      };
      if (!dryRun) {
        await events?.publish(context, memberCsvImportedEvent.type, {
          totalRows: result.totalRows,
          created: result.created,
          updated: result.updated,
          suspended: result.suspended,
          reactivated: result.reactivated,
          errors: result.errors,
        }, { subject: context.workspace });
      }
      return result;
    },
  }];
}
