import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type FormEvent, type ReactNode } from "react";
import { frequencies, parseRepeatInterval, repeatIntervalLabel, type Frequency } from "@open-workspace/intl/recurrence";
import { routes } from "@open-workspace/core/api";
import type { ConfigLayer, ConfigValue, EffectiveSetting, ServiceDisplay, SettingTranslation, StoredSettingState } from "@open-workspace/core/configuration";
import { administers } from "@open-workspace/core/organization";
import { useAdministeredGroups } from "@open-workspace/client-core/group-administration";
import { sessionScope, useSession } from "@open-workspace/client-core/account";
import { adminPages, adminSections } from "@open-workspace/client-core/admin";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { useFormFactor } from "@open-workspace/client-core/form-factor";
import { PhoneDrawer } from "@open-workspace/client-core/home/dialogs";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { pickLocalized, useLocale, useT, type Locale } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { ArrowLeft, House, Lock, Menu } from "@open-workspace/client-core/ui/icons";
import { entries, entryName, Overview, overview, Planned, sectionName, settingsModuleOf } from "./console";
import { SetupList } from "./setup-list";
import OntologyMappings from "./ontology-mappings";
import { knowledgeOcrSettings, ontologySuggestionSetting, searchBackendSettings } from "@open-workspace/core/knowledge";
import Indexing from "./indexing";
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
  scopes: string[]; narrows?: boolean; effect: string;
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
  group: "admin.source.group", organization: "admin.source.organization", installation: "admin.source.installation", user: "admin.source.user",
};
/** Who locked a setting, inside a sentence. */
const layers: Record<ConfigLayer, string> = {
  default: "admin.layer.default", file: "admin.layer.file", environment: "admin.layer.environment",
  group: "admin.layer.group", organization: "admin.layer.organization", installation: "admin.layer.installation", user: "admin.layer.user",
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
    <select className="ad-input" aria-label={t("admin.repeat.unit")} value={unit} disabled={disabled} onChange={event => change(count, event.target.value as Frequency)}>
      {frequencies.map(freq => <option key={freq} value={freq}>{t(`admin.repeat.${freq}`)}</option>)}
    </select>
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
    return <select className="ad-input" disabled={disabled} aria-label={name} value={value} onChange={(event) => onChange(event.target.value)}>
      {setting.options?.map((option) => <option key={option} value={option}>{optionLabel(setting, option, locale)}</option>)}
    </select>;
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

function SettingRow({ setting, onSaved, workspace, groupId }: { setting: Setting; onSaved: () => void; workspace?: string; groupId?: string }) {
  const t = useT();
  const locale = useLocale();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(() => asText(setting));
  const [lock, setLock] = useState(setting.own?.lock ?? "");
  const [error, setError] = useState<{ code: string; message: string }>();
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<EffectiveSetting>();
  const [history, setHistory] = useState<StoredSettingState[]>();
  const { effective, own } = setting;
  const localization = setting.module === "localization";
  // A lock from this organization applies to its members. An administrator can still change it.
  const scope = groupId ? "group" : "organization";
  const editable = Boolean(own) && setting.scopes.includes(scope) && (!effective.locked || effective.locked.by === scope);
  const canLock = localization || setting.scopes.includes("group");
  const kept = Boolean(own && (own.value !== undefined || own.set));

  async function save(change: { value?: unknown; lock?: string | null }) {
    setBusy(true);
    setError(undefined);
    try {
      await capability("admin.setting.change", { key: setting.key, groupId, ...change, expectedVersion: own?.version ?? 0, expectedWorkspace: workspace });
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
        key: setting.key, groupId, expectedVersion: own?.version ?? 0, expectedWorkspace: workspace, ...draft(),
      }));
      else setHistory(await capability<StoredSettingState[]>("admin.setting.history", { key: setting.key, groupId }));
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

  return <section className="ad-setting" aria-labelledby={`${setting.key}-label`}>
    <div className="ad-setting-head">
      <h3 id={`${setting.key}-label`}>{label(setting, locale)}</h3>
      <p>{description(setting, locale)}</p>
    </div>
    <div className="ad-setting-body">
      {!editing && <>
        <div className="ad-value">{shown(setting, effective.value, locale, t)}</div>
        <div className="ad-source">
          <span>{t(sources[effective.source])}</span>
          {effective.locked && <span className="ad-locked"><Lock size={16}/>{t("admin.lockedBy", { layer: t(layers[effective.locked.by]), reason: effective.locked.reason })}</span>}
          {setting.narrows && <span>{t("admin.narrows")}</span>}
          {effective.pending && <span className="ad-pending">{t("admin.pending")}</span>}
          {!setting.scopes.length && <span>{t("admin.deploymentOnly", { variable: setting.variable })}</span>}
          {localization && !own && setting.scopes.length > 0 && <span>{t("admin.deploymentOnly", { variable: setting.variable })}</span>}
          {localization && own && <span>{t("admin.settingVersion", { version: own.version })}</span>}
        </div>
        {groupId && <div className="ad-actions"><button type="button" className="ad-button" disabled={busy} aria-expanded={Boolean(history)}
          onClick={() => history ? setHistory(undefined) : void inspect("history")}>{t("admin.groupHistory")}</button></div>}
        {history && (history.length ? <ol>{history.map((change) => <li key={change.version}>
          {t("admin.settingVersion", { version: change.version })} · {change.value === undefined ? t("admin.inherit") : shown(setting, change.value, locale, t)}
          {change.lock && <span> · {change.lock}</span>}
        </li>)}</ol> : <p>{t("admin.noGroupHistory")}</p>)}
        {editable && <div className="ad-actions">
          <button type="button" className="ad-button" disabled={busy} onClick={() => { setText(asText(setting)); setLock(own?.lock ?? ""); setError(undefined); setPreview(undefined); setEditing(true); }}>{t("admin.change")}</button>
          {kept && <button type="button" className="ad-button" disabled={busy} onClick={() => void save({})}>{t("admin.inherit")}</button>}
        </div>}
      </>}
      {editing && <form className="ad-edit" onSubmit={submit}>
        <Field setting={setting} value={text} disabled={busy} onChange={(value) => { setText(value); setPreview(undefined); }}/>
        {canLock && <label className="ad-hint">{t("admin.settingLockReason")}
          <input className="ad-input" disabled={busy} value={lock} onChange={(event) => { setLock(event.target.value); setPreview(undefined); }}/>
        </label>}
        {setting.type === "secret" && <p className="ad-hint">{t("admin.secretHint")}</p>}
        {preview && <p role="status">{t("admin.previewValue", { value: shown(setting, preview.value, locale, t) })}</p>}
        <div className="ad-actions">
          {groupId && <button type="button" className="ad-button" disabled={busy} onClick={() => void inspect("preview")}>{t("admin.previewGroupPolicy")}</button>}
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

function ConsoleShell({ app, search, navigation, children }: {
  app: AppPageProps["app"]; search?: ComponentProps<typeof ProductBar>["search"];
  navigation: ReactNode; children: ReactNode;
}) {
  const t = useT();
  const phone = useFormFactor() === "mobile";
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (!phone) setOpen(false); }, [phone]);
  const close = () => { setOpen(false); button.current?.focus(); };
  const nav = navigation && <nav className="ad-nav" aria-label={t("admin.navigation")} onClick={(event) => {
    if (phone && (event.target as Element).closest("a[href]")) close();
  }}>{navigation}</nav>;
  return <div className="ph ad-shell">
    <ProductBar app={app} search={search} drawer={phone && nav && <button ref={button} type="button" className="ph-icon-button"
      aria-label={t("workspace.mainMenu")} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}><Menu size={24}/></button>}/>
    <div className="ad-body">
      {phone ? nav && <div className="ad-drawer"><PhoneDrawer open={open} onClose={close}>{nav}</PhoneDrawer></div> : nav}
      <main className="ad-main">{children}</main>
    </div>
  </div>;
}

function OrganizationConsole({ app, route }: AppPageProps) {
  const t = useT();
  const locale = useLocale();
  const phone = useFormFactor() === "mobile";
  const [ontologyRevision, setOntologyRevision] = useState(0);
  const [settings, setSettings] = useState<Setting[]>();
  const [failure, setFailure] = useState<string>();
  const [query, setQuery] = useState("");
  const module = route.split("/")[2] ?? "";
  const deploymentLanguages = module === "localization" && route.split("/")[3] === "deployment";

  const load = useCallback(() => {
    capability<Setting[]>("admin.setting.list", { scope: "organization" })
      .then((answer) => { setSettings(answer); setFailure(undefined); })
      .catch((error: unknown) => setFailure(error instanceof Refusal && (error.code === "forbidden" || error.code === "unauthenticated")
        ? t("admin.notAdministrator") : error instanceof Refusal && error.code === "internal" ? t("admin.noServer") : errorText(error)));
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

  const modules = useMemo(() => {
    const ids = [...new Set((settings ?? []).map((setting) => setting.module))];
    return ids.sort((left, right) => moduleName(left).localeCompare(moduleName(right), locale));
  }, [settings, locale, moduleName]);
  // A page for the deployment's administrators is not offered to an organization's.
  const principal = useSession()?.principal;
  const deployment = Boolean(principal?.scopes.includes("admin"));
  const contributedPages = useMemo(() => adminPages().filter((entry) => deployment || !entry.deployment), [deployment]);
  const pages = useMemo(() => entries(contributedPages, modules.map((id) => ({ module: id, name: displayByModule.get(id)?.name ?? (id ? id[0].toUpperCase() + id.slice(1) : "") }))), [modules, contributedPages, displayByModule]);
  const words = query.trim().toLowerCase();
  const minuteFallbacks = new Set(settings?.flatMap(setting => setting.repeatInterval ? [setting.repeatInterval.fallbackMinutes] : []));
  const searchSettings = [...Object.values(searchBackendSettings), ...Object.values(knowledgeOcrSettings)];
  const organizationSearchSettings = [searchBackendSettings.enabled, knowledgeOcrSettings.enabled, knowledgeOcrSettings.maxMiB];
  const searchVersion = settings?.filter(setting => searchSettings.includes(setting.key)).map(setting => setting.own?.version).join(",");
  const listed = (settings ?? []).filter(setting => deployment || organizationSearchSettings.includes(setting.key) || !searchSettings.includes(setting.key)).filter((setting) => words
    ? `${label(setting, locale)} ${description(setting, locale)} ${setting.key}`.toLowerCase().includes(words)
    : setting.module === module && !minuteFallbacks.has(setting.key));
  // `#/admin/p/<id>` is a page of the console's own or a module's; `#/admin/<module>` a module's settings.
  const pageId = module === "p" ? route.split("/")[3] ?? "" : "";
  const page = pageId ? pages.find((entry) => entry.id === pageId) : undefined;
  const contributed = pageId ? contributedPages.find((entry) => entry.id === pageId) : undefined;
  const here = (entry: { id: string; href: string }) => !words && (entry.href === `#${route.replace(/\/$/, "")}` || (Boolean(pageId) && entry.id === pageId));
  const name = (entry: (typeof pages)[number]) => entry.href.startsWith("#/admin/p/") ? entryName(entry) : moduleName(entry.href.split("/")[2]);

  const pageRoute = route.split("/").slice(4).join("/");
  const full = contributed?.fullPage?.(pageRoute);
  if (contributed && full) {
    const back = `#/admin/p/${contributed.id}${full.backRoute ? "/" + full.backRoute : ""}`;
    return <div className="ph ad-shell ad-full-page">
      <header className="ad-task-bar"><a href={back} aria-label={t("workspace.back")}><ArrowLeft size={24}/></a>{t(full.title)}</header>
      <main><contributed.Page route={pageRoute}/></main>
    </div>;
  }

  const navigation = <>
    <a href="#/admin" aria-current={!module && !words ? "page" : undefined}><House size={20}/>{t("admin.home")}</a>
    {adminSections.map((section) => {
      const items = pages.filter((entry) => entry.section === section);
      const links = items.map((entry) => <a key={entry.id} href={entry.href}
        className={entry.planned !== undefined ? "planned" : undefined} aria-current={here(entry) ? "page" : undefined}>{name(entry)}</a>);
      return phone ? <details key={section} open={items.some((entry) => here(entry) || entry.id === pageId)}>
        <summary>{sectionName(section)}</summary>{links}
      </details> : <div key={section} className="ad-nav-section"><h2>{sectionName(section)}</h2>{links}</div>;
    })}
  </>;
  return <ConsoleShell app={app} search={{ label: t("admin.searchSettings"), value: query, onChange: setQuery }} navigation={navigation}>
    {failure && !pageId && <p className="ad-message" role="alert">{failure}</p>}
    {!failure && !settings && !pageId && <p className="ad-message" role="status">{t("admin.loading")}</p>}
    {!module && !words && settings && <>
      <h1>{t("admin.welcome")}</h1>
      <p className="ad-lead">{t("admin.lead")}</p>
      <SetupList/>
      <div className="ad-cards">
        {adminSections.map((section) => <section key={section} className="ad-card">
          <h2>{sectionName(section)}</h2>
          <ul>{pages.filter((entry) => entry.section === section).map((entry) => <li key={entry.id}>
            <a href={entry.href} className={entry.planned !== undefined ? "planned" : undefined}>{name(entry)}</a>
            {entry.href.startsWith("#/admin/p/") ? null : <span>{t("admin.settingCount", { count: (settings ?? []).filter((setting) => setting.module === entry.href.split("/")[2]).length })}</span>}
          </li>)}</ul>
        </section>)}
      </div>
    </>}
    {pageId && (contributed ? <contributed.Page route={pageRoute}/>
      : pageId === overview.id ? <Overview/>
      : page ? <Planned entry={page}/>
      : <p className="ad-message">{t("admin.noPage")}</p>)}
    {/* A module's own settings page: what it contributes, then its settings as the console draws any module's. */}
    {contributed && settings && settingsModuleOf(contributed.id) && settings.filter((setting) => setting.module === settingsModuleOf(contributed.id) && !contributed.managedSettings?.includes(setting.key) && !minuteFallbacks.has(setting.key))
      .map((setting) => <SettingRow key={`${setting.key}:${setting.own?.version ?? 0}:${JSON.stringify(setting.effective)}`}
        setting={setting} onSaved={load} workspace={principal?.workspace?.id}/>)}
    {pageId === groupPageId && groupFromRoute(route) && <GroupPolicy key={route} groupId={groupFromRoute(route)!} workspace={principal?.workspace?.id}/>}
    {deploymentLanguages && !words && <DeploymentLanguage/>}
    {settings && !pageId && (!deploymentLanguages || words) && (module || words) && <>
      <h1>{words ? t("admin.searchResults") : moduleName(module)}</h1>
      {module === "localization" && !words && deployment && <a className="ad-button" href="#/admin/localization/deployment">{t("admin.deploymentLanguages")}</a>}
      {module === "knowledge" && !words && principal?.workspace && listed.length > 0 && <div key={principal.workspace.id}>
        <Indexing workspace={principal.workspace.id}/><SearchBackend deployment={deployment} revision={searchVersion}/><Ontology revision={ontologyRevision}/>
        <OntologyMappings workspace={principal.workspace.id} onPublished={setOntologyRevision} suggestions={settings.some(setting => setting.key === ontologySuggestionSetting && setting.effective.value === true)}/>
      </div>}
      {module === "workspace" && !words && <p className="ad-lead">{t("admin.serverLead")}</p>}
      {listed.length ? listed.map((setting) => <SettingRow key={`${setting.key}:${setting.own?.version ?? 0}:${JSON.stringify(setting.effective)}`}
        setting={setting} onSaved={load} workspace={principal?.workspace?.id}/>)
        : <p className="ad-message">{t("admin.noSettings")}</p>}
    </>}
  </ConsoleShell>;
}

const groupPath = "/admin/p/organization.groups";
const groupPageId = groupPath.slice("/admin/p/".length);

function groupFromRoute(route: string) {
  if (!route.startsWith(groupPath + "/")) return undefined;
  const encoded = route.slice(groupPath.length + 1);
  if (!encoded || encoded.includes("/")) return undefined;
  try { return decodeURIComponent(encoded); } catch { return undefined; }
}

function GroupPolicy({ groupId, workspace }: { groupId: string; workspace?: string }) {
  const t = useT();
  const [settings, setSettings] = useState<Setting[]>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    void capability<Setting[]>("admin.setting.list", { scope: "group", groupId }).then(
      (result) => { if (current) { setSettings(result); setError(""); } },
      (failure: unknown) => { if (current) { setSettings(undefined); setError(errorText(failure)); } },
    );
    return () => { current = false; };
  }, [groupId, revision]);
  return <section aria-label={t("admin.groupPolicies")}><h2>{t("admin.groupPolicies")}</h2>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {settings?.map((setting) => <SettingRow key={setting.key + ":" + setting.own?.version} setting={setting} workspace={workspace}
      groupId={groupId} onSaved={() => setRevision((previous) => previous + 1)}/>)}
  </section>;
}

function DelegatedConsole({ app, route, identity, workspace }: AppPageProps & { identity?: string; workspace?: string }) {
  const t = useT();
  const grants = useAdministeredGroups(identity, route);
  const directory = adminPages().find((page) => page.id === groupPageId);
  const normalized = route.replace(/\/$/, "");
  const group = grants?.groups.find(({ id }) => id === groupFromRoute(normalized));
  const index = normalized === "/admin" || normalized === groupPath;
  const title = t("organization.groups.title");
  const navigation = directory && Boolean(grants?.groups.length) && <div className="ad-nav-section"><h2>{sectionName("directory")}</h2>
    <a href={`#${groupPath}`} aria-current={index ? "page" : undefined}>{title}</a></div>;
  return <ConsoleShell app={app} navigation={navigation}>
    {identity && !grants ? <p role="status">{t("admin.loading")}</p>
      : !directory || !grants?.groups.length || (!index && !group) ? <p role="alert">{t("admin.noGroupAccess")}</p>
      : group ? <><directory.Page key={group.id} route={encodeURIComponent(group.id)} delegatedGroup={group}/>
          <GroupPolicy key={group.id} groupId={group.id} workspace={workspace}/></>
      : <><h1>{title}</h1><ul>{grants.groups.map((item) => <li key={item.id}><a href={`#${groupPath}/${encodeURIComponent(item.id)}`}>{item.name}</a></li>)}</ul></>}
  </ConsoleShell>;
}

export default function Admin(props: AppPageProps) {
  const who = useSession();
  const t = useT();
  if (who === undefined) return <div className="ph ad-shell"><ProductBar app={props.app}/><p role="status">{t("admin.loading")}</p></div>;
  const principal = who?.principal;
  if (!who || principal?.scopes.includes("admin") || administers(principal?.workspace?.role))
    return <OrganizationConsole key={principal?.workspace?.id} {...props}/>;
  const workspace = principal?.workspace;
  const identity = workspace?.role !== "guest" ? sessionScope(who) : undefined;
  return <DelegatedConsole key={identity} {...props} identity={identity} workspace={workspace?.id}/>;
}
