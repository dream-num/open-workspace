import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { useEffect, useState } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import type { TimeZoneId } from "@open-workspace/core/localization";
import { appointmentTime } from "./format";
import { todosApi, type RuleProposal, type RuleSettings, type TaskRule, type Todo } from "./todos";

const rules: TaskRule[] = ["weeklyPlan", "organizedMeeting"];
export function PersonalTaskRules() {
  const t = useT(), [settings, setSettings] = useState<RuleSettings>(), [saving, setSaving] = useState(false), [error, setError] = useState<string>();
  useEffect(() => { let live = true; void todosApi.rules().then(s => { if (live) setSettings(s); }, () => {}); return () => { live = false; }; }, []);
  if (!settings) return null;
  async function toggle(rule: TaskRule, checked: boolean) {
    if (!settings) return;
    setSaving(true); setError(undefined);
    try { setSettings(await todosApi.configureRules(checked ? [...settings.enabled, rule] : settings.enabled.filter(x => x !== rule), settings.version)); }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setSaving(false); }
  }
  return <details className="cal-list cal-task-rules"><summary>{t("calendar.tasks.ruleSettings")}</summary>
    {rules.map(rule => <label key={rule}><Checkbox checked={settings.enabled.includes(rule)}
      disabled={saving || !settings.allowed.includes(rule) && !settings.enabled.includes(rule)} onChange={e => void toggle(rule, e.currentTarget.checked)}/>
      <span>{t(`calendar.tasks.rule.${rule}`)}{!settings.allowed.includes(rule) && <small> · {t("calendar.tasks.ruleLimited")}</small>}</span></label>)}
    {error && <p role="alert">{error}</p>}
  </details>;
}

export function TaskRuleActions({ todo, mine, zone, onError, onChanged }: { todo: Todo; mine: boolean; zone: TimeZoneId; onError: (e: unknown) => void; onChanged: () => void }) {
  const t = useT(), locale = useLocale(), [proposal, setProposal] = useState<RuleProposal | null>(), [working, setWorking] = useState(false);
  useEffect(() => { setProposal(undefined); }, [todo.id, todo.version]);
  async function perform(action: () => Promise<unknown>) {
    setWorking(true);
    try { await action(); } catch (error) { onError(error); } finally { setWorking(false); }
  }
  return <>
    {todo.ruleChanges?.map(change => <div className="cal-row" key={change.rule}><span>{t(`calendar.tasks.ruleBy.${change.rule}`, { agent: change.agent.name })}</span>
      {mine && change.canUndo && <button type="button" className="cal-text-button" disabled={working}
        onClick={() => void perform(async () => { await todosApi.undoRule(todo.id, todo.version, change.rule); onChanged(); })}>{t("calendar.tasks.ruleUndo")}</button>}</div>)}
    {mine && !todo.assignedTo && todo.due && (todo.state === "open" || todo.state === "pending") && <div className="cal-row">
      {proposal === undefined && <button type="button" className="cal-text-button" disabled={working}
        onClick={() => void perform(async () => setProposal((await todosApi.suggest(todo.id)).proposal ?? null))}>{t("calendar.tasks.rulePreview")}</button>}
      {proposal === null && <span role="status">{t("calendar.tasks.ruleNone")}</span>}
      {proposal && <><span>{proposal.start && proposal.end ? appointmentTime({ start: proposal.start, end: proposal.end }, zone, locale, true) : t("calendar.tasks.ruleConfirm")}</span>
        <button type="button" className="cal-tonal" disabled={working}
          onClick={() => void perform(async () => { await todosApi.acceptRule(proposal); onChanged(); })}>{t("calendar.tasks.ruleAccept")}</button></>}
    </div>}
  </>;
}
