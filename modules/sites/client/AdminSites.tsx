import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { displayDateTime } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ArrowDown, ArrowUp } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  COMPANY_HOME, homeLogoTypes, SITE_KIND, type CompanyHomeSettings, type HomeSubject, type SiteNavigationItem,
} from "@open-workspace/sites-contracts";
import "./sites.css";

/*
 * Admin › Apps › Sites: the company home (docs/design/sites.md, section 3; SITE-12). Rows of the console's settings,
 * each read with what is in effect and opened to change it: which Site it is, how the workspace draws its header, its
 * navigation, who sees it and who publishes it. Every row saves through a capability of its own, the same a program
 * calls, so the audit log says who changed what. Nothing here opens the Site or changes its HTML.
 */

interface Member { userId: string; name: string; email?: string; state: string }
interface Group { id: string; name: string }
/** A file as Drive's page in Admin finds it: what it is and whose, never what is in it. */
interface Found { id: string; name: string; kind: string; owner: { id: string; name?: string } }

/** One row of the page, as the console's settings are: what it is at the start, its value and its form at the end. */
function Row({ id, title, hint, children }: { id: string; title: string; hint: string; children: ReactNode }) {
  return <section className="ad-setting" aria-labelledby={`sites-home-${id}`}>
    <div className="ad-setting-head"><h3 id={`sites-home-${id}`}>{title}</h3><p>{hint}</p></div>
    <div className="ad-setting-body">{children}</div>
  </section>;
}

/** Runs a change and keeps what it was refused with, for the row to say. */
function useSaving(onSaved: (settings: CompanyHomeSettings) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(change: () => Promise<CompanyHomeSettings>) {
    setBusy(true);
    setError("");
    try {
      onSaved(await change());
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, save, clear: () => setError("") };
}

const asBase64 = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
  reader.onerror = () => reject(reader.error ?? new Error("The file could not be read."));
  reader.readAsDataURL(file);
});

function SiteRow({ settings, onSaved }: { settings: CompanyHomeSettings | null; onSaved: (settings: CompanyHomeSettings) => void }) {
  const t = useT();
  const locale = useLocale();
  const [editing, setEditing] = useState(false);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<Found[]>();
  const [searchError, setSearchError] = useState("");
  const [after, setAfter] = useState("");
  const [more, setMore] = useState(false);
  const { busy, error, save, clear } = useSaving((next) => { setEditing(false); onSaved(next); });
  useEffect(() => {
    if (!editing) return;
    let live = true;
    setSearchError("");
    setMore(false);
    if (!after) setFound(undefined);
    // Drive's search for administrators finds a Site whoever made it, by its name. Looking is recorded there, so it is
    // asked once the typing rests.
    const asking = window.setTimeout(() => {
      callCapability<Found[]>("drive.admin.file.search", { query: query.trim(), kind: SITE_KIND, trashed: false, limit: 21, ...(after && { after }) })
        .then(files => {
          if (!live) return;
          setFound(previous => [...(after ? previous ?? [] : []), ...files.slice(0, 20)]);
          setMore(files.length > 20);
        }, failure => { if (live) setSearchError(errorText(failure)); });
    }, 300);
    return () => { live = false; window.clearTimeout(asking); };
  }, [editing, query, after]);
  return <Row id="site" title={t("sites.admin.site")} hint={t("sites.admin.siteHint")}>
    {!editing && <>
      <div className="ad-value">{settings ? settings.siteName || t("sites.admin.siteGone") : t("sites.admin.notDesignated")}</div>
      {settings && <div className="ad-source">
        {!settings.available && <span className="ad-error" role="alert">{t("sites.admin.siteUnavailable")}</span>}
        {settings.drive && <span>{t("sites.admin.inDrive", { drive: settings.drive.name })}</span>}
        <span>{settings.release ? t("sites.admin.release", { number: settings.release.number, when: displayDateTime(settings.release.publishedAt, locale) }) : t("sites.admin.notPublished")}</span>
        <span>{t("sites.admin.designatedBy", { name: settings.designatedBy.name })}</span>
      </div>}
      <div className="ad-actions">
        <button type="button" className="ad-button" onClick={() => { clear(); setAfter(""); setEditing(true); }}>{settings ? t("sites.admin.designateAnother") : t("sites.admin.designate")}</button>
        <a className="ad-button ss-admin-link" href="#/sites">{t("sites.admin.goToSites")}</a>
        {settings?.available && <a className="ad-button ss-admin-link" href={COMPANY_HOME}>{t("sites.admin.open")}</a>}
      </div>
    </>}
    {editing && <div className="ad-edit">
      <p className="ad-hint">{t("sites.admin.designateHint")}</p>
      <input className="ad-input" type="search" aria-label={t("sites.admin.findSite")} placeholder={t("sites.admin.findSite")} value={query} onChange={(event) => { setAfter(""); setQuery(event.target.value); }}/>
      {searchError && <p role="alert" className="ad-error">{searchError}</p>}
      {found && !found.length && <p className="ad-message">{t("sites.admin.noSites")}</p>}
      {found && found.length > 0 && <ul className="ss-admin-list" aria-label={t("sites.admin.sitesFound")}>
        {found.map((file) => <li key={file.id}>
          <span><strong>{file.name}</strong><small><PersonChip id={file.owner.id} name={file.owner.name} size={22}/></small></span>
          {file.id === settings?.site && settings.available ? <span className="ad-hint">{t("sites.admin.current")}</span>
            : <button type="button" className="ad-button" disabled={busy} aria-label={t("sites.admin.designateNamed", { name: file.name })}
              onClick={() => void save(() => callCapability<CompanyHomeSettings>("sites.home.designate", { site: file.id }))}>{t("sites.admin.designate")}</button>}
        </li>)}
      </ul>}
      {more && found?.length && <button type="button" className="ad-button" onClick={() => setAfter(found.at(-1)!.id)}>{t("sites.admin.moreSites")}</button>}
      <div className="ad-actions"><button type="button" className="ad-button" disabled={busy} onClick={() => setEditing(false)}>{t("sites.cancel")}</button></div>
    </div>}
    {error && <div className="ad-error" role="alert">{error}</div>}
  </Row>;
}

function LookRow({ settings, onSaved }: { settings: CompanyHomeSettings; onSaved: (settings: CompanyHomeSettings) => void }) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(settings.name);
  const [primary, setPrimary] = useState(settings.theme.primary);
  const [surface, setSurface] = useState(settings.theme.surface ?? "");
  const [logo, setLogo] = useState<File | null>();
  const { busy, error, save, clear } = useSaving((next) => { setEditing(false); onSaved(next); });
  const [problem, setProblem] = useState("");
  const open = () => { setName(settings.name); setPrimary(settings.theme.primary); setSurface(settings.theme.surface ?? ""); setLogo(undefined); setProblem(""); clear(); setEditing(true); };
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (logo && logo.size > settings.logoBytes) { setProblem(t("sites.admin.logoTooLarge", { size: Math.floor(settings.logoBytes / 1024) })); return; }
    setProblem("");
    const picture = logo ? { logo: { content: await asBase64(logo) } } : logo === null ? { logo: null } : {};
    await save(() => callCapability<CompanyHomeSettings>("sites.home.update", {
      name, theme: { primary, ...(surface ? { surface } : {}) }, expectedVersion: settings.version, ...picture,
    }));
  }
  return <Row id="look" title={t("sites.admin.look")} hint={t("sites.admin.lookHint")}>
    {!editing && <>
      <div className="ad-value ss-admin-brand">
        {settings.logo && <img src={settings.logo} alt={t("sites.admin.logo")}/>}
        <span>{settings.name}</span>
        <i style={{ background: settings.theme.primary }} title={settings.theme.primary}/>
        {settings.theme.surface && <i style={{ background: settings.theme.surface }} title={settings.theme.surface}/>}
      </div>
      <div className="ad-actions"><button type="button" className="ad-button" onClick={open}>{t("sites.admin.change")}</button></div>
    </>}
    {editing && <form className="ad-edit" onSubmit={(event) => void submit(event)}>
      <label className="ad-hint">{t("sites.admin.name")}
        <input className="ad-input ss-admin-field" value={name} maxLength={200} required disabled={busy} onChange={(event) => setName(event.target.value)}/></label>
      <label className="ad-hint">{t("sites.admin.logo")}
        <input className="ss-admin-field" type="file" accept={homeLogoTypes.join(",")} disabled={busy || logo === null} onChange={(event) => setLogo(event.target.files?.[0])}/></label>
      <p className="ad-hint">{t("sites.admin.logoHint", { size: Math.floor(settings.logoBytes / 1024) })}</p>
      {settings.logo && <label className="ad-switch"><input type="checkbox" checked={logo === null} disabled={busy} onChange={(event) => setLogo(event.target.checked ? null : undefined)}/>{t("sites.admin.removeLogo")}</label>}
      <label className="ad-switch"><input type="color" value={primary} disabled={busy} aria-label={t("sites.admin.primary")} onChange={(event) => setPrimary(event.target.value)}/>{t("sites.admin.primary")}</label>
      <label className="ad-switch"><input type="checkbox" checked={Boolean(surface)} disabled={busy} onChange={(event) => setSurface(event.target.checked ? "#ffffff" : "")}/>{t("sites.admin.ownSurface")}</label>
      {surface && <label className="ad-switch"><input type="color" value={surface} disabled={busy} aria-label={t("sites.admin.surface")} onChange={(event) => setSurface(event.target.value)}/>{t("sites.admin.surface")}</label>}
      <div className="ad-actions">
        <button type="button" className="ad-button" disabled={busy} onClick={() => setEditing(false)}>{t("sites.cancel")}</button>
        <button type="submit" className="ad-button primary" disabled={busy || !name.trim()}>{t("sites.admin.save")}</button>
      </div>
    </form>}
    {(problem || error) && <div className="ad-error" role="alert">{problem || error}</div>}
  </Row>;
}

type Draft = { label: string; kind: "page" | "url" | "file"; value: string };
const draftOf = (item: SiteNavigationItem): Draft => "page" in item.target ? { label: item.label, kind: "page", value: item.target.page }
  : "url" in item.target ? { label: item.label, kind: "url", value: item.target.url } : { label: item.label, kind: "file", value: item.target.resource.id };
/** A file is named by its id or by the link people copy, whose last part is the id. */
const fileId = (value: string) => value.trim().replace(/\?.*$/, "").split("/").filter(Boolean).pop() ?? "";
const itemOf = ({ label, kind, value }: Draft) => ({
  label, target: kind === "page" ? { page: value.trim() } : kind === "url" ? { url: value.trim() } : { resource: { type: FILE_RESOURCE, id: fileId(value) } },
});

function NavigationRow({ settings, onSaved }: { settings: CompanyHomeSettings; onSaved: (settings: CompanyHomeSettings) => void }) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [items, setItems] = useState<Draft[]>([]);
  const { busy, error, save, clear } = useSaving((next) => { setEditing(false); onSaved(next); });
  const change = (index: number, patch: Partial<Draft>) => setItems((list) => list.map((item, at) => at === index ? { ...item, ...patch } : item));
  const move = (index: number, by: number) => setItems((list) => {
    const next = [...list];
    [next[index], next[index + by]] = [next[index + by], next[index]];
    return next;
  });
  const kinds: Draft["kind"][] = ["page", "url", "file"];
  return <Row id="navigation" title={t("sites.admin.navigation")} hint={t("sites.admin.navigationHint")}>
    {!editing && <>
      {settings.navigation.length ? <ol className="ss-admin-items">{settings.navigation.map(draftOf).map((item, index) =>
        <li key={index}><strong>{item.label}</strong><small>{t(`sites.admin.leadsTo.${item.kind}`, { value: item.value })}</small></li>)}</ol>
        : <div className="ad-value">{t("sites.admin.noNavigation")}</div>}
      <div className="ad-actions"><button type="button" className="ad-button" onClick={() => { setItems(settings.navigation.map(draftOf)); clear(); setEditing(true); }}>{t("sites.admin.change")}</button></div>
    </>}
    {editing && <form className="ad-edit" onSubmit={(event) => { event.preventDefault(); void save(() => callCapability<CompanyHomeSettings>("sites.home.navigation.set", { items: items.map(itemOf), expectedVersion: settings.version })); }}>
      <ol className="ss-admin-navigation">
        {items.map((item, index) => <li key={index}>
          <input className="ad-input" aria-label={t("sites.admin.itemLabel", { number: index + 1 })} placeholder={t("sites.admin.label")} value={item.label} maxLength={80} required disabled={busy}
            onChange={(event) => change(index, { label: event.target.value })}/>
          <SelectControl className="ad-input" aria-label={t("sites.admin.itemKind", { number: index + 1 })} value={item.kind} disabled={busy} onChange={(event) => change(index, { kind: event.target.value as Draft["kind"] })}>
            {kinds.map((kind) => <option key={kind} value={kind}>{t(`sites.admin.kind.${kind}`)}</option>)}
          </SelectControl>
          <input className="ad-input" aria-label={t("sites.admin.itemTarget", { number: index + 1 })} placeholder={t(`sites.admin.placeholder.${item.kind}`)} value={item.value} required disabled={busy}
            onChange={(event) => change(index, { value: event.target.value })}/>
          <button type="button" className="ad-button" disabled={busy || index === 0} aria-label={t("sites.admin.moveUp", { number: index + 1 })} onClick={() => move(index, -1)}><ArrowUp size={16}/></button>
          <button type="button" className="ad-button" disabled={busy || index === items.length - 1} aria-label={t("sites.admin.moveDown", { number: index + 1 })} onClick={() => move(index, 1)}><ArrowDown size={16}/></button>
          <button type="button" className="ad-button" disabled={busy} aria-label={t("sites.admin.removeItem", { number: index + 1 })} onClick={() => setItems((list) => list.filter((_item, at) => at !== index))}>{t("sites.admin.remove")}</button>
        </li>)}
      </ol>
      <div className="ad-actions">
        <button type="button" className="ad-button" disabled={busy || items.length >= 50} onClick={() => setItems((list) => [...list, { label: "", kind: "page", value: "" }])}>{t("sites.addItem")}</button>
      </div>
      <p className="ad-hint">{t("sites.admin.fileHint")}</p>
      <div className="ad-actions">
        <button type="button" className="ad-button" disabled={busy} onClick={() => setEditing(false)}>{t("sites.cancel")}</button>
        <button type="submit" className="ad-button primary" disabled={busy}>{t("sites.admin.save")}</button>
      </div>
    </form>}
    {error && <div className="ad-error" role="alert">{error}</div>}
  </Row>;
}

const keyOf = (subject: HomeSubject) => subject.kind === "members" ? "members" : `${subject.kind}:${subject.id}`;

const peoplePageSize = 20;

function PeopleRow({ list, settings, members, groups, onSaved }: {
  list: "audience" | "publishers"; settings: CompanyHomeSettings; members: Member[]; groups: Group[]; onSaved: (settings: CompanyHomeSettings) => void;
}) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [chosen, setChosen] = useState<HomeSubject[]>([]);
  const [query, setQuery] = useState("");
  const [options, setOptions] = useState<Member[]>([]);
  const [offset, setOffset] = useState(0);
  const [added, setAdded] = useState<Member[]>([]);
  const [searchError, setSearchError] = useState("");
  useEffect(() => {
    if (!editing) return;
    const controller = new AbortController();
    setOptions([]);
    setSearchError("");
    const timer = setTimeout(() => {
      void callCapability<Member[]>("organization.member.list", { query: query.trim(), activeOnly: true, limit: peoplePageSize + 1, offset }, { signal: controller.signal })
        .then(rows => { if (!controller.signal.aborted) setOptions(rows); }, cause => { if (!controller.signal.aborted) setSearchError(errorText(cause)); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [editing, query, offset]);
  const { busy, error, save, clear } = useSaving((next) => { setEditing(false); onSaved(next); });
  const nameOf = (subject: HomeSubject) => subject.kind === "members" ? t("sites.admin.everyone")
    : subject.kind === "group" ? groups.find((group) => group.id === subject.id)?.name ?? subject.id
      : [...members, ...added].find((member) => member.userId === subject.id)?.name ?? subject.id;
  const has = (subject: HomeSubject) => chosen.some((entry) => keyOf(entry) === keyOf(subject));
  const add = (subject: HomeSubject) => setChosen((entries) => entries.some((entry) => keyOf(entry) === keyOf(subject)) ? entries : [...entries, subject]);
  const everyone = has({ kind: "members" });
  const current = settings[list];
  const text = list === "audience" ? { title: t("sites.admin.audience"), hint: t("sites.admin.audienceHint"), none: t("sites.admin.audienceNone") }
    : { title: t("sites.admin.publishers"), hint: t("sites.admin.publishersHint"), none: t("sites.admin.publishersNone") };
  return <Row id={list} title={text.title} hint={text.hint}>
    {!editing && <>
      {current.length ? <ul className="ss-admin-people" aria-label={text.title}>{current.map((subject) => <li key={keyOf(subject)}>{nameOf(subject)}</li>)}</ul>
        : <div className="ad-value">{text.none}</div>}
      <div className="ad-actions"><button type="button" className="ad-button" disabled={!settings.available} onClick={() => { setChosen(current); clear(); setEditing(true); }}>{t("sites.admin.change")}</button></div>
    </>}
    {editing && <form className="ad-edit" onSubmit={(event) => { event.preventDefault(); void save(() => list === "audience"
      ? callCapability<CompanyHomeSettings>("sites.home.audience.set", { subjects: chosen }) : callCapability<CompanyHomeSettings>("sites.home.publishers.set", { subjects: chosen })); }}>
      {list === "audience" && <label className="ad-switch"><input type="checkbox" checked={everyone} disabled={busy}
        onChange={(event) => event.target.checked ? add({ kind: "members" }) : setChosen((entries) => entries.filter((entry) => entry.kind !== "members"))}/>{t("sites.admin.everyoneHint")}</label>}
      <SelectControl className="ad-input" aria-label={t("sites.admin.addGroup")} value="" disabled={busy} onChange={(event) => { if (event.target.value) add({ kind: "group", id: event.target.value }); }}>
        <option value="">{t("sites.admin.addGroup")}</option>
        {groups.filter((group) => !has({ kind: "group", id: group.id })).map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
      </SelectControl>
      <input type="search" className="ad-input" aria-label={t("sites.admin.findPerson")} placeholder={t("sites.admin.findPerson")} value={query} maxLength={200}
        onChange={event => { setQuery(event.target.value); setOffset(0); }}/>
      <SelectControl className="ad-input" aria-label={t("sites.admin.addPerson")} value="" disabled={busy} onChange={(event) => { const person = options.find(item => item.userId === event.target.value);
        if (person) { setAdded(existing => [...existing, person]); add({ kind: "user", id: person.userId }); } }}>
        <option value="">{t("sites.admin.addPerson")}</option>
        {options.slice(0, peoplePageSize).filter((member) => member.state === "active" && !has({ kind: "user", id: member.userId })).map((member) =>
          <option key={member.userId} value={member.userId}>{member.email ? `${member.name} (${member.email})` : member.name}</option>)}
      </SelectControl>
      {searchError && <div className="ad-error" role="alert">{searchError}</div>}
      {(offset > 0 || options.length > peoplePageSize) && <div className="ad-actions">
        <button type="button" className="ad-button" disabled={busy || !offset} onClick={() => setOffset(offset - peoplePageSize)}>{t("sites.admin.previousPeople")}</button>
        <button type="button" className="ad-button" disabled={busy || options.length <= peoplePageSize} onClick={() => setOffset(offset + peoplePageSize)}>{t("sites.admin.nextPeople")}</button>
      </div>}
      <ul className="ss-admin-list">
        {chosen.filter((subject) => subject.kind !== "members").map((subject) => <li key={keyOf(subject)}>
          <span><strong>{nameOf(subject)}</strong><small>{t(subject.kind === "group" ? "sites.admin.aGroup" : "sites.admin.aPerson")}</small></span>
          <button type="button" className="ad-button" disabled={busy} aria-label={t("sites.admin.removeNamed", { name: nameOf(subject) })}
            onClick={() => setChosen((entries) => entries.filter((entry) => keyOf(entry) !== keyOf(subject)))}>{t("sites.admin.remove")}</button>
        </li>)}
      </ul>
      <div className="ad-actions">
        <button type="button" className="ad-button" disabled={busy} onClick={() => setEditing(false)}>{t("sites.cancel")}</button>
        <button type="submit" className="ad-button primary" disabled={busy}>{t("sites.admin.save")}</button>
      </div>
    </form>}
    {error && <div className="ad-error" role="alert">{error}</div>}
  </Row>;
}

export default function AdminSites() {
  const t = useT();
  // `null`: the organization has designated none yet.
  const [settings, setSettings] = useState<CompanyHomeSettings | null>();
  const [failure, setFailure] = useState("");
  const [members, setMembers] = useState<Member[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const load = useCallback(() => {
    callCapability<CompanyHomeSettings>("sites.home.settings.get").then((found) => { setSettings(found); setFailure(""); }, (error: unknown) => {
      if (error instanceof CapabilityRefusal && error.code === "not_found") { setSettings(null); setFailure(""); } else setFailure(errorText(error));
    });
  }, []);
  useEffect(load, [load]);
  useEffect(() => {
    if (!settings) return;
    const ids = [...new Set([...settings.audience, ...settings.publishers].flatMap(item => item.kind === "user" ? [item.id] : []))];
    const controller = new AbortController();
    const { signal } = controller;
    const batches = [];
    for (let start = 0; start < ids.length; start += 200) {
      batches.push(callCapability<Member[]>("organization.member.list", { ids: ids.slice(start, start + 200) }, { signal }));
    }
    void Promise.all(batches).then(rows => { if (!signal.aborted) setMembers(rows.flat()); }, () => undefined);
    void callCapability<Group[]>("organization.group.list", {}, { signal }).then(rows => { if (!signal.aborted) setGroups(rows); }, () => undefined);
    return () => controller.abort();
  }, [settings]);
  return <>
    <h1>{t("sites.admin.title")}</h1>
    <p className="ad-lead">{t("sites.admin.lead")}</p>
    {failure && <p className="ad-message" role="alert">{failure}</p>}
    {!failure && settings === undefined && <LoadingBar label={t("sites.opening")}/>}
    {!failure && settings !== undefined && <>
      <SiteRow settings={settings} onSaved={setSettings}/>
      {settings && <>
        <LookRow key={`look:${settings.version}`} settings={settings} onSaved={setSettings}/>
        <NavigationRow key={`navigation:${settings.version}`} settings={settings} onSaved={setSettings}/>
        <PeopleRow list="audience" settings={settings} members={members} groups={groups} onSaved={setSettings}/>
        <PeopleRow list="publishers" settings={settings} members={members} groups={groups} onSaved={setSettings}/>
      </>}
    </>}
  </>;
}
