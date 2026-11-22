import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { routes } from "@open-workspace/core/api";
import type { ConfigLayer, ConfigValue, EffectiveSetting, StoredSettingState } from "@open-workspace/core/configuration";
import { useSession } from "@open-workspace/client-core/account";
import { adminPages, adminSections } from "@open-workspace/client-core/admin";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { translateText, useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { House, Lock } from "@open-workspace/client-core/ui/icons";
import { entries, entryName, Overview, overview, Planned, sectionName } from "./console";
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
// The names people know the parts by, where a module's id is not one: the files are Drive, conversion and
// collaboration are Office's, and the platform's own settings are the server's.
const knownAs: Record<string, string> = { workspace: "Server", files: "Drive", exchange: "Office", authorization: "Permissions", identity: "Accounts", localization: "Language and region", automation: "Flows", rtc: "Calls" };
const moduleName = (module: string) => translateText(`admin.module.${module}`, knownAs[module] ?? module[0].toUpperCase() + module.slice(1));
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
  group: "admin.source.group", organization: "admin.source.organization", installation: "admin.source.installation", user: "admin.source.user",
};
/** Who locked a setting, inside a sentence. */
const layers: Record<ConfigLayer, string> = {
  default: "admin.layer.default", file: "admin.layer.file", environment: "admin.layer.environment",
  group: "admin.layer.group", organization: "admin.layer.organization", installation: "admin.layer.installation", user: "admin.layer.user",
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

function SettingRow({ setting, onSaved, workspace }: { setting: Setting; onSaved: () => void; workspace?: string }) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(() => asText(setting));
  const [lock, setLock] = useState(setting.own?.lock ?? "");
  const [error, setError] = useState<{ code: string; message: string }>();
  const [busy, setBusy] = useState(false);
  const { effective, own } = setting;
  const localization = setting.module === "localization";
  // A lock from this organization applies to its members. An administrator can still change it.
  const editable = Boolean(own) && setting.scopes.includes("organization") && (!effective.locked || effective.locked.by === "organization");
  const kept = Boolean(own && (own.value !== undefined || own.set));

  async function save(change: { value?: unknown; lock?: string | null }) {
    setBusy(true);
    setError(undefined);
    try {
      await capability("admin.setting.change", { key: setting.key, ...change, expectedVersion: own?.version ?? 0, expectedWorkspace: workspace });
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
    void save(localization ? { value: text === asText(setting) && own?.value === undefined ? undefined : value, lock: lock.trim() || null } : { value });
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
          <span>{t(sources[effective.source])}</span>
          {effective.locked && <span className="ad-locked"><Lock size={16}/>{t("admin.lockedBy", { layer: t(layers[effective.locked.by]), reason: effective.locked.reason })}</span>}
          {setting.narrows && <span>{t("admin.narrows")}</span>}
          {effective.pending && <span className="ad-pending">{t("admin.pending")}</span>}
          {!setting.scopes.length && <span>{t("admin.deploymentOnly", { variable: setting.variable })}</span>}
          {localization && !own && setting.scopes.length > 0 && <span>{t("admin.deploymentOnly", { variable: setting.variable })}</span>}
          {localization && own && <span>{t("admin.settingVersion", { version: own.version })}</span>}
        </div>
        {editable && <div className="ad-actions">
          <button type="button" className="ad-button" disabled={busy} onClick={() => { setText(asText(setting)); setLock(own?.lock ?? ""); setError(undefined); setEditing(true); }}>{t("admin.change")}</button>
          {kept && <button type="button" className="ad-button" disabled={busy} onClick={() => void save({})}>{t("admin.inherit")}</button>}
        </div>}
      </>}
      {editing && <form className="ad-edit" onSubmit={submit}>
        <Field setting={setting} value={text} onChange={setText}/>
        {localization && <label className="ad-hint">{t("admin.settingLockReason")}
          <input className="ad-input" value={lock} onChange={(event) => setLock(event.target.value)}/>
        </label>}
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

export default function Admin({ app, route }: AppPageProps) {
  const t = useT();
  const locale = useLocale();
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

  const modules = useMemo(() => {
    const ids = [...new Set((settings ?? []).map((setting) => setting.module))];
    return ids.sort((left, right) => moduleName(left).localeCompare(moduleName(right), locale));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings, locale]);
  // A page for the deployment's administrators is not offered to an organization's.
  const principal = useSession()?.principal;
  const deployment = Boolean(principal?.scopes.includes("admin"));
  const contributedPages = useMemo(() => adminPages().filter((entry) => deployment || !entry.deployment), [deployment]);
  const pages = useMemo(() => entries(contributedPages, modules.map((id) => ({ module: id, name: knownAs[id] ?? id[0].toUpperCase() + id.slice(1) }))), [modules, contributedPages]);
  const words = query.trim().toLowerCase();
  const listed = (settings ?? []).filter((setting) => words
    ? `${label(setting)} ${description(setting)} ${setting.key}`.toLowerCase().includes(words)
    : setting.module === module);
  // `#/admin/p/<id>` is a page of the console's own or a module's; `#/admin/<module>` a module's settings.
  const pageId = module === "p" ? route.split("/")[3] ?? "" : "";
  const page = pageId ? pages.find((entry) => entry.id === pageId) : undefined;
  const contributed = pageId ? contributedPages.find((entry) => entry.id === pageId) : undefined;
  const here = (entry: { href: string }) => !words && entry.href === `#${route.replace(/\/$/, "")}`;
  const name = (entry: (typeof pages)[number]) => entry.href.startsWith("#/admin/p/") ? entryName(entry) : moduleName(entry.href.split("/")[2]);

  return <div className="ph ad-shell">
    <ProductBar app={app} search={{ label: t("admin.searchSettings"), value: query, onChange: setQuery }}/>
    <div className="ad-body">
      <nav className="ad-nav" aria-label={t("admin.navigation")}>
        <a href="#/admin" aria-current={!module && !words ? "page" : undefined}><House size={20}/>{t("admin.home")}</a>
        {adminSections.map((section) => <div key={section} className="ad-nav-section">
          <h2>{sectionName(section)}</h2>
          {pages.filter((entry) => entry.section === section).map((entry) => <a key={entry.id} href={entry.href}
            className={entry.planned !== undefined ? "planned" : undefined} aria-current={here(entry) ? "page" : undefined}>{name(entry)}</a>)}
        </div>)}
      </nav>
      <main className="ad-main">
        {failure && !pageId && <p className="ad-message" role="alert">{failure}</p>}
        {!failure && !settings && !pageId && <p className="ad-message" role="status">{t("admin.loading")}</p>}
        {!module && !words && settings && <>
          <h1>{t("admin.welcome")}</h1>
          <p className="ad-lead">{t("admin.lead")}</p>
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
        {pageId && (contributed ? <contributed.Page route={route.split("/").slice(4).join("/")}/>
          : pageId === overview.id ? <Overview/>
          : page ? <Planned entry={page}/>
          : <p className="ad-message">{t("admin.noPage")}</p>)}
        {deploymentLanguages && !words && <DeploymentLanguage/>}
        {settings && !pageId && (!deploymentLanguages || words) && (module || words) && <>
          <h1>{words ? t("admin.searchResults") : moduleName(module)}</h1>
          {module === "localization" && !words && deployment && <a className="ad-button" href="#/admin/localization/deployment">{t("admin.deploymentLanguages")}</a>}
          {module === "workspace" && !words && <p className="ad-lead">{t("admin.serverLead")}</p>}
          {listed.length ? listed.map((setting) => <SettingRow key={`${setting.key}:${setting.own?.version ?? 0}:${JSON.stringify(setting.effective)}`}
            setting={setting} onSaved={load} workspace={principal?.workspace?.id}/>)
            : <p className="ad-message">{t("admin.noSettings")}</p>}
        </>}
      </main>
    </div>
  </div>;
}
