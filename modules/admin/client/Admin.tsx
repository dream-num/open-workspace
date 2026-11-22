import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { routes } from "@open-workspace/core/api";
import type { ConfigLayer, ConfigValue, EffectiveSetting, SettingExplanation, StoredSettingState } from "@open-workspace/core/configuration";
import type { DirectoryEntry } from "@open-workspace/core/people";
import { administers, type Group } from "@open-workspace/core/organization";
import { useSession } from "@open-workspace/client-core/account";
import { adminPages, adminSections } from "@open-workspace/client-core/admin";
import { PeoplePicker } from "@open-workspace/client-core/people";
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
 *
 * A module's settings that groups may set (W16, decision 0042) are set for the whole organization or for one of its
 * groups, chosen in a column beside them, as Google's console chooses an organizational unit or a configuration
 * group (`#/admin/<module>/group/<id>`). A group's administrators, who do not administer the organization, see their
 * groups' settings and their groups' pages alone.
 */

/** A setting as admin.setting.list answers it (modules/admin/server). */
interface Setting {
  key: string; module: string; label: string; description: string; type: string; variable: string;
  options?: string[]; optionLabels?: Record<string, string>; minimum?: number; maximum?: number; default?: ConfigValue;
  scopes: string[]; narrows?: boolean; effect: string;
  effective: EffectiveSetting; own?: StoredSettingState;
}

/** Whose settings a page shows and changes: the organization's, or one of its groups'. */
type Place = { scope: "organization" } | { scope: "group"; group: string; name: string };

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
const knownAs: Record<string, string> = { workspace: "Server", files: "Drive", exchange: "Office", authorization: "Permissions", identity: "Accounts", localization: "Language and region" };
const moduleName = (module: string) => translateText(`admin.module.${module}`, knownAs[module] ?? module[0].toUpperCase() + module.slice(1));
const label = (setting: Setting) => translateText(`admin.setting.${setting.key}.label`, setting.label);
const description = (setting: Setting) => translateText(`admin.setting.${setting.key}.description`, setting.description);
/** A choice's value as the form names it, where the setting names its choices. */
const option = (setting: Setting, value: string) => setting.optionLabels?.[value] ? translateText(`admin.setting.${setting.key}.option.${value}`, setting.optionLabels[value]) : value;

function shown(setting: Setting, value: ConfigValue | undefined, t: (id: string, params?: Record<string, string | number>) => string) {
  if (setting.type === "secret") return setting.effective.set ? t("admin.secretSet") : t("admin.secretNotSet");
  if (value === undefined) return t("admin.notSet");
  if (typeof value === "boolean") return value ? t("admin.on") : t("admin.off");
  if (Array.isArray(value)) return value.length ? value.join(", ") : t("admin.none");
  if (setting.type === "enum") return option(setting, String(value));
  return String(value);
}

/** Where a value in effect comes from, as the row says it. */
const sources: Record<ConfigLayer, string> = {
  default: "admin.source.default", file: "admin.source.file", environment: "admin.source.environment",
  organization: "admin.source.organization", group: "admin.source.group", installation: "admin.source.installation", user: "admin.source.user",
};
/** Who locked a setting, inside a sentence. */
const layers: Record<ConfigLayer, string> = {
  default: "admin.layer.default", file: "admin.layer.file", environment: "admin.layer.environment",
  organization: "admin.layer.organization", group: "admin.layer.group", installation: "admin.layer.installation", user: "admin.layer.user",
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
      {setting.options?.map((each) => <option key={each} value={each}>{option(setting, each)}</option>)}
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

/** The scopes below a place, which a lock there keeps from changing a setting. */
const below: Record<Place["scope"], string[]> = { organization: ["group", "installation", "user"], group: ["installation", "user"] };

function SettingRow({ setting, onSaved, workspace, place = { scope: "organization" }, groupName = (id) => id, member }: {
  setting: Setting; onSaved: () => void; workspace?: string; place?: Place; groupName?: (id: string) => string;
  /** What the setting is for one member, when Admin is asked about them (WSA-064). */
  member?: { name: string; explained?: SettingExplanation };
}) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(() => asText(setting));
  const [lock, setLock] = useState(setting.own?.lock ?? "");
  const [error, setError] = useState<{ code: string; message: string }>();
  const [busy, setBusy] = useState(false);
  const [after, setAfter] = useState<{ effective?: EffectiveSetting; refused?: string }>();
  const { effective, own } = setting;
  const localization = setting.module === "localization";
  const inGroup = place.scope === "group";
  // A lock from this place applies to the places below it; whoever administers this place can still change it.
  const lockedHere = effective.locked && (inGroup ? effective.locked.by === "group" && effective.locked.group === place.group : effective.locked.by === "organization");
  const editable = Boolean(own) && setting.scopes.includes(place.scope) && (!effective.locked || lockedHere);
  const kept = Boolean(own && (own.value !== undefined || own.set));
  // A place locks a setting for those below it where there are any: the groups and people, or a group's members.
  const locks = localization || (setting.type !== "secret" && setting.scopes.some((scope) => below[place.scope].includes(scope)));
  const where = (layer: ConfigLayer, group?: string) => layer === "group" && group ? t("admin.layer.groupNamed", { name: groupName(group) }) : t(layers[layer]);
  const placed = inGroup ? { scope: "group", group: place.group } : {};

  async function save(change: { value?: unknown; lock?: string | null }) {
    setBusy(true);
    setError(undefined);
    try {
      await capability("admin.setting.change", { key: setting.key, ...change, expectedVersion: own?.version ?? 0, expectedWorkspace: workspace, ...placed });
      setEditing(false);
      onSaved();
    } catch (failure) {
      setError(failure instanceof Refusal ? { code: failure.code, message: failure.message } : { code: "internal", message: errorText(failure) });
    } finally {
      setBusy(false);
    }
  }
  // What a change would bring about, asked of the server before it is saved (WSA-064).
  const asked = useRef(0);
  function preview(next: string, nextLock = lock) {
    const pass = ++asked.current;
    if (setting.type === "secret") return;
    const value = fromText(setting, next);
    void capability<EffectiveSetting>("admin.setting.preview", {
      key: setting.key, value, ...(locks ? { lock: nextLock.trim() || null } : {}), expectedVersion: own?.version ?? 0, expectedWorkspace: workspace, ...placed,
    }).then((effect) => { if (asked.current === pass) setAfter({ effective: effect }); })
      .catch((failure: unknown) => { if (asked.current === pass) setAfter({ refused: failure instanceof Error ? failure.message : String(failure) }); });
  }
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = fromText(setting, text);
    // An empty secret field leaves the secret as it is.
    if (setting.type === "secret" && !text) { setEditing(false); return; }
    if (localization) void save({ value: text === asText(setting) && own?.value === undefined ? undefined : value, lock: lock.trim() || null });
    else void save(locks ? { value, lock: lock.trim() || null } : { value });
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
          <span>{effective.source === "group" && effective.group ? t("admin.source.groupNamed", { name: groupName(effective.group) }) : t(sources[effective.source])}</span>
          {effective.locked && <span className="ad-locked"><Lock size={16}/>{t("admin.lockedBy", { layer: where(effective.locked.by, effective.locked.group), reason: effective.locked.reason })}</span>}
          {setting.narrows && <span>{t("admin.narrows")}</span>}
          {effective.pending && <span className="ad-pending">{t("admin.pending")}</span>}
          {!setting.scopes.length && <span>{t("admin.deploymentOnly", { variable: setting.variable })}</span>}
          {localization && !own && setting.scopes.length > 0 && <span>{t("admin.deploymentOnly", { variable: setting.variable })}</span>}
          {localization && own && <span>{t("admin.settingVersion", { version: own.version })}</span>}
        </div>
        {member?.explained && <div className="ad-source ad-member">{t("admin.forMember", {
          name: member.name, value: shown(setting, member.explained.value, t),
          source: member.explained.source === "group" && member.explained.group ? t("admin.source.groupNamed", { name: groupName(member.explained.group) }) : t(sources[member.explained.source]),
        })}</div>}
        {editable && <div className="ad-actions">
          <button type="button" className="ad-button" disabled={busy} onClick={() => {
            setText(asText(setting)); setLock(own?.lock ?? ""); setError(undefined); setAfter(undefined); setEditing(true);
          }}>{t("admin.change")}</button>
          {kept && <button type="button" className="ad-button" disabled={busy} onClick={() => void save({})}>{t("admin.inherit")}</button>}
        </div>}
      </>}
      {editing && <form className="ad-edit" onSubmit={submit}>
        <Field setting={setting} value={text} onChange={(next) => { setText(next); preview(next); }}/>
        {locks && <label className="ad-hint">{t(localization || !inGroup ? "admin.settingLockReason" : "admin.groupLockReason")}
          <input className="ad-input" value={lock} onChange={(event) => { setLock(event.target.value); preview(text, event.target.value); }}/>
        </label>}
        {setting.type === "secret" && <p className="ad-hint">{t("admin.secretHint")}</p>}
        {after && <p className="ad-hint ad-after" role="status">{after.refused ?? t("admin.afterSaving", {
          value: shown(setting, after.effective?.value, t),
          source: after.effective?.source === "group" && after.effective.group ? t("admin.source.groupNamed", { name: groupName(after.effective.group) }) : t(sources[after.effective?.source ?? "default"]),
        })}</p>}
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

/**
 * Whom a module's settings are for: the whole organization or one of its groups, as the column beside the settings
 * of Google's console chooses a unit or a configuration group. A group's administrators are offered their groups.
 */
function PlaceColumn({ module, groups, place, organizationWide }: { module: string; groups: Group[]; place: Place; organizationWide: boolean }) {
  const t = useT();
  return <nav className="ad-place" aria-label={t("admin.applyTo")}>
    <h2>{t("admin.applyTo")}</h2>
    {organizationWide && <a href={`#/admin/${module}`} aria-current={place.scope === "organization" ? "page" : undefined}>{t("admin.wholeOrganization")}</a>}
    <h3>{t("admin.groupsHeading")}</h3>
    {groups.length ? groups.map((group) => <a key={group.id} href={`#/admin/${module}/group/${encodeURIComponent(group.id)}`}
      aria-current={place.scope === "group" && place.group === group.id ? "page" : undefined}>{group.name}</a>)
      : <p className="ad-hint">{t("admin.noGroups")}</p>}
  </nav>;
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
  const parts = route.split("/");
  const module = parts[2] ?? "";
  const deploymentLanguages = module === "localization" && parts[3] === "deployment";
  // Who is reading: the deployment's or the organization's administrators see everything of the organization; a
  // group's administrators their groups (W16).
  const principal = useSession()?.principal;
  const deployment = Boolean(principal?.scopes.includes("admin"));
  const organizationWide = deployment || administers(principal?.workspace?.role);
  const ownGroups = useMemo(() => principal?.workspace?.administers ?? [], [principal]);
  const groupOnly = !organizationWide && ownGroups.length > 0;
  const askedGroup = parts[3] === "group" ? decodeURIComponent(parts[4] ?? "") : "";

  const load = useCallback(() => {
    // A group's administrator reads the settings groups may set, which say which modules have them.
    const input = groupOnly ? { scope: "group", group: ownGroups[0] } : { scope: "organization" };
    capability<Setting[]>("admin.setting.list", input)
      .then((answer) => { setSettings(answer); setFailure(undefined); })
      .catch((error: unknown) => setFailure(error instanceof Refusal && (error.code === "forbidden" || error.code === "unauthenticated")
        ? t("admin.notAdministrator") : error instanceof Refusal && error.code === "internal" ? t("admin.noServer") : errorText(error)));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupOnly, ownGroups]);
  useEffect(load, [load]);

  // The organization's groups, for the column that chooses whom settings are for; a group's administrator's own alone.
  const [groups, setGroups] = useState<Group[]>([]);
  // Asked again on each page of the console, so that a group made on the Groups page is offered on the next.
  useEffect(() => {
    void capability<Group[]>("organization.group.list", {}).then((all) => setGroups(organizationWide ? all : all.filter((group) => ownGroups.includes(group.id))))
      .catch(() => setGroups([]));
  }, [organizationWide, ownGroups, module]);
  const groupName = useCallback((id: string) => groups.find((group) => group.id === id)?.name ?? id, [groups]);

  const modules = useMemo(() => {
    const ids = [...new Set((settings ?? []).map((setting) => setting.module))];
    return ids.sort((left, right) => moduleName(left).localeCompare(moduleName(right), locale));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings, locale]);
  // A page for the deployment's administrators is not offered to an organization's; a group's administrator is
  // offered the Groups page alone, besides their groups' settings.
  const contributedPages = useMemo(() => adminPages().filter((entry) => (deployment || !entry.deployment) && (!groupOnly || entry.groupAdministrators)), [deployment, groupOnly]);
  const pages = useMemo(() => {
    const all = entries(contributedPages, modules.map((id) => ({ module: id, name: knownAs[id] ?? id[0].toUpperCase() + id.slice(1) })));
    return groupOnly
      ? all.filter((entry) => contributedPages.some((page) => page.id === entry.id) || !entry.href.startsWith("#/admin/p/"))
        .map((entry) => entry.href.startsWith("#/admin/p/") ? entry : { ...entry, href: `${entry.href}/group/${encodeURIComponent(ownGroups[0])}` })
      : all;
  }, [modules, contributedPages, groupOnly, ownGroups]);

  // The group a module's page is for: the one in the address, or a group's administrator's first.
  const placeGroup = askedGroup || (groupOnly && module && module !== "p" ? ownGroups[0] : "");
  const place: Place = placeGroup ? { scope: "group", group: placeGroup, name: groupName(placeGroup) } : { scope: "organization" };
  const [groupSettings, setGroupSettings] = useState<{ group: string; settings?: Setting[]; failure?: string }>();
  const loadGroup = useCallback(() => {
    if (!placeGroup) return;
    capability<Setting[]>("admin.setting.list", { scope: "group", group: placeGroup })
      .then((answer) => setGroupSettings({ group: placeGroup, settings: answer }))
      .catch((error: unknown) => setGroupSettings({ group: placeGroup, failure: error instanceof Refusal ? error.message : errorText(error) }));
  }, [placeGroup]);
  useEffect(loadGroup, [loadGroup]);

  // A member asked about: what each setting is for them, and where it comes from (WSA-064).
  const [member, setMember] = useState<{ entry: DirectoryEntry; explained: Map<string, SettingExplanation> }>();
  useEffect(() => setMember(undefined), [module]);
  const explainFor = (entry: DirectoryEntry) => {
    const keys = (settings ?? []).filter((setting) => setting.module === module && setting.type !== "secret").map((setting) => setting.key);
    void Promise.all(keys.map((key) => capability<SettingExplanation>("admin.setting.explain", { key, userId: entry.id }).then((answer) => [key, answer] as const)))
      .then((answers) => setMember({ entry, explained: new Map(answers) }))
      .catch(() => setMember({ entry, explained: new Map() }));
  };

  const words = query.trim().toLowerCase();
  const shownSettings = place.scope === "group" ? groupSettings?.group === placeGroup ? groupSettings.settings : undefined : settings;
  const listed = (shownSettings ?? []).filter((setting) => words
    ? `${label(setting)} ${description(setting)} ${setting.key}`.toLowerCase().includes(words)
    : setting.module === module);
  // Whether the module's settings can be set per group, which brings the column that chooses whom they are for.
  const perGroup = Boolean(module) && (settings ?? []).some((setting) => setting.module === module && setting.scopes.includes("group"));
  // `#/admin/p/<id>` is a page of the console's own or a module's; `#/admin/<module>` a module's settings.
  const pageId = module === "p" ? parts[3] ?? "" : "";
  const page = pageId ? pages.find((entry) => entry.id === pageId) : undefined;
  const contributed = pageId ? contributedPages.find((entry) => entry.id === pageId) : undefined;
  const here = (entry: { href: string }) => !words && (entry.href === `#${route.replace(/\/$/, "")}`
    || (!entry.href.startsWith("#/admin/p/") && entry.href.split("/")[2] === module && module !== "p"));
  const name = (entry: (typeof pages)[number]) => entry.href.startsWith("#/admin/p/") ? entryName(entry) : moduleName(entry.href.split("/")[2]);

  return <div className="ph ad-shell">
    <ProductBar app={app} search={{ label: t("admin.searchSettings"), value: query, onChange: setQuery }}/>
    <div className="ad-body">
      <nav className="ad-nav" aria-label={t("admin.navigation")}>
        <a href="#/admin" aria-current={!module && !words ? "page" : undefined}><House size={20}/>{t("admin.home")}</a>
        {adminSections.map((section) => {
          const inSection = pages.filter((entry) => entry.section === section);
          return groupOnly && !inSection.length ? null : <div key={section} className="ad-nav-section">
            <h2>{sectionName(section)}</h2>
            {inSection.map((entry) => <a key={entry.id} href={entry.href}
              className={entry.planned !== undefined ? "planned" : undefined} aria-current={here(entry) ? "page" : undefined}>{name(entry)}</a>)}
          </div>;
        })}
      </nav>
      <main className="ad-main">
        {failure && !pageId && <p className="ad-message" role="alert">{failure}</p>}
        {!failure && !settings && !pageId && <p className="ad-message" role="status">{t("admin.loading")}</p>}
        {!module && !words && settings && <>
          <h1>{t("admin.welcome")}</h1>
          <p className="ad-lead">{groupOnly ? t("admin.groupOnlyLead", { groups: ownGroups.map(groupName).join(", ") }) : t("admin.lead")}</p>
          <div className="ad-cards">
            {adminSections.map((section) => {
              const inSection = pages.filter((entry) => entry.section === section);
              return groupOnly && !inSection.length ? null : <section key={section} className="ad-card">
                <h2>{sectionName(section)}</h2>
                <ul>{inSection.map((entry) => <li key={entry.id}>
                  <a href={entry.href} className={entry.planned !== undefined ? "planned" : undefined}>{name(entry)}</a>
                  {entry.href.startsWith("#/admin/p/") ? null : <span>{t("admin.settingCount", { count: (settings ?? []).filter((setting) => setting.module === entry.href.split("/")[2]).length })}</span>}
                </li>)}</ul>
              </section>;
            })}
          </div>
        </>}
        {pageId && (contributed ? <contributed.Page route={parts.slice(4).join("/")}/>
          : pageId === overview.id && !groupOnly ? <Overview/>
          : page ? <Planned entry={page}/>
          : <p className="ad-message">{t("admin.noPage")}</p>)}
        {deploymentLanguages && !words && <DeploymentLanguage/>}
        {settings && !pageId && (!deploymentLanguages || words) && (module || words) && <>
          <h1>{words ? t("admin.searchResults") : moduleName(module)}</h1>
          {module === "localization" && !words && deployment && <a className="ad-button" href="#/admin/localization/deployment">{t("admin.deploymentLanguages")}</a>}
          {module === "workspace" && !words && <p className="ad-lead">{t("admin.serverLead")}</p>}
          <div className={perGroup && !words ? "ad-placed" : undefined}>
            {perGroup && !words && <PlaceColumn module={module} groups={groups} place={place} organizationWide={organizationWide}/>}
            <div className="ad-settings">
              {place.scope === "group" && !words && <p className="ad-lead">{t("admin.groupLead", { name: place.name })}</p>}
              {perGroup && !words && place.scope === "organization" && organizationWide && <div className="ad-member-pick">
                {member ? <span className="ad-chip">{t("admin.forMemberShown", { name: member.entry.name })}
                  <button type="button" className="ad-chip-remove" aria-label={t("admin.forMemberClear")} onClick={() => setMember(undefined)}>×</button></span>
                  : <PeoplePicker label={t("admin.checkMember")} placeholder={t("admin.checkMember")} kinds={["person"]} onPick={explainFor}/>}
              </div>}
              {place.scope === "group" && groupSettings?.failure && <p className="ad-message" role="alert">{groupSettings.failure}</p>}
              {place.scope === "group" && !shownSettings && !groupSettings?.failure && <p className="ad-message" role="status">{t("admin.loading")}</p>}
              {shownSettings && (listed.length ? listed.map((setting) => <SettingRow key={`${place.scope === "group" ? place.group : ""}:${setting.key}:${setting.own?.version ?? 0}:${JSON.stringify(setting.effective)}`}
                setting={setting} onSaved={place.scope === "group" ? loadGroup : load} workspace={principal?.workspace?.id} place={place} groupName={groupName}
                member={member && place.scope === "organization" ? { name: member.entry.name, explained: member.explained.get(setting.key) } : undefined}/>)
                : <p className="ad-message">{t("admin.noSettings")}</p>)}
            </div>
          </div>
        </>}
      </main>
    </div>
  </div>;
}
