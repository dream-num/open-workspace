import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import type { SkillView } from "@open-workspace/core/skills";
import "./copilot.css";

/*
 * Admin › Apps › Skills (WA6, WSA-006): the skills the organization published for everyone, each taken away with
 * Unpublish. An administrator publishes a skill from its page in Copilot; whether people may use their own skills is
 * Copilot's setting copilot.personalSkills, among the organization's settings of Copilot.
 */
export default function AdminSkills() {
  const t = useT();
  const [skills, setSkills] = useState<SkillView[]>();
  const [error, setError] = useState("");
  const load = () => callCapability<SkillView[]>("copilot.skill.list").then((found) => setSkills(found.filter((skill) => skill.scope === "organization")), (failure: unknown) => setError(errorText(failure)));
  useEffect(() => { void load(); }, []);
  return <>
    <h1>{t("copilot.adminSkills.title")}</h1>
    <p className="ad-lead">{t("copilot.adminSkills.lead")}</p>
    <p><a href="#/admin/copilot">{t("copilot.adminSkills.switch")}</a></p>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {skills && !skills.length && <p>{t("copilot.adminSkills.empty")}</p>}
    {skills && skills.length > 0 && <table className="cp-admin-agents" aria-label={t("copilot.adminSkills.title")}>
      <thead><tr><th scope="col">{t("copilot.skills.name")}</th><th scope="col">{t("copilot.skills.line")}</th><th scope="col">{t("copilot.adminSkills.by")}</th><th scope="col"><span className="sr-only">{t("copilot.adminSkills.unpublish")}</span></th></tr></thead>
      <tbody>{skills.map((skill) => <tr key={skill.id}>
        <td>{skill.name}</td><td>{skill.description}</td><td>{skill.owner.name}</td>
        <td><button type="button" className="ad-button" aria-label={t("copilot.adminSkills.unpublishNamed", { name: skill.name })}
          onClick={() => void callCapability("copilot.skill.unpublish", { id: skill.id }).then(load, (failure: unknown) => setError(errorText(failure)))}>{t("copilot.adminSkills.unpublish")}</button></td>
      </tr>)}</tbody>
    </table>}
  </>;
}
