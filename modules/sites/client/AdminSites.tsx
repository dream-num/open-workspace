import { useCallback, useEffect, useState } from "react";
import type { Role, Subject } from "@open-workspace/core/access";
import { DRIVE_FILE, HOME_LANDING, type SiteNavigationItem } from "@open-workspace/sites-contracts";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Building, Plus, Trash2 } from "@open-workspace/client-core/ui/icons";
import { getHome, type Home } from "./api";
import { AddPeople, usePeople } from "./Dialogs";
import "./sites.css";

/*
 * Admin › Apps › Sites (S4; SITE-12, SAT-13): the organization's company home. An administrator designates one of the
 * organization's Sites, which moves into its team Drive; sets the name, logo, theme and navigation the workspace draws
 * around it; chooses its audience and publishers, which are the Site's sharing; publishes; and turns landing after
 * signing in on or off. Each change is a capability of the sites module, refused to anyone but the organization's
 * administrators and recorded in the audit log.
 */

interface Candidate { id: string; name: string; address: string | null; published: boolean }
interface AccessList { owner: string; grants: { subject: Subject; role: Role }[] }
interface AdminSetting { key: string; effective: { value?: unknown }; own?: { version: number } }

export default function AdminSites(_props: AdminPageProps) {
  const t = useT();
  const people = usePeople();
  const [home, setHome] = useState<Home>();
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [chosen, setChosen] = useState("");
  const [access, setAccess] = useState<AccessList>();
  const [landing, setLanding] = useState<AdminSetting>();
  // The switch shows what was asked at once; the setting as kept replaces it once saved, or once refused.
  const [landingAsked, setLandingAsked] = useState<boolean>();
  const [name, setName] = useState("");
  const [primary, setPrimary] = useState("#1a73e8");
  const [navigation, setNavigation] = useState<SiteNavigationItem[]>([]);
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const found = await getHome();
      setHome(found);
      setName(found.name ?? "");
      setPrimary(found.theme?.primary ?? "#1a73e8");
      setNavigation(found.navigation ?? []);
      setCandidates(await callCapability<Candidate[]>("sites.home.candidates"));
      setAccess(found.site ? await callCapability<AccessList>("sites.access.get", { site: found.site }) : undefined);
      setLanding((await callCapability<AdminSetting[]>("admin.setting.list", { scope: "organization" })).find((setting) => setting.key === HOME_LANDING));
    } catch (error) { setFailure(errorText(error)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function act(work: () => Promise<unknown>, done?: string) {
    setBusy(true);
    setFailure("");
    try { await work(); await load(); if (done) setNotice(done); } catch (error) { setFailure(errorText(error)); } finally { setBusy(false); }
  }
  const save = (change: object) => act(() => callCapability("sites.home.update", { ...change, expectedVersion: home?.version }), t("sites.home.saved"));
  const upload = (file: File | undefined) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => void save({ logo: { type: file.type, data: String(reader.result).split(",")[1] } });
    reader.readAsDataURL(file);
  };
  const grants = access?.grants ?? [];
  const audience = grants.filter((grant) => grant.role === "viewer");
  const publishers = grants.filter((grant) => grant.role === "editor" || grant.role === "manager");
  const everyone = grants.some((grant) => grant.subject.kind === "members");
  const grant = (subject: Subject, role: Role) => callCapability("sites.access.grant", { site: home!.site, subject, role });
  const revoke = (subject: Subject) => callCapability("sites.access.revoke", { site: home!.site, subject });

  return <>
    <h1>{t("sites.admin.title")}</h1>
    <p className="ad-lead">{t("sites.admin.lead")}</p>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {notice && <p className="ad-message" role="status">{notice}</p>}
    {!home ? <p className="ad-message" role="status">{t("sites.opening")}</p> : <>
      <section className="ad-section ss-admin-section" aria-labelledby="ss-admin-home">
        <h2 id="ss-admin-home"><Building size={20}/> {t("sites.admin.companyHome")}</h2>
        <p className="ad-message">{home.designated ? t("sites.admin.designated", { name: home.name ?? "" }) : t("sites.admin.noneDesignated")}</p>
        <label className="ss-label" htmlFor="ss-admin-site">{t("sites.admin.chooseSite")}</label>
        <div className="ss-admin-row">
          <select id="ss-admin-site" value={chosen || home.site || ""} onChange={(event) => setChosen(event.target.value)}>
            <option value="">{t("sites.admin.noSite")}</option>
            {candidates.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}{entry.published ? "" : ` (${t("sites.notPublishedYet")})`}</option>)}
          </select>
          <button type="button" className="primary" disabled={busy || (chosen || home.site || "") === (home.site ?? "")}
            onClick={() => void act(() => callCapability("sites.home.designate", { site: chosen || null }), t("sites.admin.designatedDone"))}>{t("sites.admin.designate")}</button>
        </div>
        <p className="ss-note">{t("sites.admin.movesHint")}</p>
      </section>
      {home.designated && home.site && <>
        <section className="ad-section ss-admin-section" aria-labelledby="ss-admin-look">
          <h2 id="ss-admin-look">{t("sites.admin.look")}</h2>
          <label className="ss-label" htmlFor="ss-admin-name">{t("sites.admin.name")}</label>
          <div className="ss-admin-row"><input id="ss-admin-name" className="ss-input" value={name} onChange={(event) => setName(event.target.value)}/>
            <button type="button" className="secondary" disabled={busy || !name.trim() || name === home.name} onClick={() => void save({ name })}>{t("sites.save")}</button></div>
          <label className="ss-label" htmlFor="ss-admin-logo">{t("sites.logo")}</label>
          <div className="ss-admin-row">{home.logo && <img src={home.logo} alt={t("sites.admin.currentLogo")} width={40} height={40}/>}
            <input id="ss-admin-logo" type="file" accept="image/png,image/jpeg,image/svg+xml,image/webp,image/gif" onChange={(event) => upload(event.target.files?.[0])}/></div>
          <label className="ss-label" htmlFor="ss-admin-color">{t("sites.themeColor")}</label>
          <div className="ss-admin-row"><input id="ss-admin-color" type="color" value={primary} onChange={(event) => setPrimary(event.target.value)}/>
            <button type="button" className="secondary" disabled={busy || primary === home.theme?.primary} onClick={() => void save({ theme: { primary } })}>{t("sites.save")}</button></div>
          <h3>{t("sites.settingsNavigation")}</h3>
          <ul className="ss-navigation">
            {navigation.map((item, index) => <li key={index}>
              <input value={item.label} aria-label={t("sites.navigationLabel")} onChange={(event) => setNavigation(navigation.map((other, at) => at === index ? { ...other, label: event.target.value } : other))}/>
              <input value={"page" in item.target ? item.target.page : "url" in item.target ? item.target.url : item.target.resource.id} aria-label={t("sites.admin.target")}
                onChange={(event) => setNavigation(navigation.map((other, at) => at !== index ? other
                  : { ...other, target: /^https?:/.test(event.target.value) ? { url: event.target.value } : /\.html?$/.test(event.target.value) ? { page: event.target.value } : { resource: { workspace: "", type: DRIVE_FILE, id: event.target.value } } }))}/>
              <button type="button" className="ss-icon" aria-label={t("sites.removeItem")} title={t("sites.removeItem")} onClick={() => setNavigation(navigation.filter((_item, at) => at !== index))}><Trash2 size={18}/></button>
            </li>)}
          </ul>
          <p className="ss-note">{t("sites.admin.targetHint")}</p>
          <div className="ss-admin-row">
            <button type="button" className="ss-add" onClick={() => setNavigation([...navigation, { label: t("sites.newItem"), target: { page: "index.html" } }])}><Plus size={18}/>{t("sites.addItem")}</button>
            <button type="button" className="secondary" disabled={busy} onClick={() => void save({ navigation })}>{t("sites.admin.saveNavigation")}</button>
          </div>
        </section>
        <section className="ad-section ss-admin-section" aria-labelledby="ss-admin-audience">
          <h2 id="ss-admin-audience">{t("sites.admin.audience")}</h2>
          <label className="ss-check"><input type="checkbox" checked={everyone} disabled={busy}
            onChange={(event) => void act(() => event.target.checked ? grant({ kind: "members" }, "viewer") : revoke({ kind: "members" }))}/>{t("sites.admin.allMembers")}</label>
          <AddPeople placeholder={t("sites.admin.addAudience")} except={new Set(grants.map((entry) => entry.subject.kind === "members" ? "members" : `${entry.subject.kind}:${entry.subject.id}`))}
            disabled={busy} roles={[{ value: "viewer", label: t("sites.admin.audienceRole") }, { value: "editor", label: t("sites.admin.publisherRole") }]}
            onAdd={async (picked, role) => { await act(async () => { for (const entry of picked) await grant({ kind: entry.kind, id: entry.id }, role); }); return true; }}/>
          <h3>{t("sites.admin.audienceList")}</h3>
          <ul className="ss-people" aria-label={t("sites.admin.audienceList")}>{audience.filter((entry) => entry.subject.kind !== "members").map((entry) => <li key={people.keyOf(entry.subject)}>
            <span className="ss-who"><strong>{people.name(entry.subject)}</strong></span>
            <button type="button" className="text-button" onClick={() => void act(() => revoke(entry.subject))}>{t("sites.share.removeAccess")}</button></li>)}</ul>
          <h3>{t("sites.admin.publishers")}</h3>
          <ul className="ss-people" aria-label={t("sites.admin.publishers")}>{publishers.map((entry) => <li key={people.keyOf(entry.subject)}>
            <span className="ss-who"><strong>{people.name(entry.subject)}</strong></span>
            <button type="button" className="text-button" onClick={() => void act(() => revoke(entry.subject))}>{t("sites.share.removeAccess")}</button></li>)}</ul>
        </section>
        <section className="ad-section ss-admin-section" aria-labelledby="ss-admin-publish">
          <h2 id="ss-admin-publish">{t("sites.admin.publishing")}</h2>
          <div className="ss-admin-row">
            <button type="button" className="primary" disabled={busy} onClick={() => void act(() => callCapability("sites.release.publish", { site: home.site }), t("sites.admin.publishedDone"))}>{t("sites.admin.publishLatest")}</button>
            <a className="secondary" href={`#/file/${home.site}`}>{t("sites.admin.openEditor")}</a>
            <a className="secondary" href="#/company">{t("sites.admin.viewHome")}</a>
          </div>
          <label className="ss-check"><input type="checkbox" checked={landingAsked ?? landing?.effective.value !== false} disabled={busy || !landing}
            onChange={(event) => {
              const value = event.target.checked;
              setLandingAsked(value);
              void act(() => callCapability("admin.setting.change", { key: HOME_LANDING, value, expectedVersion: landing?.own?.version ?? 0 })).finally(() => setLandingAsked(undefined));
            }}/>{t("sites.admin.landing")}</label>
        </section>
      </>}
    </>}
  </>;
}
