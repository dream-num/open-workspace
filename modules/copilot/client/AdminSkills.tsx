import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import type { EffectiveSetting, StoredSettingState } from "@open-workspace/core/configuration";
import { memberWelcomeSettings } from "@open-workspace/core/organization";
import type { SkillView } from "@open-workspace/core/skills";
import "./copilot.css";

/*
 * Admin › Apps › Skills (WA6, WSA-006): the skills the organization published for everyone, each taken away with
 * Unpublish. An administrator publishes a skill from its page in Copilot; whether people may use their own skills is
 * Copilot's setting copilot.personalSkills, among the organization's settings of Copilot.
 */
interface WelcomeSetting { key: string; effective: EffectiveSetting; own?: StoredSettingState }

export default function AdminSkills() {
  const t = useT();
  const [skills, setSkills] = useState<SkillView[]>();
  const [welcome, setWelcome] = useState<WelcomeSetting>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const load = () => callCapability<SkillView[]>("copilot.skill.list").then((found) => setSkills(found.filter((skill) => skill.scope === "organization")), (failure: unknown) => setError(errorText(failure)));
  const loadWelcome = () => callCapability<WelcomeSetting[]>("admin.setting.list", { scope: "organization" })
    .then(rows => setWelcome(rows.find(row => row.key === memberWelcomeSettings.skills)), failure => setError(errorText(failure)));
  useEffect(() => { void load(); void loadWelcome(); }, []);
  const chosen = Array.isArray(welcome?.effective.value) ? welcome.effective.value : [];
  const locked = welcome?.effective.locked && welcome.effective.locked.by !== "organization";
  async function introduce(id: string, checked: boolean) {
    if (!welcome?.own || locked || saving) return;
    const value = checked ? [...chosen, id] : chosen.filter(old => old !== id);
    setSaving(true);
    setWelcome({ ...welcome, effective: { ...welcome.effective, value } });
    try {
      await callCapability("admin.setting.change", { key: memberWelcomeSettings.skills, value, expectedVersion: welcome.own.version });
      setError("");
    } catch (failure) { setWelcome(welcome); setError(errorText(failure)); }
    finally { await loadWelcome(); setSaving(false); }
  }
  return <>
    <h1>{t("copilot.adminSkills.title")}</h1>
    <p className="ad-lead">{t("copilot.adminSkills.lead")}</p>
    <p><a href="#/admin/copilot">{t("copilot.adminSkills.switch")}</a></p>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {skills && !skills.length && <p>{t("copilot.adminSkills.empty")}</p>}
    {skills && skills.length > 0 && <table className="cp-admin-agents" aria-label={t("copilot.adminSkills.title")}>
      <thead><tr><th scope="col">{t("copilot.skills.name")}</th><th scope="col">{t("copilot.skills.line")}</th><th scope="col">{t("copilot.adminSkills.by")}</th><th scope="col">{t("copilot.adminSkills.welcome")}</th><th scope="col"><span className="sr-only">{t("copilot.adminSkills.unpublish")}</span></th></tr></thead>
      <tbody>{skills.map((skill) => <tr key={skill.id}>
        <td>{skill.name}</td><td>{skill.description}</td><td>{skill.owner.name}</td>
        <td><input type="checkbox" aria-label={t("copilot.adminSkills.welcomeNamed", { name: skill.name })} disabled={!welcome?.own || Boolean(locked) || saving}
          checked={chosen.includes(skill.id)} onChange={event => void introduce(skill.id, event.target.checked)}/></td>
        <td><button type="button" className="ad-button" aria-label={t("copilot.adminSkills.unpublishNamed", { name: skill.name })}
          onClick={() => void callCapability("copilot.skill.unpublish", { id: skill.id }).then(load, (failure: unknown) => setError(errorText(failure)))}>{t("copilot.adminSkills.unpublish")}</button></td>
      </tr>)}</tbody>
    </table>}
  </>;
}
