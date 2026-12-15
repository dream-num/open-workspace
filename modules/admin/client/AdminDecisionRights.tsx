import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { adminPrivilegeIds } from "@open-workspace/core/admin-roles";
import {
  DECISION_GOAL_CAPABILITIES,
  type GoalInitiationMode,
  type GoalInitiationPolicy,
} from "@open-workspace/core/decision-goals";
import {
  AGENT_DECISION_MODES,
  AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES,
  DECISION_CAPABILITIES,
  DECISION_REVERSIBILITIES,
  DECISION_RIGHTS_SUBJECT_KINDS,
  type AgentDecisionMode,
  type DecisionReversibility,
  type DecisionRightsFieldMatcher,
  type DecisionRightsRule,
  type DecisionRightsSubject,
} from "@open-workspace/core/decisions";
import { departmentCapabilities, type Department } from "@open-workspace/core/departments";
import type { Group } from "@open-workspace/core/organization";
import type { OrganizationRole } from "@open-workspace/core/org-roles";
import "./decision-rights.css";

/*
 * Admin › Directory › Decision rights (BP74; Z.3, Z.3a, ADR 0086; DEC-BP-020 to DEC-BP-023).
 *
 * Unified authorization decision-rights matrix (`types × scopes`), rule create/edit dialog with
 * `without_review` privileged-admin safety guardrail, CSV export/import with dry-run validation,
 * and interactive "Who decides this?" live tester — working 100% without any AI model configured.
 */

interface ResolvedPerson {
  userId: string;
  name?: string;
  sourceRuleId: string;
  viaSubject?: DecisionRightsSubject;
  delegatedFromUserId?: string;
}

interface ResolvedRightsResult {
  decisionTypeId: string;
  matchedRuleIds: string[];
  deciders: ResolvedPerson[];
  consulted: ResolvedPerson[];
  informed: ResolvedPerson[];
  drivers: ResolvedPerson[];
  agentDecision: AgentDecisionMode;
  agentWithoutReviewLimits?: {
    maxAmount?: number;
    currency?: string;
    dailyCap: number;
    reopenWindowDays?: number;
  };
  callerMayDecide: boolean;
  explanation: string;
}

interface CsvImportResponse {
  dryRun: boolean;
  created: number;
  updated: number;
  validCount: number;
  errors: { row: number; message: string; code: "forbidden" | "invalid_input" }[];
  rules: DecisionRightsRule[];
}

const MANAGER_VISIBILITY_SETTING = ["decisions", "managerVisibility"].join(".");

interface MemberSummary {
  id: string;
  name: string;
  email?: string;
}

const MATCHER_OPERATORS: readonly DecisionRightsFieldMatcher["operator"][] = [
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "contains",
];

function formatSubjectChip(
  subject: DecisionRightsSubject,
  maps: {
    members: ReadonlyMap<string, string>;
    roles: ReadonlyMap<string, string>;
    groups: ReadonlyMap<string, string>;
    departments: ReadonlyMap<string, string>;
  },
  t: (id: string, params?: Record<string, string | number>) => string,
): string {
  const kindLabel = t(`admin.decisionRights.subjectKind.${subject.kind}`);
  if (subject.kind === "manager_of_requester") return kindLabel;
  if (subject.kind === "department_head") {
    const deptName = subject.id ? maps.departments.get(subject.id) ?? subject.id : t("admin.decisionRights.currentDept");
    return `${kindLabel}: ${deptName}`;
  }
  const resolvedName =
    subject.kind === "user"
      ? maps.members.get(subject.id)
      : subject.kind === "organization_role"
        ? maps.roles.get(subject.id)
        : subject.kind === "group"
          ? maps.groups.get(subject.id)
          : undefined;
  return `${kindLabel}: ${subject.label || resolvedName || subject.id}`;
}

export default function AdminDecisionRights({ delegatedScopes, roleAssignments }: AdminPageProps) {
  const t = useT();
  const [rules, setRules] = useState<DecisionRightsRule[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [orgRoles, setOrgRoles] = useState<OrganizationRole[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [members, setMembers] = useState<MemberSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // Filters
  const [typeFilter, setTypeFilter] = useState("");
  const [deptFilter, setDeptFilter] = useState("");

  // Rule dialog
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<DecisionRightsRule | undefined>();

  // CSV Export / Import panels
  const [exportedCsv, setExportedCsv] = useState<string | undefined>();
  const [importOpen, setImportOpen] = useState(false);
  const [importCsvText, setImportCsvText] = useState("");
  const [importPreview, setImportPreview] = useState<CsvImportResponse | undefined>();
  const [importing, setImporting] = useState(false);

  // "Who decides this?" tester
  const [testType, setTestType] = useState("");
  const [testDept, setTestDept] = useState("");
  const [testAmount, setTestAmount] = useState("");
  const [testCurrency, setTestCurrency] = useState("USD");
  const [testSensitivity, setTestSensitivity] = useState("");
  const [testReversibility, setTestReversibility] = useState<"" | DecisionReversibility>("");
  const [testFieldName, setTestFieldName] = useState("");
  const [testFieldValue, setTestFieldValue] = useState("");
  const [testLoading, setTestLoading] = useState(false);
  const [testError, setTestError] = useState("");
  const [testResult, setTestResult] = useState<ResolvedRightsResult | undefined>();

  // Decision Goal Initiation Policy + Manager Team Visibility (ADR 0117)
  const [goalPolicy, setGoalPolicy] = useState<GoalInitiationPolicy | undefined>();
  const [goalMode, setGoalMode] = useState<GoalInitiationMode>("everyone");
  const [goalGroupIds, setGoalGroupIds] = useState<string[]>([]);
  const [goalDepartmentIds, setGoalDepartmentIds] = useState<string[]>([]);
  const [goalUserIds, setGoalUserIds] = useState<string[]>([]);
  const [managerVisibility, setManagerVisibility] = useState(true);
  const [managerVisibilityVersion, setManagerVisibilityVersion] = useState<number>(0);
  const [goalSaving, setGoalSaving] = useState(false);

  // Determine if caller is a department-only admin (cannot edit org-wide rules or enable without_review).
  const isDepartmentOnlyAdmin = useMemo(() => {
    const hasDelegated = Boolean((delegatedScopes && delegatedScopes.length > 0) || (roleAssignments && roleAssignments.length > 0));
    if (!hasDelegated) return false;
    const hasOrgWide = (roleAssignments ?? []).some(
      (a) =>
        a.scopeKind === "organization" &&
        (a.effectivePrivileges ?? []).includes(adminPrivilegeIds.authorizationDecisionRightsManage),
    );
    return !hasOrgWide;
  }, [delegatedScopes, roleAssignments]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [rulesRes, deptsRes, rolesRes, groupsRes, membersRes, goalPolicyRes, settingsRes] = await Promise.all([
        callCapability<{ rules: DecisionRightsRule[] }>(AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.list, {}),
        callCapability<{ departments: Department[] }>(departmentCapabilities.list.id, { includeArchived: false }).catch(() => ({
          departments: [] as Department[],
        })),
        callCapability<{ roles: OrganizationRole[] }>("organization.role.list", {}).catch(() => ({
          roles: [] as OrganizationRole[],
        })),
        callCapability<Group[]>("organization.group.list", {}).catch(() => [] as Group[]),
        callCapability<
          | { user?: { id: string; name: string; email?: string }; id?: string; userId?: string; name?: string; email?: string }[]
          | { members?: { user?: { id: string; name: string; email?: string }; id?: string; userId?: string; name?: string; email?: string }[] }
        >(
          "organization.member.list",
          {},
        ).catch(() => []),
        callCapability<{ policy: GoalInitiationPolicy }>(DECISION_GOAL_CAPABILITIES.policyGet, {}).catch(() => undefined),
        callCapability<Array<{ key: string; value?: unknown; own?: { version: number; value?: unknown } }>>(
          "admin.setting.list",
          { scope: "organization" },
        ).catch(() => []),
      ]);
      const mgrSetting = Array.isArray(settingsRes)
        ? settingsRes.find((s) => s.key === MANAGER_VISIBILITY_SETTING)
        : undefined;
      if (mgrSetting) {
        const effVal = mgrSetting.own?.value ?? mgrSetting.value;
        setManagerVisibility(typeof effVal === "boolean" ? effVal : true);
        setManagerVisibilityVersion(mgrSetting.own?.version ?? 0);
      }
      if (goalPolicyRes?.policy) {
        const policy = goalPolicyRes.policy;
        setGoalPolicy(policy);
        setGoalMode(policy.mode);
        setGoalGroupIds(policy.groupIds ?? []);
        setGoalDepartmentIds(policy.departmentIds ?? []);
        setGoalUserIds(policy.userIds ?? []);
      }
      setRules(rulesRes.rules);
      setDepartments(deptsRes.departments ?? []);
      setOrgRoles(rolesRes.roles ?? []);
      setGroups(Array.isArray(groupsRes) ? groupsRes : []);
      const rawMembers = Array.isArray(membersRes) ? membersRes : (membersRes.members ?? []);
      const normalizedMembers: MemberSummary[] = rawMembers
        .map((m) => ({
          id: m.user?.id ?? m.id ?? m.userId ?? "",
          name: m.user?.name ?? m.name ?? m.id ?? m.userId ?? "",
          email: m.user?.email ?? m.email,
        }))
        .filter((m) => Boolean(m.id));
      setMembers(normalizedMembers);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const lookupMaps = useMemo(
    () => ({
      members: new Map(members.map((m) => [m.id, m.name])),
      roles: new Map(orgRoles.map((r) => [r.id, r.name])),
      groups: new Map(groups.map((g) => [g.id, g.name])),
      departments: new Map(departments.map((d) => [d.id, d.displayPath || d.name])),
    }),
    [members, orgRoles, groups, departments],
  );

  const filteredRules = useMemo(() => {
    const typeNeedle = typeFilter.trim().toLowerCase();
    return rules.filter((r) => {
      if (typeNeedle && !r.decisionTypeId.toLowerCase().includes(typeNeedle) && !(r.name ?? "").toLowerCase().includes(typeNeedle)) {
        return false;
      }
      if (deptFilter === "__org__") return !r.condition.departmentId;
      if (deptFilter && r.condition.departmentId !== deptFilter) return false;
      return true;
    });
  }, [rules, typeFilter, deptFilter]);

  function toggleSelection(list: string[], id: string, setter: (next: string[]) => void) {
    setter(list.includes(id) ? list.filter((entry) => entry !== id) : [...list, id]);
  }

  async function handleSaveGoalPolicy() {
    setError("");
    setNotice("");
    setGoalSaving(true);
    try {
      const savedRes = await callCapability<{ policy: GoalInitiationPolicy }>(DECISION_GOAL_CAPABILITIES.policySet, {
        mode: goalMode,
        groupIds: goalGroupIds,
        departmentIds: goalDepartmentIds,
        userIds: goalUserIds,
        ...(goalPolicy ? { expectedVersion: goalPolicy.version } : {}),
      });
      const saved = savedRes.policy;
      setGoalPolicy(saved);
      setGoalMode(saved.mode);
      setGoalGroupIds(saved.groupIds ?? []);
      setGoalDepartmentIds(saved.departmentIds ?? []);
      setGoalUserIds(saved.userIds ?? []);
      await callCapability("admin.setting.change", {
        key: MANAGER_VISIBILITY_SETTING,
        value: managerVisibility,
        expectedVersion: managerVisibilityVersion,
      })
        .then(() => { setManagerVisibilityVersion((v) => v + 1); })
        .catch(() => undefined);
      setNotice(t("admin.goalPolicy.saved"));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setGoalSaving(false);
    }
  }

  async function handleDelete(rule: DecisionRightsRule) {
    setError("");
    setNotice("");
    try {
      await callCapability(AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.delete, { id: rule.id });
      setNotice(t("admin.decisionRights.deletedNotice", { type: rule.decisionTypeId }));
      await loadAll();
    } catch (failure) {
      setError(errorText(failure));
    }
  }

  async function handleExportCsv() {
    setError("");
    setNotice("");
    try {
      const result = await callCapability<{ csv: string; rowCount: number; filename: string }>(
        AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.exportCsv,
        {},
      );
      setExportedCsv(result.csv);
      setNotice(t("admin.decisionRights.exportedNotice", { count: result.rowCount, filename: result.filename }));
      const blob = new Blob([result.csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = result.filename;
      link.click();
      URL.revokeObjectURL(url);
    } catch (failure) {
      setError(errorText(failure));
    }
  }

  async function handleImportCsv(dryRun: boolean) {
    setError("");
    setNotice("");
    setImporting(true);
    try {
      const result = await callCapability<CsvImportResponse>(AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.importCsv, {
        csv: importCsvText,
        dryRun,
      });
      setImportPreview(result);
      if (!dryRun) {
        setNotice(
          t("admin.decisionRights.importedNotice", {
            created: result.created,
            updated: result.updated,
          }),
        );
        setImportOpen(false);
        await loadAll();
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setImporting(false);
    }
  }

  async function handleRunTester(event: FormEvent) {
    event.preventDefault();
    if (!testType.trim()) return;
    setTestLoading(true);
    setTestError("");
    try {
      const fields: Record<string, unknown> = {};
      if (testFieldName.trim() && testFieldValue.trim() !== "") {
        const asNum = Number(testFieldValue.trim());
        fields[testFieldName.trim()] = Number.isFinite(asNum) ? asNum : testFieldValue.trim();
      }
      const res = await callCapability<ResolvedRightsResult>(DECISION_CAPABILITIES.rightsWhoDecides, {
        decisionTypeId: testType.trim(),
        ...(testDept ? { departmentId: testDept } : {}),
        ...(testAmount.trim() !== "" && Number.isFinite(Number(testAmount)) ? { amount: Number(testAmount) } : {}),
        ...(testCurrency.trim() ? { currency: testCurrency.trim().toUpperCase() } : {}),
        ...(testSensitivity.trim() ? { sensitivityLabelId: testSensitivity.trim() } : {}),
        ...(testReversibility ? { reversibility: testReversibility } : {}),
        ...(Object.keys(fields).length ? { fields } : {}),
      });
      setTestResult(res);
    } catch (failure) {
      setTestError(errorText(failure));
      setTestResult(undefined);
    } finally {
      setTestLoading(false);
    }
  }

  function formatConditionSummary(rule: DecisionRightsRule): string {
    const parts: string[] = [];
    const min = rule.condition.minAmount ?? rule.condition.amountMin;
    const max = rule.condition.maxAmount ?? rule.condition.amountMax;
    const cur = rule.condition.currency ?? "";
    if (min !== undefined && max !== undefined) {
      parts.push(t("admin.decisionRights.condRange", { min, max, currency: cur }).trim());
    } else if (min !== undefined) {
      parts.push(t("admin.decisionRights.condMin", { min, currency: cur }).trim());
    } else if (max !== undefined) {
      parts.push(t("admin.decisionRights.condMax", { max, currency: cur }).trim());
    }
    if (rule.condition.sensitivityLabelIds?.length) {
      parts.push(t("admin.decisionRights.condSensitivity", { labels: rule.condition.sensitivityLabelIds.join(", ") }));
    }
    if (rule.condition.reversibilities?.length) {
      parts.push(rule.condition.reversibilities.join(", "));
    }
    const matchers = rule.condition.fieldMatchers ?? (rule.condition.field
      ? [{ field: rule.condition.field, operator: rule.condition.operator ?? "eq", value: rule.condition.value }]
      : []);
    for (const m of matchers) {
      parts.push(`${m.field} ${m.operator} ${String(m.value ?? "")}`);
    }
    return parts.length ? parts.join(" · ") : t("admin.decisionRights.condAny");
  }

  return (
    <div data-testid="admin-decision-rights-page">
      <h1>{t("admin.decisionRights.title")}</h1>
      <p className="ad-lead">{t("admin.decisionRights.lead")}</p>

      {notice && (
        <div className="dr-success-banner" role="status" data-testid="dr-notice">
          {notice}
        </div>
      )}
      {error && (
        <p className="ad-error" role="alert" data-testid="dr-error">
          {error}
        </p>
      )}

      <section className="dr-panel-card" data-testid="admin-goal-initiation-policy">
        <h2>{t("admin.goalPolicy.heading")}</h2>
        <p className="ad-hint">{t("admin.goalPolicy.lead")}</p>
        <div className="dr-filters" style={{ gap: "16px", alignItems: "center" }}>
          <label style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
            <input
              type="radio"
              name="goal-initiation-mode"
              value="everyone"
              checked={goalMode === "everyone"}
              onChange={() => setGoalMode("everyone")}
              data-testid="goal-policy-mode-everyone"
            />
            <span>{t("admin.goalPolicy.modeEveryone")}</span>
          </label>
          <label style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
            <input
              type="radio"
              name="goal-initiation-mode"
              value="scoped"
              checked={goalMode === "scoped"}
              onChange={() => setGoalMode("scoped")}
              data-testid="goal-policy-mode-scoped"
            />
            <span>{t("admin.goalPolicy.modeScoped")}</span>
          </label>
        </div>

        {goalMode === "scoped" && (
          <div className="dr-filters" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "12px", marginTop: "12px" }}>
            <div>
              <strong>{t("admin.goalPolicy.groupsLabel")}</strong>
              <div style={{ display: "flex", flexDirection: "column", gap: "4px", marginTop: "6px", maxHeight: "140px", overflowY: "auto" }}>
                {groups.length === 0 ? (
                  <span className="ad-hint">{t("admin.goalPolicy.noneAvailable")}</span>
                ) : groups.map((g) => (
                  <label key={g.id} style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                    <input
                      type="checkbox"
                      checked={goalGroupIds.includes(g.id)}
                      onChange={() => toggleSelection(goalGroupIds, g.id, setGoalGroupIds)}
                      data-testid={`goal-policy-group-${g.id}`}
                    />
                    <span>{g.name}</span>
                  </label>
                ))}
              </div>
            </div>
            <div>
              <strong>{t("admin.goalPolicy.departmentsLabel")}</strong>
              <div style={{ display: "flex", flexDirection: "column", gap: "4px", marginTop: "6px", maxHeight: "140px", overflowY: "auto" }}>
                {departments.length === 0 ? (
                  <span className="ad-hint">{t("admin.goalPolicy.noneAvailable")}</span>
                ) : departments.map((d) => (
                  <label key={d.id} style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                    <input
                      type="checkbox"
                      checked={goalDepartmentIds.includes(d.id)}
                      onChange={() => toggleSelection(goalDepartmentIds, d.id, setGoalDepartmentIds)}
                      data-testid={`goal-policy-dept-${d.id}`}
                    />
                    <span>{d.displayPath || d.name}</span>
                  </label>
                ))}
              </div>
            </div>
            <div>
              <strong>{t("admin.goalPolicy.usersLabel")}</strong>
              <div style={{ display: "flex", flexDirection: "column", gap: "4px", marginTop: "6px", maxHeight: "140px", overflowY: "auto" }}>
                {members.length === 0 ? (
                  <span className="ad-hint">{t("admin.goalPolicy.noneAvailable")}</span>
                ) : members.map((m) => (
                  <label key={m.id} style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                    <input
                      type="checkbox"
                      checked={goalUserIds.includes(m.id)}
                      onChange={() => toggleSelection(goalUserIds, m.id, setGoalUserIds)}
                      data-testid={`goal-policy-user-${m.id}`}
                    />
                    <span>{m.name}{m.email ? ` (${m.email})` : ""}</span>
                  </label>
                ))}
              </div>
            </div>
          </div>
        )}

        <div style={{ marginTop: "14px", paddingTop: "14px", borderTop: "1px solid var(--ow-color-outline-variant)" }}>
          <label style={{ display: "flex", alignItems: "flex-start", gap: "10px", cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={managerVisibility}
              disabled={isDepartmentOnlyAdmin}
              data-testid="goal-policy-manager-visibility"
              style={{ marginTop: "3px" }}
              onChange={(e) => setManagerVisibility(e.target.checked)}
            />
            <span>
              <strong style={{ display: "block", fontSize: "14px" }}>{t("admin.goalPolicy.managerVisibilityLabel")}</strong>
              <span className="ad-hint" style={{ display: "block", marginTop: "2px" }}>
                {t("admin.goalPolicy.managerVisibilityHint")}
              </span>
            </span>
          </label>
        </div>

        <div className="ad-actions" style={{ marginTop: "14px" }}>
          <button
            type="button"
            className="ad-button primary"
            disabled={goalSaving || isDepartmentOnlyAdmin}
            data-testid="goal-policy-save-btn"
            onClick={() => void handleSaveGoalPolicy()}
          >
            {goalSaving ? t("admin.goalPolicy.saving") : t("admin.goalPolicy.save")}
          </button>
        </div>
      </section>

      <div className="dr-toolbar">
        <div className="dr-toolbar-group">
          <button
            type="button"
            className="ad-button primary"
            data-testid="dr-add-rule-btn"
            onClick={() => {
              setEditingRule(undefined);
              setEditorOpen(true);
            }}
          >
            {t("admin.decisionRights.addRule")}
          </button>
          <button
            type="button"
            className="ad-button"
            data-testid="dr-export-csv-btn"
            onClick={() => void handleExportCsv()}
          >
            {t("admin.decisionRights.exportCsv")}
          </button>
          <button
            type="button"
            className="ad-button"
            data-testid="dr-import-csv-btn"
            onClick={() => {
              setImportOpen((prev) => !prev);
              setImportPreview(undefined);
            }}
          >
            {t("admin.decisionRights.importCsv")}
          </button>
        </div>
      </div>

      {exportedCsv !== undefined && (
        <section className="dr-panel-card" data-testid="dr-export-preview">
          <h2>{t("admin.decisionRights.exportedHeading")}</h2>
          <textarea
            className="dr-textarea"
            readOnly
            aria-label={t("admin.decisionRights.exportedHeading")}
            value={exportedCsv}
            data-testid="dr-export-csv-output"
          />
        </section>
      )}

      {importOpen && (
        <section className="dr-panel-card" data-testid="dr-import-panel">
          <h2>{t("admin.decisionRights.importHeading")}</h2>
          <p className="ad-hint">{t("admin.decisionRights.importLead")}</p>
          <textarea
            className="dr-textarea"
            aria-label={t("admin.decisionRights.importTextareaLabel")}
            placeholder={t("admin.decisionRights.importPlaceholder")}
            value={importCsvText}
            onChange={(e) => setImportCsvText(e.target.value)}
            data-testid="dr-import-csv-textarea"
          />
          <div className="ad-actions">
            <button
              type="button"
              className="ad-button"
              disabled={importing || !importCsvText.trim()}
              data-testid="dr-import-dryrun-btn"
              onClick={() => void handleImportCsv(true)}
            >
              {t("admin.decisionRights.importValidate")}
            </button>
            <button
              type="button"
              className="ad-button primary"
              disabled={importing || !importCsvText.trim()}
              data-testid="dr-import-apply-btn"
              onClick={() => void handleImportCsv(false)}
            >
              {t("admin.decisionRights.importApply")}
            </button>
            <button
              type="button"
              className="ad-button"
              onClick={() => setImportOpen(false)}
            >
              {t("admin.decisionRights.cancel")}
            </button>
          </div>
          {importPreview && (
            <div className="dr-result-box" data-testid="dr-import-preview-result">
              <p className="dr-explanation">
                {t("admin.decisionRights.importSummary", {
                  valid: importPreview.validCount,
                  errors: importPreview.errors.length,
                })}
              </p>
              {importPreview.errors.length > 0 && (
                <ul>
                  {importPreview.errors.map((err, idx) => (
                    <li key={idx} className="ad-error">
                      {t("admin.decisionRights.importErrorRow", { row: err.row, message: err.message })}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>
      )}

      <div className="dr-filters">
        <label className="dr-field">
          <span>{t("admin.decisionRights.filterType")}</span>
          <input
            type="search"
            className="ad-input"
            value={typeFilter}
            placeholder={t("admin.decisionRights.filterTypePlaceholder")}
            onChange={(e) => setTypeFilter(e.target.value)}
          />
        </label>
        <label className="dr-field">
          <span>{t("admin.decisionRights.filterScope")}</span>
          <SelectControl
            className="ad-input"
            aria-label={t("admin.decisionRights.filterScope")}
            value={deptFilter}
            onChange={(e) => setDeptFilter(e.target.value)}
          >
            <option value="">{t("admin.decisionRights.scopeAll")}</option>
            {!isDepartmentOnlyAdmin && (
              <option value="__org__">{t("admin.decisionRights.scopeOrgWide")}</option>
            )}
            {departments.map((d) => (
              <option key={d.id} value={d.id}>
                {d.displayPath || d.name}
              </option>
            ))}
          </SelectControl>
        </label>
      </div>

      {loading ? (
        <p className="ad-message" role="status">{t("admin.decisionRights.loading")}</p>
      ) : filteredRules.length === 0 ? (
        <p className="ad-message" data-testid="dr-empty">{t("admin.decisionRights.empty")}</p>
      ) : (
        <div className="ad-scroll">
          <table className="ad-table" data-testid="dr-matrix-table">
            <thead>
              <tr>
                <th>{t("admin.decisionRights.col.type")}</th>
                <th>{t("admin.decisionRights.col.scope")}</th>
                <th>{t("admin.decisionRights.col.conditions")}</th>
                <th>{t("admin.decisionRights.col.deciders")}</th>
                <th>{t("admin.decisionRights.col.stakeholders")}</th>
                <th>{t("admin.decisionRights.col.agentMode")}</th>
                <th>{t("admin.decisionRights.col.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {filteredRules.map((rule) => (
                <tr key={rule.id} data-testid={`dr-rule-row-${rule.id}`}>
                  <td>
                    <strong>{rule.decisionTypeId}</strong>
                    {rule.name && <div className="ad-hint">{rule.name}</div>}
                  </td>
                  <td>
                    {rule.condition.departmentId
                      ? lookupMaps.departments.get(rule.condition.departmentId) ?? rule.condition.departmentId
                      : t("admin.decisionRights.scopeOrgWide")}
                  </td>
                  <td>{formatConditionSummary(rule)}</td>
                  <td>
                    <div className="ad-rights-chips">
                      {rule.deciders.map((subj, idx) => (
                        <span key={idx} className="ad-rights-chip">
                          {formatSubjectChip(subj, lookupMaps, t)}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td>
                    <div className="ad-rights-chips">
                      {rule.consulted.map((subj, idx) => (
                        <span key={`c-${idx}`} className="ad-rights-chip">
                          {t("admin.decisionRights.consultedPrefix", {
                            name: formatSubjectChip(subj, lookupMaps, t),
                          })}
                        </span>
                      ))}
                      {rule.informed.map((subj, idx) => (
                        <span key={`i-${idx}`} className="ad-rights-chip">
                          {t("admin.decisionRights.informedPrefix", {
                            name: formatSubjectChip(subj, lookupMaps, t),
                          })}
                        </span>
                      ))}
                      {rule.consulted.length === 0 && rule.informed.length === 0 && (
                        <span className="ad-hint">{t("admin.decisionRights.none")}</span>
                      )}
                    </div>
                  </td>
                  <td>
                    <span className={`ad-rights-chip mode-${rule.agentDecision}`}>
                      {t(`admin.decisionRights.agentMode.${rule.agentDecision}`)}
                    </span>
                    {rule.agentDecision === "without_review" && rule.agentWithoutReviewLimits && (
                      <div className="ad-hint">
                        {t("admin.decisionRights.withoutReviewSummary", {
                          cap: rule.agentWithoutReviewLimits.dailyCap ?? "—",
                          max: rule.agentWithoutReviewLimits.maxAmount ?? "—",
                        })}
                      </div>
                    )}
                  </td>
                  <td>
                    <div className="ad-rights-row-actions">
                      <button
                        type="button"
                        className="ad-button"
                        data-testid={`dr-edit-rule-${rule.id}`}
                        onClick={() => {
                          setEditingRule(rule);
                          setEditorOpen(true);
                        }}
                      >
                        {t("admin.decisionRights.edit")}
                      </button>
                      <button
                        type="button"
                        className="ad-button dr-button-danger"
                        data-testid={`dr-delete-rule-${rule.id}`}
                        onClick={() => void handleDelete(rule)}
                      >
                        {t("admin.decisionRights.delete")}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Interactive "Who decides this?" live tester */}
      <section className="dr-tester-card" data-testid="dr-tester-panel">
        <h2>{t("admin.decisionRights.tester.title")}</h2>
        <p className="ad-hint">{t("admin.decisionRights.tester.lead")}</p>
        <form onSubmit={(e) => void handleRunTester(e)} className="dr-modal-form">
          <div className="ad-rights-grid">
            <label className="dr-field">
              <span>{t("admin.decisionRights.tester.type")}</span>
              <input
                type="text"
                className="ad-input"
                required
                placeholder={t("admin.decisionRights.tester.typePlaceholder")}
                value={testType}
                onChange={(e) => setTestType(e.target.value)}
                data-testid="dr-test-type"
              />
            </label>
            <label className="dr-field">
              <span>{t("admin.decisionRights.tester.department")}</span>
              <SelectControl
                className="ad-input"
                value={testDept}
                onChange={(e) => setTestDept(e.target.value)}
                data-testid="dr-test-dept"
              >
                <option value="">{t("admin.decisionRights.scopeOrgWide")}</option>
                {departments.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.displayPath || d.name}
                  </option>
                ))}
              </SelectControl>
            </label>
            <label className="dr-field">
              <span>{t("admin.decisionRights.tester.amount")}</span>
              <input
                type="number"
                className="ad-input"
                step="any"
                value={testAmount}
                onChange={(e) => setTestAmount(e.target.value)}
                data-testid="dr-test-amount"
              />
            </label>
            <label className="dr-field">
              <span>{t("admin.decisionRights.tester.currency")}</span>
              <input
                type="text"
                className="ad-input"
                maxLength={6}
                value={testCurrency}
                onChange={(e) => setTestCurrency(e.target.value)}
                data-testid="dr-test-currency"
              />
            </label>
            <label className="dr-field">
              <span>{t("admin.decisionRights.tester.sensitivity")}</span>
              <input
                type="text"
                className="ad-input"
                value={testSensitivity}
                onChange={(e) => setTestSensitivity(e.target.value)}
                data-testid="dr-test-sensitivity"
              />
            </label>
            <label className="dr-field">
              <span>{t("admin.decisionRights.tester.reversibility")}</span>
              <SelectControl
                className="ad-input"
                value={testReversibility}
                onChange={(e) => setTestReversibility(e.target.value as "" | DecisionReversibility)}
                data-testid="dr-test-reversibility"
              >
                <option value="">{t("admin.decisionRights.any")}</option>
                {DECISION_REVERSIBILITIES.map((rv) => (
                  <option key={rv} value={rv}>
                    {t(`admin.decisionRights.reversibility.${rv}`)}
                  </option>
                ))}
              </SelectControl>
            </label>
            <label className="dr-field">
              <span>{t("admin.decisionRights.tester.fieldName")}</span>
              <input
                type="text"
                className="ad-input"
                placeholder={t("admin.decisionRights.tester.fieldNamePlaceholder")}
                value={testFieldName}
                onChange={(e) => setTestFieldName(e.target.value)}
                data-testid="dr-test-field-name"
              />
            </label>
            <label className="dr-field">
              <span>{t("admin.decisionRights.tester.fieldValue")}</span>
              <input
                type="text"
                className="ad-input"
                value={testFieldValue}
                onChange={(e) => setTestFieldValue(e.target.value)}
                data-testid="dr-test-field-value"
              />
            </label>
          </div>
          <div className="ad-actions">
            <button
              type="submit"
              className="ad-button primary"
              disabled={testLoading || !testType.trim()}
              data-testid="dr-test-run-btn"
            >
              {t("admin.decisionRights.tester.run")}
            </button>
          </div>
        </form>

        {testError && (
          <p className="ad-error" role="alert">
            {testError}
          </p>
        )}

        {testResult && (
          <div className="dr-result-box" data-testid="dr-test-result">
            <p
              className={`dr-explanation${testResult.callerMayDecide ? " self" : ""}`}
              data-testid="dr-test-explanation"
            >
              {testResult.explanation}
            </p>
            <div className="ad-rights-chips">
              <span className={`ad-rights-chip mode-${testResult.agentDecision}`} data-testid="dr-test-agent-mode">
                {t(`admin.decisionRights.agentMode.${testResult.agentDecision}`)}
              </span>
              {testResult.deciders.map((d) => (
                <span key={d.userId} className={`ad-rights-chip${d.delegatedFromUserId ? " ooo" : ""}`} data-testid={`dr-test-decider-${d.userId}`}>
                  {d.delegatedFromUserId
                    ? t("admin.decisionRights.tester.oooDelegate", {
                        delegate: d.name ?? d.userId,
                        original: lookupMaps.members.get(d.delegatedFromUserId) ?? d.delegatedFromUserId,
                      })
                    : t("admin.decisionRights.tester.deciderChip", { name: d.name ?? d.userId })}
                </span>
              ))}
              {testResult.consulted.map((c) => (
                <span key={`c-${c.userId}`} className="ad-rights-chip">
                  {t("admin.decisionRights.consultedPrefix", { name: c.name ?? c.userId })}
                </span>
              ))}
              {testResult.informed.map((i) => (
                <span key={`i-${i.userId}`} className="ad-rights-chip">
                  {t("admin.decisionRights.informedPrefix", { name: i.name ?? i.userId })}
                </span>
              ))}
            </div>
          </div>
        )}
      </section>

      {editorOpen && (
        <RuleEditorDialog
          initial={editingRule}
          isDepartmentOnlyAdmin={isDepartmentOnlyAdmin}
          departments={departments}
          orgRoles={orgRoles}
          groups={groups}
          members={members}
          onClose={() => setEditorOpen(false)}
          onSaved={async () => {
            setEditorOpen(false);
            setNotice(t("admin.decisionRights.savedNotice"));
            await loadAll();
          }}
        />
      )}
    </div>
  );
}

function RuleEditorDialog({
  initial,
  isDepartmentOnlyAdmin,
  departments,
  orgRoles,
  groups,
  members,
  onClose,
  onSaved,
}: {
  initial?: DecisionRightsRule;
  isDepartmentOnlyAdmin: boolean;
  departments: Department[];
  orgRoles: OrganizationRole[];
  groups: Group[];
  members: MemberSummary[];
  onClose(): void;
  onSaved(): Promise<void>;
}) {
  const t = useT();
  const dialogRef = useRef<HTMLDialogElement>(null);

  const [decisionTypeId, setDecisionTypeId] = useState(initial?.decisionTypeId ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [priority, setPriority] = useState(String(initial?.priority ?? 100));
  const [departmentId, setDepartmentId] = useState(
    initial?.condition.departmentId ?? (isDepartmentOnlyAdmin ? departments[0]?.id ?? "" : ""),
  );
  const [includeDescendants, setIncludeDescendants] = useState(initial?.condition.includeDescendants !== false);
  const [minAmount, setMinAmount] = useState(
    initial?.condition.minAmount !== undefined
      ? String(initial.condition.minAmount)
      : initial?.condition.amountMin !== undefined
        ? String(initial.condition.amountMin)
        : "",
  );
  const [maxAmount, setMaxAmount] = useState(
    initial?.condition.maxAmount !== undefined
      ? String(initial.condition.maxAmount)
      : initial?.condition.amountMax !== undefined
        ? String(initial.condition.amountMax)
        : "",
  );
  const [currency, setCurrency] = useState(initial?.condition.currency ?? "");
  const [sensitivityLabels, setSensitivityLabels] = useState((initial?.condition.sensitivityLabelIds ?? []).join(", "));
  const [reversibility, setReversibility] = useState<"" | DecisionReversibility>(
    initial?.condition.reversibilities?.[0] ?? "",
  );
  const firstMatcher = initial?.condition.fieldMatchers?.[0];
  const [matcherField, setMatcherField] = useState(firstMatcher?.field ?? initial?.condition.field ?? "");
  const [matcherOp, setMatcherOp] = useState<DecisionRightsFieldMatcher["operator"]>(
    firstMatcher?.operator ?? initial?.condition.operator ?? "gte",
  );
  const [matcherValue, setMatcherValue] = useState(
    firstMatcher?.value !== undefined
      ? String(firstMatcher.value)
      : initial?.condition.value !== undefined
        ? String(initial.condition.value)
        : "",
  );
  const [deciders, setDeciders] = useState<DecisionRightsSubject[]>(
    initial?.deciders.length
      ? initial.deciders
      : [{ kind: "user", id: members[0]?.id ?? "" }],
  );
  const [consulted, setConsulted] = useState<DecisionRightsSubject[]>(initial?.consulted ?? []);
  const [informed, setInformed] = useState<DecisionRightsSubject[]>(initial?.informed ?? []);
  const [agentDecision, setAgentDecision] = useState<AgentDecisionMode>(initial?.agentDecision ?? "not_allowed");
  const [wrMaxAmount, setWrMaxAmount] = useState(
    initial?.agentWithoutReviewLimits?.maxAmount !== undefined
      ? String(initial.agentWithoutReviewLimits.maxAmount)
      : "",
  );
  const [wrDailyCap, setWrDailyCap] = useState(
    initial?.agentWithoutReviewLimits?.dailyCap !== undefined
      ? String(initial.agentWithoutReviewLimits.dailyCap)
      : "5",
  );
  const [wrReopenDays, setWrReopenDays] = useState(
    initial?.agentWithoutReviewLimits?.reopenWindowDays !== undefined
      ? String(initial.agentWithoutReviewLimits.reopenWindowDays)
      : "14",
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const existingFieldBounds =
    initial?.agentWithoutReviewLimits?.fieldBounds ?? initial?.agentWithoutReviewLimits?.fieldLimits;
  const hasExistingFieldBounds = Boolean(existingFieldBounds && Object.keys(existingFieldBounds).length > 0);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  function updateSubjectRow(
    list: DecisionRightsSubject[],
    setList: (next: DecisionRightsSubject[]) => void,
    index: number,
    patch: Partial<DecisionRightsSubject>,
  ) {
    setList(list.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  }

  function renderSubjectIdInput(
    subj: DecisionRightsSubject,
    onChangeId: (id: string) => void,
    testIdPrefix: string,
  ) {
    if (subj.kind === "manager_of_requester") {
      return <span className="ad-hint">{t("admin.decisionRights.subjectResolvedAutomatically")}</span>;
    }
    if (subj.kind === "user" && members.length > 0) {
      return (
        <SelectControl
          className="ad-input"
          value={subj.id}
          onChange={(e) => onChangeId(e.target.value)}
          data-testid={testIdPrefix}
        >
          <option value="">{t("admin.decisionRights.selectOption")}</option>
          {members.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name} ({m.email ?? m.id})
            </option>
          ))}
        </SelectControl>
      );
    }
    if (subj.kind === "organization_role" && orgRoles.length > 0) {
      return (
        <SelectControl
          className="ad-input"
          value={subj.id}
          onChange={(e) => onChangeId(e.target.value)}
          data-testid={testIdPrefix}
        >
          <option value="">{t("admin.decisionRights.selectOption")}</option>
          {orgRoles.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </SelectControl>
      );
    }
    if (subj.kind === "group" && groups.length > 0) {
      return (
        <SelectControl
          className="ad-input"
          value={subj.id}
          onChange={(e) => onChangeId(e.target.value)}
          data-testid={testIdPrefix}
        >
          <option value="">{t("admin.decisionRights.selectOption")}</option>
          {groups.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </SelectControl>
      );
    }
    if (subj.kind === "department_head" && departments.length > 0) {
      return (
        <SelectControl
          className="ad-input"
          value={subj.id}
          onChange={(e) => onChangeId(e.target.value)}
          data-testid={testIdPrefix}
        >
          <option value="">{t("admin.decisionRights.currentDept")}</option>
          {departments.map((d) => (
            <option key={d.id} value={d.id}>
              {d.displayPath || d.name}
            </option>
          ))}
        </SelectControl>
      );
    }
    return (
      <input
        type="text"
        className="ad-input"
        value={subj.id}
        placeholder={t("admin.decisionRights.subjectIdPlaceholder")}
        onChange={(e) => onChangeId(e.target.value)}
        data-testid={testIdPrefix}
      />
    );
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError("");
    setSaving(true);
    try {
      const cleanedDeciders = deciders.filter(
        (d) => d.kind === "manager_of_requester" || d.kind === "department_head" || d.id.trim().length > 0,
      );
      if (!cleanedDeciders.length) {
        setError(t("admin.decisionRights.errorNeedDecider"));
        setSaving(false);
        return;
      }
      const extraFieldMatchers = initial?.condition.fieldMatchers?.slice(1) ?? [];
      const fieldMatchers: DecisionRightsFieldMatcher[] = [];
      if (matcherField.trim() && matcherValue.trim() !== "") {
        const asNum = Number(matcherValue.trim());
        fieldMatchers.push({
          field: matcherField.trim(),
          operator: matcherOp,
          value: Number.isFinite(asNum) ? asNum : matcherValue.trim(),
        });
      }
      const allFieldMatchers = [...fieldMatchers, ...extraFieldMatchers];
      const extraReversibilities = initial?.condition.reversibilities?.slice(1) ?? [];
      const nextReversibilities = reversibility
        ? [reversibility, ...extraReversibilities.filter((r) => r !== reversibility)]
        : extraReversibilities;
      const sensitivityLabelIds = sensitivityLabels
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const parsedPriority = priority.trim() === "" ? 100 : Number(priority);

      await callCapability(AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.upsert, {
        ...(initial ? { id: initial.id, expectedVersion: initial.version } : {}),
        decisionTypeId: decisionTypeId.trim(),
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(initial?.description ? { description: initial.description } : {}),
        priority: Number.isFinite(parsedPriority) ? parsedPriority : 100,
        departmentId: departmentId || null,
        includeDescendants,
        condition: {
          ...(departmentId ? { departmentId, includeDescendants } : {}),
          ...(minAmount.trim() !== "" ? { minAmount: Number(minAmount) } : {}),
          ...(maxAmount.trim() !== "" ? { maxAmount: Number(maxAmount) } : {}),
          ...(currency.trim() ? { currency: currency.trim().toUpperCase() } : {}),
          ...(sensitivityLabelIds.length ? { sensitivityLabelIds } : {}),
          ...(nextReversibilities.length ? { reversibilities: nextReversibilities } : {}),
          ...(allFieldMatchers.length ? { fieldMatchers: allFieldMatchers } : {}),
        },
        deciders: cleanedDeciders,
        consulted: consulted.filter((s) => s.kind === "manager_of_requester" || s.kind === "department_head" || s.id.trim()),
        informed: informed.filter((s) => s.kind === "manager_of_requester" || s.kind === "department_head" || s.id.trim()),
        ...(initial?.driver ? { driver: initial.driver } : {}),
        agentDecision,
        ...(agentDecision === "without_review"
          ? {
              agentWithoutReviewLimits: {
                ...(wrMaxAmount.trim() !== "" ? { maxAmount: Number(wrMaxAmount) } : {}),
                ...(currency.trim() ? { currency: currency.trim().toUpperCase() } : {}),
                dailyCap: wrDailyCap.trim() !== "" && Number.isFinite(Number(wrDailyCap)) ? Number(wrDailyCap) : 1,
                reopenWindowDays: wrReopenDays.trim() !== "" && Number.isFinite(Number(wrReopenDays)) ? Number(wrReopenDays) : 14,
                ...(existingFieldBounds && Object.keys(existingFieldBounds).length > 0
                  ? { fieldBounds: existingFieldBounds }
                  : {}),
              },
            }
          : {}),
      });
      await onSaved();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="dr-modal"
      data-testid="dr-rule-dialog"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <h2>{initial ? t("admin.decisionRights.dialog.editTitle") : t("admin.decisionRights.dialog.createTitle")}</h2>
      {error && (
        <p className="ad-error" role="alert" data-testid="dr-dialog-error">
          {error}
        </p>
      )}
      <form className="dr-modal-form" onSubmit={(e) => void handleSubmit(e)}>
        <div className="ad-rights-grid">
          <label className="dr-field">
            <span>{t("admin.decisionRights.dialog.type")}</span>
            <input
              type="text"
              className="ad-input"
              required
              placeholder={t("admin.decisionRights.tester.typePlaceholder")}
              value={decisionTypeId}
              onChange={(e) => setDecisionTypeId(e.target.value)}
              data-testid="dr-input-type"
            />
          </label>
          <label className="dr-field">
            <span>{t("admin.decisionRights.dialog.name")}</span>
            <input
              type="text"
              className="ad-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              data-testid="dr-input-name"
            />
          </label>
          <label className="dr-field">
            <span>{t("admin.decisionRights.dialog.priority")}</span>
            <input
              type="number"
              className="ad-input"
              min={0}
              max={100000}
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
              data-testid="dr-input-priority"
            />
          </label>
          <label className="dr-field">
            <span>{t("admin.decisionRights.dialog.scope")}</span>
            <SelectControl
              className="ad-input"
              value={departmentId}
              onChange={(e) => setDepartmentId(e.target.value)}
              data-testid="dr-input-dept"
            >
              {!isDepartmentOnlyAdmin && (
                <option value="">{t("admin.decisionRights.scopeOrgWide")}</option>
              )}
              {departments.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.displayPath || d.name}
                </option>
              ))}
            </SelectControl>
          </label>
        </div>

        {departmentId && (
          <label className="ad-switch">
            <input
              type="checkbox"
              checked={includeDescendants}
              onChange={(e) => setIncludeDescendants(e.target.checked)}
            />
            <span>{t("admin.decisionRights.dialog.includeDescendants")}</span>
          </label>
        )}

        <div className="ad-rights-grid">
          <label className="dr-field">
            <span>{t("admin.decisionRights.dialog.minAmount")}</span>
            <input
              type="number"
              className="ad-input"
              step="any"
              value={minAmount}
              onChange={(e) => setMinAmount(e.target.value)}
              data-testid="dr-input-min-amount"
            />
          </label>
          <label className="dr-field">
            <span>{t("admin.decisionRights.dialog.maxAmount")}</span>
            <input
              type="number"
              className="ad-input"
              step="any"
              value={maxAmount}
              onChange={(e) => setMaxAmount(e.target.value)}
              data-testid="dr-input-max-amount"
            />
          </label>
          <label className="dr-field">
            <span>{t("admin.decisionRights.tester.currency")}</span>
            <input
              type="text"
              className="ad-input"
              maxLength={6}
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
              data-testid="dr-input-currency"
            />
          </label>
          <label className="dr-field">
            <span>{t("admin.decisionRights.tester.sensitivity")}</span>
            <input
              type="text"
              className="ad-input"
              value={sensitivityLabels}
              onChange={(e) => setSensitivityLabels(e.target.value)}
              data-testid="dr-input-sensitivity"
            />
          </label>
          <label className="dr-field">
            <span>{t("admin.decisionRights.tester.reversibility")}</span>
            <SelectControl
              className="ad-input"
              value={reversibility}
              onChange={(e) => setReversibility(e.target.value as "" | DecisionReversibility)}
            >
              <option value="">{t("admin.decisionRights.any")}</option>
              {DECISION_REVERSIBILITIES.map((rv) => (
                <option key={rv} value={rv}>
                  {t(`admin.decisionRights.reversibility.${rv}`)}
                </option>
              ))}
            </SelectControl>
          </label>
        </div>

        <div className="ad-rights-grid">
          <label className="dr-field">
            <span>{t("admin.decisionRights.dialog.matcherField")}</span>
            <input
              type="text"
              className="ad-input"
              placeholder={t("admin.decisionRights.tester.fieldNamePlaceholder")}
              value={matcherField}
              onChange={(e) => setMatcherField(e.target.value)}
              data-testid="dr-input-matcher-field"
            />
          </label>
          <label className="dr-field">
            <span>{t("admin.decisionRights.dialog.matcherOp")}</span>
            <SelectControl
              className="ad-input"
              value={matcherOp}
              onChange={(e) => setMatcherOp(e.target.value as DecisionRightsFieldMatcher["operator"])}
              data-testid="dr-input-matcher-op"
            >
              {MATCHER_OPERATORS.map((op) => (
                <option key={op} value={op}>
                  {op}
                </option>
              ))}
            </SelectControl>
          </label>
          <label className="dr-field">
            <span>{t("admin.decisionRights.dialog.matcherValue")}</span>
            <input
              type="text"
              className="ad-input"
              value={matcherValue}
              onChange={(e) => setMatcherValue(e.target.value)}
              data-testid="dr-input-matcher-value"
            />
          </label>
        </div>

        <div className="dr-subject-list">
          <strong>{t("admin.decisionRights.col.deciders")}</strong>
          {deciders.map((subj, idx) => (
            <div key={idx} className="dr-subject-row">
              <SelectControl
                className="ad-input"
                aria-label={t("admin.decisionRights.dialog.subjectKindLabel")}
                value={subj.kind}
                onChange={(e) =>
                  updateSubjectRow(deciders, setDeciders, idx, {
                    kind: e.target.value as DecisionRightsSubject["kind"],
                    id: "",
                  })
                }
                data-testid={`dr-decider-kind-${idx}`}
              >
                {DECISION_RIGHTS_SUBJECT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {t(`admin.decisionRights.subjectKind.${k}`)}
                  </option>
                ))}
              </SelectControl>
              {renderSubjectIdInput(
                subj,
                (id) => updateSubjectRow(deciders, setDeciders, idx, { id }),
                `dr-decider-id-${idx}`,
              )}
              {deciders.length > 1 && (
                <button
                  type="button"
                  className="ad-button"
                  onClick={() => setDeciders(deciders.filter((_, i) => i !== idx))}
                >
                  {t("admin.decisionRights.remove")}
                </button>
              )}
            </div>
          ))}
          <div>
            <button
              type="button"
              className="ad-button"
              onClick={() => setDeciders([...deciders, { kind: "user", id: "" }])}
            >
              {t("admin.decisionRights.addDecider")}
            </button>
          </div>
        </div>

        <div className="dr-subject-list">
          <strong>{t("admin.decisionRights.dialog.consulted")}</strong>
          {consulted.map((subj, idx) => (
            <div key={idx} className="dr-subject-row">
              <SelectControl
                className="ad-input"
                aria-label={t("admin.decisionRights.dialog.subjectKindLabel")}
                value={subj.kind}
                onChange={(e) =>
                  updateSubjectRow(consulted, setConsulted, idx, {
                    kind: e.target.value as DecisionRightsSubject["kind"],
                    id: "",
                  })
                }
              >
                {DECISION_RIGHTS_SUBJECT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {t(`admin.decisionRights.subjectKind.${k}`)}
                  </option>
                ))}
              </SelectControl>
              {renderSubjectIdInput(
                subj,
                (id) => updateSubjectRow(consulted, setConsulted, idx, { id }),
                `dr-consulted-id-${idx}`,
              )}
              <button
                type="button"
                className="ad-button"
                onClick={() => setConsulted(consulted.filter((_, i) => i !== idx))}
              >
                {t("admin.decisionRights.remove")}
              </button>
            </div>
          ))}
          <div className="ad-actions">
            <button
              type="button"
              className="ad-button"
              onClick={() => setConsulted([...consulted, { kind: "user", id: "" }])}
            >
              {t("admin.decisionRights.addConsulted")}
            </button>
            <button
              type="button"
              className="ad-button"
              onClick={() => setInformed([...informed, { kind: "user", id: "" }])}
            >
              {t("admin.decisionRights.addInformed")}
            </button>
          </div>
          {informed.map((subj, idx) => (
            <div key={`inf-${idx}`} className="dr-subject-row">
              <SelectControl
                className="ad-input"
                aria-label={t("admin.decisionRights.dialog.subjectKindLabel")}
                value={subj.kind}
                onChange={(e) =>
                  updateSubjectRow(informed, setInformed, idx, {
                    kind: e.target.value as DecisionRightsSubject["kind"],
                    id: "",
                  })
                }
              >
                {DECISION_RIGHTS_SUBJECT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {t(`admin.decisionRights.subjectKind.${k}`)}
                  </option>
                ))}
              </SelectControl>
              {renderSubjectIdInput(
                subj,
                (id) => updateSubjectRow(informed, setInformed, idx, { id }),
                `dr-informed-id-${idx}`,
              )}
              <button
                type="button"
                className="ad-button"
                onClick={() => setInformed(informed.filter((_, i) => i !== idx))}
              >
                {t("admin.decisionRights.remove")}
              </button>
            </div>
          ))}
        </div>

        <label className="dr-field">
          <span>{t("admin.decisionRights.dialog.agentMode")}</span>
          <SelectControl
            className="ad-input"
            value={agentDecision}
            onChange={(e) => setAgentDecision(e.target.value as AgentDecisionMode)}
            data-testid="dr-input-agent-mode"
          >
            {AGENT_DECISION_MODES.map((mode) => (
              <option key={mode} value={mode} disabled={mode === "without_review" && isDepartmentOnlyAdmin}>
                {t(`admin.decisionRights.agentMode.${mode}`)}
              </option>
            ))}
          </SelectControl>
        </label>

        <div className="dr-guardrail" data-testid="dr-agent-guardrail">
          {isDepartmentOnlyAdmin
            ? t("admin.decisionRights.guardrail.departmentAdmin")
            : agentDecision === "without_review"
              ? t("admin.decisionRights.guardrail.withoutReview")
              : t("admin.decisionRights.guardrail.default")}
        </div>

        {agentDecision === "without_review" && !isDepartmentOnlyAdmin && (
          <div className="ad-rights-grid">
            <label className="dr-field">
              <span>{t("admin.decisionRights.dialog.wrMaxAmount")}</span>
              <input
                type="number"
                className="ad-input"
                required={!hasExistingFieldBounds}
                step="any"
                min={0.01}
                value={wrMaxAmount}
                onChange={(e) => setWrMaxAmount(e.target.value)}
                data-testid="dr-input-wr-max-amount"
              />
            </label>
            <label className="dr-field">
              <span>{t("admin.decisionRights.dialog.wrDailyCap")}</span>
              <input
                type="number"
                className="ad-input"
                required
                min={1}
                step={1}
                value={wrDailyCap}
                onChange={(e) => setWrDailyCap(e.target.value)}
                data-testid="dr-input-wr-daily-cap"
              />
            </label>
            <label className="dr-field">
              <span>{t("admin.decisionRights.dialog.wrReopenDays")}</span>
              <input
                type="number"
                className="ad-input"
                min={1}
                max={365}
                step={1}
                value={wrReopenDays}
                onChange={(e) => setWrReopenDays(e.target.value)}
                data-testid="dr-input-wr-reopen-days"
              />
            </label>
          </div>
        )}

        <div className="ad-actions">
          <button
            type="submit"
            className="ad-button primary"
            disabled={saving || !decisionTypeId.trim()}
            data-testid="dr-save-rule-btn"
          >
            {t("admin.decisionRights.save")}
          </button>
          <button type="button" className="ad-button" onClick={onClose}>
            {t("admin.decisionRights.cancel")}
          </button>
        </div>
      </form>
    </dialog>
  );
}
