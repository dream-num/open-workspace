import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { routes } from "@open-workspace/core/api";
import type { ConfigLayer, ConfigValue, EffectiveSetting, StoredSettingState } from "@open-workspace/core/configuration";
import { AccountMenu } from "@open-workspace/client-core/AccountMenu";
import { appName, type AppPageProps } from "@open-workspace/client-core/apps";
import { getLocale, setLocale, translateText, useLocale, useT } from "@open-workspace/client-core/i18n";
import { AppsLauncher, errorText, ProductIcon } from "@open-workspace/client-core/shell";
import { House, Lock, Search, X } from "@open-workspace/client-core/ui/icons";
import "./admin.css";

/*
 * The Admin console: the settings of every module the server has, grouped by module in the left column as in the
 * Google Admin console, each drawn as a form from its definition (ADM-02). A module's settings appear here by
 * being declared in its manifest. The deployment's own are shown as its environment set them, and only the
 * organization's are changed here, against the version they were read at (ADM-05).
 */

/** A setting as admin.setting.list answers it (modules/admin/server). */
interface Setting {
  key: string; module: string; label: string; description: string; type: string; variable: string;
  options?: string[]; minimum?: number; maximum?: number; default?: ConfigValue;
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

/** A module's name in the left column. The platform's own settings are the server's. */
const moduleName = (module: string) => translateText(`admin.module.${module}`, module === "workspace" ? "Server" : module === "files" ? "Drive" : module[0].toUpperCase() + module.slice(1));
const label = (setting: Setting) => translateText(`admin.setting.${setting.key}.label`, setting.label);
const description = (setting: Setting) => translateText(`admin.setting.${setting.key}.description`, setting.description);

function shown(setting: Setting, value: ConfigValue | undefined, t: (id: string, params?: Record<string, string | number>) => string) {
  if (setting.type === "secret") return setting.effective.set ? t("admin.secretSet") : t("admin.secretNotSet");
  if (value === undefined) return t("admin.notSet");
  if (typeof value === "boolean") return value ? t("admin.on") : t("admin.off");
  if (Array.isArray(value)) return value.length ? value.join(", ") : t("admin.none");
  return String(value);
}

/** Where a value in effect comes from, as the row says it. */
const sources: Record<ConfigLayer, string> = {
  default: "admin.source.default", file: "admin.source.file", environment: "admin.source.environment",
  organization: "admin.source.organization", installation: "admin.source.installation", user: "admin.source.user",
};
/** Who locked a setting, inside a sentence. */
const layers: Record<ConfigLayer, string> = {
  default: "admin.layer.default", file: "admin.layer.file", environment: "admin.layer.environment",
  organization: "admin.layer.organization", installation: "admin.layer.installation", user: "admin.layer.user",
};

/** The control a setting's type asks for, holding its text until it is saved. */
function Field({ setting, value, onChange }: { setting: Setting; value: string; onChange: (value: string) => void }) {
  const t = useT();
  const name = label(setting);
  if (setting.type === "boolean") {
    return <label className="ad-switch"><input type="checkbox" checked={value === "true"} onChange={(event) => onChange(String(event.target.checked))}/>
      <span>{value === "true" ? t("admin.on") : t("admin.off")}</span></label>;
  }
  if (setting.type === "enum") {
    return <select className="ad-input" aria-label={name} value={value} onChange={(event) => onChange(event.target.value)}>
      {setting.options?.map((option) => <option key={option} value={option}>{option}</option>)}
    </select>;
  }
  const kind = setting.type === "integer" || setting.type === "number" ? "number" : setting.type === "secret" ? "password" : setting.type === "url" ? "url" : "text";
  return <input className="ad-input" aria-label={name} type={kind} value={value} min={setting.minimum} max={setting.maximum}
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

function SettingRow({ setting, onSaved }: { setting: Setting; onSaved: () => void }) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(() => asText(setting));
  const [error, setError] = useState<{ code: string; message: string }>();
  const [busy, setBusy] = useState(false);
  const editable = setting.scopes.includes("organization") && !setting.effective.locked;
  const { effective, own } = setting;
  const kept = Boolean(own && (own.value !== undefined || own.set));

  async function save(change: { value?: unknown }) {
    setBusy(true);
    setError(undefined);
    try {
      await capability("admin.setting.change", { key: setting.key, ...change, expectedVersion: own?.version ?? 0 });
      setEditing(false);
      onSaved();
    } catch (failure) {
      setError(failure instanceof Refusal ? { code: failure.code, message: failure.message } : { code: "internal", message: errorText(failure) });
    } finally {
      setBusy(false);
    }
  }
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = fromText(setting, text);
    // An empty secret field leaves the secret as it is.
    if (setting.type === "secret" && !text) { setEditing(false); return; }
    void save({ value });
  };

  return <section className="ad-setting" aria-labelledby={`${setting.key}-label`}>
    <div className="ad-setting-head">
      <h3 id={`${setting.key}-label`}>{label(setting)}</h3>
      <p>{description(setting)}</p>
    </div>
    <div className="ad-setting-body">
      {!editing && <>
        <div className="ad-value">{shown(setting, effective.value, t)}</div>
        <div className="ad-source">
          {effective.locked
            ? <span className="ad-locked"><Lock size={16}/>{t("admin.lockedBy", { layer: t(layers[effective.locked.by]), reason: effective.locked.reason })}</span>
            : <span>{t(sources[effective.source])}</span>}
          {setting.narrows && <span>{t("admin.narrows")}</span>}
          {effective.pending && <span className="ad-pending">{t("admin.pending")}</span>}
          {!setting.scopes.length && <span>{t("admin.deploymentOnly", { variable: setting.variable })}</span>}
        </div>
        {editable && <div className="ad-actions">
          <button type="button" className="ad-button" onClick={() => { setText(asText(setting)); setError(undefined); setEditing(true); }}>{t("admin.change")}</button>
          {kept && <button type="button" className="ad-button" disabled={busy} onClick={() => void save({})}>{t("admin.inherit")}</button>}
        </div>}
      </>}
      {editing && <form className="ad-edit" onSubmit={submit}>
        <Field setting={setting} value={text} onChange={setText}/>
        {setting.type === "secret" && <p className="ad-hint">{t("admin.secretHint")}</p>}
        <div className="ad-actions">
          <button type="button" className="ad-button" onClick={() => setEditing(false)}>{t("admin.cancel")}</button>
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

export default function Admin({ app, route }: AppPageProps) {
  const t = useT();
  const locale = useLocale();
  const [settings, setSettings] = useState<Setting[]>();
  const [failure, setFailure] = useState<string>();
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const module = route.split("/")[2] ?? "";

  const load = useCallback(() => {
    capability<Setting[]>("admin.setting.list", { scope: "organization" })
      .then((answer) => { setSettings(answer); setFailure(undefined); })
      .catch((error: unknown) => setFailure(error instanceof Refusal && (error.code === "forbidden" || error.code === "unauthenticated")
        ? t("admin.notAdministrator") : error instanceof Refusal && error.code === "internal" ? t("admin.noServer") : errorText(error)));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(load, [load]);

  const modules = useMemo(() => {
    const ids = [...new Set((settings ?? []).map((setting) => setting.module))];
    // The server's own settings come last, as the console keeps its account settings at the end.
    return ids.sort((left, right) => left === "workspace" ? 1 : right === "workspace" ? -1 : moduleName(left).localeCompare(moduleName(right), locale));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings, locale]);
  const words = query.trim().toLowerCase();
  const listed = (settings ?? []).filter((setting) => words
    ? `${label(setting)} ${description(setting)} ${setting.key}`.toLowerCase().includes(words)
    : setting.module === module);

  return <div className="ph ad-shell">
    <header className="ph-bar">
      <div className="ph-bar-start">
        <a className="ph-logo" href="#/admin"><ProductIcon kind={app.id} size={40}/><span>{appName(app, locale)}</span></a>
      </div>
      <form className="ph-search" role="search" onSubmit={(event) => event.preventDefault()}>
        <button type="submit" aria-label={t("admin.search")} title={t("admin.search")}><Search size={22}/></button>
        <input ref={search} type="search" placeholder={t("admin.searchSettings")} aria-label={t("admin.searchSettings")} value={query}
          onChange={(event) => setQuery(event.target.value)}/>
        {query && <button type="button" aria-label={t("admin.clearSearch")} title={t("admin.clearSearch")}
          onClick={() => { setQuery(""); search.current?.focus(); }}><X size={22}/></button>}
      </form>
      <div className="ph-bar-end">
        <button type="button" className="ph-language" aria-label={t("admin.language")} title={t("admin.language")}
          onClick={() => setLocale(getLocale() === "zh-CN" ? "en-US" : "zh-CN")}>{locale === "zh-CN" ? "EN" : "中文"}</button>
        <AppsLauncher current={app.id}/>
        <AccountMenu/>
      </div>
    </header>
    <div className="ad-body">
      <nav className="ad-nav" aria-label={t("admin.navigation")}>
        <a href="#/admin" aria-current={!module && !words ? "page" : undefined}><House size={20}/>{t("admin.home")}</a>
        <h2>{t("admin.settings")}</h2>
        {modules.map((id) => <a key={id} href={`#/admin/${id}`} aria-current={id === module && !words ? "page" : undefined}>{moduleName(id)}</a>)}
      </nav>
      <main className="ad-main">
        {failure && <p className="ad-message" role="alert">{failure}</p>}
        {!failure && !settings && <p className="ad-message" role="status">{t("admin.loading")}</p>}
        {settings && !module && !words && <>
          <h1>{t("admin.welcome")}</h1>
          <p className="ad-lead">{t("admin.lead")}</p>
          <div className="ad-cards">
            {modules.map((id) => <a key={id} className="ad-card" href={`#/admin/${id}`}>
              <strong>{moduleName(id)}</strong>
              <span>{t("admin.settingCount", { count: settings.filter((setting) => setting.module === id).length })}</span>
            </a>)}
          </div>
        </>}
        {settings && (module || words) && <>
          <h1>{words ? t("admin.searchResults") : moduleName(module)}</h1>
          {module === "workspace" && !words && <p className="ad-lead">{t("admin.serverLead")}</p>}
          {listed.length ? listed.map((setting) => <SettingRow key={`${setting.key}:${setting.own?.version ?? 0}:${JSON.stringify(setting.effective)}`} setting={setting} onSaved={load}/>)
            : <p className="ad-message">{t("admin.noSettings")}</p>}
        </>}
      </main>
    </div>
  </div>;
}
