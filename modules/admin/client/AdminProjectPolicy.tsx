import { useEffect, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { adminPrivilegeIds } from "@open-workspace/core/admin-roles";
import { departmentCapabilities, type Department } from "@open-workspace/core/departments";
import { administers, type Group, type Member } from "@open-workspace/core/organization";
import { PROJECT_CAPABILITIES, type ProjectInitiationPolicy } from "@open-workspace/core/projects";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import "./decision-rights.css";

type PolicyResponse = { policy: ProjectInitiationPolicy };
type Selection = "groupIds" | "departmentIds" | "userIds";
type Choice = { id: string; name: string };
type Audience = { field: Selection; kind: string; label: string; choices: Choice[] };

export default function AdminProjectPolicy({ roleAssignments }: AdminPageProps) {
  const t = useT();
  const principal = useSession()?.principal;
  const canManage = principal?.scopes.includes("admin") || administers(principal?.workspace?.role)
    || roleAssignments?.some((assignment) => assignment.scopeKind === "organization"
      && assignment.effectivePrivileges?.includes(adminPrivilegeIds.authorizationDecisionRightsManage));
  if (!canManage) return <p role="alert">{t("admin.noGroupAccess")}</p>;
  return <>
    <h1>{t("admin.admin.projects.settings.name")}</h1>
    <ProjectPolicy/>
  </>;
}

function ProjectPolicy() {
  const t = useT();
  const [policy, setPolicy] = useState<ProjectInitiationPolicy>();
  const [audiences, setAudiences] = useState<Audience[]>([]);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError("");
    setPolicy(undefined);
    setSaved(false);
    void Promise.all([
      callCapability<PolicyResponse>(PROJECT_CAPABILITIES.policyGet, {}, { signal }),
      callCapability<Group[]>("organization.group.list", {}, { signal }),
      callCapability<{ departments: Department[] }>(departmentCapabilities.list.id, { includeArchived: false }, { signal }),
      callCapability<Member[]>("organization.member.list", {}, { signal }),
    ]).then(([result, groups, { departments }, members]) => {
      if (signal.aborted) return;
      setAudiences([
        { field: "groupIds", kind: "group", label: "admin.goalPolicy.groupsLabel", choices: groups },
        { field: "departmentIds", kind: "dept", label: "admin.goalPolicy.departmentsLabel",
          choices: departments.map((d) => ({ id: d.id, name: d.displayPath || d.name })) },
        { field: "userIds", kind: "user", label: "admin.goalPolicy.usersLabel",
          choices: members.filter((m) => m.state === "active" && m.role !== "guest")
            .map((m) => ({ id: m.userId, name: m.email ? `${m.name} (${m.email})` : m.name })) },
      ]);
      setPolicy(result.policy);
    }).catch((failure) => {
      if (!signal.aborted) setError(errorText(failure));
    });
    return () => controller.abort();
  }, [reload]);

  function change(next: ProjectInitiationPolicy) {
    setPolicy(next);
    setSaved(false);
  }

  async function save() {
    if (!policy || saving) return;
    setSaving(true);
    setError("");
    setSaved(false);
    const { mode, groupIds, departmentIds, userIds, version } = policy;
    try {
      const result = await callCapability<PolicyResponse>(PROJECT_CAPABILITIES.policySet, {
        mode, groupIds, departmentIds, userIds, expectedVersion: version,
      });
      setPolicy(result.policy);
      setSaved(true);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSaving(false);
    }
  }

  return <section className="dr-panel-card" data-testid="admin-goal-initiation-policy">
    <h2>{t("admin.goalPolicy.heading")}</h2>
    <p className="ad-hint">{t("admin.goalPolicy.lead")}</p>
    {error && <p className="ad-error" role="alert">{error}{" "}
      <button type="button" className="ad-button" onClick={() => setReload(reload + 1)}>{t("admin.reload")}</button>
    </p>}
    {!policy && !error && <LoadingBar label={t("admin.loading")}/>}
    {policy && <>
      <div className="dr-filters">
        {(["everyone", "scoped"] as const).map((mode) => <label key={mode}>
          <input type="radio" name="goal-initiation-mode" value={mode} disabled={saving}
            checked={policy.mode === mode} data-testid={`goal-policy-mode-${mode}`}
            onChange={() => change({ ...policy, mode })}/>
          {mode === "everyone" ? t("admin.goalPolicy.modeEveryone") : t("admin.goalPolicy.modeScoped")}
        </label>)}
      </div>
      {policy.mode === "scoped" && <div className="dr-filters" style={{ alignItems: "flex-start" }}>
        {audiences.map(({ field, kind, label, choices }) => {
          const selected = policy[field];
          // Keep entries that left the directory visible until the administrator explicitly removes them.
          const options = new Map(choices.map(({ id, name }) => [id, name]));
          for (const id of selected) if (!options.has(id)) options.set(id, id);
          return <div key={field} className="dr-field">
            <strong>{t(label)}</strong>
            <div style={{ display: "grid", gap: 4, marginTop: 6, maxHeight: 160, overflowY: "auto" }}>
              {!options.size && <span className="ad-hint">{t("admin.goalPolicy.noneAvailable")}</span>}
              {Array.from(options, ([id, name]) => <label key={id}>
                <input type="checkbox" checked={selected.includes(id)} disabled={saving}
                  data-testid={`goal-policy-${kind}-${id}`}
                  onChange={(event) => change({ ...policy, [field]: event.target.checked
                    ? [...selected, id] : selected.filter((current) => current !== id) })}/>
                {name}
              </label>)}
            </div>
          </div>;
        })}
      </div>}
      <div className="ad-actions">
        <button type="button" className="ad-button primary" disabled={saving}
          data-testid="goal-policy-save-btn" onClick={() => void save()}>
          {saving ? t("admin.goalPolicy.saving") : t("admin.goalPolicy.save")}
        </button>
        {saved && <span role="status">{t("admin.goalPolicy.saved")}</span>}
      </div>
    </>}
  </section>;
}
