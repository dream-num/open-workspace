import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  CSV_IMPORT_MAX_BYTES, CSV_IMPORT_MAX_ROWS, isFormulaInjectionRisk, memberCsvImportCapability, memberCsvImportedEvent,
  parseCsvTable, type MemberCsvImportInput, type MemberCsvImportResult, type MemberCsvImportRowResult,
} from "@open-workspace/core/csv-import";
import {
  ancestorIdsOf, DEFAULT_DEPARTMENT_DEPTH_LIMIT, departmentIdPath, departmentSettingKeys, formatDepartmentPath,
  PROFILE_FIELD_MAX, type Department,
} from "@open-workspace/core/departments";
import { WorkspaceError } from "@open-workspace/core/errors";
import { orgRoleEvents, type OrganizationRole, type OrganizationRoleHolder, type OrganizationRoleScope } from "@open-workspace/core/org-roles";
import { administers, workspaceRoles, type Member, type MembershipState, type WorkspaceRole } from "@open-workspace/core/organization";
import { scimSettingKeys } from "@open-workspace/core/scim";
import { isUnrestrictedOrgAdmin, originalWorkspaceRole, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import { noteAudit } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { DepartmentChatSpaces } from "@open-workspace/server-core/chat-posts";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import { isScimProvisioning, type AccountProvisioning } from "@open-workspace/server-core/scim";
import { assertCanModifyRoleAssignedGroup } from "./admin-scopes.ts";
import { onDepartmentRoster, syncDepartmentGroups, syncLinkedChatSpaces } from "./department-sync.ts";
import { syncDynamicGroups } from "./dynamic-groups.ts";
import type { MemberNews } from "./index.ts";
import { checkCandidateHolderSod } from "./org-roles.ts";
import type { OrganizationRepository } from "./repository.ts";
import { retireGroupRoles } from "./responsibilities.ts";
import { checkManagerNoCycle, ensureDepartmentPath, normalizeDepartmentPathInput } from "./scim-directory.ts";
import { consumesSeat, type SeatManagement } from "./seats.ts";

/*
 * Bulk CSV user onboarding & updates (BP31):
 * `organization.member.import.csv` supports `dryRun: true` (exact preview without mutating DB) and
 * `dryRun: false` (batch create/update users, titles, department paths, groups, roles, active/suspended states)
 * with per-row error reporting, row/size caps, CSV formula-injection defense, and last-owner protection.
 */

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface ParsedOrgRoleSpec {
  role: OrganizationRole;
  /** Explicit department path segments, `"/"` for org root, or `undefined` to default to the member's primary department (or root). */
  departmentPath?: string;
  departmentSegments?: string[];
  scope: OrganizationRoleScope;
}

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
  orgRoles?: ParsedOrgRoleSpec[];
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
  seats?: SeatManagement;
  chatSpaces?: () => DepartmentChatSpaces | undefined;
  adminPrivileges?: AdminPrivilegeService;
  log?: (error: unknown) => void;
}): Capability[] {
  const { repository, configuration, events, memberNews, provisioning, seats, chatSpaces, adminPrivileges, log } = options;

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
      const scimOwned = !isScimProvisioning(context) && context.actor.kind !== "system" && Boolean(
        configuration
        && (await configuration.value<boolean>(scimSettingKeys.ownsDepartmentTree, { organization: context.workspace }).catch(() => false))
        && (!provisioning()?.hasActiveScimConnection || await provisioning()!.hasActiveScimConnection!(context.workspace, Date.now())),
      );
      const isOwner = originalWorkspaceRole(context) === "owner" || context.scopes.includes("admin");
      const fullAdmin = isUnrestrictedOrgAdmin(context) || Boolean(await adminPrivileges?.isUnrestrictedAdmin(context));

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
      const orgRolesCol = columnIndex(parsed.headers, ["organization_roles", "functional_roles", "business_roles"]);

      const depthLimit = (await configuration?.value<number>(departmentSettingKeys.depthLimit, { organization: context.workspace }).catch(() => undefined))
        ?? DEFAULT_DEPARTMENT_DEPTH_LIMIT;

      const [existingMembers, existingDepartments, existingGroups, existingMemberDepts, existingOrgRoles, existingOrgRoleHolders, existingOrgRoleConflicts] = await Promise.all([
        repository.members(context.workspace),
        repository.departments(context.workspace, { includeArchived: false }),
        repository.groups(context.workspace),
        repository.allMemberDepartments(context.workspace),
        orgRolesCol >= 0 ? repository.orgRoles(context.workspace) : Promise.resolve([]),
        orgRolesCol >= 0 ? repository.orgRoleHolders(context.workspace) : Promise.resolve([]),
        orgRolesCol >= 0 ? repository.orgRoleConflicts(context.workspace) : Promise.resolve([]),
      ]);
      const orgRoleByName = new Map(existingOrgRoles.map((r) => [r.name.toLowerCase(), r]));
      const orgRolesById = new Map(existingOrgRoles.map((r) => [r.id, r]));

      const accountPort = provisioning();
      const memberByEmail = new Map(existingMembers.filter((m) => m.email).map((m) => [m.email!.toLowerCase(), m]));
      const emailByUserId = new Map(existingMembers.filter((m) => m.email).map((m) => [m.userId, m.email!.toLowerCase()]));
      const deptById = new Map(existingDepartments.map((d) => [d.id, d]));
      const deptDisplayById = new Map<string, string>();
      const knownDeptPaths = new Set<string>();
      const deptByPathLower = new Map<string, string>();
      for (const dept of existingDepartments) {
        const display = formatDepartmentPath(ancestorIdsOf(dept.path).map((id) => deptById.get(id)?.name ?? id));
        deptDisplayById.set(dept.id, display);
        knownDeptPaths.add(display.toLowerCase());
        deptByPathLower.set(display.toLowerCase(), dept.id);
      }
      const knownGroupNames = new Map(existingGroups.map((g) => [g.name.toLowerCase(), g]));

      let projectedOwners = existingMembers.filter((m) => m.role === "owner" && m.state === "active").length;
      const seenEmails = new Set<string>();
      let validRows: ParsedRow[] = [];
      const rowResults: MemberCsvImportRowResult[] = [];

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
          validateSafeField(cellAt(orgRolesCol), "organization_roles", 1000),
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
        if ((existing?.role === "admin" || role === "admin") && !fullAdmin) {
          recordError("Only an organization owner or Super administrator can assign or modify the administrator role.");
          continue;
        }
        if (existing && !fullAdmin && adminPrivileges) {
          let assignmentError: string | undefined;
          const targetAssignments = await adminPrivileges.assignmentsForUser(context.workspace, existing.userId, { includeInactive: true });
          for (const assignment of targetAssignments) {
            try {
              await adminPrivileges.assertCanManageAssignment(context, assignment);
            } catch (error) {
              if (error instanceof WorkspaceError) {
                assignmentError = error.message;
                break;
              }
              throw error;
            }
          }
          if (assignmentError) {
            recordError(assignmentError);
            continue;
          }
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

        // Reject provisioning foreign-org / deployment-admin accounts or overwriting global names on protected accounts.
        if (accountPort) {
          try {
            if (!existing) {
              const globalAccount = await accountPort.findAccountByEmail(email);
              if (globalAccount) {
                await accountPort.assertNotProtectedAccount(context.workspace, globalAccount.userId, { allowOwner: isOwner });
              }
            } else if (rawName && rawName !== existing.name) {
              await accountPort.assertNotProtectedAccount(context.workspace, existing.userId, { allowOwner: isOwner });
            }
          } catch (error) {
            if (error instanceof WorkspaceError) {
              recordError(error.message);
              continue;
            }
            throw error;
          }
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
              if (scimOwned) {
                if (!dryRun) throw new WorkspaceError("conflict", "Department tree is managed by SCIM provisioning.");
                recordError("Department tree is managed by SCIM provisioning.");
                departmentSegments = undefined;
                break;
              }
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
            const existingGroup = knownGroupNames.get(g.toLowerCase());
            if (existingGroup?.kind === "department") {
              recordError(`Group "${g}" is managed automatically from the department tree and cannot be edited manually.`);
              groupFailed = true;
              break;
            }
            if (existingGroup?.kind === "dynamic") {
              recordError(`Group "${g}" is a dynamic group managed automatically by its rule and cannot be edited manually.`);
              groupFailed = true;
              break;
            }
            if (!existingGroup && !createGroups) {
              recordError(`Group "${g}" does not exist and createGroups is disabled.`);
              groupFailed = true;
              break;
            }
            if (existingGroup) {
              try {
                await assertCanModifyRoleAssignedGroup(repository, context, existingGroup.id, adminPrivileges);
              } catch (error) {
                if (error instanceof WorkspaceError) {
                  recordError(error.message);
                  groupFailed = true;
                  break;
                }
                throw error;
              }
            }
          }
          if (groupFailed) continue;
        }

        const rawOrgRoles = cellAt(orgRolesCol);
        let parsedOrgRoles: ParsedOrgRoleSpec[] | undefined;
        if (rawOrgRoles) {
          const nextEffectiveRole = role ?? existing?.role ?? "member";
          const nextEffectiveState = state ?? existing?.state ?? "active";
          if (nextEffectiveState !== "active" || nextEffectiveRole === "guest") {
            recordError("Organization roles can only be assigned to active non-guest members.");
            continue;
          }
          const tokens = [...new Set(rawOrgRoles.split(/[;|]/).map((t) => t.trim()).filter(Boolean))];
          parsedOrgRoles = [];
          let orgRoleFailed = false;
          for (const token of tokens) {
            const safeErr = validateSafeField(token, "organization_role", 200);
            if (safeErr) { recordError(safeErr); orgRoleFailed = true; break; }
            const atIdx = token.indexOf("@");
            const roleName = (atIdx >= 0 ? token.slice(0, atIdx) : token).trim();
            const targetSpec = atIdx >= 0 ? token.slice(atIdx + 1).trim() : "";
            const foundRole = orgRoleByName.get(roleName.toLowerCase());
            if (!foundRole) {
              recordError(`Unknown organization role "${roleName}".`);
              orgRoleFailed = true;
              break;
            }
            let scope: OrganizationRoleScope = "department_and_below";
            let rawTargetPath = targetSpec;
            if (rawTargetPath.endsWith(":only")) {
              scope = "department_only";
              rawTargetPath = rawTargetPath.slice(0, -":only".length).trim();
            } else if (rawTargetPath.endsWith(":below")) {
              scope = "department_and_below";
              rawTargetPath = rawTargetPath.slice(0, -":below".length).trim();
            }
            if (!rawTargetPath) {
              parsedOrgRoles.push({ role: foundRole, scope });
            } else if (rawTargetPath === "/") {
              parsedOrgRoles.push({ role: foundRole, departmentPath: "/", scope: "department_and_below" });
            } else {
              const segs = normalizeDepartmentPathInput(rawTargetPath);
              if (!segs?.length) {
                recordError(`Invalid organization role department path "${rawTargetPath}".`);
                orgRoleFailed = true;
                break;
              }
              const display = formatDepartmentPath(segs);
              if (!knownDeptPaths.has(display.toLowerCase())) {
                if (!createDepartments) {
                  recordError(`Department "${display}" for organization role "${foundRole.name}" does not exist.`);
                  orgRoleFailed = true;
                  break;
                }
                if (scimOwned) {
                  if (!dryRun) throw new WorkspaceError("conflict", "Department tree is managed by SCIM provisioning.");
                  recordError("Department tree is managed by SCIM provisioning.");
                  orgRoleFailed = true;
                  break;
                }
              }
              parsedOrgRoles.push({ role: foundRole, departmentPath: display, departmentSegments: segs, scope });
            }
          }
          if (orgRoleFailed) continue;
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
          ...(parsedOrgRoles?.length ? { orgRoles: parsedOrgRoles } : {}),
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
          if (parsedOrgRoles?.length) changes.push(`organization_roles: ${parsedOrgRoles.map((r) => r.role.name).join(", ")}`);
          if (entry.managerEmail) changes.push(`manager: ${entry.managerEmail}`);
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
          if (parsedOrgRoles?.length) changes.push(`organization_roles: ${parsedOrgRoles.map((r) => r.role.name).join(", ")}`);
          const currentManagerEmail = existing.managerId ? emailByUserId.get(existing.managerId) : undefined;
          if (entry.managerEmail && entry.managerEmail !== currentManagerEmail) {
            changes.push(`manager: ${entry.managerEmail}`);
          }
          const action: MemberCsvImportRowResult["action"] =
            state === "suspended" && existing.state === "active" ? "suspend"
            : state === "active" && existing.state === "suspended" ? "reactivate"
            : changes.length > 0 ? "update"
            : "unchanged";
          rowResults.push({ row: rowNum, email, name: rawName || existing.name, action, userId: existing.userId, changes });
        }
      }

      // Cross-row manager_email validation (target existence, active non-guest status, and cycle detection across existing + batch).
      const resultByRow = new Map(rowResults.map((r) => [r.row, r]));
      const buildProjectedGraph = (rows: readonly ParsedRow[]) => {
        const graph = new Map<string, { role: WorkspaceRole; state: MembershipState; managerEmail?: string }>();
        for (const member of existingMembers) {
          if (!member.email) continue;
          graph.set(member.email.toLowerCase(), {
            role: member.role,
            state: member.state,
            managerEmail: member.managerId ? emailByUserId.get(member.managerId) : undefined,
          });
        }
        for (const row of rows) {
          const prev = graph.get(row.email);
          graph.set(row.email, {
            role: row.role ?? prev?.role ?? "member",
            state: row.state ?? prev?.state ?? "active",
            managerEmail: row.managerEmail ?? prev?.managerEmail,
          });
        }
        return graph;
      };

      let managerChanged = true;
      while (managerChanged) {
        managerChanged = false;
        const projected = buildProjectedGraph(validRows);
        const remaining: ParsedRow[] = [];
        for (const row of validRows) {
          if (!row.managerEmail) {
            remaining.push(row);
            continue;
          }
          let managerError: string | undefined;
          const target = projected.get(row.managerEmail);
          if (!target) {
            managerError = `Manager "${row.managerEmail}" does not exist in this organization or CSV batch.`;
          } else if (target.state !== "active" || target.role === "guest") {
            managerError = `Manager "${row.managerEmail}" must be an active non-guest member of this organization.`;
          } else {
            const visited = new Set<string>([row.email]);
            let cursor: string | undefined = row.managerEmail;
            while (cursor) {
              if (visited.has(cursor)) {
                managerError = `Assigning manager "${row.managerEmail}" would create a reporting cycle.`;
                break;
              }
              visited.add(cursor);
              cursor = projected.get(cursor)?.managerEmail;
            }
          }
          if (managerError) {
            const rowResult = resultByRow.get(row.row);
            if (rowResult) {
              rowResult.action = "error";
              rowResult.changes = [];
              rowResult.error = managerError;
            }
            managerChanged = true;
          } else {
            remaining.push(row);
          }
        }
        validRows = remaining;
      }

      // Enforce organization seat limit (BP38; ORG-BP-001) across projected active non-guest members in hard mode.
      if (seats) {
        const seatPolicy = await seats.policyOf(context.workspace);
        if (seatPolicy.enforcement === "hard") {
          let projectedSeats = existingMembers.filter((m) => consumesSeat(m.role, m.state)).length;
          // Count seats freed by rows suspending or demoting existing members first.
          for (const row of validRows) {
            const existing = memberByEmail.get(row.email);
            if (!existing) continue;
            const wasSeat = consumesSeat(existing.role, existing.state);
            const nextSeat = consumesSeat(row.role ?? existing.role, row.state ?? existing.state);
            if (wasSeat && !nextSeat) projectedSeats -= 1;
          }
          const withinSeats: ParsedRow[] = [];
          for (const row of validRows) {
            const existing = memberByEmail.get(row.email);
            const wasSeat = existing ? consumesSeat(existing.role, existing.state) : false;
            const nextSeat = consumesSeat(row.role ?? existing?.role ?? "member", row.state ?? existing?.state ?? "active");
            if (!wasSeat && nextSeat) {
              if (projectedSeats + 1 > seatPolicy.limit) {
                const rowResult = resultByRow.get(row.row);
                if (rowResult) {
                  rowResult.action = "error";
                  rowResult.changes = [];
                  rowResult.error = `Organization seat limit reached (${seatPolicy.limit} licensed seats).`;
                }
                continue;
              }
              projectedSeats += 1;
            }
            withinSeats.push(row);
          }
          validRows = withinSeats;
        }
      }

      // Enforce Separation of Duties (SoD) for organization_roles in both dryRun and apply (BP57 Step B; ROL-BP-006).
      if (orgRolesCol >= 0 && existingOrgRoleConflicts.length > 0) {
        const projectedMembersById = new Map<string, Member>(existingMembers.map((m) => [m.userId, m]));
        const projectedHolders: OrganizationRoleHolder[] = [...existingOrgRoleHolders];
        // Synthesize virtual Department entries for not-yet-created department paths when createDepartments is enabled
        // so disjoint new departments do not collapse to null (org root `/`) during dry-run SoD validation.
        const projectedDepartments: Department[] = [...existingDepartments];
        const projectedDeptById = new Map<string, Department>(existingDepartments.map((d) => [d.id, d]));
        const projectedDeptByPathLower = new Map<string, string>(deptByPathLower);
        const projectedDisplayById = new Map<string, string>(deptDisplayById);
        let virtualDeptSeq = 0;
        const ensureProjectedDepartment = (segments: readonly string[]): string | null => {
          let parentId: string | null = null;
          let parentPath: string | undefined;
          let leafId: string | null = null;
          for (let depth = 1; depth <= segments.length; depth++) {
            const subPath = formatDepartmentPath(segments.slice(0, depth));
            const key = subPath.toLowerCase();
            const existingId = projectedDeptByPathLower.get(key);
            if (existingId) {
              const existingDept = projectedDeptById.get(existingId);
              parentId = existingId;
              parentPath = existingDept?.path;
              leafId = existingId;
            } else if (createDepartments) {
              const virtualId = `csv-virtual-dept-${++virtualDeptSeq}`;
              const virtualPath = departmentIdPath(parentPath, virtualId);
              const virtualDept: Department = {
                id: virtualId,
                workspaceId: context.workspace,
                parentId,
                name: segments[depth - 1],
                path: virtualPath,
                sortOrder: 0,
                state: "active",
                createdAt: 0,
                updatedAt: 0,
                version: 1,
              };
              projectedDepartments.push(virtualDept);
              projectedDeptById.set(virtualId, virtualDept);
              projectedDeptByPathLower.set(key, virtualId);
              projectedDisplayById.set(virtualId, subPath);
              parentId = virtualId;
              parentPath = virtualPath;
              leafId = virtualId;
            } else {
              return null;
            }
          }
          return leafId;
        };
        const sodPassing: ParsedRow[] = [];
        for (const row of validRows) {
          if (!row.orgRoles?.length) {
            sodPassing.push(row);
            continue;
          }
          const existing = memberByEmail.get(row.email);
          const syntheticUserId = existing?.userId ?? `csv-pending:${row.email}`;
          if (!projectedMembersById.has(syntheticUserId)) {
            projectedMembersById.set(syntheticUserId, {
              userId: syntheticUserId,
              name: row.name ?? row.email,
              email: row.email,
              role: row.role ?? "member",
              state: row.state ?? "active",
              source: "csv",
              joinedAt: 0,
            });
          }
          const snapshot = [...projectedHolders];
          let sodErr: string | undefined;
          for (const spec of row.orgRoles) {
            let deptId: string | null = null;
            if (spec.departmentPath === "/") {
              deptId = null;
            } else if (spec.departmentSegments) {
              deptId = ensureProjectedDepartment(spec.departmentSegments);
            } else if (spec.departmentPath) {
              deptId = projectedDeptByPathLower.get(spec.departmentPath.toLowerCase()) ?? null;
            } else if (row.departmentSegments) {
              deptId = ensureProjectedDepartment(row.departmentSegments);
            } else if (row.departmentDisplay) {
              deptId = projectedDeptByPathLower.get(row.departmentDisplay.toLowerCase()) ?? null;
            } else if (existing) {
              deptId = existingMemberDepts.get(existing.userId)?.primaryDepartmentId ?? null;
            }
            const candidate: OrganizationRoleHolder = {
              id: `csv-cand:${row.row}:${spec.role.id}`,
              workspaceId: context.workspace,
              roleId: spec.role.id,
              departmentId: deptId,
              userId: syntheticUserId,
              scope: deptId === null ? "department_and_below" : spec.scope,
              createdAt: 0,
              createdBy: context.actor.id,
              updatedAt: 0,
            };
            sodErr = checkCandidateHolderSod({
              candidate,
              rolesById: orgRolesById,
              conflicts: existingOrgRoleConflicts,
              departments: projectedDepartments,
              existingHolders: snapshot,
              membersById: projectedMembersById,
              displayPaths: projectedDisplayById,
            });
            if (sodErr) break;
            snapshot.push(candidate);
          }
          if (sodErr) {
            const rowResult = resultByRow.get(row.row);
            if (rowResult) {
              rowResult.action = "error";
              rowResult.changes = [];
              rowResult.error = sodErr;
            }
            continue;
          }
          projectedHolders.length = 0;
          projectedHolders.push(...snapshot);
          sodPassing.push(row);
        }
        validRows = sodPassing;
      }

      const departmentsToCreate = new Set<string>();
      const groupsToCreate = new Set<string>();
      for (const row of validRows) {
        if (row.departmentSegments) {
          for (let depth = 1; depth <= row.departmentSegments.length; depth++) {
            const subPath = formatDepartmentPath(row.departmentSegments.slice(0, depth));
            if (!knownDeptPaths.has(subPath.toLowerCase())) departmentsToCreate.add(subPath);
          }
        }
        for (const groupName of row.groups ?? []) {
          if (!knownGroupNames.has(groupName.toLowerCase())) groupsToCreate.add(groupName);
        }
      }

      const appliedDepartmentsCreated: string[] = [];
      const appliedGroupsCreated: string[] = [];
      const allTouchedDeptIds = new Set<string>();

      if (!dryRun) {
        if (!accountPort) throw new WorkspaceError("not_configured", "Account provisioning service is unavailable.");
        const now = Date.now();
        const userIdByEmail = new Map<string, string>(existingMembers.filter((m) => m.email).map((m) => [m.email!.toLowerCase(), m.userId]));
        const appliedRows: ParsedRow[] = [];

        // Pass 1: Provision accounts, memberships, departments, profile fields (except manager), and groups.
        // Process seat-freeing rows (suspending or demoting to guest) before seat-consuming rows so valid
        // seat-swap CSVs succeed atomically under hard seat limits (BP38; ORG-BP-001).
        const seatOrder = (row: ParsedRow): number => {
          const existing = memberByEmail.get(row.email);
          const wasSeat = existing ? consumesSeat(existing.role, existing.state) : false;
          const nextSeat = consumesSeat(row.role ?? existing?.role ?? "member", row.state ?? existing?.state ?? "active");
          if (wasSeat && !nextSeat) return 0;
          if (!wasSeat && nextSeat) return 2;
          return 1;
        };
        const orderedRows = [...validRows].sort((left, right) => seatOrder(left) - seatOrder(right));
        let consumedAnySeat = false;

        for (const item of orderedRows) {
          const existing = memberByEmail.get(item.email);
          const rowResult = resultByRow.get(item.row);
          try {
            let userId: string;
            if (!existing) {
              const account = await accountPort.ensureAccount(context.workspace, {
                email: item.email,
                name: item.name ?? item.email.split("@")[0],
              }, now);
              userId = account.userId;
            } else {
              userId = existing.userId;
            }

            let revokeSessions = false;
            let rowConsumedSeat = false;

            await repository.atomically(async (store) => {
              const live = await store.member(context.workspace, userId);
              const nextRole = item.role ?? live?.role ?? "member";
              const nextState = item.state ?? live?.state ?? "active";
              revokeSessions = nextState === "suspended" && (!live || live.state === "active");
              if ((live?.role === "owner" || nextRole === "owner") && !isOwner) {
                throw new WorkspaceError("forbidden", "Only an organization owner can assign or modify the owner role.");
              }
              if ((live?.role === "admin" || nextRole === "admin") && !fullAdmin) {
                throw new WorkspaceError("forbidden", "Only an organization owner or Super administrator can assign or modify the administrator role.");
              }
              if (live && !fullAdmin && adminPrivileges) {
                const txPrivs = adminPrivileges.withStore(store);
                const targetAssignments = await txPrivs.assignmentsForUser(context.workspace, userId, { includeInactive: true });
                for (const assignment of targetAssignments) {
                  await txPrivs.assertCanManageAssignment(context, assignment);
                }
              }
              if (live && live.role === "owner" && live.state === "active") {
                const losesOwner = nextRole !== "owner" || nextState === "suspended";
                if (losesOwner && (await store.owners(context.workspace)) <= 1) {
                  throw new WorkspaceError("conflict", "Cannot suspend or demote the last active organization owner.");
                }
              }
              const liveConsumesSeat = live ? consumesSeat(live.role, live.state) : false;
              const nextConsumesSeat = consumesSeat(nextRole, nextState);
              if (!liveConsumesSeat && nextConsumesSeat && seats) {
                await seats.assertSeatAvailable(store, context.workspace, 1);
                rowConsumedSeat = true;
              }
              if (live && nextRole === "guest" && live.role !== "guest") await retireGroupRoles(store, context, userId, events);
              await store.putMember(context.workspace, userId, nextRole, nextState, live?.source ?? existing?.source ?? "csv", live?.joinedAt ?? existing?.joinedAt ?? now);
              const profile: { title?: string; employeeId?: string; costCenter?: string } = {};
              if (item.title !== undefined) profile.title = item.title;
              if (item.employeeId !== undefined) profile.employeeId = item.employeeId;
              if (item.costCenter !== undefined) profile.costCenter = item.costCenter;
              if (Object.keys(profile).length > 0) {
                await store.updateMemberProfile(context.workspace, userId, profile);
              }
              const rowTouchedDepts = new Set<string>();
              const currentDepts = await store.memberDepartments(context.workspace, userId);
              let nextPrimaryDept = currentDepts.primaryDepartmentId;
              if (item.departmentSegments) {
                const { departmentId, createdPaths, createdDepartments } = await ensureDepartmentPath(
                  store, context.workspace, item.departmentSegments, depthLimit, now, createDepartments && !scimOwned,
                ).catch((error: unknown) => {
                  if (scimOwned && createDepartments && error instanceof WorkspaceError && error.code === "not_found") {
                    throw new WorkspaceError("conflict", "Department tree is managed by SCIM provisioning.");
                  }
                  throw error;
                });
                for (const createdPath of createdPaths) {
                  if (!appliedDepartmentsCreated.includes(createdPath)) appliedDepartmentsCreated.push(createdPath);
                }
                for (const created of createdDepartments) rowTouchedDepts.add(created.id);
                if (currentDepts.primaryDepartmentId) rowTouchedDepts.add(currentDepts.primaryDepartmentId);
                if (departmentId) rowTouchedDepts.add(departmentId);
                nextPrimaryDept = departmentId;
                const secondary = currentDepts.secondaryDepartmentIds.filter((id) => id !== departmentId);
                await store.setMemberDepartments(context.workspace, userId, departmentId, secondary, now);
              }
              if (live && onDepartmentRoster(live) !== onDepartmentRoster({ role: nextRole, state: nextState })) {
                if (nextPrimaryDept) rowTouchedDepts.add(nextPrimaryDept);
                for (const secId of currentDepts.secondaryDepartmentIds) rowTouchedDepts.add(secId);
              }
              if (rowTouchedDepts.size > 0) {
                await syncDepartmentGroups(store, context.workspace, rowTouchedDepts, now);
                for (const deptId of rowTouchedDepts) allTouchedDeptIds.add(deptId);
              }
              if (item.groups?.length) {
                const allGroups = await store.groups(context.workspace);
                const groupMap = new Map(allGroups.map((g) => [g.name.toLowerCase(), g]));
                for (const groupName of item.groups) {
                  let targetGroup = groupMap.get(groupName.toLowerCase());
                  if (targetGroup?.kind === "department") {
                    throw new WorkspaceError("forbidden", `Group "${groupName}" is managed automatically from the department tree and cannot be edited manually.`);
                  }
                  if (targetGroup?.kind === "dynamic") {
                    throw new WorkspaceError("conflict", `Group "${groupName}" is a dynamic group whose membership is computed automatically from its rule and cannot be edited via CSV import.`);
                  }
                  if (!targetGroup && createGroups) {
                    const id = randomUUID();
                    await store.putGroup({ id, workspace: context.workspace, name: groupName, createdAt: now });
                    targetGroup = { id, workspace: context.workspace, name: groupName, createdAt: now, memberCount: 0 };
                    groupMap.set(groupName.toLowerCase(), targetGroup);
                    if (!appliedGroupsCreated.includes(groupName)) appliedGroupsCreated.push(groupName);
                  }
                  if (targetGroup) {
                    await assertCanModifyRoleAssignedGroup(store, context, targetGroup.id, adminPrivileges);
                    await store.addGroupMember(context.workspace, targetGroup.id, "user", userId);
                  }
                }
              }
              if (item.orgRoles?.length) {
                const liveDepts = await store.departments(context.workspace, { includeArchived: false });
                const liveDeptById = new Map(liveDepts.map((d) => [d.id, d]));
                const liveDisplayPaths = new Map<string, string>();
                const liveDeptByPath = new Map<string, string>();
                for (const d of liveDepts) {
                  const disp = formatDepartmentPath(ancestorIdsOf(d.path).map((id) => liveDeptById.get(id)?.name ?? id));
                  liveDisplayPaths.set(d.id, disp);
                  liveDeptByPath.set(disp.toLowerCase(), d.id);
                }
                const liveHolders = await store.orgRoleHolders(context.workspace);
                const liveConflicts = await store.orgRoleConflicts(context.workspace);
                const liveMembers = await store.members(context.workspace);
                const liveMembersById = new Map(liveMembers.map((m) => [m.userId, m]));
                const workingHolders = [...liveHolders];
                for (const spec of item.orgRoles) {
                  let targetDeptId: string | null = null;
                  if (spec.departmentPath === "/") {
                    targetDeptId = null;
                  } else if (spec.departmentSegments) {
                    const ensured = await ensureDepartmentPath(
                      store, context.workspace, spec.departmentSegments, depthLimit, now, createDepartments && !scimOwned,
                    ).catch((error: unknown) => {
                      if (scimOwned && createDepartments && error instanceof WorkspaceError && error.code === "not_found") {
                        throw new WorkspaceError("conflict", "Department tree is managed by SCIM provisioning.");
                      }
                      throw error;
                    });
                    targetDeptId = ensured.departmentId;
                    for (const createdPath of ensured.createdPaths) {
                      if (!appliedDepartmentsCreated.includes(createdPath)) appliedDepartmentsCreated.push(createdPath);
                    }
                    if (ensured.createdDepartments.length > 0) {
                      for (const created of ensured.createdDepartments) {
                        if (!liveDeptById.has(created.id)) {
                          liveDepts.push(created);
                          liveDeptById.set(created.id, created);
                        }
                      }
                      for (const created of ensured.createdDepartments) {
                        const disp = formatDepartmentPath(ancestorIdsOf(created.path).map((id) => liveDeptById.get(id)?.name ?? id));
                        liveDisplayPaths.set(created.id, disp);
                        liveDeptByPath.set(disp.toLowerCase(), created.id);
                      }
                    }
                  } else {
                    targetDeptId = nextPrimaryDept ?? null;
                  }
                  const effectiveScope: OrganizationRoleScope = targetDeptId === null ? "department_and_below" : spec.scope;
                  const existingHolder = workingHolders.find((h) => h.roleId === spec.role.id && h.departmentId === targetDeptId && h.userId === userId);
                  const candidate: OrganizationRoleHolder = {
                    id: existingHolder?.id ?? randomUUID(),
                    workspaceId: context.workspace,
                    roleId: spec.role.id,
                    departmentId: targetDeptId,
                    userId,
                    scope: effectiveScope,
                    createdAt: existingHolder?.createdAt ?? now,
                    createdBy: existingHolder?.createdBy ?? context.actor.id,
                    updatedAt: now,
                  };
                  const sodViolation = checkCandidateHolderSod({
                    candidate,
                    rolesById: orgRolesById,
                    conflicts: liveConflicts,
                    departments: liveDepts,
                    existingHolders: workingHolders,
                    membersById: liveMembersById,
                    displayPaths: liveDisplayPaths,
                  });
                  if (sodViolation) {
                    throw new WorkspaceError("conflict", sodViolation);
                  }
                  const saved = await store.putOrgRoleHolder(candidate);
                  const idx = workingHolders.findIndex((h) => h.roleId === saved.roleId && h.departmentId === saved.departmentId && h.userId === saved.userId);
                  if (idx >= 0) workingHolders[idx] = saved;
                  else workingHolders.push(saved);
                  await events?.publish(context, orgRoleEvents.holderChanged.type, {
                    action: "assigned",
                    assignmentId: saved.id,
                    roleId: saved.roleId,
                    departmentId: saved.departmentId,
                    userId: saved.userId,
                    scope: saved.scope,
                  }, { subject: saved.roleId });
                }
              }
              if (!live) {
                await memberNews(context, "organization.member.joined", { userId, role: nextRole, source: "csv" });
              } else if (nextRole !== live.role || nextState !== live.state || item.title || item.departmentSegments) {
                await memberNews(context, "organization.member.changed", {
                  userId,
                  ...(nextRole !== live.role ? { role: nextRole } : {}),
                  ...(nextState !== live.state ? { state: nextState } : {}),
                });
              }
            });

            if (rowConsumedSeat) consumedAnySeat = true;
            if (existing && item.name && item.name !== existing.name) {
              await accountPort.updateAccount(context.workspace, userId, { name: item.name, allowOwner: isOwner }, now);
            }
            userIdByEmail.set(item.email, userId);
            if (rowResult) rowResult.userId = userId;
            appliedRows.push(item);

            if (revokeSessions) {
              await accountPort.revokeMemberSessions(context.workspace, userId, now);
            }
          } catch (error) {
            if (error instanceof WorkspaceError && rowResult) {
              rowResult.action = "error";
              rowResult.changes = [];
              rowResult.error = error.message;
              continue;
            }
            throw error;
          }
        }

        // Pass 2: Resolve manager_email references once all accounts in the batch exist, re-verifying cycles atomically.
        for (const item of appliedRows) {
          if (!item.managerEmail) continue;
          const userId = userIdByEmail.get(item.email);
          const managerId = userIdByEmail.get(item.managerEmail);
          if (!userId || !managerId || userId === managerId) continue;
          try {
            await repository.atomically(async (store) => {
              await checkManagerNoCycle(store, context.workspace, userId, managerId);
              await store.updateMemberProfile(context.workspace, userId, { managerId });
            });
          } catch (error) {
            const rowResult = resultByRow.get(item.row);
            if (error instanceof WorkspaceError && rowResult) {
              rowResult.action = "error";
              rowResult.changes = [];
              rowResult.error = error.message;
              continue;
            }
            throw error;
          }
        }
        if (allTouchedDeptIds.size > 0) {
          await syncLinkedChatSpaces({ repository, chatSpaces, context, touchedDepartmentIds: allTouchedDeptIds, log });
        }
        await repository.atomically(async (store) => {
          await syncDynamicGroups(store, context.workspace, now);
        });
        if (consumedAnySeat && seats) {
          await seats.notifyThresholdIfNeeded(context, context.workspace);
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
        noteAudit(context, {
          service: "organization",
          resource: { workspace: context.workspace, type: "organization.member", id: "csv-import" },
          profileChange: {
            changeKind: "csv_import",
            source: "csv",
            affectedCount: result.created + result.updated + result.suspended + result.reactivated,
          },
        });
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
