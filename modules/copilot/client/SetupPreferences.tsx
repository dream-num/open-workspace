import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useModelsConfigured, useSession } from "@open-workspace/client-core/account";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Lock, SlidersHorizontal, X } from "@open-workspace/client-core/ui/icons";
import type { EffectiveSetting } from "@open-workspace/core/configuration";
import { administers } from "@open-workspace/core/organization";
import { PERSONAL_SKILLS_SETTING, skillCapabilities as skills, type SkillTemplate, type SkillView } from "@open-workspace/core/skills";
import { PROACTIVE_RULE, type AgentRule } from "@open-workspace/copilot-contracts";
import { SkillIcon } from "./SkillChip";
import { loadSkills } from "./skill-store";

const SkillPickerModal = lazy(() => import("./SkillPickerModal"));

const MAX_VISIBLE_CHIPS = 6;

interface OrgSettingRow { key: string; effective: EffectiveSetting }

/**
 * Compact 2-row summary card for personal agent preferences:
 * - Row 1: Work on its own (sleek segmented toggle showing effective state cleanly)
 * - Row 2: Agent skills (positioning, active skill chips with quick turn-off, and lazy SkillPickerModal trigger)
 */
export function SetupPreferences({ agentId }: { agentId: string }) {
  const t = useT();
  const modelsConfigured = useModelsConfigured();
  const workspace = useSession()?.principal?.workspace;
  const admin = administers(workspace?.role);

  const [rule, setRule] = useState<AgentRule>();
  const [catalog, setCatalog] = useState<SkillTemplate[]>([]);
  const [existing, setExisting] = useState<SkillView[]>([]);
  const [personalSkills, setPersonalSkills] = useState(true);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const read = useCallback(async () => {
    const [rules, templates, mine, orgSettings] = await Promise.all([
      callCapability<AgentRule[]>("copilot.policy.get"),
      modelsConfigured ? callCapability<SkillTemplate[]>(skills.templates) : Promise.resolve<SkillTemplate[]>([]),
      modelsConfigured ? callCapability<SkillView[]>(skills.list) : Promise.resolve<SkillView[]>([]),
      admin && modelsConfigured
        ? callCapability<OrgSettingRow[]>("admin.setting.list", { scope: "organization" }).catch(() => [] as OrgSettingRow[])
        : Promise.resolve<OrgSettingRow[]>([]),
    ]);
    setRule(rules.find((entry) => entry.key === PROACTIVE_RULE));
    setCatalog(templates);
    setExisting(mine);
    const personalSetting = orgSettings.find((setting) => setting.key === PERSONAL_SKILLS_SETTING);
    if (personalSetting !== undefined) setPersonalSkills(personalSetting.effective.value !== false);
  }, [admin, modelsConfigured]);

  useEffect(() => {
    if (workspace) void read().catch((failure) => setError(errorText(failure)));
  }, [read, workspace?.id]);

  async function runAction(action: () => Promise<void>) {
    setError("");
    setBusy(true);
    try {
      await action();
      await read();
    } catch (failure) {
      setError(errorText(failure));
      await read().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  async function setProactive(next: boolean) {
    if (!rule || busy || rule.locked) return;
    if (rule.value === next && rule.own === next) return;
    const choice = rule.choices.find((entry) => entry.value === next);
    if (choice && !choice.available) return;
    await runAction(async () => {
      await callCapability("copilot.policy.update", {
        key: rule.key,
        value: next,
        expectedVersion: rule.version,
      });
    });
  }

  async function turnOffSkill(skill: SkillView) {
    await runAction(async () => {
      await callCapability(skills.turnOff, { id: skill.id });
      await loadSkills(true);
    });
  }

  const activeSkills = useMemo(() => existing.filter((skill) => skill.active), [existing]);
  const visibleChips = activeSkills.slice(0, MAX_VISIBLE_CHIPS);
  const overflowCount = Math.max(0, activeSkills.length - visibleChips.length);

  const offChoice = rule?.choices.find((entry) => entry.value === false);
  const onChoice = rule?.choices.find((entry) => entry.value === true);
  const effectiveOn = rule?.value === true;
  const levelText = rule
    ? t(`copilot.rules.level.${rule.level}`, { groups: rule.groups?.join(", ") ?? "" })
    : "";

  return <section className="cp-pref-section" aria-label={t("copilot.setup.preferences.title")}>
    <div className="cp-pref-header">
      <h2>{t("copilot.setup.preferences.title")}</h2>
      <p className="setup-note">{t("copilot.setup.preferences.explain")}</p>
    </div>

    <div className="cp-pref-card">
      {/* Row 1: Work on its own */}
      {rule && <div className="cp-pref-row">
        <div className="cp-pref-info">
          <span className="cp-pref-title">{t("copilot.setup.preferences.proactiveTitle")}</span>
          <p className="cp-pref-desc">{t("copilot.setup.preferences.proactiveDesc")}</p>
          {rule.locked && <p className="cp-pref-meta">
            <Lock size={14} aria-hidden="true"/>
            <span>{t("copilot.rules.locked", { reason: rule.locked.reason })}</span>
          </p>}
          {!rule.locked && rule.overridden && <p className="cp-pref-meta">
            {t("copilot.rules.overridden", { value: t(`copilot.rules.value.${String(rule.own)}`) })}
          </p>}
          {!rule.locked && !rule.overridden && rule.own === undefined && <p className="cp-pref-meta">
            {t("copilot.setup.preferences.inheritedState", {
              value: t(`copilot.rules.value.${String(rule.value)}`),
              level: levelText,
            })}
          </p>}
        </div>

        <div className="cp-segmented" role="radiogroup" aria-label={t("copilot.setup.preferences.personal")}>
          <button
            type="button"
            role="radio"
            aria-checked={!effectiveOn}
            disabled={busy || Boolean(rule.locked) || (offChoice !== undefined && !offChoice.available)}
            title={rule.locked?.reason ?? offChoice?.reason}
            onClick={() => void setProactive(false)}
          >
            {t("copilot.rules.value.false")}
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={effectiveOn}
            disabled={busy || Boolean(rule.locked) || (onChoice !== undefined && !onChoice.available)}
            title={rule.locked?.reason ?? onChoice?.reason}
            onClick={() => void setProactive(true)}
          >
            {t("copilot.rules.value.true")}
          </button>
        </div>
      </div>}

      {/* Row 2: Agent skills */}
      <div className="cp-pref-row cp-pref-row-skills">
        <div className="cp-pref-skills-top">
          <div className="cp-pref-info">
            <span className="cp-pref-title">{t("copilot.setup.preferences.skills")}</span>
            <p className="cp-pref-desc">{t("copilot.setup.preferences.skillsDesc")}</p>
          </div>
          {modelsConfigured && <button
            type="button"
            className="secondary cp-pref-choose"
            disabled={busy}
            onClick={() => setPickerOpen(true)}
          >
            <SlidersHorizontal size={16} aria-hidden="true"/>
            <span>{t("copilot.setup.preferences.chooseSkills")}</span>
          </button>}
        </div>

        {!modelsConfigured ? <p className="cp-pref-meta">{t("copilot.setup.preferences.skillsNoModel")}</p> : <>
          {!personalSkills && <p className="cp-pref-meta">{t("copilot.setup.preferences.skillsOff")}</p>}
          {activeSkills.length > 0 ? <ul className="cp-skill-chips" aria-label={t("copilot.setup.preferences.activeSkills")}>
            {visibleChips.map((skill) => <li key={skill.id} className="cp-skill-chip" data-scope={skill.scope}>
              <SkillIcon size={14}/>
              <span className="cp-skill-chip-name">{skill.name}</span>
              {skill.scope === "organization" && <span className="cp-skill-chip-org">{t("copilot.skillPicker.badge.org")}</span>}
              <button
                type="button"
                className="cp-skill-chip-remove"
                disabled={busy}
                aria-label={t("copilot.setup.preferences.turnOff", { name: skill.name })}
                title={t("copilot.setup.preferences.turnOff", { name: skill.name })}
                onClick={() => void turnOffSkill(skill)}
              >
                <X size={14} aria-hidden="true"/>
              </button>
            </li>)}
            {overflowCount > 0 && <li>
              <button type="button" className="cp-skill-chip cp-skill-chip-more" onClick={() => setPickerOpen(true)}>
                {t("copilot.setup.preferences.moreSkills", { count: overflowCount })}
              </button>
            </li>}
          </ul> : <p className="cp-pref-meta">{t("copilot.setup.preferences.noActiveSkills")}</p>}
        </>}
      </div>
    </div>

    {error && <p role="alert" className="setup-error">{error}</p>}

    {pickerOpen && modelsConfigured && <Suspense fallback={<LoadingBar placement="dialog"/>}>
      <SkillPickerModal
        agentId={agentId}
        existing={existing}
        templates={catalog}
        personalSkillsAllowed={personalSkills}
        onChanged={read}
        onClose={() => setPickerOpen(false)}
      />
    </Suspense>}
  </section>;
}
