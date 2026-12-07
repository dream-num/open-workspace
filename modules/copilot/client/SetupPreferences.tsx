import { useCallback, useEffect, useState } from "react";
import { useModelsConfigured, useSession } from "@open-workspace/client-core/account";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { administers } from "@open-workspace/core/organization";
import type { EffectiveSetting, StoredSettingState } from "@open-workspace/core/configuration";
import { PERSONAL_SKILLS_SETTING, skillCapabilities as skills, type SkillTemplate, type SkillView } from "@open-workspace/core/skills";
import { AUTONOMY_RULE, PROACTIVE_RULE, type AgentRule } from "@open-workspace/copilot-contracts";

interface Setting { key: string; options?: string[]; effective: EffectiveSetting; own?: StoredSettingState }
interface Draft { value: string; version: number }
const policyKeys: readonly string[] = [PROACTIVE_RULE, AUTONOMY_RULE];
const chosenValue = (key: string, value: string) => value === "" ? undefined : key === PROACTIVE_RULE ? value === "true" : value;

/** The preview is bound to the workspace and the version which the administrator read. */
function OrganizationLimit({ setting, workspace, refresh }: { setting: Setting; workspace: string; refresh(): Promise<void> }) {
  const t = useT();
  const [choice, setChoice] = useState<Draft>();
  const [preview, setPreview] = useState<EffectiveSetting>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const { key, effective, own } = setting;
  const saved = String(own?.value ?? "");
  const value = (v: unknown) => t(`copilot.rules.value.${String(v)}`);
  const source = (s: EffectiveSetting) => t(`admin.source.${s.source}`);
  const name = t(`copilot.rule.${key.slice("copilot.".length)}`);
  async function apply() {
    if (choice === undefined || !own) return;
    setError(""); setBusy(true);
    const input = { key, value: chosenValue(key, choice.value), expectedVersion: choice.version, expectedWorkspace: workspace };
    try {
      if (preview) {
        await callCapability("admin.setting.change", input);
        setChoice(undefined); setPreview(undefined);
        await refresh();
      } else setPreview(await callCapability<EffectiveSetting>("admin.setting.preview", input));
    } catch (failure) {
      setChoice(undefined); setPreview(undefined); setError(errorText(failure));
      await refresh().catch(() => undefined);
    } finally { setBusy(false); }
  }
  return <div className="cp-field" role="group" aria-label={name}>
    <label htmlFor={`setup-${key}`}>{name}</label>
    <select id={`setup-${key}`} value={choice?.value ?? saved} disabled={busy || !own || Boolean(effective.locked && effective.locked.by !== "organization")}
      onChange={event => { setChoice({ value: event.target.value, version: own!.version }); setPreview(undefined); setError(""); }}>
      <option value="">{t("copilot.setup.preferences.inherit")}</option>
      {(setting.options ?? ["false", "true"]).map(option => <option key={option} value={option}>{value(option)}</option>)}
    </select>
    <p className="setup-note">{t("copilot.setup.preferences.limit", { value: value(effective.value), source: source(effective), version: own?.version ?? 0 })}</p>
    {effective.locked && <p className="setup-note">{t("admin.lockedBy", { layer: t(`admin.layer.${effective.locked.by}`), reason: effective.locked.reason })}</p>}
    {preview && <p role="status">{t("copilot.setup.preferences.preview", { value: value(preview.value), source: source(preview) })}</p>}
    {choice !== undefined && choice.value !== saved && <button type="button" className="secondary" disabled={busy} onClick={() => void apply()}>
      {t(preview ? "copilot.setup.preferences.confirm" : "copilot.setup.preferences.review")}</button>}
    {error && <p role="alert" className="setup-error">{error}</p>}
  </div>;
}

export function SetupPreferences({ agentId }: { agentId: string }) {
  const t = useT();
  const modelsConfigured = useModelsConfigured();
  const workspace = useSession()?.principal?.workspace;
  const admin = administers(workspace?.role);
  const [rule, setRule] = useState<AgentRule>();
  const [catalog, setCatalog] = useState<SkillTemplate[]>([]);
  const [existing, setExisting] = useState<SkillView[]>([]);
  const [settings, setSettings] = useState<Setting[]>([]);
  const [personal, setPersonal] = useState<Draft>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const read = useCallback(async () => {
    const [rules, templates, mine, limits] = await Promise.all([
      callCapability<AgentRule[]>("copilot.policy.get"),
      modelsConfigured ? callCapability<SkillTemplate[]>(skills.templates) : Promise.resolve<SkillTemplate[]>([]),
      modelsConfigured ? callCapability<SkillView[]>(skills.list) : Promise.resolve<SkillView[]>([]),
      admin ? callCapability<Setting[]>("admin.setting.list", { scope: "organization" }) : Promise.resolve([]),
    ]);
    setRule(rules.find(entry => entry.key === PROACTIVE_RULE)); setCatalog(templates.filter(entry => entry.source === "workspace"));
    setExisting(mine); setSettings(limits);
  }, [admin, modelsConfigured]);
  useEffect(() => { if (workspace) void read().catch(failure => setError(errorText(failure))); }, [read, workspace?.id]);
  async function change(action: () => Promise<void>) {
    setError(""); setBusy(true);
    try { await action(); await read(); }
    catch (failure) { setError(errorText(failure)); await read().catch(() => undefined); }
    finally { setBusy(false); }
  }
  const saved = String(rule?.own ?? "");
  const personalSkills = settings.find(setting => setting.key === PERSONAL_SKILLS_SETTING)?.effective.value !== false;
  return <section className="cp-rules" aria-label={t("copilot.setup.preferences.title")}>
    <h2>{t("copilot.setup.preferences.title")}</h2>
    <p className="setup-note">{t("copilot.setup.preferences.explain")}</p>
    {rule && <div className="cp-field">
      <label htmlFor="setup-personal-proactive">{t("copilot.setup.preferences.personal")}</label>
      <select id="setup-personal-proactive" value={personal?.value ?? saved} disabled={busy || Boolean(rule.locked)} onChange={event => setPersonal({ value: event.target.value, version: rule.version })}>
        <option value="">{t("copilot.setup.preferences.inherit")}</option>
        {rule.choices.map(choice => <option key={String(choice.value)} value={String(choice.value)} disabled={!choice.available} title={choice.reason}>{t(`copilot.rules.value.${String(choice.value)}`)}</option>)}
      </select>
      <p className="setup-note">{t("copilot.rules.inEffect", { value: t(`copilot.rules.value.${String(rule.value)}`), level: t(`copilot.rules.level.${rule.level}`, { groups: rule.groups?.join(", ") ?? "" }) })}</p>
      {rule.overridden && <p className="setup-note">{t("copilot.rules.overridden", { value: t(`copilot.rules.value.${String(rule.own)}`) })}</p>}
      {rule.locked && <p className="setup-note">{t("copilot.rules.locked", { reason: rule.locked.reason })}</p>}
      {personal !== undefined && personal.value !== saved && <button type="button" className="secondary" disabled={busy || Boolean(rule.locked)} onClick={() => void change(async () => {
        try { await callCapability("copilot.policy.update", { key: rule.key, value: chosenValue(rule.key, personal.value) ?? null, expectedVersion: personal.version }); }
        finally { setPersonal(undefined); }
      })}>{t("copilot.setup.preferences.savePersonal")}</button>}
    </div>}
    {modelsConfigured && <>
      <h3>{t("copilot.setup.preferences.skills")}</h3>
      {!personalSkills && <p className="setup-note">{t("copilot.setup.preferences.skillsOff")}</p>}
      <ul className="cp-skill-cards">{catalog.map(template => {
        const owned = existing.find(skill => skill.mine && skill.scope === "personal" && skill.template === template.id);
        const on = owned?.state === "on";
        const name = owned?.name ?? t(`copilot.skillTemplate.${template.id}.name`);
        return <li key={template.id} className="cp-skill-card"><strong>{name}</strong><span>{owned?.description ?? t(`copilot.skillTemplate.${template.id}.description`)}</span>
          <button type="button" className="secondary" disabled={busy || (!on && !personalSkills)} onClick={() => void change(async () => {
            // A lost create response, another tab or a later failed turn-on must reuse the same template copy.
            const skill = owned ?? await callCapability<SkillView>(skills.create, { template: template.id }, { idempotencyKey: `setup-skill:${agentId}:${template.id}` });
            await callCapability(on ? skills.turnOff : skills.turnOn, { id: skill.id });
          })}>{t(on ? "copilot.setup.preferences.turnOff" : "copilot.skills.turnOnNamed", { name })}</button>
        </li>;
      })}</ul>
    </>}
    {admin && workspace && <section className="cp-rules" aria-label={t("copilot.setup.preferences.organization")}><h3>{t("copilot.setup.preferences.organization")}</h3>
      {settings.filter(setting => policyKeys.includes(setting.key)).map(setting => <OrganizationLimit key={`${workspace.id}:${setting.key}`} workspace={workspace.id} setting={setting} refresh={read}/>)}
    </section>}
    {error && <p role="alert" className="setup-error">{error}</p>}
  </section>;
}
