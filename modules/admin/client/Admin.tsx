import { Activity, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { frequencies, parseRepeatInterval, repeatIntervalLabel, type Frequency } from "@open-workspace/intl/recurrence";
import { routes } from "@open-workspace/core/api";
import type { ConfigLayer, ConfigValue, EffectiveSetting, GroupExceptionOrder, ServiceDisplay, SettingTranslation, StoredSettingState } from "@open-workspace/core/configuration";
import { departmentCapabilities, type Department } from "@open-workspace/core/departments";
import { FEATURE_SUITES } from "@open-workspace/core/feature-suites";
import { administers, type Group } from "@open-workspace/core/organization";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { isSuiteEnabled, refreshSession, sessionScope, useModelsConfigured, useSession } from "@open-workspace/client-core/account";
import { adminPages, adminSections, useDelegatedAdminScopes } from "@open-workspace/client-core/admin";
import { adminPrivilegeIds } from "@open-workspace/core/admin-roles";
import { aiopsCapabilities, type SettingExplanation } from "@open-workspace/core/aiops";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { useFormFactor } from "@open-workspace/client-core/form-factor";
import { PhoneDrawer } from "@open-workspace/client-core/home/dialogs";
import { PageSurface, SurfaceSearchBox } from "@open-workspace/client-core/frames/PageSurface";
import { pickLocalized, useLocale, useT, type Locale } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { askSecretary, provideAdminSurface } from "@open-workspace/client-core/surface";
import { ArrowLeft, Layers, Lock, Menu, Pencil } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { entries, entryName, Overview, overview, Planned, sectionName, settingsModuleOf, settingsPageOf } from "./console";
import { Navigation, NavigationSection, SectionCard } from "./navigation";
import { IncidentsSummary } from "./incidents";
import { SetupList } from "./setup-list";
import OntologyMappings, { type OntologyFocusRequest } from "./ontology-mappings";
import { knowledgeOcrMode, knowledgeOcrSettings, ontologySuggestionSetting, searchBackendSettings } from "@open-workspace/core/knowledge";
import Indexing from "./indexing";
import KnowledgeConflicts from "./knowledge-conflicts";
import Ontology from "./ontology";
import SearchBackend from "./search-backend";
import "./admin.css";

/*
 * The Admin console, laid out as Google's: Home, then the sections Directory, Devices, Apps, Security, Reporting,
 * Billing and Account (console.tsx). Every module's settings are a page under Apps, drawn as forms from their
 * definitions (ADM-02); the server's own are under Account, shown as its environment set them. Only the
 * organization's are changed here, against the version they were read at (ADM-05). Modules add pages of their own
 * by registering them (platform/client-core/src/admin.ts); what nothing has built yet is shown greyed.
 */

/** A setting as admin.setting.list answers it (modules/admin/server). */
interface Setting {
  key: string; module: string; moduleDisplay?: ServiceDisplay; label: string; description: string; type: string; variable: string;
  repeatInterval?: { fallbackMinutes: string };
  options?: string[]; optionLabels?: Record<string, string>; translations?: Record<string, SettingTranslation>;
  minimum?: number; maximum?: number; default?: ConfigValue;
  scopes: string[]; narrows?: boolean; floor?: boolean; effect: string;
  effective: EffectiveSetting; own?: StoredSettingState;
}

class Refusal extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

async function capability<T>(id: string, input: object): Promise<T> {
  const response = await fetch(routes.capability(id), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), cache: "no-store",
  });
  // Without the workspace server, what answers is not the server, and its answer is not one.
  const body = await response.json().catch(() => ({ code: "internal" }));
  if (!response.ok) throw new Refusal(body.code ?? "internal", body.message ?? response.statusText);
  return body as T;
}

function fieldTranslations(setting: Pick<Setting, "translations">, field: "label" | "description"): Record<string, string> | undefined {
  if (!setting.translations) return undefined;
  const map: Record<string, string> = {};
  for (const [tag, entry] of Object.entries(setting.translations)) {
    if (entry[field] !== undefined) map[tag] = entry[field]!;
  }
  return map;
}

const label = (setting: Setting, locale: Locale) =>
  pickLocalized(setting.label, fieldTranslations(setting, "label"), locale, `admin.setting.${setting.key}.label`);
const description = (setting: Setting, locale: Locale) =>
  pickLocalized(setting.description, fieldTranslations(setting, "description"), locale, `admin.setting.${setting.key}.description`);

function optionLabel(setting: Setting, option: string, locale: Locale) {
  const english = setting.optionLabels?.[option] ?? option;
  const translations: Record<string, string> = {};
  for (const [tag, entry] of Object.entries(setting.translations ?? {})) {
    if (entry.options?.[option] !== undefined) translations[tag] = entry.options[option]!;
  }
  const id = setting.optionLabels?.[option] !== undefined || Object.keys(translations).length > 0
    ? `admin.setting.${setting.key}.option.${option}` : undefined;
  return pickLocalized(english, translations, locale, id);
}

function shown(setting: Setting, value: ConfigValue | undefined, locale: string, t: (id: string, params?: Record<string, string | number>) => string) {
  if (setting.type === "secret") return setting.effective.set ? t("admin.secretSet") : t("admin.secretNotSet");
  if (value === undefined) return t("admin.notSet");
  if (typeof value === "boolean") return value ? t("admin.on") : t("admin.off");
  if (setting.repeatInterval && typeof value === "string") return t("admin.repeat.every", { interval: repeatIntervalLabel(value, locale) });
  if (Array.isArray(value)) return value.length ? value.join(", ") : t("admin.none");
  return setting.type === "enum" ? optionLabel(setting, String(value), locale) : String(value);
}

/** Where a value in effect comes from, as the row says it. */
const sources: Record<ConfigLayer, string> = {
  default: "admin.source.default", file: "admin.source.file", environment: "admin.source.environment",
  department: "admin.source.department", group: "admin.source.group", organization: "admin.source.organization", installation: "admin.source.installation", user: "admin.source.user",
};
/** Who locked a setting, inside a sentence. */
const layers: Record<ConfigLayer, string> = {
  default: "admin.layer.default", file: "admin.layer.file", environment: "admin.layer.environment",
  department: "admin.layer.department", group: "admin.layer.group", organization: "admin.layer.organization", installation: "admin.layer.installation", user: "admin.layer.user",
};

function RepeatIntervalField({ value, disabled, onChange }: { value: string; disabled?: boolean; onChange: (value: string) => void }) {
  const t = useT();
  const [initial] = useState(() => parseRepeatInterval(value));
  const [count, setCount] = useState(String(initial.interval));
  const [unit, setUnit] = useState<Frequency>(initial.freq);
  const change = (amount: string, frequency: Frequency) => {
    setCount(amount);
    setUnit(frequency);
    onChange(amount ? `FREQ=${frequency};INTERVAL=${amount}` : "");
  };
  return <div className="ad-repeat">
    <input className="ad-input" type="number" required min={1} max={100000} step={1} disabled={disabled} aria-label={t("admin.repeat.count")}
      value={count} onChange={event => change(event.target.value, unit)}/>
    <SelectControl className="ad-input" aria-label={t("admin.repeat.unit")} value={unit} disabled={disabled} onChange={event => change(count, event.target.value as Frequency)}>
      {frequencies.map(freq => <option key={freq} value={freq}>{t(`admin.repeat.${freq}`)}</option>)}
    </SelectControl>
  </div>;
}

/** The control a setting's type asks for, holding its text until it is saved. */
function Field({ setting, value, disabled, onChange }: { setting: Setting; value: string; disabled?: boolean; onChange: (value: string) => void }) {
  const t = useT();
  const locale = useLocale();
  const name = label(setting, locale);
  if (setting.repeatInterval) return <RepeatIntervalField value={value} disabled={disabled} onChange={onChange}/>;
  if (setting.type === "boolean") {
    return <label className="ad-switch"><input type="checkbox" disabled={disabled} checked={value === "true"} onChange={(event) => onChange(String(event.target.checked))}/>
      <span>{value === "true" ? t("admin.on") : t("admin.off")}</span></label>;
  }
  if (setting.type === "enum") {
    return <SelectControl className="ad-input" disabled={disabled} aria-label={name} value={value} onChange={(event) => onChange(event.target.value)}>
      {setting.options?.map((option) => <option key={option} value={option}>{optionLabel(setting, option, locale)}</option>)}
    </SelectControl>;
  }
  const kind = setting.type === "integer" || setting.type === "number" ? "number" : setting.type === "secret" ? "password" : setting.type === "url" ? "url" : "text";
  return <input className="ad-input" disabled={disabled} aria-label={name} type={kind} value={value} min={setting.minimum} max={setting.maximum}
    step={setting.type === "integer" ? 1 : "any"} autoComplete="off" placeholder={setting.type === "list" ? t("admin.listHint") : undefined}
    onChange={(event) => onChange(event.target.value)}/>;
}

const asText = (setting: Setting) => {
  const value = setting.own?.value ?? setting.effective.value;
  if (setting.type === "secret" || value === undefined) return setting.type === "boolean" ? "false" : "";
  return Array.isArray(value) ? value.join(", ") : String(value);
};
function fromText(setting: Setting, text: string): unknown {
  if (setting.type === "boolean") return text === "true";
  if (setting.type === "integer" || setting.type === "number") return text.trim() === "" ? undefined : Number(text);
  if (setting.type === "list") return text.split(",").map((item) => item.trim()).filter(Boolean);
  return text;
}

function ExceptionOrderEditor({ settingKey, workspace, groups, groupsById, onSaved }: {
  settingKey: string;
  workspace?: string;
  groups: readonly Group[];
  groupsById: ReadonlyMap<string, string>;
  onSaved: () => void;
}) {
  const t = useT();
  const [order, setOrder] = useState<GroupExceptionOrder>();
  const [groupIds, setGroupIds] = useState<string[]>([]);
  const [picked, setPicked] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let current = true;
    void capability<GroupExceptionOrder>("admin.setting.exception.order.get", { key: settingKey }).then(
      (result) => { if (current) { setOrder(result); setGroupIds(result.groupIds); setError(""); } },
      (failure: unknown) => { if (current) setError(errorText(failure)); },
    );
    return () => { current = false; };
  }, [settingKey]);

  const move = (index: number, delta: -1 | 1) => {
    const next = [...groupIds];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    setGroupIds(next);
    setStatus("");
  };

  const add = () => {
    if (!picked || groupIds.includes(picked)) return;
    setGroupIds([...groupIds, picked]);
    setPicked("");
    setStatus("");
  };

  const remove = (id: string) => {
    setGroupIds(groupIds.filter((item) => item !== id));
    setStatus("");
  };

  async function saveOrder() {
    setBusy(true); setError(""); setStatus("");
    try {
      const saved = await capability<GroupExceptionOrder>("admin.setting.exception.order.set", {
        key: settingKey, groupIds, expectedVersion: order?.version, expectedWorkspace: workspace,
      });
      setOrder(saved);
      setGroupIds(saved.groupIds);
      setStatus(t("admin.exceptionOrderSaved"));
      onSaved();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  const remaining = groups.filter((group) => !groupIds.includes(group.id));

  return <div className="ad-order-box" role="region" aria-label={t("admin.exceptionOrder")}>
    <p className="ad-hint">{t("admin.exceptionOrderLead")}</p>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {status && <p className="ad-hint" role="status">{status}</p>}
    {groupIds.length === 0
      ? <p className="ad-hint">{t("admin.exceptionOrderEmpty")}</p>
      : <ol className="ad-order-list">
          {groupIds.map((id, index) => <li key={id} className="ad-order-item">
            <span className="ad-order-rank">#{index + 1}</span>
            <span>{groupsById.get(id) ?? id}</span>
            <div className="ad-actions">
              <button type="button" className="ad-button" disabled={busy || index === 0} onClick={() => move(index, -1)}>{t("admin.exceptionOrderMoveUp")}</button>
              <button type="button" className="ad-button" disabled={busy || index === groupIds.length - 1} onClick={() => move(index, 1)}>{t("admin.exceptionOrderMoveDown")}</button>
              <button type="button" className="ad-button" disabled={busy} onClick={() => remove(id)}>{t("admin.exceptionOrderRemove")}</button>
            </div>
          </li>)}
        </ol>}
    {remaining.length > 0 && <div className="ad-actions">
      <SelectControl className="ad-input" aria-label={t("admin.exceptionOrderAdd")} value={picked} onChange={(event) => setPicked(event.target.value)}>
        <option value="">{t("admin.exceptionOrderAdd")}</option>
        {remaining.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
      </SelectControl>
      <button type="button" className="ad-button" disabled={!picked || busy} onClick={add}>{t("admin.exceptionOrderAdd")}</button>
    </div>}
    <div className="ad-actions">
      <button type="button" className="ad-button primary" disabled={busy} onClick={() => void saveOrder()}>{t("admin.save")}</button>
    </div>
  </div>;
}

function SettingRow({ setting, onSaved, workspace, departmentId, groupId, departmentsById, groupsById, allGroups, page, onSelect }: {
  setting: Setting;
  onSaved: () => void;
  workspace?: string;
  departmentId?: string;
  groupId?: string;
  departmentsById?: ReadonlyMap<string, string>;
  groupsById?: ReadonlyMap<string, string>;
  allGroups?: readonly Group[];
  page?: string;
  onSelect?: (setting: Setting) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const modelsConfigured = useModelsConfigured();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(() => asText(setting));
  const [lock, setLock] = useState(setting.own?.lock ?? "");
  const [error, setError] = useState<{ code: string; message: string }>();
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<EffectiveSetting & {
    impact?: { evaluated: number; changed: number; sample: { name: string; before: EffectiveSetting; after: EffectiveSetting }[] };
  }>();
  const [history, setHistory] = useState<StoredSettingState[]>();
  const [explanation, setExplanation] = useState<SettingExplanation>();
  const [showOrder, setShowOrder] = useState(false);
  const { effective, own } = setting;
  const localization = setting.module === "localization";
  const scope = departmentId ? "department" : groupId ? "group" : "organization";
  const lockedHere = Boolean(effective.locked) && effective.locked!.by === scope
    && (scope !== "department" || !effective.locked!.departmentId || effective.locked!.departmentId === departmentId)
    && (scope !== "group" || !effective.locked!.groupId || effective.locked!.groupId === groupId);
  const editable = Boolean(own) && setting.scopes.includes(scope) && (!effective.locked || lockedHere);
  const canLock = localization || setting.scopes.includes("group") || setting.scopes.includes("department");
  const kept = Boolean(own && (own.value !== undefined || own.set));
  const targetParams = departmentId ? { departmentId } : groupId ? { groupId } : {};

  async function save(change: { value?: unknown; lock?: string | null }) {
    setBusy(true);
    setError(undefined);
    try {
      await capability("admin.setting.change", { key: setting.key, ...targetParams, ...change, expectedVersion: own?.version ?? 0, expectedWorkspace: workspace });
      setEditing(false);
      onSaved();
    } catch (failure) {
      setError(failure instanceof Refusal ? { code: failure.code, message: failure.message } : { code: "internal", message: errorText(failure) });
    } finally {
      setBusy(false);
    }
  }
  function draft() {
    const value = fromText(setting, text);
    return canLock ? { value: localization && text === asText(setting) && own?.value === undefined ? undefined : value, lock: lock.trim() || null } : { value };
  }
  async function inspect(action: "preview" | "history") {
    setBusy(true); setError(undefined);
    try {
      if (action === "preview") setPreview(await capability<EffectiveSetting>("admin.setting.preview", {
        key: setting.key, ...targetParams, includeImpact: true, expectedVersion: own?.version ?? 0, expectedWorkspace: workspace, ...draft(),
      }));
      else setHistory(await capability<StoredSettingState[]>("admin.setting.history", { key: setting.key, ...targetParams }));
    } catch (failure) {
      setError(failure instanceof Refusal ? failure : { code: "internal", message: errorText(failure) });
    } finally { setBusy(false); }
  }
  const submit = (event: FormEvent) => {
    event.preventDefault();
    // An empty secret field leaves the secret as it is.
    if (setting.type === "secret" && !text) { setEditing(false); return; }
    void save(draft());
  };

  const provenanceLabel = () => {
    if (effective.source === "department" && effective.sourceDepartment) {
      return t("admin.sourceDepartment", { name: departmentsById?.get(effective.sourceDepartment) ?? effective.sourceDepartment });
    }
    if (effective.source === "group" && effective.sourceGroups?.length) {
      const names = effective.sourceGroups.map((id) => groupsById?.get(id) ?? id).join(", ");
      return effective.sourceGroupRank !== undefined
        ? t("admin.sourceGroupRanked", { name: names, rank: effective.sourceGroupRank })
        : t("admin.sourceGroupNamed", { name: names });
    }
    return t(sources[effective.source]);
  };

  const lockLayerLabel = () => {
    if (!effective.locked) return "";
    if (effective.locked.by === "department" && effective.locked.departmentId) {
      return departmentsById?.get(effective.locked.departmentId) ?? t(layers.department);
    }
    if (effective.locked.by === "group" && effective.locked.groupId) {
      return groupsById?.get(effective.locked.groupId) ?? t(layers.group);
    }
    return t(layers[effective.locked.by]);
  };

  async function explainWhy() {
    onSelect?.(setting);
    if (explanation) { setExplanation(undefined); return; }
    setBusy(true);
    setError(undefined);
    try {
      setExplanation(await capability<SettingExplanation>(aiopsCapabilities.explainSetting.id, {
        key: setting.key,
        ...targetParams,
      }));
    } catch (failure) {
      setError(failure instanceof Refusal ? { code: failure.code, message: failure.message } : { code: "internal", message: errorText(failure) });
    } finally {
      setBusy(false);
    }
  }

  return <section className="ad-setting" aria-labelledby={`${setting.key}-label`} data-setting-key={setting.key} onClick={() => onSelect?.(setting)}>
    <div className="ad-setting-head">
      <h3 id={`${setting.key}-label`}>{label(setting, locale)}</h3>
      <p>{description(setting, locale)}</p>
    </div>
    <div className="ad-setting-body">
      {!editing && <>
        <div className="ad-value">{shown(setting, effective.value, locale, t)}</div>
        <div className="ad-source">
          <span>{provenanceLabel()}</span>
          {effective.locked && <span className="ad-locked"><Lock size={16}/>{t("admin.lockedBy", { layer: lockLayerLabel(), reason: effective.locked.reason })}</span>}
          {setting.floor && <span className="ad-floor-badge">{t("admin.safetyFloor")}</span>}
          {setting.narrows && !setting.floor && <span>{t("admin.narrows")}</span>}
          {effective.pending && <span className="ad-pending">{t("admin.pending")}</span>}
          {!setting.scopes.length && <span>{t("admin.deploymentOnly", { variable: setting.variable })}</span>}
          {localization && !own && setting.scopes.length > 0 && <span>{t("admin.deploymentOnly", { variable: setting.variable })}</span>}
          {localization && own && <span>{t("admin.settingVersion", { version: own.version })}</span>}
        </div>
        <div className="ad-actions">
          {editable && <button type="button" className="ad-button" disabled={busy} onClick={() => { onSelect?.(setting); setText(asText(setting)); setLock(own?.lock ?? ""); setError(undefined); setPreview(undefined); setEditing(true); }}>{t("admin.change")}</button>}
          {editable && kept && <button type="button" className="ad-button" disabled={busy} onClick={() => void save({})}>{t("admin.inherit")}</button>}
          {(departmentId || groupId) && <button type="button" className="ad-button" disabled={busy} aria-expanded={Boolean(history)}
            onClick={() => history ? setHistory(undefined) : void inspect("history")}>{t("admin.groupHistory")}</button>}
          {groupId && !setting.floor && allGroups && groupsById && <button type="button" className="ad-button" disabled={busy} aria-expanded={showOrder}
            onClick={() => setShowOrder((previous) => !previous)}>{t("admin.exceptionOrder")}</button>}
          <button type="button" className="ad-button" disabled={busy} aria-expanded={Boolean(explanation)} data-explain-setting={setting.key} onClick={() => void explainWhy()}>
            {t("admin.aiops.explainWhy")}
          </button>
          {modelsConfigured && <button
            type="button"
            className="ad-button"
            data-ask-setting={setting.key}
            onClick={() => {
              onSelect?.(setting);
              askSecretary({
                adminContext: {
                  app: "admin",
                  page: page || setting.module,
                  selectedSettingKey: setting.key,
                  settingSource: effective.source,
                  settingLocked: Boolean(effective.locked),
                  ...(departmentId ? { selectedDepartmentId: departmentId } : {}),
                  ...(groupId ? { selectedGroupId: groupId } : {}),
                },
                surfaceId: typeof window !== "undefined" ? (window.location.hash || "#/admin") : "#/admin",
                prompt: t("admin.aiops.askSecretarySettingPrompt", { key: setting.key }),
              });
            }}
          >
            <AgentEntryMark size={16}/>{t("admin.aiops.askSecretary")}
          </button>}
        </div>
        {explanation && <div className="aiops-explain-box" role="region" aria-label={t("admin.aiops.explainHeading")} data-testid={`explain-setting-${setting.key}`}>
          <strong>{t("admin.aiops.explainSource", { source: explanation.effectiveSource })}</strong>
          {explanation.locked && <span className="ad-locked"><Lock size={16}/>{t("admin.aiops.explainLocked", { layer: explanation.lockLayer ?? explanation.effectiveSource, reason: explanation.lockReason || t("admin.aiops.noReason") })}</span>}
          <p style={{ margin: 0 }}>{explanation.reason}</p>
          {explanation.layers.length > 0 && <ol className="aiops-explain-layers">
            {explanation.layers.map((layer, index) => (
              <li key={`${layer.layer}-${index}`}>
                <strong>{layer.layer}</strong>{layer.scopeId ? ` (${layer.scopeId})` : ""}:{" "}
                {setting.type === "secret"
                  ? (layer.set ? t("admin.secretSet") : t("admin.secretNotSet"))
                  : layer.value === undefined ? t("admin.notSet") : String(layer.value)}
                {layer.lock ? ` · ${t("admin.access.locked")} (${layer.lock})` : ""}
              </li>
            ))}
          </ol>}
        </div>}
        {showOrder && groupId && !setting.floor && allGroups && groupsById && <ExceptionOrderEditor
          settingKey={setting.key} workspace={workspace} groups={allGroups} groupsById={groupsById} onSaved={onSaved}/>}
        {history && (history.length ? <ol>{history.map((change) => <li key={change.version}>
          {t("admin.settingVersion", { version: change.version })} · {change.value === undefined ? t("admin.inherit") : shown(setting, change.value, locale, t)}
          {change.lock && <span> · {change.lock}</span>}
        </li>)}</ol> : <p>{t("admin.noGroupHistory")}</p>)}
      </>}
      {editing && <form className="ad-edit" onSubmit={submit}>
        <Field setting={setting} value={text} disabled={busy} onChange={(value) => { setText(value); setPreview(undefined); }}/>
        {canLock && <label className="ad-hint">{t("admin.settingLockReason")}
          <input className="ad-input" disabled={busy} value={lock} onChange={(event) => { setLock(event.target.value); setPreview(undefined); }}/>
        </label>}
        {setting.type === "secret" && <p className="ad-hint">{t("admin.secretHint")}</p>}
        {preview?.impact && <div className="ad-hint" role="status">
          <strong>{t("admin.policyImpact", { changed: preview.impact.changed, count: preview.impact.evaluated })}</strong>
          {preview.impact.sample.map(({ name, before, after }, i) => <div key={i}>
            {name} · {shown(setting, before.value, locale, t)} {before.locked?.reason} → {shown(setting, after.value, locale, t)} {after.locked?.reason}
          </div>)}
        </div>}
        {preview && <p role="status">{t("admin.previewValue", { value: shown(setting, preview.value, locale, t) })}</p>}
        <div className="ad-actions">
          {(departmentId || groupId || (workspace && canLock && setting.type !== "secret")) && <button type="button" className="ad-button" disabled={busy} onClick={() => void inspect("preview")}>{t("admin.previewGroupPolicy")}</button>}
          <button type="button" className="ad-button" disabled={busy} onClick={() => setEditing(false)}>{t("admin.cancel")}</button>
          <button type="submit" className="ad-button primary" disabled={busy}>{t("admin.save")}</button>
        </div>
      </form>}
      {error && <div className="ad-error" role="alert">
        {error.code === "conflict" ? t("admin.conflict") : error.message}
        {error.code === "conflict" && <button type="button" className="ad-button" onClick={onSaved}>{t("admin.reload")}</button>}
      </div>}
    </div>
  </section>;
}

function DeploymentLanguage() {
  const t = useT();
  const [settings, setSettings] = useState<Setting[]>();
  const [failure, setFailure] = useState<string>();
  useEffect(() => {
    void capability<Setting[]>("admin.setting.list", { scope: "deployment" }).then((answer) => setSettings(answer.filter(({ module }) => module === "localization")))
      .catch(() => setFailure(t("admin.notAdministrator")));
  }, []);
  return <>
    <a className="ad-button" href="#/admin/localization">{t("admin.organizationLanguages")}</a>
    <h1>{t("admin.deploymentLanguages")}</h1>
    {failure ? <p role="alert">{failure}</p> : settings
      ? settings.map((setting) => <SettingRow key={setting.key} setting={setting} onSaved={() => {}}/>)
      : <p role="status">{t("admin.loading")}</p>}
  </>;
}

function ConsoleShell({ app, search, navigation, page, children }: {
  app: AppPageProps["app"]; search?: { label: string; value: string; onChange: (value: string) => void };
  navigation: ReactNode; page: string; children: ReactNode;
}) {
  const t = useT();
  const phone = useFormFactor() === "mobile";
  const [open, setOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const main = useRef<HTMLElement>(null);
  const searching = !!search?.value.trim();
  useLayoutEffect(() => { main.current?.scrollTo(0, 0); }, [page, searching]);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (!phone) setOpen(false); }, [phone]);
  const close = () => { setOpen(false); button.current?.focus(); };
  const nav = navigation && <nav className="ad-nav" aria-label={t("admin.navigation")} onClick={(event) => {
    if (!(event.target as Element).closest("a[href]")) return;
    if (search?.value) search.onChange("");
    if (phone) close();
  }}>{navigation}</nav>;
  return <PageSurface
    mode="workspace"
    app={app}
    className="ph ad-shell"
    barLeading={nav && <button ref={button} type="button" className="ph-icon-button"
      aria-label={t("workspace.mainMenu")} title={t("workspace.mainMenu")} aria-haspopup={phone ? "dialog" : undefined}
      aria-expanded={phone ? open : !collapsed} onClick={() => phone ? setOpen(true) : setCollapsed(!collapsed)}><Menu size={24}/></button>}
    barSearch={search && <SurfaceSearchBox label={search.label} value={search.value} onChange={search.onChange}/>}
    sidebar={!phone && !collapsed ? nav : undefined}
    chrome={{ bodyClassName: "ad-body" }}
    overlays={phone && nav ? <div className="ad-drawer"><PhoneDrawer open={open} onClose={close}>{nav}</PhoneDrawer></div> : undefined}
  >
    <main ref={main} className="ad-main">{children}</main>
  </PageSurface>;
}

function OrganizationConsole({ app, route }: AppPageProps) {
  const t = useT();
  const locale = useLocale();
  const [ontologyRevision, setOntologyRevision] = useState(0);
  const [ontologyExternalRevision, setOntologyExternalRevision] = useState(0);
  const [ontologyFocus, setOntologyFocus] = useState<OntologyFocusRequest>();
  const [settings, setSettings] = useState<Setting[]>();
  const [forbiddenSettings, setForbiddenSettings] = useState(false);
  const [focusedSetting, setFocusedSetting] = useState<Setting>();
  const [failure, setFailure] = useState<string>();
  const [query, setQuery] = useState("");
  const routePath = route.split("?")[0];
  const module = routePath.split("/")[2] ?? "";
  const deploymentLanguages = module === "localization" && routePath.split("/")[3] === "deployment";
  useEffect(() => { setFocusedSetting(undefined); }, [route]);

  const load = useCallback(() => {
    capability<Setting[]>("admin.setting.list", { scope: "organization" })
      .then((answer) => { setSettings(answer); setForbiddenSettings(false); setFailure(undefined); })
      .catch((error: unknown) => {
        const isForbidden = error instanceof Refusal && error.code === "forbidden";
        setForbiddenSettings(isForbidden);
        setFailure(error instanceof Refusal && (error.code === "forbidden" || error.code === "unauthenticated")
          ? t("admin.notAdministrator") : error instanceof Refusal && error.code === "internal" ? t("admin.noServer") : errorText(error));
      });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(load, [load]);

  const displayByModule = useMemo(() => {
    const map = new Map<string, ServiceDisplay>();
    for (const setting of settings ?? []) {
      if (setting.moduleDisplay && !map.has(setting.module)) map.set(setting.module, setting.moduleDisplay);
    }
    return map;
  }, [settings]);
  const moduleName = useCallback((id: string) => {
    const display = displayByModule.get(id);
    const english = display?.name ?? (id ? id[0].toUpperCase() + id.slice(1) : "");
    return pickLocalized(english, display?.translations, locale, `admin.module.${id}`);
  }, [displayByModule, locale]);

  const hasFilesModule = useMemo(() => (settings ?? []).some((setting) => setting.module === "files"), [settings]);
  // The files and drive server modules both belong to Drive in Admin (matching Overview in console.tsx),
  // so group `drive.*` settings under `#/admin/files` instead of rendering two identical "Drive" links.
  const settingGroup = useCallback((id: string) => (id === "drive" && hasFilesModule ? "files" : id), [hasFilesModule]);

  const modules = useMemo(() => {
    const ids = [...new Set((settings ?? []).map((setting) => settingGroup(setting.module)))];
    return ids.sort((left, right) => moduleName(left).localeCompare(moduleName(right), locale));
  }, [settings, locale, moduleName, settingGroup]);
  // A page for the deployment's administrators is not offered to an organization's; pages requiring a model are hidden when none is configured.
  const who = useSession();
  const principal = who?.principal;
  const deployment = Boolean(principal?.scopes.includes("admin"));
  const modelsConfigured = Boolean(who?.modelsConfigured);
  const contributedPages = useMemo(
    () => adminPages().filter((entry) => (deployment || !entry.deployment) && (!entry.requiresModel || modelsConfigured) && (!entry.requiresSuite || isSuiteEnabled(who, entry.requiresSuite))),
    [deployment, modelsConfigured, who],
  );
  const pages = useMemo(() => entries(contributedPages, modules.map((id) => ({ module: id, name: displayByModule.get(id)?.name ?? (id ? id[0].toUpperCase() + id.slice(1) : "") }))), [modules, contributedPages, displayByModule]);
  const words = query.trim().toLowerCase();
  const minuteFallbacks = new Set(settings?.flatMap(setting => setting.repeatInterval ? [setting.repeatInterval.fallbackMinutes] : []));
  const searchSettings = [...Object.values(searchBackendSettings), ...Object.values(knowledgeOcrSettings)];
  const organizationSearchSettings = [searchBackendSettings.enabled, knowledgeOcrSettings.mode, knowledgeOcrSettings.tier, knowledgeOcrSettings.maxMiB];
  const selected = settings?.find(setting => setting.key === knowledgeOcrSettings.mode);
  const legacy = settings?.find(setting => setting.key === knowledgeOcrSettings.enabled);
  const ocrMode = selected ? knowledgeOcrMode(selected.effective, selected.own?.version ?? 0, legacy?.effective.value === true) : "off";
  const remoteSettings = [knowledgeOcrSettings.address, knowledgeOcrSettings.region, knowledgeOcrSettings.credential];
  const ocrFields = [knowledgeOcrSettings.mode, knowledgeOcrSettings.tier, ...remoteSettings];
  const searchVersion = settings?.filter(setting => searchSettings.includes(setting.key)).map(setting => setting.own?.version).join(",");
  const listed = (settings ?? []).filter(({ key }) => {
    if (key === knowledgeOcrSettings.enabled) return false;
    if (key === knowledgeOcrSettings.tier && ocrMode !== "local") return false;
    if (remoteSettings.includes(key)) return deployment && ocrMode === "remote";
    return deployment || organizationSearchSettings.includes(key) || !searchSettings.includes(key);
  }).map(setting => setting === selected && ocrMode !== setting.effective.value && legacy
    ? { ...setting, effective: { ...setting.effective, value: ocrMode, source: legacy.effective.source } } : setting).filter((setting) => words
    ? `${label(setting, locale)} ${description(setting, locale)} ${setting.key}`.toLowerCase().includes(words)
    : settingGroup(setting.module) === settingGroup(module) && !minuteFallbacks.has(setting.key));
  // `#/admin/p/<id>` is a page of the console's own or a module's; `#/admin/<module>` a module's settings.
  const rawPageId = module === "p" ? routePath.split("/")[3] ?? "" : "";
  const pageId = rawPageId === legacyChatOverviewPageId ? settingsPageOf("chat") : rawPageId;
  const routeDeptId = pageId === departmentPageId ? departmentFromRoute(routePath) : undefined;
  const routeGroupId = pageId === groupPageId ? groupFromRoute(routePath) : undefined;
  useEffect(() => provideAdminSurface({
    app: "admin",
    page: pageId || module || "home",
    ...(focusedSetting ? {
      selectedSettingKey: focusedSetting.key,
      settingSource: focusedSetting.effective.source,
      settingLocked: Boolean(focusedSetting.effective.locked),
    } : {}),
    ...(routeDeptId ? { selectedDepartmentId: routeDeptId } : {}),
    ...(routeGroupId ? { selectedGroupId: routeGroupId } : {}),
  }, `#${route}`, "section"), [pageId, module, route, focusedSetting, routeDeptId, routeGroupId]);
  const page = pageId ? pages.find((entry) => entry.id === pageId) : undefined;
  const contributed = pageId ? contributedPages.find((entry) => entry.id === pageId) : undefined;
  const hiddenByNoModel = pageId && !contributed
    ? adminPages().find((entry) => entry.id === pageId && entry.requiresModel && !modelsConfigured && (deployment || !entry.deployment))
    : undefined;
  const hiddenBySuite = pageId && !contributed && !hiddenByNoModel
    ? adminPages().find((entry) => entry.id === pageId && entry.requiresSuite && !isSuiteEnabled(who, entry.requiresSuite) && (deployment || !entry.deployment))
    : undefined;
  const current = page ?? pages.find((entry) => entry.href === `#/admin/${settingGroup(module)}`);
  const name = (entry: (typeof pages)[number]) => {
    if (entry.href === "#/admin/p/contacts.external") return t("admin.nav.sharedContacts");
    return entry.href.startsWith("#/admin/p/") ? entryName(entry) : moduleName(entry.href.split("/")[2]);
  };

  const routeQuery = route.includes("?") ? route.slice(route.indexOf("?")) : "";
  const pageSubpath = routePath.split("/").slice(4).join("/");
  const pageRoute = pageSubpath + routeQuery;
  const full = contributed?.fullPage?.(pageSubpath);
  if (contributed && full) {
    const back = `#/admin/p/${contributed.id}${full.backRoute ? "/" + full.backRoute : ""}`;
    return <div className="ph ad-shell ad-full-page">
      <header className="ad-task-bar"><a href={back} aria-label={t("workspace.back")}><ArrowLeft size={24}/></a>{t(full.title)}</header>
      <main><contributed.Page route={pageRoute}/></main>
    </div>;
  }

  const matches = words ? pages.filter((entry) => name(entry).toLowerCase().includes(words)) : [];
  const navigation = <Navigation key={current?.id} pages={pages} name={name} current={words ? undefined : current} home={!module && !words}/>;
  const nonAdminKnowledgeReview = module === "knowledge" && !words && !pageId && Boolean(principal?.workspace) && !settings && forbiddenSettings;
  return <ConsoleShell app={app} page={routePath} search={{ label: t("admin.searchSettings"), value: query, onChange: setQuery }} navigation={navigation}>
    {failure && (!pageId || words) && !nonAdminKnowledgeReview && <p className="ad-message" role="alert">{failure}</p>}
    {!failure && !settings && (!pageId || words) && <p className="ad-message" role="status">{t("admin.loading")}</p>}
    {nonAdminKnowledgeReview && principal?.workspace && <>
      <h1>{moduleName(module)}</h1>
      <KnowledgeConflicts workspace={principal.workspace.id}/>
    </>}
    {!module && !words && settings && <>
      <h1>{t("admin.welcome")}</h1>
      <p className="ad-lead">{t("admin.lead")}</p>
      <IncidentsSummary/>
      <SetupList/>
      <div className="ad-cards">
        {adminSections.map((section) => <SectionCard key={section} section={section} name={name}
          pages={pages.filter((entry) => entry.section === section)}
          count={(id) => settings.filter((setting) => settingGroup(setting.module) === id).length}/>)}
      </div>
    </>}
    <Activity mode={words ? "hidden" : "visible"}>
      {pageId && (contributed ? <contributed.Page route={pageRoute}/>
        : hiddenByNoModel ? <section className="ad-section" data-testid="admin-no-model-page">
            <h1>{entryName({ id: hiddenByNoModel.id, name: hiddenByNoModel.name, messages: hiddenByNoModel.messages })}</h1>
            <p className="ad-message" role="status">{t("admin.noModelPage.body")}</p>
            <p><a className="ad-button primary" href="#/admin/p/models.ai/connections">{t("admin.noModelPage.action")}</a></p>
          </section>
        : hiddenBySuite ? <section className="ad-section" data-testid="admin-disabled-suite-page">
            <h1>{entryName({ id: hiddenBySuite.id, name: hiddenBySuite.name, messages: hiddenBySuite.messages })}</h1>
            <p className="ad-message" role="status">{t("admin.disabledSuitePage.body", { suite: hiddenBySuite.requiresSuite ?? "" })}</p>
            <p><a className="ad-button primary" href="#/admin/p/workspace.featureSuites">{t("admin.disabledSuitePage.action")}</a></p>
          </section>
        : pageId === overview.id ? <Overview/>
        : page ? <Planned entry={page}/>
        : <p className="ad-message">{t("admin.noPage")}</p>)}
      {/* A module's own settings page: what it contributes, then its settings as the console draws any module's. */}
      {contributed && settings && settingsModuleOf(contributed.id) && settings.filter((setting) => settingGroup(setting.module) === settingsModuleOf(contributed.id) && !contributed.managedSettings?.includes(setting.key) && !minuteFallbacks.has(setting.key))
        .map((setting) => <SettingRow key={`${setting.key}:${setting.own?.version ?? 0}:${JSON.stringify(setting.effective)}`}
          setting={setting} onSaved={load} workspace={principal?.workspace?.id} page={contributed.id} onSelect={setFocusedSetting}/>)}
      {pageId === groupPageId && groupFromRoute(route) && <GroupPolicy key={route} groupId={groupFromRoute(route)!} workspace={principal?.workspace?.id}/>}
      {pageId === departmentPageId && departmentFromRoute(route) && <DepartmentPolicy key={route} departmentId={departmentFromRoute(route)!} workspace={principal?.workspace?.id}/>}
      {deploymentLanguages && <DeploymentLanguage/>}
    </Activity>
    {settings && (words || (!pageId && !deploymentLanguages && module)) && <>
      <h1>{words ? t("admin.searchResults") : moduleName(module)}</h1>
      {matches.length > 0 && <ul className="ad-page-results">
        {matches.map((entry) => <li key={entry.id}><a href={entry.href} onClick={() => setQuery("")}>
          <span>{sectionName(entry.section)}</span>{name(entry)}
        </a></li>)}
      </ul>}
      {module === "localization" && !words && deployment && <div className="ad-actions"><a className="ad-button" href="#/admin/localization/deployment">{t("admin.deploymentLanguages")}</a></div>}
      {module === "knowledge" && !words && principal?.workspace && <div key={principal.workspace.id}>
        {listed.length > 0 && <>
          <nav className="ad-knowledge-jump" aria-label={t("admin.mappings.jump")}>
            <button type="button" className="ad-button" onClick={() => document.getElementById("knowledge-ontology")?.focus()}>
              <Layers size={18}/>{t("admin.ontology.title")}
            </button>
            <button type="button" className="ad-button" onClick={() => document.getElementById("ontology-mappings")?.focus()}>
              <Pencil size={18}/>{t("admin.mappings.edit")}
            </button>
          </nav>
          <Indexing workspace={principal.workspace.id}/><SearchBackend key={searchVersion} deployment={deployment} mode={ocrMode}>
            {ocrFields.flatMap(key => listed.filter(setting => setting.key === key))
              .map(setting => <SettingRow key={setting.key + ":" + setting.own?.version} setting={setting} onSaved={load}
                workspace={principal.workspace?.id} page={module} onSelect={setFocusedSetting}/>)}
          </SearchBackend>
          <Ontology
            workspace={principal.workspace.id}
            revision={ontologyRevision}
            onOpenMapping={(termId, kind, createFromSource) => setOntologyFocus((prev) => ({ termId, kind, ...(createFromSource ? { createFromSource } : {}), seq: (prev?.seq ?? 0) + 1 }))}
            onDraftCreated={(rev) => { setOntologyRevision(rev); setOntologyExternalRevision(rev); }}
          />
          <OntologyMappings
            workspace={principal.workspace.id}
            onPublished={setOntologyRevision}
            suggestions={settings.some(setting => setting.key === ontologySuggestionSetting && setting.effective.value === true)}
            focusRequest={ontologyFocus}
            externalRevision={ontologyExternalRevision}
          />
        </>}
        <KnowledgeConflicts workspace={principal.workspace.id}/>
      </div>}
      {module === "workspace" && !words && <p className="ad-lead">{t("admin.serverLead")}</p>}
      {listed.length ? listed.filter(({ key }) => module !== "knowledge" || words || !ocrFields.includes(key))
        .map((setting) => <SettingRow key={`${setting.key}:${setting.own?.version ?? 0}:${JSON.stringify(setting.effective)}`}
        setting={setting} onSaved={load} workspace={principal?.workspace?.id} page={module || "settings"} onSelect={setFocusedSetting}/>)
        : !matches.length && <p className="ad-message">{t("admin.noSettings")}</p>}
    </>}
  </ConsoleShell>;
}

const groupPath = "/admin/p/organization.groups";
const groupPageId = groupPath.slice("/admin/p/".length);
const departmentPath = "/admin/p/organization.units";
const departmentPageId = departmentPath.slice("/admin/p/".length);
const orgChartPath = "/admin/p/organization.orgchart";
const orgChartPageId = orgChartPath.slice("/admin/p/".length);
const legacyChatOverviewPath = "/admin/p/chat.overview";
const legacyChatOverviewPageId = legacyChatOverviewPath.slice("/admin/p/".length);
const rolesPageId = "console.roles";
const auditPageId = "console.audit";
const alertsPageId = "console.alerts";

function segmentAfter(route: string, prefix: string) {
  if (!route.startsWith(prefix + "/")) return undefined;
  const encoded = route.slice(prefix.length + 1);
  if (!encoded || encoded.includes("/")) return undefined;
  try { return decodeURIComponent(encoded); } catch { return undefined; }
}

const groupFromRoute = (route: string) => segmentAfter(route, groupPath);
const departmentFromRoute = (route: string) => segmentAfter(route, departmentPath);

function DepartmentPolicy({ departmentId, workspace }: { departmentId: string; workspace?: string }) {
  const t = useT();
  const locale = useLocale();
  const [settings, setSettings] = useState<Setting[]>();
  const [departments, setDepartments] = useState<Department[]>([]);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    void Promise.all([
      capability<Setting[]>("admin.setting.list", { scope: "department", departmentId }),
      capability<{ departments: Department[] }>(departmentCapabilities.list.id, { includeArchived: true }).catch(() => ({ departments: [] as Department[] })),
    ]).then(
      ([result, deptAnswer]) => {
        if (current) { setSettings(result); setDepartments(deptAnswer.departments); setError(""); }
      },
      (failure: unknown) => {
        if (current) { setSettings(undefined); setError(errorText(failure)); }
      },
    );
    return () => { current = false; };
  }, [departmentId, revision]);

  const departmentsById = useMemo(
    () => new Map(departments.map((dept) => [dept.id, dept.displayPath ?? dept.name])),
    [departments],
  );
  const words = filter.trim().toLowerCase();
  const filtered = (settings ?? []).filter((setting) => !words
    || `${label(setting, locale)} ${description(setting, locale)} ${setting.key}`.toLowerCase().includes(words));

  return <section className="ad-policy-section" aria-label={t("admin.departmentPolicies")}>
    <h2>{t("admin.departmentPolicies")}</h2>
    <p className="ad-lead">{t("admin.departmentPoliciesLead")}</p>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {settings && <div className="ad-policy-filter">
      <input type="search" className="ad-input" aria-label={t("admin.filterPolicies")} placeholder={t("admin.filterPolicies")}
        value={filter} onChange={(event) => setFilter(event.target.value)}/>
    </div>}
    {filtered.map((setting) => <SettingRow key={setting.key}
      setting={setting} workspace={workspace} departmentId={departmentId} departmentsById={departmentsById}
      onSaved={() => setRevision((previous) => previous + 1)}/>)}
  </section>;
}

function GroupPolicy({ groupId, workspace }: { groupId: string; workspace?: string }) {
  const t = useT();
  const [settings, setSettings] = useState<Setting[]>();
  const [groups, setGroups] = useState<Group[]>([]);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    void Promise.all([
      capability<Setting[]>("admin.setting.list", { scope: "group", groupId }),
      capability<Group[]>("organization.group.list", {}).catch(() => [] as Group[]),
    ]).then(
      ([result, allGroups]) => { if (current) { setSettings(result); setGroups(allGroups); setError(""); } },
      (failure: unknown) => { if (current) { setSettings(undefined); setError(errorText(failure)); } },
    );
    return () => { current = false; };
  }, [groupId, revision]);

  const groupsById = useMemo(
    () => new Map(groups.map((group) => [group.id, group.name])),
    [groups],
  );

  return <section className="ad-policy-section" aria-label={t("admin.groupPolicies")}>
    <h2>{t("admin.groupPolicies")}</h2>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {settings?.map((setting) => <SettingRow key={setting.key}
      setting={setting} workspace={workspace} groupId={groupId} groupsById={groupsById} allGroups={groups}
      onSaved={() => setRevision((previous) => previous + 1)}/>)}
  </section>;
}

function DelegatedConsole({ app, route, identity, workspace }: AppPageProps & { identity?: string; workspace?: string }) {
  const t = useT();
  const who = useSession();
  const modelsConfigured = useModelsConfigured();
  const governanceEnabled = isSuiteEnabled(who, FEATURE_SUITES.decisionsGovernance);
  const grants = useDelegatedAdminScopes(identity, route);
  const scopes = grants?.scopes ?? [];
  const roleAssignments = grants?.roleAssignments ?? [];
  const privileges = useMemo(
    () => new Set([
      ...scopes.flatMap((scope) => scope.privileges),
      ...roleAssignments.flatMap((assignment) => assignment.effectivePrivileges ?? []),
    ]),
    [scopes, roleAssignments],
  );
  const orgWidePrivileges = useMemo(
    () => new Set(
      roleAssignments
        .filter((assignment) => assignment.scopeKind === "organization")
        .flatMap((assignment) => assignment.effectivePrivileges ?? []),
    ),
    [roleAssignments],
  );
  const deptPage = adminPages().find((page) => page.id === departmentPageId);
  const orgChartPage = adminPages().find((page) => page.id === orgChartPageId);
  const orgRolesPath = "/admin/p/organization.orgRoles";
  const orgRolesPageId = orgRolesPath.slice("/admin/p/".length);
  const orgRolesPage = adminPages().find((page) => page.id === orgRolesPageId);
  const decisionRightsPageId = "authorization.decisionRights";
  const decisionRightsPage = adminPages().find((page) => page.id === decisionRightsPageId);
  const decisionsAppsPageId = "/admin/p/decisions.apps".slice("/admin/p/".length);
  const decisionsAppsPage = adminPages().find((page) => page.id === decisionsAppsPageId);
  const decisionsReportingPageId = "/admin/p/decisions.reporting".slice("/admin/p/".length);
  const decisionsReportingPage = adminPages().find((page) => page.id === decisionsReportingPageId);
  const accessReviewPath = "/admin/p/organization.accessReview";
  const accessReviewPageId = accessReviewPath.slice("/admin/p/".length);
  const accessReviewPage = adminPages().find((page) => page.id === accessReviewPageId);
  const rolesPage = adminPages().find((page) => page.id === rolesPageId);
  const auditPage = adminPages().find((page) => page.id === auditPageId);
  const alertsPage = adminPages().find((page) => page.id === alertsPageId);
  const dataSyncPageId = "/admin/p/automation.datasync".slice("/admin/p/".length);
  const dataSyncPage = adminPages().find((page) => page.id === dataSyncPageId);
  const modelsAiPageId = "/admin/p/models.ai".slice("/admin/p/".length);
  const modelsAiPage = adminPages().find((page) => page.id === modelsAiPageId);
  const modelsDisclosurePageId = "/admin/p/models.disclosure".slice("/admin/p/".length);
  const modelsDisclosurePage = adminPages().find((page) => page.id === modelsDisclosurePageId);
  const modelsProcessesPageId = "/admin/p/models.processes".slice("/admin/p/".length);
  const modelsProcessesPage = adminPages().find((page) => page.id === modelsProcessesPageId);
  const copilotAgentsPageId = "/admin/p/copilot.agents".slice("/admin/p/".length);
  const copilotAgentsPage = adminPages().find((page) => page.id === copilotAgentsPageId);
  const notificationsSettingsPageId = "/admin/p/notifications.settings".slice("/admin/p/".length);
  const notificationsSettingsPage = adminPages().find((page) => page.id === notificationsSettingsPageId);
  const calendarSettingsPageId = "/admin/p/calendar.settings".slice("/admin/p/".length);
  const calendarSettingsPage = adminPages().find((page) => page.id === calendarSettingsPageId);
  const normalized = route.split("?")[0].replace(/\/$/, "");
  const routeQuery = route.includes("?") ? route.slice(route.indexOf("?")) : "";
  const isKnowledgeConflictsRoute = normalized === "/admin/knowledge" && Boolean(identity && workspace);
  const pageId = normalized.startsWith("/admin/p/") ? normalized.split("/")[3] ?? "" : "";
  const pageRoute = (normalized.startsWith("/admin/p/") ? normalized.split("/").slice(4).join("/") : "") + routeQuery;

  const canOpenRoles = (privileges.has("adminscopes.manage") || privileges.has(adminPrivilegeIds.adminRolesManage)) && Boolean(rolesPage);
  const canOpenOrgRoles = privileges.has(adminPrivilegeIds.organizationRolesManage) && Boolean(orgRolesPage);
  const hasDecisionRightsPrivilege = privileges.has(adminPrivilegeIds.authorizationDecisionRightsManage) && Boolean(decisionRightsPage);
  const canOpenDecisionRights = governanceEnabled && hasDecisionRightsPrivilege;
  const hasDecisionsAppsPrivilege = orgWidePrivileges.has(adminPrivilegeIds.adminDecisionsManage) && Boolean(decisionsAppsPage);
  const canOpenDecisionsApps = governanceEnabled && hasDecisionsAppsPrivilege;
  const hasDecisionsReportingPrivilege = (
    orgWidePrivileges.has(adminPrivilegeIds.adminDecisionsManage)
    || orgWidePrivileges.has(adminPrivilegeIds.adminReportsRead)
  ) && Boolean(decisionsReportingPage);
  const canOpenDecisionsReporting = governanceEnabled && hasDecisionsReportingPrivilege;
  const canOpenAccessReview = (orgWidePrivileges.has(adminPrivilegeIds.authorizationReviewRead) || orgWidePrivileges.has(adminPrivilegeIds.auditRead)) && Boolean(accessReviewPage);
  const canOpenAudit = (privileges.has("reports.read") || privileges.has(adminPrivilegeIds.auditRead) || privileges.has(adminPrivilegeIds.adminReportsRead)) && Boolean(auditPage);
  // Cover ALL 10 AIOps incident domain privileges plus incidents/emergency-stop management (Part O.6).
  const canOpenAlerts = (
    orgWidePrivileges.has(adminPrivilegeIds.adminIncidentsManage)
    || orgWidePrivileges.has(adminPrivilegeIds.adminEmergencyStopManage)
    || orgWidePrivileges.has(adminPrivilegeIds.adminSecurityManage)
    || orgWidePrivileges.has(adminPrivilegeIds.mailPolicyManage)
    || orgWidePrivileges.has(adminPrivilegeIds.adminStorageManage)
    || orgWidePrivileges.has(adminPrivilegeIds.adminTasksManage)
    || orgWidePrivileges.has(adminPrivilegeIds.modelsConnectionsManage)
    || orgWidePrivileges.has(adminPrivilegeIds.adminRetentionManage)
    || orgWidePrivileges.has(adminPrivilegeIds.automationConnectionsManage)
    || orgWidePrivileges.has(adminPrivilegeIds.workspaceServicesManage)
    || orgWidePrivileges.has(adminPrivilegeIds.adminSetupManage)
  ) && Boolean(alertsPage);
  const canOpenDataSync = (privileges.has("departments.connections") || privileges.has("departments.nodeGrants") || privileges.has(adminPrivilegeIds.automationConnectionsManage)) && Boolean(dataSyncPage);
  const canOpenModelsAi = (
    orgWidePrivileges.has(adminPrivilegeIds.modelsConnectionsManage)
    || orgWidePrivileges.has(adminPrivilegeIds.modelsBudgetManage)
    || orgWidePrivileges.has(adminPrivilegeIds.modelsLearningManage)
    || orgWidePrivileges.has(adminPrivilegeIds.modelsAssetsManage)
    || orgWidePrivileges.has(adminPrivilegeIds.modelsTraceRead)
  ) && Boolean(modelsAiPage);
  const canOpenModelsDisclosure = orgWidePrivileges.has(adminPrivilegeIds.modelsDisclosureManage) && Boolean(modelsDisclosurePage);
  const hasModelsProcessesPrivilege = (
    orgWidePrivileges.has(adminPrivilegeIds.modelsProcessManage)
    || orgWidePrivileges.has(adminPrivilegeIds.modelsReleasePromote)
    || orgWidePrivileges.has(adminPrivilegeIds.modelsTraceRead)
  ) && Boolean(modelsProcessesPage);
  const canOpenModelsProcesses = hasModelsProcessesPrivilege
    && (!modelsProcessesPage?.requiresModel || modelsConfigured)
    && (!modelsProcessesPage?.requiresSuite || isSuiteEnabled(who, modelsProcessesPage.requiresSuite));
  const hasCopilotAgentsPrivilege = (
    privileges.has(adminPrivilegeIds.copilotAgentsManage)
    || orgWidePrivileges.has(adminPrivilegeIds.adminSettingsManage)
  ) && Boolean(copilotAgentsPage);
  const canOpenCopilotAgents = hasCopilotAgentsPrivilege
    && (!copilotAgentsPage?.requiresModel || modelsConfigured)
    && (!copilotAgentsPage?.requiresSuite || isSuiteEnabled(who, copilotAgentsPage.requiresSuite));
  const canOpenNotificationsSettings = orgWidePrivileges.has(adminPrivilegeIds.notificationsAttentionAdmin) && Boolean(notificationsSettingsPage);
  const canOpenCalendarSettings = orgWidePrivileges.has(adminPrivilegeIds.calendarProvidersManage) && Boolean(calendarSettingsPage);
  const canEditPolicies = privileges.has("settings.department") || privileges.has(adminPrivilegeIds.chatPolicyManage) || privileges.has(adminPrivilegeIds.adminSettingsManage);
  const hasAnyGrant = scopes.length > 0 || roleAssignments.length > 0;

  const defaultPageId = scopes.length > 0 || privileges.has("departments.manage") || privileges.has("people.manage") || canEditPolicies
    ? departmentPageId
    : canOpenAlerts ? alertsPageId
    : canOpenModelsAi ? modelsAiPageId
    : canOpenModelsDisclosure ? modelsDisclosurePageId
    : canOpenModelsProcesses ? modelsProcessesPageId
    : canOpenCopilotAgents ? copilotAgentsPageId
    : canOpenNotificationsSettings ? notificationsSettingsPageId
    : canOpenCalendarSettings ? calendarSettingsPageId
    : canOpenAudit ? auditPageId
    : canOpenAccessReview ? accessReviewPageId
    : canOpenRoles ? rolesPageId
    : canOpenOrgRoles ? orgRolesPageId
    : canOpenDecisionRights ? decisionRightsPageId
    : canOpenDataSync ? dataSyncPageId
    : departmentPageId;
  const activePageId = pageId || defaultPageId;
  const selectedDeptId = activePageId === departmentPageId ? departmentFromRoute(normalized) : undefined;

  useEffect(() => provideAdminSurface({
    app: "admin",
    page: activePageId || "home",
    ...(selectedDeptId ? { selectedDepartmentId: selectedDeptId } : {}),
  }, `#${route}`, "section"), [activePageId, selectedDeptId, route]);

  const hasAppsNav = canOpenDataSync || canOpenModelsAi || canOpenModelsDisclosure || canOpenCopilotAgents || canOpenNotificationsSettings || canOpenCalendarSettings || canOpenDecisionsApps;
  const hasReportingNav = canOpenAudit || canOpenModelsProcesses || canOpenDecisionsReporting;

  const navigation = hasAnyGrant && <>
    {deptPage && <NavigationSection section="directory">
      <a href={`#${departmentPath}`} aria-current={activePageId === departmentPageId ? "page" : undefined}>{t("organization.departments.title")}</a>
      {orgChartPage && <a href={`#${orgChartPath}`} aria-current={activePageId === orgChartPageId ? "page" : undefined}>{t("organization.orgchart.title")}</a>}
      {canOpenOrgRoles && <a href={`#/admin/p/${orgRolesPageId}`} aria-current={activePageId === orgRolesPageId ? "page" : undefined}>{t("organization.orgRoles.title")}</a>}
      {canOpenDecisionRights && <a href={`#/admin/p/${decisionRightsPageId}`} aria-current={activePageId === decisionRightsPageId ? "page" : undefined}>{t("admin.admin.authorization.decisionRights.name")}</a>}
    </NavigationSection>}
    {hasAppsNav && <NavigationSection section="apps">
      {canOpenDataSync && <a href={`#/admin/p/${dataSyncPageId}`} aria-current={activePageId === dataSyncPageId ? "page" : undefined}>{t("admin.dataSync.title")}</a>}
      {canOpenModelsAi && modelsAiPage && <a href={`#/admin/p/${modelsAiPageId}`} aria-current={activePageId === modelsAiPageId ? "page" : undefined}>{entryName({ id: modelsAiPage.id, name: modelsAiPage.name, messages: modelsAiPage.messages })}</a>}
      {canOpenModelsDisclosure && modelsDisclosurePage && <a href={`#/admin/p/${modelsDisclosurePageId}`} aria-current={activePageId === modelsDisclosurePageId ? "page" : undefined}>{entryName({ id: modelsDisclosurePage.id, name: modelsDisclosurePage.name, messages: modelsDisclosurePage.messages })}</a>}
      {canOpenCopilotAgents && copilotAgentsPage && <a href={`#/admin/p/${copilotAgentsPageId}`} aria-current={activePageId === copilotAgentsPageId ? "page" : undefined}>{entryName({ id: copilotAgentsPage.id, name: copilotAgentsPage.name, messages: copilotAgentsPage.messages })}</a>}
      {canOpenNotificationsSettings && notificationsSettingsPage && <a href={`#/admin/p/${notificationsSettingsPageId}`} aria-current={activePageId === notificationsSettingsPageId ? "page" : undefined}>{entryName({ id: notificationsSettingsPage.id, name: notificationsSettingsPage.name, messages: notificationsSettingsPage.messages })}</a>}
      {canOpenCalendarSettings && calendarSettingsPage && <a href={`#/admin/p/${calendarSettingsPageId}`} aria-current={activePageId === calendarSettingsPageId ? "page" : undefined}>{entryName({ id: calendarSettingsPage.id, name: calendarSettingsPage.name, messages: calendarSettingsPage.messages })}</a>}
      {canOpenDecisionsApps && decisionsAppsPage && <a href={`#/admin/p/${decisionsAppsPageId}`} aria-current={activePageId === decisionsAppsPageId ? "page" : undefined}>{t("admin.admin.decisions.apps.name")}</a>}
    </NavigationSection>}
    {canOpenRoles && <NavigationSection section="account">
      <a href={`#/admin/p/${rolesPageId}`} aria-current={activePageId === rolesPageId ? "page" : undefined}>{t("organization.roles.title")}</a>
    </NavigationSection>}
    {(canOpenAccessReview || canOpenAlerts) && <NavigationSection section="security">
      {canOpenAlerts && <a href={`#/admin/p/${alertsPageId}`} aria-current={activePageId === alertsPageId ? "page" : undefined}>{t("admin.alerts.title")}</a>}
      {canOpenAccessReview && <a href={`#/admin/p/${accessReviewPageId}`} aria-current={activePageId === accessReviewPageId ? "page" : undefined}>{t("organization.accessReview.title")}</a>}
    </NavigationSection>}
    {hasReportingNav && <NavigationSection section="reporting">
      {canOpenAudit && <a href={`#/admin/p/${auditPageId}`} aria-current={activePageId === auditPageId ? "page" : undefined}>{t("admin.audit.title")}</a>}
      {canOpenDecisionsReporting && decisionsReportingPage && <a href={`#/admin/p/${decisionsReportingPageId}`} aria-current={activePageId === decisionsReportingPageId ? "page" : undefined}>{t("admin.admin.decisions.reporting.name")}</a>}
      {canOpenModelsProcesses && modelsProcessesPage && <a href={`#/admin/p/${modelsProcessesPageId}`} aria-current={activePageId === modelsProcessesPageId ? "page" : undefined}>{entryName({ id: modelsProcessesPage.id, name: modelsProcessesPage.name, messages: modelsProcessesPage.messages })}</a>}
    </NavigationSection>}
  </>;

  const allowedPage = activePageId === departmentPageId ? deptPage
    : activePageId === orgChartPageId ? orgChartPage
    : activePageId === orgRolesPageId && canOpenOrgRoles ? orgRolesPage
    : activePageId === decisionRightsPageId && canOpenDecisionRights ? decisionRightsPage
    : activePageId === alertsPageId && canOpenAlerts ? alertsPage
    : activePageId === accessReviewPageId && canOpenAccessReview ? accessReviewPage
    : activePageId === dataSyncPageId && canOpenDataSync ? dataSyncPage
    : activePageId === modelsAiPageId && canOpenModelsAi ? modelsAiPage
    : activePageId === modelsDisclosurePageId && canOpenModelsDisclosure ? modelsDisclosurePage
    : activePageId === modelsProcessesPageId && canOpenModelsProcesses ? modelsProcessesPage
    : activePageId === copilotAgentsPageId && canOpenCopilotAgents ? copilotAgentsPage
    : activePageId === notificationsSettingsPageId && canOpenNotificationsSettings ? notificationsSettingsPage
    : activePageId === calendarSettingsPageId && canOpenCalendarSettings ? calendarSettingsPage
    : activePageId === decisionsAppsPageId && canOpenDecisionsApps ? decisionsAppsPage
    : activePageId === decisionsReportingPageId && canOpenDecisionsReporting ? decisionsReportingPage
    : activePageId === rolesPageId && canOpenRoles ? rolesPage
    : activePageId === auditPageId && canOpenAudit ? auditPage
    : undefined;

  const hiddenByNoModel = !allowedPage && !modelsConfigured && (
    (activePageId === modelsProcessesPageId && hasModelsProcessesPrivilege && modelsProcessesPage)
    || (activePageId === copilotAgentsPageId && hasCopilotAgentsPrivilege && copilotAgentsPage)
    || undefined
  );
  const hiddenBySuite = !allowedPage && !hiddenByNoModel && (
    (activePageId === modelsProcessesPageId && hasModelsProcessesPrivilege && modelsProcessesPage?.requiresSuite && !isSuiteEnabled(who, modelsProcessesPage.requiresSuite) && modelsProcessesPage)
    || (activePageId === copilotAgentsPageId && hasCopilotAgentsPrivilege && copilotAgentsPage?.requiresSuite && !isSuiteEnabled(who, copilotAgentsPage.requiresSuite) && copilotAgentsPage)
    || (activePageId === decisionRightsPageId && hasDecisionRightsPrivilege && decisionRightsPage?.requiresSuite && !isSuiteEnabled(who, decisionRightsPage.requiresSuite) && decisionRightsPage)
    || (activePageId === decisionsAppsPageId && hasDecisionsAppsPrivilege && decisionsAppsPage?.requiresSuite && !isSuiteEnabled(who, decisionsAppsPage.requiresSuite) && decisionsAppsPage)
    || (activePageId === decisionsReportingPageId && hasDecisionsReportingPrivilege && decisionsReportingPage?.requiresSuite && !isSuiteEnabled(who, decisionsReportingPage.requiresSuite) && decisionsReportingPage)
    || undefined
  );

  return <ConsoleShell app={app} page={activePageId} navigation={navigation}>
    {isKnowledgeConflictsRoute && workspace ? <>
      <h1>{t("admin.conflicts.title")}</h1>
      <KnowledgeConflicts workspace={workspace}/>
    </> : identity && !grants ? <p role="status">{t("admin.loading")}</p>
      : hiddenByNoModel ? <section className="ad-section" data-testid="admin-no-model-page">
          <h1>{entryName({ id: hiddenByNoModel.id, name: hiddenByNoModel.name, messages: hiddenByNoModel.messages })}</h1>
          <p className="ad-message" role="status">{t("admin.noModelPage.body")}</p>
          {canOpenModelsAi && <p><a className="ad-button primary" href="#/admin/p/models.ai/connections">{t("admin.noModelPage.action")}</a></p>}
        </section>
      : hiddenBySuite ? <section className="ad-section" data-testid="admin-disabled-suite-page">
          <h1>{entryName({ id: hiddenBySuite.id, name: hiddenBySuite.name, messages: hiddenBySuite.messages })}</h1>
          <p className="ad-message" role="status">{t("admin.disabledSuitePage.body", { suite: hiddenBySuite.requiresSuite ?? "" })}</p>
        </section>
      : !hasAnyGrant || !allowedPage ? <p role="alert">{t("admin.noGroupAccess")}</p>
      : <>
          <allowedPage.Page route={pageRoute} delegatedScopes={scopes} roleAssignments={roleAssignments}/>
          {activePageId === departmentPageId && selectedDeptId && canEditPolicies
            && <DepartmentPolicy key={selectedDeptId} departmentId={selectedDeptId} workspace={workspace}/>}
        </>}
  </ConsoleShell>;
}

export default function Admin(props: AppPageProps) {
  const who = useSession();
  const t = useT();
  useEffect(() => { void refreshSession(); }, []);
  if (who === undefined) return <PageSurface mode="workspace" app={props.app} className="ph ad-shell"><p role="status">{t("admin.loading")}</p></PageSurface>;
  const principal = who?.principal;
  if (!who || principal?.scopes.includes("admin") || administers(principal?.workspace?.role))
    return <OrganizationConsole key={principal?.workspace?.id} {...props}/>;
  const workspace = principal?.workspace;
  const identity = workspace?.role !== "guest" ? sessionScope(who) : undefined;
  return <DelegatedConsole key={identity} {...props} identity={identity} workspace={workspace?.id}/>;
}
