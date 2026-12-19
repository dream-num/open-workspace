import { inspectPerson, PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { attribute } from "./html";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Role, Subject } from "@open-workspace/core/access";
import {
  addressProblem, analyticsIdProblem, customDomainProblem, directionOfTag, siteFileType, sitesAddresses, siteThemes,
  type LanguageRouting, type SiteAnalyticsReport, type SiteAnnouncementBanner, type SiteLanguages, type SiteNavigationItem, type SiteVersion,
} from "@open-workspace/sites-contracts";
import { interfaceLanguages } from "@open-workspace/core/localization";
import { FilePicker } from "@open-workspace/client-core/files/FilePicker";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { ArrowLeft, Building, Globe, Lock, Plus, Settings, Trash2, Users, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { getAnalytics, listVersions, publish, reviewPublication, unpublish, updateProject, type Project } from "./api";

/* The editor's dialogs, after Google Sites': Share with others, Publish to the web, Embed, a new page and the settings. */

interface Member { userId: string; name: string; email?: string; picture?: string; state: string }
interface Group { id: string; name: string; email?: string }
interface AccessList { owner: string; grants: { subject: Subject; role: Role; inherited?: string }[] }
type Person = { kind: "user" | "group"; id: string; name: string; email?: string; picture?: string };

const keyOf = (subject: Subject) => subject.kind === "members" ? "members" : `${subject.kind}:${subject.id}`;
const initial = (name: string) => (name.trim()[0] ?? "?").toUpperCase();

function useDirectory() {
  const [members, setMembers] = useState<Member[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  useEffect(() => {
    void callCapability<Member[]>("organization.member.list").then(setMembers, () => undefined);
    void callCapability<Group[]>("organization.group.list").then(setGroups, () => undefined);
  }, []);
  const name = (subject: Subject) => subject.kind === "group" ? groups.find((group) => group.id === subject.id)?.name ?? subject.id
    : subject.kind === "user" ? members.find((member) => member.userId === subject.id)?.name ?? subject.id : "";
  const email = (subject: Subject) => subject.kind === "user" ? members.find((member) => member.userId === subject.id)?.email : undefined;
  const find = (query: string, except: Set<string>): Person[] => {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    return [
      ...members.filter((member) => member.state === "active").map((member): Person => ({ kind: "user", id: member.userId, name: member.name, email: member.email, picture: member.picture })),
      ...groups.map((group): Person => ({ kind: "group", id: group.id, name: group.name, email: group.email })),
    ].filter((entry) => !except.has(keyOf(entry)) && (entry.name.toLowerCase().includes(needle) || entry.email?.toLowerCase().includes(needle))).slice(0, 8);
  };
  return { name, email, find, members };
}

/** A field that finds people and groups of the organization to add. */
function AddPeople({ placeholder, except, disabled, roles, onAdd }: {
  placeholder: string; except: Set<string>; disabled: boolean; roles: { value: Role; label: string }[]; onAdd: (people: Person[], role: Role) => Promise<boolean>;
}) {
  const t = useT();
  const directory = useDirectory();
  const [query, setQuery] = useState("");
  const list = useId();
  const [picked, setPicked] = useState<Person[]>([]);
  const [role, setRole] = useState<Role>(roles[0].value);
  const suggestions = directory.find(query, new Set([...except, ...picked.map(keyOf)]));
  return <div className="ss-add-people">
    <div className="ss-field">
      {picked.map((entry) => <span key={keyOf(entry)} className="ss-chip-person">
        {entry.kind === "user" ? <PersonChip id={entry.id} name={entry.name} picture={entry.picture} size={22}/> : entry.name}
        <button type="button" aria-label={t("sites.share.removeName", { name: entry.name })} onClick={() => setPicked(picked.filter((other) => other !== entry))}><X size={16}/></button></span>)}
      <input value={query} disabled={disabled} placeholder={placeholder} aria-label={placeholder} role="combobox" aria-controls={suggestions.length ? list : undefined} aria-activedescendant={suggestions.length ? list + "-0" : undefined} aria-expanded={suggestions.length > 0} aria-autocomplete="list"
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => { if (!inspectPerson(event) && event.key === "Enter" && suggestions[0]) { event.preventDefault(); setPicked([...picked, suggestions[0]]); setQuery(""); } }}/>
    </div>
    {suggestions.length > 0 && <ul id={list} className="ss-suggestions" role="listbox">
      {suggestions.map((entry, index) => <li id={list + "-" + index} key={keyOf(entry)} role="option" aria-selected={false}
        aria-label={entry.email ? `${entry.name} ${entry.email}` : entry.name}
        onMouseDown={(event) => { event.preventDefault(); setPicked([...picked, entry]); setQuery(""); }}>
        {entry.kind === "user" ? <PersonChip id={entry.id} name={entry.name} picture={entry.picture} size={32} avatarOnly defer/> : <span className="ss-avatar" aria-hidden><Users size={18}/></span>}
        <span className="ss-who"><strong>{entry.name}</strong>{entry.email && <small>{entry.email}</small>}</span>
      </li>)}
    </ul>}
    {picked.length > 0 && <div className="ss-add-row">
      {roles.length > 1 ? <SelectControl value={role} aria-label={t("sites.share.roleForNew")} onChange={(event) => setRole(event.target.value as Role)}>
        {roles.map((entry) => <option key={entry.value} value={entry.value}>{entry.label}</option>)}
      </SelectControl> : <span>{roles[0].label}</span>}
      <button type="button" className="text-button" onClick={() => setPicked([])}>{t("sites.cancel")}</button>
      <button type="button" className="primary" onClick={() => void onAdd(picked, role).then((done) => { if (done) setPicked([]); })}>{t("sites.share.send")}</button>
    </div>}
  </div>;
}

/**
 * Share with others, as Google Sites has it: the draft's editors, who are the Site's Drive file's, apart from the
 * published site's viewers and publishers; general access for each; and behind the gear whether editors publish.
 */
export function ShareSiteDialog({ file, project, onClose, onChanged }: { file: WorkspaceFile; project: Project; onClose: () => void; onChanged: () => void }) {
  const t = useT();
  const title = useId();
  const who = useSession();
  const me = who?.principal?.user.id;
  const organization = who?.principal?.workspace?.name ?? t("sites.share.yourOrganization");
  const directory = useDirectory();
  const [draft, setDraft] = useState<AccessList>();
  const [published, setPublished] = useState<AccessList>();
  const [view, setView] = useState<"people" | "published" | "settings">("people");
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const canManage = project.access.canManage;

  const load = async () => {
    setDraft(await callCapability<AccessList>("drive.access.get", { id: file.id }).catch(() => undefined));
    setPublished(await callCapability<AccessList>("sites.access.get", { site: project.id }).catch(() => undefined));
  };
  useEffect(() => { void load(); }, [file.id, project.id]);
  async function act(change: () => Promise<unknown>) {
    setBusy(true);
    setFailure("");
    try { await change(); await load(); onChanged(); return true; } catch (error) { setFailure(errorText(error)); return false; } finally { setBusy(false); }
  }
  const grantDraft = (subject: Subject, role: Role) => callCapability("drive.access.grant", { id: file.id, subject, role });
  const revokeDraft = (subject: Subject) => callCapability("drive.access.revoke", { id: file.id, subject });
  const grantSite = (subject: Subject, role: Role) => callCapability("sites.access.grant", { site: project.id, subject, role });
  const revokeSite = (subject: Subject) => callCapability("sites.access.revoke", { site: project.id, subject });

  const draftPeople = (draft?.grants ?? []).filter((grant) => grant.subject.kind !== "members" && !grant.inherited);
  const draftGeneral = draft?.grants.find((grant) => grant.subject.kind === "members");
  const sitePeople = (published?.grants ?? []).filter((grant) => grant.subject.kind !== "members");
  const siteGeneral = published?.grants.find((grant) => grant.subject.kind === "members");
  const roleName = (role: Role) => t(`sites.share.role.${role}`);

  const person = (subject: Subject, fixed: string | undefined, roleSelect?: { role: Role; choices: Role[]; onChange: (role: Role | "remove") => void }) => {
    const name = directory.name(subject);
    const member = subject.kind === "user" ? directory.members.find(entry => entry.userId === subject.id) : undefined;
    return <li key={keyOf(subject)}>{member ? <PersonChip id={member.userId} name={name} picture={member.picture} size={32} avatarOnly defer/>
      : <span className="ss-avatar" aria-hidden>{subject.kind === "group" ? <Users size={18}/> : initial(name)}</span>}
      <span className="ss-who"><strong>{name}{subject.kind === "user" && subject.id === me ? ` ${t("sites.share.you")}` : ""}</strong>{directory.email(subject) && <small>{directory.email(subject)}</small>}</span>
      {roleSelect ? <SelectControl className="ss-role" value={roleSelect.role} disabled={busy} aria-label={t("sites.share.roleOf", { name })} onChange={(event) => roleSelect.onChange(event.target.value as Role | "remove")}>
        {roleSelect.choices.map((choice) => <option key={choice} value={choice}>{roleName(choice)}</option>)}
        <option value="remove">{t("sites.share.removeAccess")}</option>
      </SelectControl> : <span className="ss-fixed">{fixed}</span>}
    </li>;
  };

  return <Modal className="ss-share" labelledBy={title} onClose={onClose}>
    <div className="ss-dialog-head">
      {view !== "people" && <button type="button" className="ss-icon" aria-label={t("sites.share.back")} title={t("sites.share.back")} onClick={() => setView("people")}><ArrowLeft size={24}/></button>}
      <h2 id={title}>{view === "settings" ? t("sites.share.settingsTitle") : view === "published" ? t("sites.share.publishedTitle") : t("sites.share.title", { name: file.name })}</h2>
      {view === "people" && <button type="button" className="ss-icon" aria-label={t("sites.share.settings")} title={t("sites.share.settings")} onClick={() => setView("settings")}><Settings size={24}/></button>}
    </div>
    {failure && <p className="ss-error" role="alert">{failure}</p>}
    {view === "settings" ? <div className="ss-share-settings">
      <label className="ss-check"><input type="checkbox" checked={project.editorsPublish} disabled={!canManage || busy}
        onChange={(event) => void act(() => callCapability("sites.project.update", { site: project.id, editorsPublish: event.target.checked }))}/>{t("sites.share.editorsCanPublish")}</label>
      {!canManage && <p className="ss-note">{t("sites.share.onlyOwners")}</p>}
    </div> : view === "published" ? <>
      <AddPeople key="published" placeholder={t("sites.share.addViewers")} except={new Set(sitePeople.map((grant) => keyOf(grant.subject)))} disabled={!project.access.canShare || busy}
        roles={[{ value: "viewer", label: roleName("viewer") }, { value: "editor", label: roleName("editor") }]}
        onAdd={(people, role) => act(async () => { for (const entry of people) await grantSite({ kind: entry.kind, id: entry.id }, role); })}/>
      <h3>{t("sites.share.publishedPeople")}</h3>
      <ul className="ss-people">
        {sitePeople.length === 0 && <li className="ss-note">{t("sites.share.noPublishedPeople")}</li>}
        {sitePeople.map((grant) => person(grant.subject, roleName(grant.role), canManage ? {
          role: grant.role, choices: ["viewer", "editor"],
          onChange: (next) => void act(() => next === "remove" ? revokeSite(grant.subject) : grantSite(grant.subject, next)),
        } : undefined))}
      </ul>
      <div className="dialog-actions"><button type="button" className="primary" onClick={() => setView("people")}>{t("sites.share.done")}</button></div>
    </> : <>
      <AddPeople key="draft" placeholder={t("sites.share.addEditors")} except={new Set(draftPeople.map((grant) => keyOf(grant.subject)))} disabled={!project.access.canManage || busy}
        roles={[{ value: "editor", label: roleName("editor") }]}
        onAdd={(people, role) => act(async () => { for (const entry of people) await grantDraft({ kind: entry.kind, id: entry.id }, role); })}/>
      <h3>{t("sites.share.peopleWithAccess")}</h3>
      <ul className="ss-people">
        {draft && person({ kind: "user", id: draft.owner }, t("sites.share.owner"))}
        {draftPeople.map((grant) => person(grant.subject, roleName(grant.role), canManage ? {
          role: grant.role, choices: ["editor", "manager"],
          onChange: (next) => void act(() => next === "remove" ? revokeDraft(grant.subject) : grantDraft(grant.subject, next)),
        } : undefined))}
      </ul>
      <h3>{t("sites.share.generalAccess")}</h3>
      <div className="ss-general">
        <span className={`ss-avatar ${draftGeneral ? "open" : ""}`} aria-hidden>{draftGeneral ? <Building size={20}/> : <Lock size={20}/>}</span>
        <span className="ss-who"><strong>{t("sites.share.draft")}</strong>
          <SelectControl className="ss-plain" value={draftGeneral ? "members" : "restricted"} disabled={!canManage || busy} aria-label={t("sites.share.draftAccess")}
            onChange={(event) => void act(() => event.target.value === "members" ? grantDraft({ kind: "members" }, "editor") : revokeDraft({ kind: "members" }))}>
            <option value="restricted">{t("sites.share.restricted")}</option><option value="members">{organization}</option>
          </SelectControl>
          <small>{draftGeneral ? t("sites.share.organizationEdits") : t("sites.share.onlyAdded")}</small></span>
      </div>
      <div className="ss-general">
        <span className={`ss-avatar ${project.publicAccess || siteGeneral ? "open" : ""}`} aria-hidden>{project.publicAccess ? <Globe size={20}/> : siteGeneral ? <Building size={20}/> : <Lock size={20}/>}</span>
        <span className="ss-who"><strong>{t("sites.share.publishedSite")}</strong>
          <SelectControl className="ss-plain" value={project.publicAccess ? "public" : siteGeneral ? "members" : "restricted"} disabled={!project.access.canShare || busy} aria-label={t("sites.share.publishedAccess")}
            onChange={(event) => {
              const next = event.target.value;
              void act(async () => {
                if (next === "public") {
                  await updateProject({ site: project.id, publicAccess: true });
                } else {
                  if (project.publicAccess) await updateProject({ site: project.id, publicAccess: false });
                  if (next === "members") await grantSite({ kind: "members" }, "viewer");
                  else if (siteGeneral) await revokeSite({ kind: "members" });
                }
              });
            }}>
            <option value="restricted">{t("sites.share.restricted")}</option>
            <option value="members">{organization}</option>
            <option value="public" disabled={!canManage}>{t("sites.share.public")}</option>
          </SelectControl>
          <small>{project.publicAccess ? t("sites.share.publicViews") : siteGeneral ? t("sites.share.organizationViews") : t("sites.share.onlyNamed", { count: sitePeople.length })}</small>
          {project.publicAccess && project.address && project.published && (
            <small><a href={sitesAddresses.publicView(project.address)} target="_blank" rel="noopener noreferrer">{t("sites.share.openPublicLink")}</a></small>
          )}
        </span>
        <button type="button" className="text-button" onClick={() => setView("published")}>{t("sites.share.manage")}</button>
      </div>
      <div className="dialog-actions"><button type="button" className="primary" onClick={onClose}>{t("sites.share.done")}</button></div>
    </>}
  </Modal>;
}

/** Publish to the web: the address, the version, who can see it, search indexing and unpublish (BP38). */
export function PublishDialog({ project, onClose, onPublished, onUnpublished }: {
  project: Project; onClose: () => void; onPublished: (url: string) => void; onUnpublished?: () => void;
}) {
  const t = useT();
  const title = useId();
  const suggested = useMemo(() => project.address ?? (project.name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "site"), [project]);
  const [address, setAddress] = useState(suggested);
  const [versions, setVersions] = useState<SiteVersion[]>([]);
  const [version, setVersion] = useState(project.version);
  const [hideFromSearch, setHideFromSearch] = useState(!project.searchIndexing);
  const directory = useDirectory();
  const [review, setReview] = useState<Awaited<ReturnType<typeof reviewPublication>>>();
  const [refresh, setRefresh] = useState(0);
  const [reviewFailure, setReviewFailure] = useState("");
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  // A version with a binding to a sheet that needs repair is published only once the publisher has been told (SITE-14).
  const [repair, setRepair] = useState(false);
  useEffect(() => { void listVersions(project.id).then(setVersions, () => undefined); }, [project.id]);
  useEffect(() => {
    let current = true;
    setReview(undefined);
    setReviewFailure("");
    setRepair(false);
    void reviewPublication(project.id, version).then(value => { if (current) setReview(value); },
      error => { if (current) setReviewFailure(errorText(error)); });
    return () => { current = false; };
  }, [project.id, version, refresh]);
  const problem = addressProblem(address);
  const publication = review?.version === version ? review.publication : undefined;
  async function go(confirmRepair = false) {
    if (!publication) return;
    setBusy(true);
    setFailure("");
    try {
      if (project.access.canManage && (!hideFromSearch) !== Boolean(project.searchIndexing)) {
        await updateProject({ site: project.id, searchIndexing: !hideFromSearch });
      }
      const done = await publish({ site: project.id, version, address, review: publication.token, ...(confirmRepair ? { confirmRepair } : {}) });
      onPublished(new URL(done.url, location.href).toString());
    } catch (error) {
      setRepair(error instanceof CapabilityRefusal && error.code === "precondition_failed");
      if (error instanceof CapabilityRefusal && error.code === "conflict") {
        setReview(undefined);
        setRefresh(value => value + 1);
      }
      setFailure(errorText(error));
    } finally { setBusy(false); }
  }
  return <Modal className="ss-publish-dialog" labelledBy={title} onClose={onClose}>
    <h2 id={title}>{t("sites.publishToWeb")}</h2>
    {failure && <p className="ss-error" role="alert">{failure}</p>}
    <label className="ss-label" htmlFor={`${title}-address`}>{t("sites.webAddress")}</label>
    <div className="ss-address"><span>{`${location.host}/s/`}</span>
      <input id={`${title}-address`} value={address} onChange={(event) => setAddress(event.target.value.toLowerCase())} aria-invalid={Boolean(problem)}/></div>
    {problem ? <small className="ss-error">{problem}</small> : <small className="ss-note">{t("sites.addressStays")}</small>}
    <label className="ss-label" htmlFor={`${title}-version`}>{t("sites.versionToPublish")}</label>
    <SelectControl id={`${title}-version`} value={version} onChange={(event) => setVersion(Number(event.target.value))}>
      {(versions.length ? versions : [{ version: project.version } as SiteVersion]).map((entry) => <option key={entry.version} value={entry.version}>
        {entry.createdBy ? t("sites.versionBy", { version: entry.version, name: entry.createdBy.name, via: entry.via ?? "" }) : String(entry.version)}</option>)}
    </SelectControl>
    <h3>{t("sites.whoCanView")}</h3>
    {reviewFailure && <p role="alert" className="ss-error">{reviewFailure} <button type="button" className="text-button" onClick={() => setRefresh(value => value + 1)}>{t("sites.refreshReview")}</button></p>}
    {publication && <>
      <ul className="ss-release-list">{publication.audience.map(subject => <li key={JSON.stringify(subject)}>
        {subject.kind === "members" ? t("sites.share.yourOrganization") : directory.name(subject) || subject.id}
      </li>)}</ul>
      {publication.inherited && <p className="ss-note">{t("sites.inheritedViewers")}</p>}
      {publication.media.length > 0 && <><h3>{t("sites.releaseMedia")}</h3><ul className="ss-release-list">
        {publication.media.map(file => <li key={file.path}>{file.path} <code title={file.hash}>{file.hash.slice(0, 12)}</code></li>)}
      </ul></>}
    </>}
    <h3>{t("sites.searchSettings")}</h3>
    <label className="ss-check">
      <input type="checkbox" checked={hideFromSearch} disabled={!project.access.canManage || busy}
        onChange={(event) => setHideFromSearch(event.target.checked)}/>
      {t("sites.notInSearch")}
    </label>
    <div className="dialog-actions">
      {project.published && project.access.canPublish && (
        <button type="button" className="text-button" disabled={busy} onClick={() => {
          setBusy(true);
          setFailure("");
          void unpublish(project.id).then(() => { onUnpublished?.(); }, (error: unknown) => setFailure(errorText(error))).finally(() => setBusy(false));
        }}>{t("sites.unpublish")}</button>
      )}
      <button type="button" className="text-button" onClick={onClose}>{t("sites.cancel")}</button>
      {repair ? <button type="button" className="primary" disabled={busy || Boolean(problem) || !publication} onClick={() => void go(true)}>{t("sites.bound.publishAnyway")}</button>
        : <button type="button" className="primary" disabled={busy || Boolean(problem) || !publication} onClick={() => void go()}>{t("sites.publish")}</button>}
    </div>
  </Modal>;
}

/** Insert a Drive upload under a relative path in the Site. */
export function DriveMediaDialog({ kind, onClose, onSelect }: { kind: "image" | "video"; onClose: () => void; onSelect: (id: string, extension: string, label: string) => void }) {
  const t = useT();
  const title = useId();
  const [selected, setSelected] = useState<WorkspaceFile>();
  const [choosing, setChoosing] = useState(true);
  const [alt, setAlt] = useState("");
  const image = kind === "image";
  if (choosing) return <FilePicker title={t(image ? "sites.selectImage" : "sites.selectVideo")} kinds={image ? ["upload", "image"] : ["upload"]} mediaTypes={[kind + "/*"]}
    acceptsFile={(file) => file.kind === "image" || siteFileType(file.name) === file.mediaType}
    onClose={() => selected ? setChoosing(false) : onClose()} onPick={({ files: [file] }) => { setSelected(file); setChoosing(false); }}/>;
  return <Modal className="ss-embed" labelledBy={title} onClose={onClose}>
    <h2 id={title}>{t(image ? "sites.insertImage" : "sites.insertVideo")}</h2>
    <button type="button" className="ss-input" onClick={() => setChoosing(true)}>{selected?.name}</button>
    <input className="ss-input" value={alt} aria-label={t(image ? "sites.imageAlt" : "sites.videoLabel")} placeholder={t(image ? "sites.imageAlt" : "sites.videoLabel")} onChange={(event) => setAlt(event.target.value)}/>
    <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("sites.cancel")}</button>
      <button type="button" className="primary" disabled={!selected} onClick={() => selected && onSelect(selected.id, selected.kind === "image" ? ".png" : selected.name.slice(selected.name.lastIndexOf(".")).toLowerCase(), image ? alt : alt.trim() || selected.name)}>{t("sites.insert")}</button>
    </div>
  </Modal>;
}

export function EmbedDialog({ onClose, onInsert }: { onClose: () => void; onInsert: (piece: string) => void }) {
  const t = useT();
  const title = useId();
  const [tab, setTab] = useState<"url" | "code">("url");
  const [value, setValue] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const address = /^https:\/\/[^\s"'<>]+$/i.test(value.trim());
  const piece = tab === "url" ? `<p><iframe ${attribute("src", value.trim())} ${attribute("title", value.trim())} style="width:100%;height:480px;border:0"></iframe></p>` : value;
  return <Modal className="ss-embed" labelledBy={title} onClose={onClose} focus={field}>
    <h2 id={title}>{t("sites.embedFromWeb")}</h2>
    <div className="ss-tabs small" role="tablist">
      <button type="button" role="tab" aria-selected={tab === "url"} onClick={() => setTab("url")}>{t("sites.byUrl")}</button>
      <button type="button" role="tab" aria-selected={tab === "code"} onClick={() => setTab("code")}>{t("sites.embedCode")}</button>
    </div>
    {tab === "code"
      ? <textarea className="ss-code" value={value} aria-label={t("sites.embedCode")} placeholder={t("sites.embedCodeHint")} onChange={(event) => setValue(event.target.value)}/>
      : <input ref={field} className="ss-input" value={value} aria-label={t("sites.urlField")} placeholder={t("sites.urlField")} onChange={(event) => setValue(event.target.value)}/>}
    <div className="dialog-actions">
      <button type="button" className="text-button" onClick={onClose}>{t("sites.cancel")}</button>
      <button type="button" className="primary" disabled={tab === "code" ? !value.trim() : !address} onClick={() => onInsert(piece)}>{t("sites.insert")}</button>
    </div>
  </Modal>;
}

/** A new page: its name, and the file it becomes. */
export function NewPageDialog({ taken, onClose, onCreate }: { taken: string[]; onClose: () => void; onCreate: (path: string, title: string) => void }) {
  const t = useT();
  const title = useId();
  const [name, setName] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const stem = name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "page";
  let path = `${stem}.html`;
  for (let count = 2; taken.includes(path); count++) path = `${stem}-${count}.html`;
  return <Modal className="ss-small-dialog" labelledBy={title} onClose={onClose} focus={field}>
    <h2 id={title}>{t("sites.newPage")}</h2>
    <input ref={field} className="ss-input" value={name} aria-label={t("sites.pageName")} placeholder={t("sites.pageName")} onChange={(event) => setName(event.target.value)}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        if (name.trim()) onCreate(path, name.trim());
      }}/>
    <small className="ss-note">{t("sites.pagePath", { path })}</small>
    <div className="dialog-actions">
      <button type="button" className="text-button" onClick={onClose}>{t("sites.cancel")}</button>
      <button type="button" className="primary" disabled={!name.trim()} onClick={() => onCreate(path, name.trim())}>{t("sites.done")}</button>
    </div>
  </Modal>;
}

/** Settings, as Google Sites lays them out: Navigation, Brand images, Languages, Custom domains, Analytics and Announcement banner (BP38). */
export function SettingsDialog({ project, onClose, onSave, onProjectChanged }: {
  project: Project;
  onClose: () => void;
  onSave: (settings: { navigation: SiteNavigationItem[]; logo: string | null; languages: SiteLanguages | null; theme?: { name: string; primary: string } }) => Promise<void>;
  onProjectChanged?: () => void;
}) {
  const t = useT();
  const title = useId();
  const [section, setSection] = useState<"navigation" | "brand" | "languages" | "domains" | "analytics" | "banner">("navigation");
  // The languages the Site's pages are written in (G8): the author's own language does not decide a visitor's.
  const [supported, setSupported] = useState<string[]>(project.languages?.supported ?? []);
  const [fallback, setFallback] = useState(project.languages?.default ?? "");
  const [routing, setRouting] = useState<LanguageRouting>(project.languages?.routing ?? "prefix");
  const offered = [...new Set([...interfaceLanguages.map((entry) => entry.tag), ...supported])];
  const nameOf = (tag: string) => interfaceLanguages.find((entry) => entry.tag === tag)?.name ?? tag;
  const toggle = (tag: string, on: boolean) => {
    const next = on ? [...supported, tag] : supported.filter((other) => other !== tag);
    setSupported(next);
    if (!next.includes(fallback)) setFallback(next[0] ?? "");
  };
  const languages: SiteLanguages | null = supported.length ? { supported, default: fallback || supported[0], routing } : null;
  const [items, setItems] = useState(project.navigation);
  const [theme, setTheme] = useState(project.theme);
  const [logo, setLogo] = useState(project.logo ?? "");
  const [customDomain, setCustomDomain] = useState(project.customDomain ?? "");
  const [analyticsId, setAnalyticsId] = useState(project.analyticsId ?? "");
  const [analytics, setAnalytics] = useState<SiteAnalyticsReport>();
  const [bannerEnabled, setBannerEnabled] = useState(Boolean(project.announcementBanner?.enabled));
  const [bannerMessage, setBannerMessage] = useState(project.announcementBanner?.message ?? "");
  const [bannerLinkLabel, setBannerLinkLabel] = useState(project.announcementBanner?.linkLabel ?? "");
  const [bannerLinkUrl, setBannerLinkUrl] = useState(project.announcementBanner?.linkUrl ?? "");
  const [bannerColor, setBannerColor] = useState(project.announcementBanner?.color ?? "#1a73e8");
  const [projectFailure, setProjectFailure] = useState("");
  const [savingAll, setSavingAll] = useState(false);

  useEffect(() => {
    if (section !== "analytics") return;
    void getAnalytics(project.id, 30).then(setAnalytics, () => undefined);
  }, [project.id, section]);

  const domainError = customDomain.trim() ? customDomainProblem(customDomain) : undefined;
  const analyticsError = analyticsId.trim() ? analyticsIdProblem(analyticsId) : undefined;
  const images = project.files.filter((file) => file.type.startsWith("image/")).map((file) => file.path);
  const pages = project.files.filter((file) => /\.html?$/.test(file.path)).map((file) => file.path);

  const saveAll = async () => {
    if (domainError || analyticsError) return;
    setSavingAll(true);
    setProjectFailure("");
    try {
      const domainTrimmed = customDomain.trim().toLowerCase() || null;
      const analyticsTrimmed = analyticsId.trim() || null;
      const nextBanner: SiteAnnouncementBanner | null = bannerEnabled || bannerMessage.trim()
        ? {
            enabled: bannerEnabled,
            message: bannerMessage.trim(),
            ...(bannerLinkLabel.trim() ? { linkLabel: bannerLinkLabel.trim() } : {}),
            ...(bannerLinkUrl.trim() ? { linkUrl: bannerLinkUrl.trim() } : {}),
            color: bannerColor,
          }
        : null;
      const projectChanged = project.access.canManage && (
        domainTrimmed !== (project.customDomain ?? null)
        || analyticsTrimmed !== (project.analyticsId ?? null)
        || JSON.stringify(nextBanner) !== JSON.stringify(project.announcementBanner ?? null)
      );
      if (projectChanged) {
        await updateProject({
          site: project.id,
          customDomain: domainTrimmed,
          analyticsId: analyticsTrimmed,
          announcementBanner: nextBanner,
        });
        onProjectChanged?.();
      }
      await onSave({ navigation: items.filter((item) => item.label.trim()), logo: logo || null, languages,
        ...((theme.name !== project.theme.name || theme.primary !== project.theme.primary) && { theme: { name: theme.name, primary: theme.primary } }) });
    } catch (error) {
      setProjectFailure(errorText(error));
    } finally {
      setSavingAll(false);
    }
  };

  return <Modal className="ss-settings" labelledBy={title} onClose={onClose}>
    <div className="ss-dialog-head"><h2 id={title}>{t("sites.settings")}</h2></div>
    {projectFailure && <p className="ss-error" role="alert">{projectFailure}</p>}
    <div className="ss-settings-body">
      <nav aria-label={t("sites.settings")}>
        <button type="button" aria-current={section === "navigation"} onClick={() => setSection("navigation")}>{t("sites.settingsNavigation")}</button>
        <button type="button" aria-current={section === "brand"} onClick={() => setSection("brand")}>{t("sites.settingsBrand")}</button>
        <button type="button" aria-current={section === "languages"} onClick={() => setSection("languages")}>{t("sites.settingsLanguages")}</button>
        <button type="button" aria-current={section === "domains"} onClick={() => setSection("domains")}>{t("sites.settingsDomains")}</button>
        <button type="button" aria-current={section === "analytics"} onClick={() => setSection("analytics")}>{t("sites.settingsAnalytics")}</button>
        <button type="button" aria-current={section === "banner"} onClick={() => setSection("banner")}>{t("sites.settingsBanner")}</button>
      </nav>
      {section === "navigation" ? <div>
        <ul className="ss-navigation">
          {items.map((item, index) => <li key={index}>
            <input value={item.label} aria-label={t("sites.navigationLabel")} onChange={(event) => setItems(items.map((other, at) => at === index ? { ...other, label: event.target.value } : other))}/>
            <SelectControl value={"page" in item.target ? item.target.page : "url" in item.target ? "" : ""} aria-label={t("sites.navigationTarget")}
              onChange={(event) => setItems(items.map((other, at) => at === index ? { ...other, target: { page: event.target.value } } : other))}>
              {"url" in item.target && <option value="">{item.target.url}</option>}
              {pages.map((path) => <option key={path} value={path}>{path}</option>)}
            </SelectControl>
            <button type="button" className="ss-icon" aria-label={t("sites.removeItem")} title={t("sites.removeItem")} onClick={() => setItems(items.filter((_item, at) => at !== index))}><Trash2 size={20}/></button>
          </li>)}
        </ul>
        <button type="button" className="ss-add" disabled={!pages.length} onClick={() => setItems([...items, { label: t("sites.newItem"), target: { page: pages[0] } }])}><Plus size={18}/>{t("sites.addItem")}</button>
      </div> : section === "languages" ? <div>
        <p className="ss-note">{t("sites.languagesHint")}</p>
        <fieldset className="ss-languages">
          <legend>{t("sites.languagesSupported")}</legend>
          {offered.map((tag) => <label key={tag}>
            <input type="checkbox" checked={supported.includes(tag)} onChange={(event) => toggle(tag, event.target.checked)}/>
            <span lang={tag} dir={directionOfTag(tag)}>{nameOf(tag)}</span> <small>{tag}</small>
          </label>)}
        </fieldset>
        <label className="ss-label" htmlFor={`${title}-default`}>{t("sites.languagesDefault")}</label>
        <SelectControl id={`${title}-default`} value={fallback} disabled={!supported.length} onChange={(event) => setFallback(event.target.value)}>
          {supported.map((tag) => <option key={tag} value={tag}>{nameOf(tag)}</option>)}
        </SelectControl>
        <label className="ss-label" htmlFor={`${title}-routing`}>{t("sites.languagesRouting")}</label>
        <SelectControl id={`${title}-routing`} value={routing} disabled={!supported.length} onChange={(event) => setRouting(event.target.value as LanguageRouting)}>
          <option value="prefix">{t("sites.routing.prefix")}</option>
          <option value="single">{t("sites.routing.single")}</option>
        </SelectControl>
        {!supported.length && <p className="ss-note">{t("sites.languagesNone")}</p>}
      </div> : section === "domains" ? <div>
        <label className="ss-label" htmlFor={`${title}-domain`}>{t("sites.customDomainLabel")}</label>
        <input id={`${title}-domain`} className="ss-input" value={customDomain} disabled={!project.access.canManage}
          placeholder={t("sites.customDomainPlaceholder")} aria-invalid={Boolean(domainError)}
          onChange={(event) => setCustomDomain(event.target.value.toLowerCase())}/>
        {domainError && <small className="ss-error">{domainError}</small>}
        <p className="ss-note">{t("sites.customDomainHint")}</p>
      </div> : section === "analytics" ? <div>
        <label className="ss-label" htmlFor={`${title}-analytics`}>{t("sites.analyticsIdLabel")}</label>
        <input id={`${title}-analytics`} className="ss-input" value={analyticsId} disabled={!project.access.canManage}
          placeholder={t("sites.analyticsIdPlaceholder")} aria-invalid={Boolean(analyticsError)}
          onChange={(event) => setAnalyticsId(event.target.value)}/>
        {analyticsError && <small className="ss-error">{analyticsError}</small>}
        <p className="ss-note">{t("sites.analyticsHint")}</p>
        {analytics && <div className="ss-analytics-card">
          <strong>{t("sites.analyticsTotalViews", { count: analytics.totalViews, days: analytics.daysWindow })}</strong>
          {analytics.topPages.length > 0 && <ul className="ss-release-list">
            {analytics.topPages.map((entry) => <li key={entry.path}><code>{entry.path}</code> — {t("sites.analyticsPageViews", { count: entry.views })}</li>)}
          </ul>}
        </div>}
      </div> : section === "banner" ? <div>
        <label className="ss-check">
          <input type="checkbox" checked={bannerEnabled} disabled={!project.access.canManage}
            onChange={(event) => setBannerEnabled(event.target.checked)}/>
          {t("sites.banner.enable")}
        </label>
        <label className="ss-label" htmlFor={`${title}-banner-msg`}>{t("sites.banner.message")}</label>
        <input id={`${title}-banner-msg`} className="ss-input" maxLength={300} value={bannerMessage} disabled={!project.access.canManage}
          onChange={(event) => setBannerMessage(event.target.value)}/>
        <label className="ss-label" htmlFor={`${title}-banner-label`}>{t("sites.banner.linkLabel")}</label>
        <input id={`${title}-banner-label`} className="ss-input" maxLength={80} value={bannerLinkLabel} disabled={!project.access.canManage}
          onChange={(event) => setBannerLinkLabel(event.target.value)}/>
        <label className="ss-label" htmlFor={`${title}-banner-url`}>{t("sites.banner.linkUrl")}</label>
        <input id={`${title}-banner-url`} className="ss-input" maxLength={500} value={bannerLinkUrl} disabled={!project.access.canManage}
          placeholder={t("sites.banner.linkUrlPlaceholder")}
          onChange={(event) => setBannerLinkUrl(event.target.value)}/>
        <label className="ss-label" htmlFor={`${title}-banner-color`}>{t("sites.banner.color")}</label>
        <input id={`${title}-banner-color`} type="color" value={bannerColor} disabled={!project.access.canManage}
          onChange={(event) => setBannerColor(event.target.value)}/>
      </div> : <div>
        <label className="ss-label" htmlFor={`${title}-theme`}>{t("sites.tab.themes")}</label>
        <SelectControl id={`${title}-theme`} value={theme.name} onChange={event => {
          const selected = siteThemes.find(entry => entry.name === event.target.value);
          if (selected) setTheme(selected);
        }}>{siteThemes.map(entry => <option key={entry.name} value={entry.name}>{t(`sites.theme.${entry.name.toLowerCase()}`)}</option>)}</SelectControl>
        <label className="ss-label" htmlFor={`${title}-primary`}>{t("sites.themeColor")}</label>
        <input id={`${title}-primary`} type="color" value={theme.primary} onChange={event => setTheme({ ...theme, primary: event.target.value })}/>
        <label className="ss-label" htmlFor={`${title}-logo`}>{t("sites.logo")}</label>
        <SelectControl id={`${title}-logo`} value={logo} onChange={(event) => setLogo(event.target.value)}>
          <option value="">{t("sites.noLogo")}</option>
          {images.map((path) => <option key={path} value={path}>{path}</option>)}
        </SelectControl>
        <p className="ss-note">{t("sites.logoHint")}</p>
      </div>}
    </div>
    <div className="dialog-actions">
      <button type="button" className="text-button" onClick={onClose}>{t("sites.cancel")}</button>
      <button type="button" className="primary" disabled={savingAll || Boolean(domainError) || Boolean(analyticsError)} onClick={() => void saveAll()}>{t("sites.save")}</button>
    </div>
  </Modal>;
}
