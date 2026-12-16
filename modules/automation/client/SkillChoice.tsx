import { useEffect, useId, useState } from "react";
import { useModelsConfigured } from "@open-workspace/client-core/account";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import type { FlowFinding } from "@open-workspace/automation-contracts";
import type { SkillView } from "@open-workspace/core/skills";

/*
 * The skills an Ask step applies (FLW-016; Workspace Studio's "Ask Gemini with skills", docs/ui/flows.md): chosen by
 * name among the skills the flow's owner turned on, read from Copilot's capability. A skill the step already names
 * that is off, gone or not listed stays removable even when its name is no longer visible.
 */
export function SkillChoice({ value, onChange, problem, disabled }: { value: unknown; onChange(value: string[] | undefined): void; problem?: FlowFinding; disabled?: boolean }) {
  const t = useT();
  const id = useId();
  const modelsConfigured = useModelsConfigured();
  const [skills, setSkills] = useState<SkillView[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!modelsConfigured) { setSkills([]); setError(t("flows.skills.unavailable")); return; }
    setError("");
    void callCapability<SkillView[]>("copilot.skill.list").then(setSkills, () => setError(t("flows.skills.unavailable")));
  }, [modelsConfigured, t]);
  const chosen = Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  const usable = (skills ?? []).filter((skill) => skill.active);
  const others = chosen.filter((entry) => !usable.some((skill) => skill.id === entry));
  const set = (next: string[]) => onChange(next.length ? next : undefined);
  return <fieldset className={`fl-field ${problem ? "invalid" : ""}`} aria-describedby={`${id}-hint`} disabled={disabled}>
    <legend>{t("flows.skills.label")}</legend>
    <p id={`${id}-hint`} className="fl-field-hint">{t("flows.skills.hint")}</p>
    {error && <p className="fl-field-hint" role="note">{error}</p>}
    {!error && skills && !usable.length && <p className="fl-field-hint">{t("flows.skills.none")}</p>}
    {usable.map((skill) => <label key={skill.id} className="fl-check">
      <input type="checkbox" checked={chosen.includes(skill.id)} onChange={(event) => set(event.target.checked ? [...chosen, skill.id] : chosen.filter((entry) => entry !== skill.id))}/>
      {skill.name}
    </label>)}
    {others.map((entry, index) => {
      const known = skills?.find((skill) => skill.id === entry);
      return <label key={entry} className="fl-check">
        <input type="checkbox" checked onChange={() => set(chosen.filter((other) => other !== entry))}/>
        {known ? t("flows.skills.unusable", { name: known.name }) : t("flows.skills.missing", { number: index + 1 })}
      </label>;
    })}
    {problem && <p className="fl-field-problem" role="note">{problem.message} {problem.fix}</p>}
  </fieldset>;
}
