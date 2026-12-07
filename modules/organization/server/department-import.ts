import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  ancestorIdsOf, CSV_IMPORT_MAX_BYTES, CSV_IMPORT_MAX_ROWS, departmentDepth, departmentEvents, departmentIdPath,
  formatDepartmentPath, isDescendantPath, mapScimEnterpriseUser, normalizeDepartmentCode, normalizeDepartmentName,
  parseDepartmentPath, PROFILE_FIELD_MAX, rewriteSubtreePath, type CsvDepartmentImportResult,
  type CsvImportDepartmentChange, type CsvImportIssue, type CsvImportMemberChange, type Department,
  type DepartmentPath, type MemberProfileFields, type ScimEnterpriseUserInput,
} from "@open-workspace/core/departments";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers, type Member } from "@open-workspace/core/organization";
import { noteAudit } from "@open-workspace/server-core/audit";
import type { DepartmentChatSpaces } from "@open-workspace/server-core/chat-posts";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import {
  activeAdminScopesFor, isOrgAdmin, matchDepartmentAdmin, matchDepartmentMoveAdmin, matchMemberAdmin,
  privilegesOnDepartment,
} from "./admin-scopes.ts";
import { displayPathsMap, syncDepartmentGroups, syncLinkedChatSpaces } from "./department-sync.ts";
import { syncDynamicGroups } from "./dynamic-groups.ts";
import type { MemberNews } from "./index.ts";
import type { OrganizationRepository } from "./repository.ts";

/*
 * CSV dry-run department & member import (DEP-026, DAT-12) and SCIM 2.0 enterprise user mapping (DEP-027, DAT-12).
 *
 * - Guards against oversized CSV payloads (`CSV_IMPORT_MAX_BYTES`, `CSV_IMPORT_MAX_ROWS`) and spreadsheet formula
 *   injection (`=`, `+`, `-`, `@`, tab, CR at start of text cells).
 * - `dryRun: true` validates and previews every create, update, move, warning and error with ZERO database mutations.
 * - `dryRun: false` commits atomically inside `repository.atomically(...)`, refuses if any blocking error exists,
 *   synchronizes automatic department groups & linked Chat spaces, and is idempotent on repeat imports.
 */

const FORMULA_INJECTION = /^[=+\-@\t\r]/;

/** Parses RFC 4180 CSV text into rows of string cells, stripping an optional UTF-8 BOM. */
export function parseCsvRows(raw: string): string[][] {
  const input = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let index = 0;

  while (index < input.length) {
    const ch = input[index];
    if (inQuotes) {
      if (ch === '"') {
        if (input[index + 1] === '"') {
          cell += '"';
          index += 2;
        } else {
          inQuotes = false;
          index += 1;
        }
      } else {
        cell += ch;
        index += 1;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      index += 1;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
      index += 1;
    } else if (ch === "\r" || ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      if (ch === "\r" && input[index + 1] === "\n") index += 2;
      else index += 1;
    } else {
      cell += ch;
      index += 1;
    }
  }
  if (inQuotes) throw new WorkspaceError("invalid_input", "Malformed CSV: unterminated quoted field.");
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((entry) => entry.some((value) => value.trim().length > 0));
}

function normalizeHeader(name: string): string {
  return name.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function checkFormula(value: string, row: number, column: string, errors: CsvImportIssue[]): boolean {
  if (!value) return true;
  if (FORMULA_INJECTION.test(value)) {
    errors.push({
      row,
      column,
      code: "formula_injection",
      message: `Row ${row} column "${column}" begins with a disallowed spreadsheet formula character.`,
    });
    return false;
  }
  return true;
}

interface WorkingDept {
  id: string;
  parentId: string | null;
  name: string;
  code?: string;
  sortOrder: number;
  path: string;
  state: "active" | "archived";
  version: number;
  isNew: boolean;
}

export async function runCsvDepartmentImport(options: {
  repository: OrganizationRepository;
  configuration?: ConfigurationService;
  events?: Events;
  memberNews?: MemberNews;
  chatSpaces?: () => DepartmentChatSpaces | undefined;
  depthLimit: (workspace: string) => Promise<number>;
  now: () => number;
  log?: (error: unknown) => void;
  context: ExecutionContext;
  csv: string;
  dryRun: boolean;
  scimOwned?: boolean;
}): Promise<CsvDepartmentImportResult> {
  const { repository, configuration, events, memberNews, chatSpaces, depthLimit, now, log, context, csv, dryRun, scimOwned } = options;

  if (Buffer.byteLength(csv, "utf8") > CSV_IMPORT_MAX_BYTES) {
    throw new WorkspaceError("invalid_input", `CSV payload exceeds the maximum allowed size of ${CSV_IMPORT_MAX_BYTES} bytes.`);
  }

  const parsedRows = parseCsvRows(csv);
  if (parsedRows.length < 2) {
    throw new WorkspaceError("invalid_input", "CSV must contain a header row and at least one data row.");
  }
  const dataRows = parsedRows.slice(1);
  if (dataRows.length > CSV_IMPORT_MAX_ROWS) {
    throw new WorkspaceError("invalid_input", `CSV contains ${dataRows.length} rows, exceeding the maximum of ${CSV_IMPORT_MAX_ROWS} rows.`);
  }

  const headers = parsedRows[0].map(normalizeHeader);
  const colIndex = (aliases: readonly string[]): number => {
    for (const alias of aliases) {
      const idx = headers.indexOf(alias);
      if (idx !== -1) return idx;
    }
    return -1;
  };

  const idxDeptPath = colIndex(["department_path", "org_unit_path", "primary_department_path", "path"]);
  const idxDeptCode = colIndex(["department_code", "code"]);
  const idxSortOrder = colIndex(["sort_order"]);
  const idxSecondary = colIndex(["secondary_departments", "secondary_department_paths"]);
  const idxEmail = colIndex(["email", "user_email"]);
  const idxUserId = colIndex(["user_id"]);
  const idxTitle = colIndex(["title", "job_title"]);
  const idxManager = colIndex(["manager", "manager_email", "manager_id"]);
  const idxEmployeeId = colIndex(["employee_id", "employee_number"]);
  const idxCostCenter = colIndex(["cost_center"]);

  if (idxDeptPath === -1 && idxEmail === -1 && idxUserId === -1) {
    throw new WorkspaceError(
      "invalid_input",
      "CSV header must include at least one of department_path (or org_unit_path / primary_department_path), email, or user_id.",
    );
  }

  const cellAt = (row: string[], index: number): string => (index >= 0 && index < row.length ? row[index].trim() : "");
  const limit = await depthLimit(context.workspace);
  const orgAdmin = isOrgAdmin(context);

  const planAndOptionallyApply = async (store: OrganizationRepository, apply: boolean): Promise<{
    result: CsvDepartmentImportResult;
    touchedDeptIds: string[];
    notifyKeys: string[];
  }> => {
    const [existingDepts, allMembers, memberDeptMap] = await Promise.all([
      store.departments(context.workspace, { includeArchived: true }),
      store.members(context.workspace),
      store.allMemberDepartments(context.workspace),
    ]);

    const working = new Map<string, WorkingDept>(
      existingDepts.map((dept) => [dept.id, {
        id: dept.id, parentId: dept.parentId, name: dept.name, code: dept.code,
        sortOrder: dept.sortOrder, path: dept.path, state: dept.state, version: dept.version, isNew: false,
      }]),
    );

    const displayPathOf = (deptId: string): DepartmentPath => {
      const dept = working.get(deptId);
      if (!dept) return "/";
      const names = ancestorIdsOf(dept.path).map((id) => working.get(id)?.name ?? id);
      return formatDepartmentPath(names);
    };

    const findActiveChild = (parentId: string | null, name: string): WorkingDept | undefined => {
      const lower = name.toLowerCase();
      for (const dept of working.values()) {
        if (dept.state === "active" && dept.parentId === parentId && dept.name.toLowerCase() === lower) return dept;
      }
      return undefined;
    };

    const findByCode = (code: string): WorkingDept | undefined => {
      for (const dept of working.values()) {
        if (dept.code === code) return dept;
      }
      return undefined;
    };

    const membersById = new Map(allMembers.map((member) => [member.userId, member]));
    const membersByEmail = new Map<string, Member>();
    const membersByEmployeeId = new Map<string, Member>();
    for (const member of allMembers) {
      if (member.email) membersByEmail.set(member.email.toLowerCase(), member);
      if (member.employeeId) membersByEmployeeId.set(member.employeeId.toLowerCase(), member);
    }

    const warnings: CsvImportIssue[] = [];
    const errors: CsvImportIssue[] = [];
    const deptChanges: CsvImportDepartmentChange[] = [];
    const memberChanges: CsvImportMemberChange[] = [];

    // Pending actions to execute when `apply === true` and `errors.length === 0`.
    interface DeptOp {
      action: "create" | "update" | "move";
      id: string;
      parentId: string | null;
      name: string;
      code?: string;
      sortOrder: number;
      path: string;
      previousParentId?: string | null;
      previousPath?: string;
    }
    const deptOps: DeptOp[] = [];
    const plannedDeptById = new Map<string, CsvImportDepartmentChange>();

    // Ensure a Google-style department path exists in `working`, recording creates/updates/moves.
    const ensurePath = async (
      rowNum: number,
      rawPath: string,
      leafCode?: string,
      leafSortOrder?: number,
    ): Promise<WorkingDept | undefined> => {
      if (!checkFormula(rawPath, rowNum, "department_path", errors)) return undefined;
      const segments = parseDepartmentPath(rawPath);
      if (!segments || segments.length === 0) {
        errors.push({
          row: rowNum,
          column: "department_path",
          code: "invalid_path",
          message: `Row ${rowNum}: invalid Google-style department path "${rawPath}" (expected format like /Sales/East).`,
        });
        return undefined;
      }
      if (segments.length > limit) {
        errors.push({
          row: rowNum,
          column: "department_path",
          code: "depth_limit",
          message: `Row ${rowNum}: path "${rawPath}" exceeds the organization's department depth limit of ${limit}.`,
        });
        return undefined;
      }
      for (const segment of segments) {
        if (!checkFormula(segment, rowNum, "department_path", errors)) return undefined;
      }

      let parent: WorkingDept | undefined;
      for (let i = 0; i < segments.length; i++) {
        const segment = segments[i];
        const isLeaf = i === segments.length - 1;
        const parentId = parent?.id ?? null;
        const segmentPath = formatDepartmentPath(segments.slice(0, i + 1));

        let existing = isLeaf && leafCode ? findByCode(leafCode) : undefined;
        if (existing && existing.state !== "active") {
          errors.push({
            row: rowNum,
            column: "department_code",
            code: "archived_department",
            message: `Row ${rowNum}: department code "${leafCode}" belongs to an archived department.`,
          });
          return undefined;
        }

        if (existing) {
          // Existing department matched by stable code: may be renamed and/or moved!
          const previousDisplayPath = displayPathOf(existing.id);
          const previousParentId = existing.parentId;
          const previousPath = existing.path;
          let moved = false;
          let updated = false;

          if (existing.parentId !== parentId) {
            if (parent && (parent.id === existing.id || isDescendantPath(parent.path, existing.path))) {
              errors.push({
                row: rowNum,
                column: "department_path",
                code: "cycle",
                message: `Row ${rowNum}: moving "${existing.name}" under "${segmentPath}" would create a cycle.`,
              });
              return undefined;
            }
            if (!orgAdmin && !existing.isNew) {
              const targetAsDept = existingDepts.find((d) => d.id === existing!.id);
              const matched = targetAsDept ? await matchDepartmentMoveAdmin(store, context.workspace, context.actor.id, targetAsDept, parentId) : undefined;
              if (!matched) {
                errors.push({
                  row: rowNum,
                  column: "department_path",
                  code: "forbidden",
                  message: `Row ${rowNum}: moving department "${existing.name}" is outside your delegated admin scope.`,
                });
                return undefined;
              }
            }
            const siblingClash = findActiveChild(parentId, segment);
            if (siblingClash && siblingClash.id !== existing.id) {
              errors.push({
                row: rowNum,
                column: "department_path",
                code: "duplicate_sibling",
                message: `Row ${rowNum}: destination already has a sibling named "${segment}".`,
              });
              return undefined;
            }
            // Check subtree height against depth limit.
            const baseDepth = departmentDepth(existing.path);
            let maxOffset = 0;
            for (const candidate of working.values()) {
              if (isDescendantPath(candidate.path, existing.path)) {
                maxOffset = Math.max(maxOffset, departmentDepth(candidate.path) - baseDepth);
              }
            }
            const newRootDepth = (parent ? departmentDepth(parent.path) : 0) + 1;
            if (newRootDepth + maxOffset > limit) {
              errors.push({
                row: rowNum,
                column: "department_path",
                code: "depth_limit",
                message: `Row ${rowNum}: moving "${existing.name}" would exceed depth limit ${limit}.`,
              });
              return undefined;
            }
            const newPath = departmentIdPath(parent?.path, existing.id);
            for (const candidate of working.values()) {
              if (isDescendantPath(candidate.path, previousPath)) {
                candidate.path = rewriteSubtreePath(candidate.path, previousPath, newPath);
              }
            }
            existing.parentId = parentId;
            moved = true;
          }

          if (existing.name !== segment) {
            if (!orgAdmin && !existing.isNew) {
              const matched = await matchDepartmentAdmin(store, context.workspace, context.actor.id, existing.id, "departments.manage");
              if (!matched) {
                errors.push({
                  row: rowNum,
                  column: "department_path",
                  code: "forbidden",
                  message: `Row ${rowNum}: updating department "${existing.name}" is outside your delegated admin scope.`,
                });
                return undefined;
              }
            }
            const siblingClash = findActiveChild(existing.parentId, segment);
            if (siblingClash && siblingClash.id !== existing.id) {
              errors.push({
                row: rowNum,
                column: "department_path",
                code: "duplicate_sibling",
                message: `Row ${rowNum}: another sibling is already named "${segment}".`,
              });
              return undefined;
            }
            existing.name = segment;
            updated = true;
          }

          if (leafSortOrder !== undefined && existing.sortOrder !== leafSortOrder) {
            if (!orgAdmin && !existing.isNew) {
              const matched = await matchDepartmentAdmin(store, context.workspace, context.actor.id, existing.id, "departments.manage");
              if (!matched) {
                errors.push({
                  row: rowNum,
                  column: "sort_order",
                  code: "forbidden",
                  message: `Row ${rowNum}: updating department "${existing.name}" is outside your delegated admin scope.`,
                });
                return undefined;
              }
            }
            existing.sortOrder = leafSortOrder;
            updated = true;
          }

          if (moved) {
            deptOps.push({
              action: "move", id: existing.id, parentId: existing.parentId, name: existing.name,
              code: existing.code, sortOrder: existing.sortOrder, path: existing.path,
              previousParentId, previousPath,
            });
            if (updated) {
              deptOps.push({
                action: "update", id: existing.id, parentId: existing.parentId, name: existing.name,
                code: existing.code, sortOrder: existing.sortOrder, path: existing.path,
              });
            }
            const change: CsvImportDepartmentChange = {
              row: rowNum, action: "move", displayPath: segmentPath, departmentId: existing.id,
              ...(existing.code ? { code: existing.code } : {}), previousPath: previousDisplayPath,
            };
            plannedDeptById.set(existing.id, change);
          } else if (updated) {
            deptOps.push({
              action: "update", id: existing.id, parentId: existing.parentId, name: existing.name,
              code: existing.code, sortOrder: existing.sortOrder, path: existing.path,
            });
            const change: CsvImportDepartmentChange = {
              row: rowNum, action: "update", displayPath: segmentPath, departmentId: existing.id,
              ...(existing.code ? { code: existing.code } : {}),
            };
            plannedDeptById.set(existing.id, change);
          } else if (!plannedDeptById.has(existing.id)) {
            plannedDeptById.set(existing.id, {
              row: rowNum, action: "unchanged", displayPath: segmentPath, departmentId: existing.id,
              ...(existing.code ? { code: existing.code } : {}),
            });
          }
          parent = existing;
          continue;
        }

        // Lookup by parent + case-insensitive sibling name.
        existing = findActiveChild(parentId, segment);
        if (existing) {
          let changed = false;
          if (isLeaf && leafCode && existing.code !== leafCode) {
            const clash = findByCode(leafCode);
            if (clash && clash.id !== existing.id) {
              errors.push({
                row: rowNum,
                column: "department_code",
                code: "duplicate_code",
                message: `Row ${rowNum}: department code "${leafCode}" is already used by another department.`,
              });
              return undefined;
            }
            if (!orgAdmin && !existing.isNew) {
              const matched = await matchDepartmentAdmin(store, context.workspace, context.actor.id, existing.id, "departments.manage");
              if (!matched) {
                errors.push({
                  row: rowNum,
                  column: "department_code",
                  code: "forbidden",
                  message: `Row ${rowNum}: updating department "${existing.name}" is outside your delegated admin scope.`,
                });
                return undefined;
              }
            }
            existing.code = leafCode;
            changed = true;
          }
          if (isLeaf && leafSortOrder !== undefined && existing.sortOrder !== leafSortOrder) {
            if (!orgAdmin && !existing.isNew) {
              const matched = await matchDepartmentAdmin(store, context.workspace, context.actor.id, existing.id, "departments.manage");
              if (!matched) {
                errors.push({
                  row: rowNum,
                  column: "sort_order",
                  code: "forbidden",
                  message: `Row ${rowNum}: updating department "${existing.name}" is outside your delegated admin scope.`,
                });
                return undefined;
              }
            }
            existing.sortOrder = leafSortOrder;
            changed = true;
          }
          if (changed) {
            deptOps.push({
              action: "update", id: existing.id, parentId: existing.parentId, name: existing.name,
              code: existing.code, sortOrder: existing.sortOrder, path: existing.path,
            });
            plannedDeptById.set(existing.id, {
              row: rowNum, action: "update", displayPath: segmentPath, departmentId: existing.id,
              ...(existing.code ? { code: existing.code } : {}),
            });
          } else if (!plannedDeptById.has(existing.id)) {
            plannedDeptById.set(existing.id, {
              row: rowNum, action: "unchanged", displayPath: segmentPath, departmentId: existing.id,
              ...(existing.code ? { code: existing.code } : {}),
            });
          }
          parent = existing;
          continue;
        }

        // Creating a new department node!
        if (!orgAdmin) {
          // Delegated admin may create only under an existing department where they hold descending departments.manage,
          // or under a newly planned child of such a department (resolved from the deepest existing ancestor).
          const ancestorInDb = parent
            ? [...ancestorIdsOf(parent.path)].reverse().find((ancId) => !working.get(ancId)?.isNew)
            : undefined;
          const matched = ancestorInDb
            ? await matchDepartmentAdmin(store, context.workspace, context.actor.id, ancestorInDb, "departments.manage", { requireDescendants: true })
            : undefined;
          if (!matched) {
            errors.push({
              row: rowNum,
              column: "department_path",
              code: "forbidden",
              message: `Row ${rowNum}: creating department "${segmentPath}" is outside your delegated admin scope.`,
            });
            return undefined;
          }
        }

        const newId = randomUUID();
        const newPath = departmentIdPath(parent?.path, newId);
        const created: WorkingDept = {
          id: newId,
          parentId,
          name: segment,
          ...(isLeaf && leafCode ? { code: leafCode } : {}),
          sortOrder: isLeaf && leafSortOrder !== undefined ? leafSortOrder : 0,
          path: newPath,
          state: "active",
          version: 1,
          isNew: true,
        };
        working.set(newId, created);
        deptOps.push({
          action: "create", id: created.id, parentId: created.parentId, name: created.name,
          code: created.code, sortOrder: created.sortOrder, path: created.path,
        });
        plannedDeptById.set(created.id, {
          row: rowNum, action: "create", displayPath: segmentPath, departmentId: created.id,
          ...(created.code ? { code: created.code } : {}),
        });
        parent = created;
      }
      return parent;
    };

    interface PlannedMember {
      row: number;
      member: Member;
      primaryDepartmentId?: string | null;
      secondaryDepartmentIds?: string[];
      departmentsSpecified: boolean;
      profile: MemberProfileFields;
      managerRaw?: string;
    }
    const plannedMembers: PlannedMember[] = [];
    const seenMemberRows = new Map<string, number>();

    // Pass 1: validate rows, plan all department creates/updates/moves, collect member intents.
    for (let i = 0; i < dataRows.length; i++) {
      const rowNum = i + 2; // 1-based line number including header
      const row = dataRows[i];

      const rawDeptPath = cellAt(row, idxDeptPath);
      const rawCode = cellAt(row, idxDeptCode);
      const rawSortOrder = cellAt(row, idxSortOrder);
      const rawSecondary = cellAt(row, idxSecondary);
      const rawEmail = cellAt(row, idxEmail);
      const rawUserId = cellAt(row, idxUserId);
      const rawTitle = cellAt(row, idxTitle);
      const rawManager = cellAt(row, idxManager);
      const rawEmployeeId = cellAt(row, idxEmployeeId);
      const rawCostCenter = cellAt(row, idxCostCenter);

      let cleanCode: string | undefined;
      if (rawCode) {
        if (!checkFormula(rawCode, rowNum, "department_code", errors)) continue;
        cleanCode = normalizeDepartmentCode(rawCode);
        if (!cleanCode) {
          errors.push({
            row: rowNum, column: "department_code", code: "invalid_code",
            message: `Row ${rowNum}: invalid department code "${rawCode}".`,
          });
          continue;
        }
      }

      let parsedSortOrder: number | undefined;
      if (rawSortOrder) {
        if (!/^-?\d+$/.test(rawSortOrder)) {
          errors.push({
            row: rowNum, column: "sort_order", code: "invalid_sort_order",
            message: `Row ${rowNum}: sort_order "${rawSortOrder}" must be an integer.`,
          });
          continue;
        }
        parsedSortOrder = Number.parseInt(rawSortOrder, 10);
      }

      let primaryDept: WorkingDept | undefined;
      if (rawDeptPath && rawDeptPath !== "/") {
        primaryDept = await ensurePath(rowNum, rawDeptPath, cleanCode, parsedSortOrder);
        if (!primaryDept) continue;
      }

      const secondaryDepts: WorkingDept[] = [];
      if (rawSecondary) {
        if (!checkFormula(rawSecondary, rowNum, "secondary_departments", errors)) continue;
        const parts = rawSecondary.split(";").map((part) => part.trim()).filter(Boolean);
        let secondaryOk = true;
        for (const secPath of parts) {
          const ensured = await ensurePath(rowNum, secPath);
          if (!ensured) { secondaryOk = false; break; }
          if (primaryDept && ensured.id === primaryDept.id) {
            warnings.push({
              row: rowNum, column: "secondary_departments", code: "duplicate_primary_secondary",
              message: `Row ${rowNum}: secondary department "${secPath}" matches the primary department and was skipped.`,
            });
            continue;
          }
          if (!secondaryDepts.some((d) => d.id === ensured.id)) secondaryDepts.push(ensured);
        }
        if (!secondaryOk) continue;
      }

      // If no member identifier is supplied, this is a department-only row.
      if (!rawEmail && !rawUserId) {
        if (!rawDeptPath) {
          warnings.push({ row: rowNum, code: "empty_row", message: `Row ${rowNum} has neither a department path nor a member identifier and was skipped.` });
        }
        continue;
      }

      if (rawEmail && !checkFormula(rawEmail, rowNum, "email", errors)) continue;
      if (rawUserId && !checkFormula(rawUserId, rowNum, "user_id", errors)) continue;
      if (rawTitle && !checkFormula(rawTitle, rowNum, "title", errors)) continue;
      if (rawManager && !checkFormula(rawManager, rowNum, "manager", errors)) continue;
      if (rawEmployeeId && !checkFormula(rawEmployeeId, rowNum, "employee_id", errors)) continue;
      if (rawCostCenter && !checkFormula(rawCostCenter, rowNum, "cost_center", errors)) continue;

      const member = (rawUserId ? membersById.get(rawUserId) : undefined)
        ?? (rawEmail ? membersByEmail.get(rawEmail.toLowerCase()) : undefined);
      if (!member) {
        errors.push({
          row: rowNum, column: rawUserId ? "user_id" : "email", code: "member_not_found",
          message: `Row ${rowNum}: member "${rawUserId || rawEmail}" was not found in this organization.`,
        });
        continue;
      }
      if (member.state !== "active" || member.role === "guest") {
        errors.push({
          row: rowNum, column: rawUserId ? "user_id" : "email", code: "member_ineligible",
          message: `Row ${rowNum}: member "${member.email ?? member.userId}" must be an active non-guest member.`,
        });
        continue;
      }

      if (seenMemberRows.has(member.userId)) {
        warnings.push({
          row: rowNum, code: "duplicate_member_row",
          message: `Row ${rowNum}: duplicate entry for member "${member.email ?? member.userId}" (previous row ${seenMemberRows.get(member.userId)}); later row takes precedence.`,
        });
      }
      seenMemberRows.set(member.userId, rowNum);

      const profile: MemberProfileFields = {};
      if (idxTitle !== -1) {
        if (rawTitle.length > PROFILE_FIELD_MAX) {
          errors.push({ row: rowNum, column: "title", code: "too_long", message: `Row ${rowNum}: title exceeds ${PROFILE_FIELD_MAX} characters.` });
          continue;
        }
        if (rawTitle) profile.title = rawTitle;
      }
      if (idxEmployeeId !== -1) {
        if (rawEmployeeId.length > PROFILE_FIELD_MAX) {
          errors.push({ row: rowNum, column: "employee_id", code: "too_long", message: `Row ${rowNum}: employee_id exceeds ${PROFILE_FIELD_MAX} characters.` });
          continue;
        }
        if (rawEmployeeId) profile.employeeId = rawEmployeeId;
      }
      if (idxCostCenter !== -1) {
        if (rawCostCenter.length > PROFILE_FIELD_MAX) {
          errors.push({ row: rowNum, column: "cost_center", code: "too_long", message: `Row ${rowNum}: cost_center exceeds ${PROFILE_FIELD_MAX} characters.` });
          continue;
        }
        if (rawCostCenter) profile.costCenter = rawCostCenter;
      }

      const departmentsSpecified = Boolean(primaryDept) || rawDeptPath === "/" || secondaryDepts.length > 0;
      if (!primaryDept && secondaryDepts.length > 0) {
        const existingPrimary = memberDeptMap.get(member.userId)?.primaryDepartmentId;
        if (!existingPrimary) {
          errors.push({
            row: rowNum, column: "secondary_departments", code: "missing_primary",
            message: `Row ${rowNum}: member "${member.email ?? member.userId}" cannot be assigned secondary departments without a primary department.`,
          });
          continue;
        }
      }

      plannedMembers.push({
        row: rowNum,
        member,
        departmentsSpecified,
        primaryDepartmentId: primaryDept ? primaryDept.id : rawDeptPath === "/" ? null : undefined,
        secondaryDepartmentIds: idxSecondary !== -1 ? secondaryDepts.map((d) => d.id) : undefined,
        profile,
        ...(rawManager ? { managerRaw: rawManager } : {}),
      });
    }

    // Pass 2: resolve managers, check reporting cycles across combined post-import state, and verify delegated scopes.
    const plannedEmployeeIds = new Map(membersByEmployeeId);
    for (const pm of plannedMembers) {
      if (pm.profile.employeeId) plannedEmployeeIds.set(pm.profile.employeeId.toLowerCase(), pm.member);
    }
    const effectiveManagers = new Map<string, string | undefined>(
      allMembers.map((member) => [member.userId, member.managerId]),
    );

    const dedupedMembers = new Map<string, PlannedMember>();
    for (const pm of plannedMembers) dedupedMembers.set(pm.member.userId, pm);

    for (const pm of dedupedMembers.values()) {
      if (pm.managerRaw) {
        const mgr = membersById.get(pm.managerRaw)
          ?? membersByEmail.get(pm.managerRaw.toLowerCase())
          ?? plannedEmployeeIds.get(pm.managerRaw.toLowerCase());
        if (!mgr || mgr.state !== "active" || mgr.role === "guest") {
          errors.push({
            row: pm.row, column: "manager", code: "manager_not_found",
            message: `Row ${pm.row}: manager "${pm.managerRaw}" was not found as an active non-guest member.`,
          });
          continue;
        }
        if (mgr.userId === pm.member.userId) {
          errors.push({
            row: pm.row, column: "manager", code: "self_manager",
            message: `Row ${pm.row}: member "${pm.member.email ?? pm.member.userId}" cannot be their own manager.`,
          });
          continue;
        }
        pm.profile.managerId = mgr.userId;
        effectiveManagers.set(pm.member.userId, mgr.userId);
      }
    }

    // Check transitive reporting cycles across all planned manager links.
    for (const pm of dedupedMembers.values()) {
      if (!pm.profile.managerId) continue;
      const visited = new Set<string>([pm.member.userId]);
      let cursor: string | undefined = pm.profile.managerId;
      while (cursor) {
        if (visited.has(cursor)) {
          errors.push({
            row: pm.row, column: "manager", code: "reporting_cycle",
            message: `Row ${pm.row}: assigning manager creates a reporting cycle for "${pm.member.email ?? pm.member.userId}".`,
          });
          break;
        }
        visited.add(cursor);
        cursor = effectiveManagers.get(cursor);
      }
    }

    // Diff member assignments & profile fields, and verify delegated admin scope when caller is not org admin.
    interface MemberApply {
      row: number;
      userId: string;
      email?: string;
      setDepartments?: { primaryDepartmentId: string | null; secondaryDepartmentIds: string[]; previousPrimary: string | null; previousSecondary: string[] };
      profilePatch?: MemberProfileFields;
      fieldsChanged: string[];
    }
    const memberApplies: MemberApply[] = [];

    for (const pm of dedupedMembers.values()) {
      const currentDept = memberDeptMap.get(pm.member.userId) ?? { primaryDepartmentId: null, secondaryDepartmentIds: [] };
      const nextPrimary = pm.primaryDepartmentId !== undefined ? pm.primaryDepartmentId : currentDept.primaryDepartmentId;
      const nextSecondary = pm.secondaryDepartmentIds !== undefined
        ? pm.secondaryDepartmentIds.filter((id) => id !== nextPrimary)
        : currentDept.secondaryDepartmentIds.filter((id) => id !== nextPrimary);

      const deptChanged = pm.departmentsSpecified && (
        nextPrimary !== currentDept.primaryDepartmentId
        || nextSecondary.join("\u0000") !== currentDept.secondaryDepartmentIds.join("\u0000")
      );

      const profilePatch: MemberProfileFields = {};
      const fieldsChanged: string[] = [];
      if (deptChanged) {
        if (nextPrimary !== currentDept.primaryDepartmentId) fieldsChanged.push("primaryDepartment");
        if (nextSecondary.join("\u0000") !== currentDept.secondaryDepartmentIds.join("\u0000")) fieldsChanged.push("secondaryDepartments");
      }
      if ("title" in pm.profile && pm.profile.title !== (pm.member.title ?? null)) {
        profilePatch.title = pm.profile.title;
        fieldsChanged.push("title");
      }
      if ("managerId" in pm.profile && pm.profile.managerId !== (pm.member.managerId ?? null)) {
        profilePatch.managerId = pm.profile.managerId;
        fieldsChanged.push("managerId");
      }
      if ("employeeId" in pm.profile && pm.profile.employeeId !== (pm.member.employeeId ?? null)) {
        profilePatch.employeeId = pm.profile.employeeId;
        fieldsChanged.push("employeeId");
      }
      if ("costCenter" in pm.profile && pm.profile.costCenter !== (pm.member.costCenter ?? null)) {
        profilePatch.costCenter = pm.profile.costCenter;
        fieldsChanged.push("costCenter");
      }

      if (!orgAdmin && fieldsChanged.length > 0) {
        if (administers(pm.member.role)) {
          errors.push({
            row: pm.row, code: "forbidden",
            message: `Row ${pm.row}: department administrators cannot modify organization administrators.`,
          });
          continue;
        }
        if (deptChanged) {
          const curMatch = currentDept.primaryDepartmentId
            ? await matchDepartmentAdmin(store, context.workspace, context.actor.id, currentDept.primaryDepartmentId, "departments.membership")
            : undefined;
          if (!curMatch) {
            errors.push({
              row: pm.row, code: "forbidden",
              message: `Row ${pm.row}: moving member "${pm.member.email ?? pm.member.userId}" is outside your delegated department scope.`,
            });
            continue;
          }
          if (!nextPrimary) {
            errors.push({
              row: pm.row, code: "forbidden",
              message: `Row ${pm.row}: department administrators cannot remove a member from all departments.`,
            });
            continue;
          }
          const nextPrimaryWorking = working.get(nextPrimary);
          const nextPrimaryIsNew = nextPrimaryWorking?.isNew === true;
          const targetAncestor = [...ancestorIdsOf(nextPrimaryWorking?.path ?? "")].reverse().find((id) => !working.get(id)?.isNew);
          const nextMatch = targetAncestor
            ? await matchDepartmentAdmin(
                store, context.workspace, context.actor.id, targetAncestor, "departments.membership",
                nextPrimaryIsNew ? { requireDescendants: true } : undefined,
              )
            : undefined;
          if (!nextMatch) {
            errors.push({
              row: pm.row, code: "forbidden",
              message: `Row ${pm.row}: moving member "${pm.member.email ?? pm.member.userId}" is outside your delegated department scope.`,
            });
            continue;
          }
          // Prevent cross-scope privilege escalation when moving a member to a different primary department (matches departments.ts).
          if (currentDept.primaryDepartmentId && currentDept.primaryDepartmentId !== nextPrimary) {
            const [callerScopes, dbDepts] = await Promise.all([
              activeAdminScopesFor(store, context.workspace, context.actor.id),
              store.departments(context.workspace, { includeArchived: true }),
            ]);
            const dbById = new Map(dbDepts.map((dept) => [dept.id, dept]));
            const oldDept = dbById.get(currentDept.primaryDepartmentId);
            const targetAnchorDept = targetAncestor ? dbById.get(targetAncestor) : undefined;
            if (!oldDept || !targetAnchorDept) {
              errors.push({
                row: pm.row, code: "forbidden",
                message: `Row ${pm.row}: moving member "${pm.member.email ?? pm.member.userId}" is outside your delegated department scope.`,
              });
              continue;
            }
            const oldPrivs = privilegesOnDepartment(callerScopes, oldDept, dbById);
            const newPrivs = nextPrimaryIsNew
              ? new Set(
                  callerScopes.flatMap((scope) =>
                    scope.scopes.some((target) => {
                      if (!target.includeDescendants) return false;
                      const root = dbById.get(target.departmentId);
                      return Boolean(root && root.state === "active" && isDescendantPath(targetAnchorDept.path, root.path));
                    })
                      ? scope.privileges
                      : [],
                  ),
                )
              : privilegesOnDepartment(callerScopes, targetAnchorDept, dbById);
            let escalates = false;
            for (const priv of newPrivs) {
              if (!oldPrivs.has(priv)) { escalates = true; break; }
            }
            if (escalates) {
              errors.push({
                row: pm.row, code: "forbidden",
                message: `Row ${pm.row}: you cannot move "${pm.member.email ?? pm.member.userId}" to a department where you hold broader administrative privileges than their current department.`,
              });
              continue;
            }
          }
          // Check delegated departments.membership scope on every added or removed secondary department.
          let secondaryForbidden = false;
          for (const secId of nextSecondary) {
            if (!currentDept.secondaryDepartmentIds.includes(secId)) {
              const secWorking = working.get(secId);
              const secIsNew = secWorking?.isNew === true;
              const secAnchor = [...ancestorIdsOf(secWorking?.path ?? "")].reverse().find((id) => !working.get(id)?.isNew);
              const secMatch = secAnchor
                ? await matchDepartmentAdmin(
                    store, context.workspace, context.actor.id, secAnchor, "departments.membership",
                    secIsNew ? { requireDescendants: true } : undefined,
                  )
                : undefined;
              if (!secMatch) {
                errors.push({
                  row: pm.row, code: "forbidden",
                  message: `Row ${pm.row}: adding a secondary department outside your delegated scope is forbidden.`,
                });
                secondaryForbidden = true;
                break;
              }
            }
          }
          if (secondaryForbidden) continue;
          for (const oldSecId of currentDept.secondaryDepartmentIds) {
            if (!nextSecondary.includes(oldSecId)) {
              const secMatch = await matchDepartmentAdmin(store, context.workspace, context.actor.id, oldSecId, "departments.membership");
              if (!secMatch) {
                errors.push({
                  row: pm.row, code: "forbidden",
                  message: `Row ${pm.row}: removing a secondary department outside your delegated scope is forbidden.`,
                });
                secondaryForbidden = true;
                break;
              }
            }
          }
          if (secondaryForbidden) continue;
        }
        if (Object.keys(profilePatch).length > 0) {
          const profMatch = await matchMemberAdmin(store, context.workspace, context.actor.id, pm.member.userId, "people.manage");
          if (!profMatch) {
            errors.push({
              row: pm.row, code: "forbidden",
              message: `Row ${pm.row}: updating profile of "${pm.member.email ?? pm.member.userId}" is outside your delegated department scope.`,
            });
            continue;
          }
        }
      }

      memberChanges.push({
        row: pm.row,
        action: fieldsChanged.length > 0 ? "update" : "unchanged",
        userId: pm.member.userId,
        ...(pm.member.email ? { email: pm.member.email } : {}),
        ...(pm.departmentsSpecified ? { primaryDepartmentPath: nextPrimary ? displayPathOf(nextPrimary) : null } : {}),
        ...(pm.secondaryDepartmentIds !== undefined ? { secondaryDepartmentPaths: nextSecondary.map((id) => displayPathOf(id)) } : {}),
        fieldsChanged,
      });

      if (fieldsChanged.length > 0) {
        memberApplies.push({
          row: pm.row,
          userId: pm.member.userId,
          email: pm.member.email,
          ...(deptChanged ? {
            setDepartments: {
              primaryDepartmentId: nextPrimary,
              secondaryDepartmentIds: nextSecondary,
              previousPrimary: currentDept.primaryDepartmentId,
              previousSecondary: currentDept.secondaryDepartmentIds,
            },
          } : {}),
          ...(Object.keys(profilePatch).length > 0 ? { profilePatch } : {}),
          fieldsChanged,
        });
      }
    }

    deptChanges.push(...plannedDeptById.values());

    if (scimOwned && deptOps.length > 0) {
      if (apply) {
        throw new WorkspaceError("conflict", "Department tree is managed by SCIM provisioning.");
      }
      for (const change of deptChanges) {
        if (change.action !== "unchanged") {
          errors.push({
            row: change.row,
            column: "department_path",
            code: "scim_managed",
            message: "Department tree is managed by SCIM provisioning.",
          });
        }
      }
    }

    const summary = {
      rows: dataRows.length,
      departmentsCreated: deptChanges.filter((d) => d.action === "create").length,
      departmentsUpdated: deptChanges.filter((d) => d.action === "update").length,
      departmentsMoved: deptChanges.filter((d) => d.action === "move").length,
      departmentsUnchanged: deptChanges.filter((d) => d.action === "unchanged").length,
      membersUpdated: memberChanges.filter((m) => m.action === "update").length,
      membersUnchanged: memberChanges.filter((m) => m.action === "unchanged").length,
      warningCount: warnings.length,
      errorCount: errors.length,
    };

    const touchedDeptIds = new Set<string>();
    const notifyKeys = new Set<string>();

    if (apply) {
      if (errors.length > 0) {
        throw new WorkspaceError("invalid_input", `CSV import refused with ${errors.length} validation error(s): ${errors[0].message}`, {
          detail: { errors: errors.map((issue) => ({ row: issue.row, code: issue.code, message: issue.message, ...(issue.column ? { column: issue.column } : {}) })) },
        });
      }
      const at = now();
      for (const op of deptOps) {
        touchedDeptIds.add(op.id);
        if (op.action === "create") {
          await store.createDepartment({
            id: op.id, workspaceId: context.workspace, parentId: op.parentId, name: op.name,
            ...(op.code ? { code: op.code } : {}), sortOrder: op.sortOrder, path: op.path,
            state: "active", createdAt: at, updatedAt: at, version: 1,
          });
          await events?.publish(context, departmentEvents.created.type, {
            departmentId: op.id, parentId: op.parentId, name: op.name,
            ...(op.code ? { code: op.code } : {}), path: op.path, sortOrder: op.sortOrder, version: 1,
          }, { subject: op.id });
        } else if (op.action === "move") {
          const current = await store.department(context.workspace, op.id);
          if (!current) continue;
          const affectedIds = await store.moveDepartmentSubtree(
            context.workspace, op.id, op.parentId, op.sortOrder, current.path, op.path, at,
          );
          for (const id of affectedIds) touchedDeptIds.add(id);
          if (current.parentId) touchedDeptIds.add(current.parentId);
          if (op.parentId) touchedDeptIds.add(op.parentId);
          await events?.publish(context, departmentEvents.moved.type, {
            departmentId: op.id, previousParentId: current.parentId, parentId: op.parentId,
            previousPath: current.path, path: op.path, affectedDepartmentIds: affectedIds, version: current.version + 1,
          }, { subject: op.id });
        } else if (op.action === "update") {
          const current = await store.department(context.workspace, op.id);
          if (!current) continue;
          const fields: ("name" | "code" | "sortOrder")[] = [];
          if (current.name !== op.name) fields.push("name");
          if (current.code !== op.code) fields.push("code");
          if (current.sortOrder !== op.sortOrder) fields.push("sortOrder");
          if (fields.length) {
            const nextVersion = current.version + 1;
            await store.updateDepartment(context.workspace, op.id, {
              name: op.name, code: op.code, sortOrder: op.sortOrder, state: current.state, updatedAt: at, version: nextVersion,
            });
            if (fields.includes("name")) {
              const subtree = await store.departmentSubtree(context.workspace, current.path);
              for (const entry of subtree) touchedDeptIds.add(entry.id);
            }
            await events?.publish(context, departmentEvents.changed.type, {
              departmentId: op.id, fields,
              ...(fields.includes("name") ? { name: op.name } : {}),
              ...(fields.includes("code") ? { code: op.code ?? null } : {}),
              ...(fields.includes("sortOrder") ? { sortOrder: op.sortOrder } : {}),
              version: nextVersion,
            }, { subject: op.id });
          }
        }
      }

      for (const ma of memberApplies) {
        if (ma.setDepartments) {
          const { primaryDepartmentId, secondaryDepartmentIds, previousPrimary, previousSecondary } = ma.setDepartments;
          await store.setMemberDepartments(context.workspace, ma.userId, primaryDepartmentId, secondaryDepartmentIds, at);
          for (const id of [primaryDepartmentId, previousPrimary, ...secondaryDepartmentIds, ...previousSecondary]) {
            if (id) touchedDeptIds.add(id);
          }
          await memberNews?.(context, "organization.member.changed", {
            userId: ma.userId,
            primaryDepartmentId,
            previousPrimaryDepartmentId: previousPrimary,
            secondaryDepartmentIds,
            previousSecondaryDepartmentIds: previousSecondary,
          });
          if (previousPrimary !== primaryDepartmentId && configuration) {
            const deptIds = new Set<string>();
            if (previousPrimary) {
              const oldDept = await store.department(context.workspace, previousPrimary);
              if (oldDept) for (const id of ancestorIdsOf(oldDept.path)) deptIds.add(id);
            }
            if (primaryDepartmentId) {
              const newDept = await store.department(context.workspace, primaryDepartmentId);
              if (newDept) for (const id of ancestorIdsOf(newDept.path)) deptIds.add(id);
            }
            const affectedSettings = await configuration.departmentSettingKeys(context.workspace, [...deptIds]);
            for (const key of affectedSettings) notifyKeys.add(key);
          }
        }
        if (ma.profilePatch) {
          await store.updateMemberProfile(context.workspace, ma.userId, ma.profilePatch);
          await memberNews?.(context, "organization.member.changed", {
            userId: ma.userId,
            ...("title" in ma.profilePatch ? { title: ma.profilePatch.title } : {}),
            ...("managerId" in ma.profilePatch ? { managerId: ma.profilePatch.managerId } : {}),
            ...("employeeId" in ma.profilePatch ? { employeeId: ma.profilePatch.employeeId } : {}),
            ...("costCenter" in ma.profilePatch ? { costCenter: ma.profilePatch.costCenter } : {}),
          });
        }
      }

      if (touchedDeptIds.size > 0) {
        await syncDepartmentGroups(store, context.workspace, touchedDeptIds, at);
      }
      await syncDynamicGroups(store, context.workspace, at);
      if (!orgAdmin) {
        const scopes = await activeAdminScopesFor(store, context.workspace, context.actor.id);
        const first = scopes[0];
        if (first && first.scopes[0]) {
          noteAudit(context, { adminScope: { scopeId: first.id, role: first.role, departmentId: first.scopes[0].departmentId, includeDescendants: first.scopes[0].includeDescendants } });
        }
      }
    }

    return {
      result: {
        dryRun,
        applied: apply,
        summary,
        departments: deptChanges,
        members: memberChanges,
        warnings,
        errors,
      },
      touchedDeptIds: [...touchedDeptIds],
      notifyKeys: [...notifyKeys],
    };
  };

  if (dryRun) {
    // Dry run performs ZERO writes and runs completely read-only outside any write transaction.
    const { result } = await planAndOptionallyApply(repository, false);
    return result;
  }

  const { result, touchedDeptIds, notifyKeys } = await repository.atomically((store) => planAndOptionallyApply(store, true));
  if (notifyKeys.length) configuration?.notifyChanged(context.workspace, notifyKeys);
  if (touchedDeptIds.length) {
    await syncLinkedChatSpaces({ repository, chatSpaces, context, touchedDepartmentIds: touchedDeptIds, log });
  }
  return result;
}

/**
 * Applies inbound SCIM 2.0 enterprise user attributes (`department`, `manager`, `employeeNumber`, `costCenter`, `title`)
 * to an organization member, creating missing department tree nodes along the mapped path and updating automatic
 * department groups & linked Chat spaces (BP51 Step C; DEP-027, DAT-12). Exported for direct use by BP31 SCIM 2.0.
 */
export async function applyScimEnterpriseUser(options: {
  repository: OrganizationRepository;
  configuration?: ConfigurationService;
  events?: Events;
  memberNews?: MemberNews;
  chatSpaces?: () => DepartmentChatSpaces | undefined;
  depthLimit: (workspace: string) => Promise<number>;
  now: () => number;
  log?: (error: unknown) => void;
  context: ExecutionContext;
  userId: string;
  input: ScimEnterpriseUserInput | Record<string, unknown>;
}): Promise<{ primaryDepartmentId: string | null; managerId: string | null; title?: string; employeeId?: string; costCenter?: string }> {
  const { repository, configuration, events, memberNews, chatSpaces, depthLimit, now, log, context, userId, input } = options;
  const mapped = mapScimEnterpriseUser(input);
  const limit = await depthLimit(context.workspace);
  const at = now();

  const outcome = await repository.atomically(async (store) => {
    const member = await store.member(context.workspace, userId);
    if (!member) throw new WorkspaceError("not_found", "That person is not a member of this organization.");
    if (member.state !== "active" || member.role === "guest") {
      throw new WorkspaceError("invalid_input", "SCIM enterprise attributes can only be applied to active non-guest members.");
    }

    const touchedDeptIds = new Set<string>();
    const currentDepts = await store.memberDepartments(context.workspace, userId);
    let nextPrimary = currentDepts.primaryDepartmentId;
    let nextSecondary = [...currentDepts.secondaryDepartmentIds];

    if (mapped.departmentSegments.length > 0) {
      if (mapped.departmentSegments.length > limit) {
        throw new WorkspaceError("conflict", `SCIM department path "${mapped.departmentPath}" exceeds depth limit ${limit}.`);
      }
      const allDepts = await store.departments(context.workspace, { includeArchived: true });
      const activeByParentAndName = (parentId: string | null, name: string): Department | undefined =>
        allDepts.find((d) => d.state === "active" && d.parentId === parentId && d.name.toLowerCase() === name.toLowerCase());

      let parent: Department | undefined;
      for (let i = 0; i < mapped.departmentSegments.length; i++) {
        const segment = normalizeDepartmentName(mapped.departmentSegments[i]);
        if (!segment) throw new WorkspaceError("invalid_input", `Invalid SCIM department segment "${mapped.departmentSegments[i]}".`);
        const isLeaf = i === mapped.departmentSegments.length - 1;
        const parentId = parent?.id ?? null;

        let node: Department | undefined;
        if (isLeaf && mapped.departmentCode) {
          const byCode = allDepts.find((d) => d.code === mapped.departmentCode);
          if (byCode && byCode.state !== "active") {
            throw new WorkspaceError("conflict", `SCIM department code "${mapped.departmentCode}" belongs to an archived department.`);
          }
          node = byCode;
        }
        node ??= activeByParentAndName(parentId, segment);
        if (!node) {
          const id = randomUUID();
          const path = departmentIdPath(parent?.path, id);
          const created: Department = {
            id, workspaceId: context.workspace, parentId, name: segment,
            ...(isLeaf && mapped.departmentCode ? { code: mapped.departmentCode } : {}),
            sortOrder: 0, path, state: "active", createdAt: at, updatedAt: at, version: 1,
          };
          await store.createDepartment(created);
          allDepts.push(created);
          touchedDeptIds.add(id);
          await events?.publish(context, departmentEvents.created.type, {
            departmentId: id, parentId, name: segment,
            ...(created.code ? { code: created.code } : {}), path, sortOrder: 0, version: 1,
          }, { subject: id });
          node = created;
        }
        parent = node;
      }

      if (parent && parent.id !== nextPrimary) {
        if (nextPrimary) touchedDeptIds.add(nextPrimary);
        touchedDeptIds.add(parent.id);
        nextPrimary = parent.id;
        nextSecondary = nextSecondary.filter((id) => id !== nextPrimary);
        await store.setMemberDepartments(context.workspace, userId, nextPrimary, nextSecondary, at);
        await memberNews?.(context, "organization.member.changed", {
          userId,
          primaryDepartmentId: nextPrimary,
          previousPrimaryDepartmentId: currentDepts.primaryDepartmentId,
          secondaryDepartmentIds: nextSecondary,
          previousSecondaryDepartmentIds: currentDepts.secondaryDepartmentIds,
        });
      }
    }

    const patch: MemberProfileFields = {};
    if (mapped.title !== undefined) patch.title = mapped.title;
    if (mapped.employeeId !== undefined) patch.employeeId = mapped.employeeId;
    if (mapped.costCenter !== undefined) patch.costCenter = mapped.costCenter;

    if (mapped.managerRef !== undefined) {
      if (mapped.managerRef === null) {
        patch.managerId = null;
      } else {
        const allMembers = await store.members(context.workspace);
        const byId = new Map(allMembers.map((m) => [m.userId, m]));
        const refLower = mapped.managerRef.toLowerCase();
        const mgr = byId.get(mapped.managerRef)
          ?? allMembers.find((m) => m.email?.toLowerCase() === refLower)
          ?? allMembers.find((m) => m.employeeId?.toLowerCase() === refLower);
        if (!mgr || mgr.state !== "active" || mgr.role === "guest") {
          throw new WorkspaceError("not_found", `SCIM manager "${mapped.managerRef}" was not found as an active non-guest member.`);
        }
        if (mgr.userId === userId) {
          throw new WorkspaceError("conflict", "A member cannot be assigned as their own manager.");
        }
        const visited = new Set<string>([userId]);
        let cursor: string | undefined = mgr.userId;
        while (cursor) {
          if (visited.has(cursor)) throw new WorkspaceError("conflict", "Assigning this manager would create a reporting cycle.");
          visited.add(cursor);
          cursor = byId.get(cursor)?.managerId;
        }
        patch.managerId = mgr.userId;
      }
    }

    if (Object.keys(patch).length > 0) {
      await store.updateMemberProfile(context.workspace, userId, patch);
      await memberNews?.(context, "organization.member.changed", {
        userId,
        ...("title" in patch ? { title: patch.title } : {}),
        ...("managerId" in patch ? { managerId: patch.managerId } : {}),
        ...("employeeId" in patch ? { employeeId: patch.employeeId } : {}),
        ...("costCenter" in patch ? { costCenter: patch.costCenter } : {}),
      });
    }

    if (touchedDeptIds.size > 0) {
      await syncDepartmentGroups(store, context.workspace, touchedDeptIds, at);
    }
    await syncDynamicGroups(store, context.workspace, at);

    const updated = (await store.member(context.workspace, userId))!;
    let notifyKeys: string[] = [];
    if (currentDepts.primaryDepartmentId !== nextPrimary && configuration) {
      const policyDeptIds = new Set<string>();
      if (currentDepts.primaryDepartmentId) {
        const oldDept = await store.department(context.workspace, currentDepts.primaryDepartmentId);
        if (oldDept) for (const id of ancestorIdsOf(oldDept.path)) policyDeptIds.add(id);
      }
      if (nextPrimary) {
        const newDept = await store.department(context.workspace, nextPrimary);
        if (newDept) for (const id of ancestorIdsOf(newDept.path)) policyDeptIds.add(id);
      }
      notifyKeys = await configuration.departmentSettingKeys(context.workspace, [...policyDeptIds]);
    }

    return {
      result: {
        primaryDepartmentId: nextPrimary,
        managerId: updated.managerId ?? null,
        ...(updated.title ? { title: updated.title } : {}),
        ...(updated.employeeId ? { employeeId: updated.employeeId } : {}),
        ...(updated.costCenter ? { costCenter: updated.costCenter } : {}),
      },
      touchedDeptIds: [...touchedDeptIds],
      notifyKeys,
    };
  });

  if (outcome.notifyKeys.length) configuration?.notifyChanged(context.workspace, outcome.notifyKeys);
  if (outcome.touchedDeptIds.length) {
    await syncLinkedChatSpaces({ repository, chatSpaces, context, touchedDepartmentIds: outcome.touchedDeptIds, log });
  }
  return outcome.result;
}

export { displayPathsMap };
