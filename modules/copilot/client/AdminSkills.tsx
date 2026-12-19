import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { useEffect, useMemo, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { errorText } from "@open-workspace/client-core/shell";
import type { EffectiveSetting, StoredSettingState } from "@open-workspace/core/configuration";
import { memberWelcomeSettings } from "@open-workspace/core/organization";
import {
  SKILL_LIMITS,
  skillWelcomeDepartmentSetting,
  type AgentSkillRole,
  type RoleSkillSummary,
  type SkillView,
  type WelcomeSkillDepartmentMap,
} from "@open-workspace/core/skills";
import "./copilot.css";

/*
 * Admin › Apps › Skills (WA6, WSA-006; AX4, AGH-020, AGH-021): the skills the organization published for everyone,
 * each taken away with Unpublish, optional welcome targeting by department (or all members), plus the active hosting
 * and space-managing skills where administrators publish organization versions that take the place of shipped ones.
 */

interface WelcomeSetting { key: string; effective: EffectiveSetting; own?: StoredSettingState }
interface DepartmentOption { id: string; name: string; displayPath?: string }
interface RoleSkillDetails {
  role: AgentSkillRole;
  shipped: { id: string; name: string; slug: string; description: string; instructions: string; source: "workspace" | "organization"; role: AgentSkillRole };
  active: { id: string; name: string; slug: string; description: string; instructions: string; source: "workspace" | "organization"; role: AgentSkillRole };
  options: RoleSkillSummary[];
  published: SkillView[];
}

/** Parses the department-targeted welcome skill map (`skillId -> departmentIds[]`). */
function parseDepartmentMap(raw: unknown): WelcomeSkillDepartmentMap {
  if (!raw) return {};
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: WelcomeSkillDepartmentMap = {};
    for (const [skillId, deptIds] of Object.entries(parsed as Record<string, unknown>)) {
      const key = skillId.trim();
      if (key && Array.isArray(deptIds)) {
        const clean = [...new Set(deptIds.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim()))];
        if (clean.length) out[key] = clean;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export default function AdminSkills() {
  const t = useT();
  const [skills, setSkills] = useState<SkillView[]>();
  const [roles, setRoles] = useState<RoleSkillDetails[]>();
  const [departments, setDepartments] = useState<DepartmentOption[]>([]);
  const [welcome, setWelcome] = useState<WelcomeSetting>();
  const [welcomeDepts, setWelcomeDepts] = useState<WelcomeSetting>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [publishing, setPublishing] = useState<{ role: AgentSkillRole; name: string; description: string; instructions: string }>();

  const load = () => Promise.all([
    callCapability<SkillView[]>("copilot.skill.list").then((found) => setSkills(found.filter((skill) => skill.scope === "organization"))),
    callCapability<{ roles: RoleSkillDetails[] }>("copilot.skill.roles").then((found) => setRoles(found.roles)),
    callCapability<{ departments: DepartmentOption[] }>("organization.department.list", {})
      .then((found) => setDepartments(found.departments ?? []), () => setDepartments([])),
  ]).catch((failure: unknown) => setError(errorText(failure)));

  const loadWelcome = () => callCapability<WelcomeSetting[]>("admin.setting.list", { scope: "organization" })
    .then((rows) => {
      setWelcome(rows.find((row) => row.key === memberWelcomeSettings.skills));
      setWelcomeDepts(rows.find((row) => row.key === skillWelcomeDepartmentSetting));
    }, (failure) => setError(errorText(failure)));

  useEffect(() => { void load(); void loadWelcome(); }, []);

  const chosen = Array.isArray(welcome?.effective.value) ? (welcome.effective.value as string[]) : [];
  const locked = welcome?.effective.locked && welcome.effective.locked.by !== "organization";
  const deptMap = useMemo(() => parseDepartmentMap(welcomeDepts?.effective.value), [welcomeDepts?.effective.value]);
  const deptLocked = welcomeDepts?.effective.locked && welcomeDepts.effective.locked.by !== "organization";
  const deptById = useMemo(() => new Map(departments.map((dept) => [dept.id, dept.displayPath || dept.name])), [departments]);

  function departmentsForSkill(skillId: string): string[] {
    return deptMap[skillId] ?? [];
  }

  async function saveDepartmentMap(nextMap: WelcomeSkillDepartmentMap) {
    if (!welcomeDepts?.own || deptLocked) return;
    const serialized = JSON.stringify(nextMap);
    await callCapability("admin.setting.change", {
      key: welcomeDepts.key,
      value: serialized,
      expectedVersion: welcomeDepts.own.version,
    });
  }

  async function introduce(id: string, checked: boolean) {
    if (!welcome?.own || locked || saving) return;
    const value = checked ? [...new Set([...chosen, id])] : chosen.filter((old) => old !== id);
    setSaving(true);
    setWelcome({ ...welcome, effective: { ...welcome.effective, value } });
    try {
      await callCapability("admin.setting.change", { key: memberWelcomeSettings.skills, value, expectedVersion: welcome.own.version });
      if (!checked && departmentsForSkill(id).length > 0 && welcomeDepts?.own && !deptLocked) {
        const cleaned: WelcomeSkillDepartmentMap = { ...deptMap };
        delete cleaned[id];
        await saveDepartmentMap(cleaned);
      }
      setError("");
    } catch (failure) {
      setWelcome(welcome);
      setError(errorText(failure));
    } finally {
      await loadWelcome();
      setSaving(false);
    }
  }

  async function setSkillDepartments(skillId: string, targetDeptIds: string[]) {
    if (!welcomeDepts?.own || deptLocked || saving) return;
    const nextMap: WelcomeSkillDepartmentMap = { ...deptMap };
    const clean = [...new Set(targetDeptIds.filter((entry) => entry.trim().length > 0))];
    if (clean.length > 0) nextMap[skillId] = clean;
    else delete nextMap[skillId];
    setSaving(true);
    try {
      await saveDepartmentMap(nextMap);
      setError("");
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      await loadWelcome();
      setSaving(false);
    }
  }

  async function submitRoleSkill(event: React.FormEvent) {
    event.preventDefault();
    if (!publishing || saving) return;
    setSaving(true); setError(""); setStatus("");
    try {
      const created = await callCapability<SkillView>("copilot.skill.create", {
        name: publishing.name.trim(), description: publishing.description.trim(), instructions: publishing.instructions.trim(),
      });
      await callCapability<SkillView>("copilot.skill.publish", { id: created.id, role: publishing.role, defaultForRole: true });
      setPublishing(undefined);
      setStatus(t("copilot.adminSkills.rolePublished", { name: created.name }));
      await load();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSaving(false);
    }
  }

  const roleLabel = (role: AgentSkillRole) => role === "host" ? t("copilot.adminSkills.roleHost") : t("copilot.adminSkills.roleSpace");

  return <>
    <h1>{t("copilot.adminSkills.title")}</h1>
    <p className="ad-lead">{t("copilot.adminSkills.lead")}</p>
    <p className="ad-message cp-skills-switch"><a href="#/admin/copilot">{t("copilot.adminSkills.switch")}</a></p>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {status && <p className="cp-outcome" role="status">{status}</p>}
    {(!skills || !roles) && !error && <LoadingBar/>}
    {skills && !skills.length && <p className="ad-message">{t("copilot.adminSkills.empty")}</p>}
    {skills && skills.length > 0 && <table className="cp-admin-agents" aria-label={t("copilot.adminSkills.title")}>
      <thead>
        <tr>
          <th scope="col">{t("copilot.skills.name")}</th>
          <th scope="col">{t("copilot.skills.line")}</th>
          <th scope="col">{t("copilot.adminSkills.by")}</th>
          <th scope="col">{t("copilot.adminSkills.welcome")}</th>
          <th scope="col">{t("copilot.adminSkills.departments")}</th>
          <th scope="col"><span className="sr-only">{t("copilot.adminSkills.unpublish")}</span></th>
        </tr>
      </thead>
      <tbody>{skills.map((skill) => {
        const isWelcome = chosen.includes(skill.id);
        const targeted = departmentsForSkill(skill.id);
        const summaryLabel = targeted.length === 0
          ? t("copilot.adminSkills.allMembers")
          : targeted.map((deptId) => deptById.get(deptId) ?? deptId).join(", ");
        return <tr key={skill.id}>
          <td>{skill.name}{skill.role && <span className="cp-role-badge">{roleLabel(skill.role)}{skill.roleDefault ? ` · ${t("copilot.adminSkills.defaultBadge")}` : ""}</span>}</td>
          <td>{skill.description}</td>
          <td><PersonChip id={skill.owner.id} name={skill.owner.name}/></td>
          <td>
            <input
              type="checkbox"
              aria-label={t("copilot.adminSkills.welcomeNamed", { name: skill.name })}
              disabled={!welcome?.own || Boolean(locked) || saving}
              checked={isWelcome}
              onChange={(event) => void introduce(skill.id, event.target.checked)}
            />
          </td>
          <td>
            {!isWelcome ? <span className="cp-dept-none">—</span>
              : departments.length === 0 || !welcomeDepts?.own ? <span className="cp-dept-summary">{t("copilot.adminSkills.allMembers")}</span>
              : <details className="cp-dept-picker">
                <summary aria-label={t("copilot.adminSkills.departmentsNamed", { name: skill.name })}>{summaryLabel}</summary>
                <div className="cp-dept-menu">
                  <label className="cp-dept-option">
                    <input
                      type="checkbox"
                      checked={targeted.length === 0}
                      disabled={Boolean(deptLocked) || saving}
                      onChange={() => void setSkillDepartments(skill.id, [])}
                    />
                    <span>{t("copilot.adminSkills.allMembers")}</span>
                  </label>
                  {departments.map((dept) => {
                    const checked = targeted.includes(dept.id);
                    return <label key={dept.id} className="cp-dept-option">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={Boolean(deptLocked) || saving}
                        onChange={(event) => {
                          const next = event.target.checked
                            ? [...targeted, dept.id]
                            : targeted.filter((entry) => entry !== dept.id);
                          void setSkillDepartments(skill.id, next);
                        }}
                      />
                      <span>{dept.displayPath || dept.name}</span>
                    </label>;
                  })}
                </div>
              </details>}
          </td>
          <td>
            <button
              type="button"
              className="ad-button"
              aria-label={t("copilot.adminSkills.unpublishNamed", { name: skill.name })}
              onClick={() => void callCapability("copilot.skill.unpublish", { id: skill.id }).then(load, (failure: unknown) => setError(errorText(failure)))}
            >
              {t("copilot.adminSkills.unpublish")}
            </button>
          </td>
        </tr>;
      })}</tbody>
    </table>}
    {roles && roles.length > 0 && <section className="cp-role-skills" aria-label={t("copilot.adminSkills.rolesTitle")}>
      <h2>{t("copilot.adminSkills.rolesTitle")}</h2>
      <p className="ad-lead">{t("copilot.adminSkills.rolesLead")}</p>
      <div className="cp-role-grid">{roles.map((entry) => <article key={entry.role} className="cp-role-card" aria-label={roleLabel(entry.role)}>
        <div className="cp-role-head">
          <h3>{roleLabel(entry.role)}</h3>
          <span className="cp-role-badge" data-source={entry.active.source}>
            {entry.active.source === "organization" ? t("copilot.adminSkills.sourceOrg") : t("copilot.adminSkills.sourceShipped")}
          </span>
        </div>
        <p className="cp-role-active"><strong>{entry.active.name}</strong> — {entry.active.description}</p>
        <details className="cp-role-preview">
          <summary>{t("copilot.adminSkills.viewInstructions")}</summary>
          <pre className="cp-role-instructions">{entry.active.instructions}</pre>
        </details>
        <div className="cp-role-actions">
          <button
            type="button"
            className="ad-button"
            disabled={saving}
            aria-label={t("copilot.adminSkills.publishRoleNamed", { role: roleLabel(entry.role) })}
            onClick={() => setPublishing({ role: entry.role, name: entry.active.name, description: entry.active.description, instructions: entry.active.instructions })}
          >
            {t("copilot.adminSkills.publishRole")}
          </button>
        </div>
      </article>)}</div>
      {publishing && <form className="cp-role-form" aria-label={t("copilot.adminSkills.publishRoleForm", { role: roleLabel(publishing.role) })} onSubmit={(event) => void submitRoleSkill(event)}>
        <h3>{t("copilot.adminSkills.publishRoleForm", { role: roleLabel(publishing.role) })}</h3>
        <p className="cp-help">{t("copilot.adminSkills.roleSecurityNote")}</p>
        <div className="cp-field">
          <label htmlFor="cp-role-name">{t("copilot.skills.name")}</label>
          <input id="cp-role-name" value={publishing.name} maxLength={SKILL_LIMITS.name} disabled={saving}
            onChange={(event) => setPublishing({ ...publishing, name: event.target.value })}/>
        </div>
        <div className="cp-field">
          <label htmlFor="cp-role-desc">{t("copilot.skills.line")}</label>
          <input id="cp-role-desc" value={publishing.description} maxLength={SKILL_LIMITS.description} disabled={saving}
            onChange={(event) => setPublishing({ ...publishing, description: event.target.value })}/>
        </div>
        <div className="cp-field">
          <label htmlFor="cp-role-body">{t("copilot.skills.instructions")}</label>
          <textarea id="cp-role-body" rows={8} value={publishing.instructions} maxLength={SKILL_LIMITS.instructions} disabled={saving}
            onChange={(event) => setPublishing({ ...publishing, instructions: event.target.value })}/>
        </div>
        <div className="cp-profile-actions">
          <button type="button" className="ad-button" disabled={saving} onClick={() => setPublishing(undefined)}>{t("copilot.skills.cancel")}</button>
          <button type="submit" className="ad-button" disabled={saving || !publishing.name.trim() || !publishing.description.trim() || !publishing.instructions.trim()}>
            {t("copilot.adminSkills.publishConfirm")}
          </button>
        </div>
      </form>}
    </section>}
  </>;
}
