import { SelectControl } from "../ui/Select";
import { appById, kindById, turnedOff, type DeliveryItem } from "../apps";
import { roleMessage, sharingRoles } from "./permissions";
import { PublicLink } from "./PublicLink";
import { SendPanel } from "./SendPanel";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { fileRef, FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import type { Department } from "@open-workspace/core/departments";
import { DEPARTMENT_SUBJECT, ORGANIZATION_ROLE_SUBJECT, outputSettings, type AccessSetting, type Role, type SettingInEffect, type Subject } from "@open-workspace/core/access";
import { Avatar } from "../PersonAvatar";
import { TARGET_AUDIENCE_SUBJECT, type TargetAudience } from "@open-workspace/core/groups";
import type { OrganizationRole } from "@open-workspace/core/org-roles";
import { administers } from "@open-workspace/core/organization";
import type { AddressBookEntry } from "@open-workspace/core/address-book";
import { useSession } from "../account";
import { callCapability, capabilityCatalog, CapabilityRefusal } from "../capabilities";
import { useT } from "../i18n";
import type { WorkspaceFile } from "../model";
import { errorText, Modal } from "../shell";
import { askSecretary } from "../surface";
import { filesChanged } from "../storage";
import { PersonName } from "../people/PersonCard";
import { useDirectoryEntries, usePeopleSearch } from "../people/PeoplePicker";
import { composing, embedded } from "../text";
import { ArrowLeft, Building, CircleHelp, Link, Lock, Settings, ShieldCheck, Sparkles, Tag, Users, X } from "../ui/icons";
import { loadSkinPart } from "../interface";
import { useConversationNames } from "./conversationNames";

void loadSkinPart("sharing");

/*
 * The Share dialog, after Google Drive's (W5; docs/design/permissions.md, section 9): who has access, adding
 * people and groups, general access for the whole organization, and behind the gear what people sharing may
 * do. Everything it shows and changes goes through Drive's capabilities; the server decides, and what it
 * refuses is said here in its words.
 */

interface AccessList {
  owner: string;
  grants: { subject: Subject; role: Role; inherited?: string }[];
  settings: SettingInEffect[];
}
type Person =
  | { kind: "user"; id: string; name: string; email?: string }
  | { kind: "group"; id: string; name: string; email?: string }
  | { kind: typeof DEPARTMENT_SUBJECT | typeof ORGANIZATION_ROLE_SUBJECT; id: string; name: string; email?: string };

const keyOf = (subject: Subject) => subject.kind === "members" ? "members" : `${subject.kind}:${subject.id}`;
const initial = (name: string) => (name.trim()[0] ?? "?").toUpperCase();
interface ShareProps {
  file: WorkspaceFile;
  files: WorkspaceFile[];
  onParts?: () => void;
  initialRole?: "viewer" | "editor";
  onClose(): void;
}

export default function ShareDialog({ file, files, initialRole, onClose }: ShareProps) {
  const t = useT();
  const title = useId();
  const resolve = kindById(file.kind)?.delivery;
  const [item, setItem] = useState<DeliveryItem>();
  const [failure, setFailure] = useState("");
  useEffect(() => {
    if (!resolve) return;
    let active = true;
    void resolve(file.id).then(value => { if (active) setItem(value); }, error => { if (active) setFailure(errorText(error)); });
    return () => { active = false; };
  }, [resolve, file.id]);
  if (resolve && !item) return <Modal className="sh-dialog" labelledBy={title} onClose={onClose}>
    <h2 id={title}>{t("workspace.share")}</h2>
    <p role={failure ? "alert" : "status"}>{failure || t("workspace.picker.loading")}</p>
    <button type="button" className="sh-text" onClick={onClose}>{t("workspace.close")}</button>
  </Modal>;
  if (item && !item.file) return <Modal className="sh-dialog" labelledBy={title} onClose={onClose}>
    <h2 id={title}>{t("workspace.share")}</h2>
    <p role="alert">{t("workspace.askForAccess")}</p>
    <button type="button" className="sh-text" onClick={onClose}>{t("workspace.close")}</button>
  </Modal>;
  return <DeliveryDialog item={item ?? { title: file.name, file }} files={files} initialRole={initialRole} onClose={onClose}/>;
}

function CopyLink({ file, publication }: { file: WorkspaceFile; publication: boolean }) {
  const t = useT();
  const [result, setResult] = useState<"copied" | "failed">();
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(undefined), 3000);
    return () => clearTimeout(timer);
  }, [result]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(location.origin + "/d/" + file.id);
      setResult("copied");
    } catch { setResult("failed"); }
  }
  return <>
    <button type="button" className="sh-outlined" onClick={() => void copy()}>
      <Link size={17}/>{t(publication ? "workspace.send.copyTable" : "workspace.share.copyLink")}
    </button>
    {result && <span className="sh-toast" role="status">{t(result === "copied" ? "workspace.share.linkCopied" : "workspace.send.copyFailed")}</span>}
  </>;
}

type View = "people" | "adding" | "settings";

export function DeliveryDialog({ item, files = [], initialRole, mode = "manage", onParts, onClose }: {
  item: DeliveryItem; files?: WorkspaceFile[]; initialRole?: "viewer" | "editor"; mode?: "manage" | "chat"; onParts?: () => void; onClose(): void;
}) {
  const t = useT();
  const title = useId();
  const sending = mode === "chat";
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<View>("people");
  const name = embedded(item.title);
  return <Modal className="sh-dialog sh-unified" labelledBy={title} onClose={() => { if (!busy) onClose(); }}>
    <div className="sh-head">
      {view !== "people" && <button className="sh-icon" type="button" disabled={busy} aria-label={t("workspace.share.back")}
        onClick={() => setView("people")}><ArrowLeft size={22} className="ow-mirror"/></button>}
      <h2 id={title}>{t(sending ? "workspace.send.chatTitle" : view === "settings" ? "workspace.share.settingsFor" : "workspace.share.shareName", { name })}</h2>
      {!sending && view === "people" && <button type="button" className="sh-icon" aria-label={t("workspace.share.settings")} title={t("workspace.share.settings")}
        disabled={busy} onClick={() => setView("settings")}><Settings size={22}/></button>}
      <button className="sh-icon" type="button" disabled={busy} aria-label={t("workspace.close")} onClick={onClose}><X size={21}/></button>
    </div>
    <div onKeyDown={(event) => {
      // A customizable select sends Escape through the modal before closing its own picker.
      if (event.key === "Escape" && CSS.supports("selector(:open)") &&
        event.target instanceof Element && event.target.closest("select:open")) event.stopPropagation();
    }}>
      {sending ? <SendPanel item={item} busy={busy} setBusy={setBusy} onClose={onClose}/> : item.file &&
        <AccessPanel onParts={onParts} file={item.file} files={files} publication={!!item.publication} access={item.access} initialRole={initialRole ?? item.access?.initialRole}
          busy={busy} setBusy={setBusy} view={view} setView={setView} onClose={onClose}/>}
    </div>
  </Modal>;
}

function AccessPanel({ file, files, onParts, publication, access: policy, initialRole = "editor", busy, setBusy, view, setView, onClose }: ShareProps & {
  access?: DeliveryItem["access"]; publication: boolean; busy: boolean; setBusy(value: boolean): void; view: View; setView(view: View): void;
}) {
  const t = useT();

  const who = useSession();
  const me = who?.principal?.user.id;
  const isAdmin = Boolean(who?.principal?.scopes.includes("admin") || administers(who?.principal?.workspace?.role));
  const organization = who?.principal?.workspace?.name ?? t("workspace.share.yourOrganization");
  const [access, setAccess] = useState<AccessList>();
  const [hidden, setHidden] = useState("");
  const [audiences, setAudiences] = useState<TargetAudience[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [orgRoles, setOrgRoles] = useState<OrganizationRole[]>([]);
  const [trustedPolicy, setTrustedPolicy] = useState<{ trustedDomainsOnly: boolean; domains: string[]; orgDomains: string[] }>();
  const [failure, setFailure] = useState("");
  const [guidance, setGuidance] = useState("");
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  const [picked, setPicked] = useState<Person[]>([]);
  const [role, setRole] = useState<Role>(initialRole);
  const conversations = useConversationNames(access?.grants, me);
  useEffect(() => {
    if (view === "people") {
      setPicked([]);
      setQuery("");
      setGuidance("");
      setRole(initialRole);
    }
  }, [view, initialRole]);
  const field = useRef<HTMLInputElement>(null);
  const offered = useMemo(() => sharingRoles(file.role, policy), [file.role, policy]);
  const canShare = !!file.capabilities?.canShare && offered.length > 0;
  const canManage = file.capabilities?.canManageAccess ?? false;

  const load = useCallback(async () => {
    try {
      setAccess(await callCapability<AccessList>("drive.access.get", { id: file.id }));
      setHidden("");
    } catch (error) {
      // Who has access may be kept from viewers by the file's settings; the rest of the dialog still works.
      if (error instanceof CapabilityRefusal && error.code === "forbidden") setHidden(error.message);
      else setFailure(errorText(error));
    }
  }, [file.id]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    // Guests do not see the directory: they add people by what the server already knows, which is nothing here.
    void callCapability<{ departments: Department[] }>("organization.department.list").then(
      (result) => setDepartments(result.departments.filter((department) => department.state === "active")), () => undefined);
    void callCapability<TargetAudience[]>("organization.audience.list").then(setAudiences, () => undefined);
    void callCapability<{ roles: OrganizationRole[] }>("organization.role.list", {}).then((res) => setOrgRoles(res.roles ?? []), () => undefined);
  }, []);
  useEffect(() => {
    if (!isAdmin) return;
    void Promise.all([
      callCapability<{ only: boolean; domains: { domain: string }[] }>("organization.trusteddomain.list", {}).catch(() => undefined),
      callCapability<{ domain: string; verifiedAt?: number }[]>("organization.domain.list", {}).catch(() => undefined),
    ]).then(([trusted, orgDoms]) => {
      if (trusted) {
        setTrustedPolicy({
          trustedDomainsOnly: trusted.only,
          domains: trusted.domains.map((d) => d.domain.toLowerCase()),
          orgDomains: (orgDoms ?? []).filter((d) => d.verifiedAt !== undefined).map((d) => d.domain.toLowerCase()),
        });
      }
    });
  }, [isAdmin]);
  useEffect(() => { if (offered.length && !offered.includes(role)) setRole(offered.at(-1)!); }, [offered, role]);

  const directory = useDirectoryEntries(access ? [access.owner, ...access.grants.flatMap(({ subject }) =>
    subject.kind === "group" || subject.kind === "user" ? [subject.id] : []), ...picked.filter(entry => entry.kind === "user").map(entry => entry.id)] : []);
  const person = (subject: Subject) => {
    if (subject.kind === "group") {
      const group = directory.find((entry) => entry.kind === "group" && entry.id === subject.id);
      return { name: group?.name ?? subject.id, email: group?.email, group: true };
    }
    if (subject.kind === "user") {
      const member = directory.find((entry) => entry.kind === "person" && entry.id === subject.id);
      return { name: member?.name ?? subject.id, email: member?.email, picture: member?.picture, group: false };
    }
    if (subject.kind === DEPARTMENT_SUBJECT) {
      const department = departments.find((entry) => entry.id === subject.id);
      return { name: department?.displayPath ?? department?.name ?? subject.id, email: t("workspace.share.departmentAccess"), group: true };
    }
    if (subject.kind === TARGET_AUDIENCE_SUBJECT) {
      const audience = audiences.find((entry) => entry.id === subject.id);
      return { name: audience ? t("workspace.share.anyoneInAudience", { name: audience.name }) : subject.id, group: true };
    }
    if (subject.kind === ORGANIZATION_ROLE_SUBJECT) {
      const orgRole = orgRoles.find((entry) => entry.id === subject.id);
      return { name: orgRole ? orgRole.name : subject.id, email: t("workspace.people.source.role"), group: true, orgRole: true };
    }
    // A set of people a module keeps, such as a Chat conversation the file was granted to (decision 0026).
    if (subject.kind === "chat.conversation") {
      const conversation = conversations.get(subject.id);
      return { name: conversation?.name ?? t("workspace.send.unknownChat", { id: subject.id.slice(-6) }),
        email: conversation && t(`workspace.send.${conversation.channel}`), group: true };
    }
    if (subject.kind !== "members") return { name: t("workspace.share.moduleSubject"), group: true };
    return { name: organization, group: true };
  };
  const folderName = (id: string) => files.find((entry) => entry.id === id)?.name ?? t("workspace.share.aFolder");

  function memberAvatar(id: string, name: string, small = false) {
    const member = directory.find(entry => entry.id === id) ?? addressSuggestions.find(entry => entry.id === id);
    return <Avatar user={{ id: member && (!member.memberState || member.memberState === "active") ? id : undefined, name, picture: member?.picture }}
      className={small ? "sh-avatar small" : "sh-avatar"} size={small ? 24 : 32}/>;
  }

  async function act(change: () => Promise<AccessList>) {
    setBusy(true);
    setFailure("");
    try {
      setAccess(await change());
      filesChanged();
      return true;
    } catch (error) {
      setFailure(errorText(error));
      return false;
    } finally { setBusy(false); }
  }
  const grant = (subject: Subject, given: Role) => callCapability<AccessList>("drive.access.grant", { id: file.id, subject, role: given });
  const revoke = (subject: Subject) => callCapability<AccessList>("drive.access.revoke", { id: file.id, subject });
  const leaving = useRef(false);

  /* ---- people with access ---- */
  const byKey = new Map<string, AccessList["grants"][number]>();
  // A direct grant stands for its subject; an inherited one is shown when there is no direct one.
  for (const entry of [...(access?.grants ?? [])].sort((left, right) => Number(Boolean(left.inherited)) - Number(Boolean(right.inherited)))) {
    if (!byKey.has(keyOf(entry.subject))) byKey.set(keyOf(entry.subject), entry);
  }
  const people = [...byKey.values()].filter((entry) => entry.subject.kind !== "members" && entry.subject.kind !== TARGET_AUDIENCE_SUBJECT);
  const audienceGeneral = [...byKey.values()].find((entry) => entry.subject.kind === TARGET_AUDIENCE_SUBJECT);
  const general = byKey.get("members") ?? audienceGeneral;
  const generalValue = general
    ? general.subject.kind === "members"
      ? "members"
      : `audience:${"id" in general.subject ? general.subject.id : ""}`
    : "restricted";
  const generalLabel = general
    ? general.subject.kind === "members"
      ? organization
      : person(general.subject).name
    : t("workspace.share.restricted");
  const changeGeneral = async (next: string) => {
    if (next === generalValue) return;
    await act(async () => {
      if (general && !general.inherited) await revoke(general.subject);
      if (next === "restricted") return callCapability<AccessList>("drive.access.get", { id: file.id });
      if (next === "members") return grant({ kind: "members" }, general?.role ?? "viewer");
      const audienceId = next.slice("audience:".length);
      return grant({ kind: TARGET_AUDIENCE_SUBJECT, id: audienceId }, general?.role ?? "viewer");
    });
  };

  /* ---- adding people ---- */
  const granted = new Set(people.map((entry) => keyOf(entry.subject)));
  const needle = query.trim().toLowerCase();
  const { results: addressSuggestions, members: memberByEmail, loading, failed } = usePeopleSearch(canShare && needle ? needle : undefined, {
    sources: ["directory", "group", "label", "contact", "other", "external"], resolveContacts: true,
  });
  type ShareSuggestion = Person & { source?: AddressBookEntry["source"] | "role" | "department"; memberUserIds?: string[]; memberCount?: number; externalContact?: boolean };
  const matchingOrgRoles: ShareSuggestion[] = needle
    ? orgRoles
        .filter((entry) => !granted.has(`${ORGANIZATION_ROLE_SUBJECT}:${entry.id}`) && !picked.some((chosen) => chosen.kind === ORGANIZATION_ROLE_SUBJECT && chosen.id === entry.id))
        .filter((entry) => entry.name.toLowerCase().includes(needle) || entry.description.toLowerCase().includes(needle))
        .map((entry): ShareSuggestion => ({ kind: ORGANIZATION_ROLE_SUBJECT, id: entry.id, name: entry.name, source: "role" }))
        .slice(0, 4)
    : [];
  const seenUserIds = new Set<string>();
  const addressMapped: ShareSuggestion[] = addressSuggestions.flatMap((entry): ShareSuggestion[] => {
    if (entry.kind === "person" && entry.source === "directory") {
      if (entry.id === access?.owner || granted.has(`user:${entry.id}`) || picked.some((c) => c.kind === "user" && c.id === entry.id) || seenUserIds.has(entry.id)) return [];
      seenUserIds.add(entry.id);
      return [{ kind: "user", id: entry.id, name: entry.name, email: entry.email, source: "directory" }];
    }
    if (entry.kind === "person" && (entry.source === "contact" || entry.source === "other" || entry.source === "external")) {
      const candidateEmails = [entry.email, ...(entry.emails ?? [])].filter((e): e is string => Boolean(e)).map((e) => e.trim().toLowerCase());
      const matchedMember = candidateEmails.map((email) => memberByEmail.get(email)).find(member => member !== undefined);
      if (matchedMember) {
        if (matchedMember.id === access?.owner || granted.has(`user:${matchedMember.id}`) || picked.some((c) => c.kind === "user" && c.id === matchedMember.id) || seenUserIds.has(matchedMember.id)) return [];
        seenUserIds.add(matchedMember.id);
        return [{ kind: "user", id: matchedMember.id, name: matchedMember.name || entry.name, email: matchedMember.email ?? entry.email, source: entry.source }];
      }
      return [{ kind: "user", id: entry.id, name: entry.name, email: entry.email ?? entry.emails?.[0], source: entry.source, externalContact: true }];
    }
    if (entry.kind === "group") {
      if (granted.has(`group:${entry.id}`) || picked.some((c) => c.kind === "group" && c.id === entry.id)) return [];
      return [{ kind: "group", id: entry.id, name: entry.name, email: entry.email, source: "group", memberCount: entry.memberCount }];
    }
    if (entry.kind === "label" && entry.memberUserIds?.length) {
      const addable = entry.memberUserIds.filter((uid) => uid !== access?.owner && !granted.has(`user:${uid}`) && !picked.some((c) => c.kind === "user" && c.id === uid));
      if (!addable.length) return [];
      return [{ kind: "user", id: entry.id, name: entry.name, source: "label", memberUserIds: addable, memberCount: addable.length }];
    }
    return [];
  });
  const matchingDepartments = needle ? departments.filter((department) =>
    (department.displayPath ?? department.name).toLowerCase().includes(needle) &&
    !granted.has(`${DEPARTMENT_SUBJECT}:${department.id}`) &&
    !picked.some((entry) => entry.kind === DEPARTMENT_SUBJECT && entry.id === department.id))
    .slice(0, 4).map((department): ShareSuggestion => ({
      kind: DEPARTMENT_SUBJECT, id: department.id, name: department.displayPath ?? department.name, source: "department",
    })) : [];
  const suggestions = loading || failed ? [] : [
    ...[...addressMapped, ...matchingOrgRoles].slice(0, 10 - matchingDepartments.length),
    ...matchingDepartments,
  ];
  useEffect(() => setActive(0), [addressSuggestions, departments]);
  const add = (entry: ShareSuggestion) => {
    if (entry.externalContact) {
      const email = entry.email ?? "";
      const domain = email.includes("@") ? email.split("@")[1]?.toLowerCase() ?? "" : "";
      if (trustedPolicy?.trustedDomainsOnly && domain && !trustedPolicy.domains.includes(domain) && !trustedPolicy.orgDomains.includes(domain)) {
        setGuidance(t("workspace.share.inviteAsGuestBlockedDomain", { name: entry.name, email, domain }));
      } else {
        setGuidance(t("workspace.share.inviteAsGuestFirst", { name: entry.name, email }));
      }
      setQuery("");
      field.current?.focus();
      return;
    }
    setGuidance("");
    if (entry.source === "label" && entry.memberUserIds?.length) {
      const additions: Person[] = entry.memberUserIds.map((uid) => {
        const m = directory.find((row) => row.id === uid);
        return { kind: "user", id: uid, name: m?.name ?? uid, email: m?.email };
      });
      setPicked([...picked, ...additions]);
    } else {
      setPicked([...picked, { kind: entry.kind, id: entry.id, name: entry.name, email: entry.email } as Person]);
    }
    setQuery("");
    setView("adding");
    field.current?.focus();
  };
  async function send() {
    if (!picked.length) return;
    let done = true;
    for (const entry of picked) {
      done = await act(() => grant({ kind: entry.kind, id: entry.id }, role)) && done;
      if (!done) break;
      setPicked((current) => current.filter((person) => person !== entry));
    }
    if (done) { setPicked([]); setView("people"); }
  }
  const keys = (event: KeyboardEvent<HTMLInputElement>) => {
    // Enter that confirms an input method's candidate adds nobody, and Backspace inside it removes no one.
    if (composing(event)) return;
    if (event.key === "Escape" && query) { event.preventDefault(); event.stopPropagation(); setQuery(""); }
    else if (suggestions.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const next = (active + (event.key === "ArrowDown" ? 1 : -1) + suggestions.length) % suggestions.length;
      setActive(next);
      document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: "nearest" });
    }
    else if (event.key === "Enter" && suggestions[active]) { event.preventDefault(); add(suggestions[active]); }
    else if (event.key === "Backspace" && !query && picked.length) setPicked(picked.slice(0, -1));
  };

  /* ---- settings ---- */
  const setting = (key: AccessSetting) => access?.settings.find((entry) => entry.key === key);
  const change = (key: AccessSetting, value: Role) => {
    const current = setting(key);
    if (!current || current.value === value) return Promise.resolve(true);
    return act(() => callCapability<AccessList>("drive.access.settings.update", { id: file.id, key, value, expectedVersion: current.version }));
  };
  const limits = outputSettings.filter((key) => setting(key)?.value !== setting("take_out")?.value).length;
  const settingRow = (key: AccessSetting) => {
    const current = setting(key);
    if (!current) return null;
    const label = t(`workspace.share.setting.${key.replace(".", "_")}`);
    return <label className="sh-setting">
      <span>{label}
        {current.from === "folder" && <small>{t("workspace.share.limitedByFolder", { name: folderName(current.where ?? "") })}</small>}
        {current.from === "drive" && <small>{t("workspace.share.limitedByDrive")}</small>}
        {current.from === "policy" && <small>{t("workspace.share.limitedByPolicy")}</small>}
        {current.locked ? <small className="sh-locked">{t("workspace.share.locked", { reason: current.locked.reason })}</small>
          : current.byAdministrator && <small>{t("workspace.share.setByAdministrator")}</small>}
      </span>
      <SelectControl aria-label={label} value={current.value} disabled={!canManage || busy || Boolean(current.locked) || !current.choices.some((choice) => choice.available && choice.value !== current.value)}
        onChange={(event) => void change(key, event.target.value as Role)}>
        {!current.choices.some((choice) => choice.value === current.value) &&
          <option disabled value={current.value}>{t(`workspace.share.atLeast.${current.value}`)}</option>}
        {current.choices.map((choice) => <option key={choice.value} value={choice.value} disabled={!choice.available}>
          {t(`workspace.share.atLeast.${choice.value}`)}{choice.excludedBy ? ` (${t(`workspace.share.excludedBy.${choice.excludedBy}`)})` : ""}</option>)}
      </SelectControl>
    </label>;
  };
  const copilot = appById("copilot");
  const workspace = who?.principal?.workspace?.id;
  const [showHelp, setShowHelp] = useState(false);
  const [canAsk, setCanAsk] = useState<boolean>();
  const checkAssistant = Boolean(view === "settings" && workspace && who?.modelsConfigured && copilot?.sidePanel && !turnedOff(copilot, who.servicesOff));
  useEffect(() => {
    setCanAsk(undefined);
    setShowHelp(false);
    if (!checkAssistant) return;
    let live = true;
    // A configured model can still be unavailable to this person or disabled for this feature.
    void capabilityCatalog().then((entries) => {
      if (live) setCanAsk(entries.some(({ id: capability, availability }) => capability === "copilot.run.start" && availability.state === "ready"));
    }, () => { if (live) setCanAsk(false); });
    return () => { live = false; };
  }, [checkAssistant, workspace, me, view]);
  const roleName = (value: Role) => t(roleMessage(value, policy));
  const roleSelect = (value: Role, onChange: (next: string) => void, label: string, extra = false) =>
    <SelectControl className="sh-role" value={value} aria-label={label} disabled={busy} onChange={(event) => onChange(event.target.value)}>
      {offered.filter((choice) => !extra || canManage || choice === value).map((choice) => <option key={choice} value={choice}>{roleName(choice)}</option>)}
      {!offered.includes(value) && <option value={value}>{roleName(value)}</option>}
      {extra && <><option disabled>──────────</option><option value="remove">
        {t(file.driveId ? "workspace.share.removeDirectAccess" : "workspace.share.removeAccess")}
      </option></>}
    </SelectControl>;

  return <>
    {publication && <p className="sh-impact sh-sensitive">{t("workspace.send.manageBase")}</p>}
    {failure && <p className="sh-error" role="alert">{failure}</p>}
    {guidance && <p className="sh-note" role="status">{guidance}</p>}

    {view !== "settings" && <div className={`sh-add ${view === "adding" ? "adding" : ""}`}>
      <div className="sh-field">
        {picked.map(item => {
          const entry = item.kind === "user" && item.name === item.id ? { ...item, ...person(item) } : item;
          return <span key={keyOf(entry)} className="sh-chip">
            {entry.kind === "user" ? memberAvatar(entry.id, entry.name, true) : <span className="sh-avatar small" aria-hidden>{entry.kind === ORGANIZATION_ROLE_SUBJECT ? <ShieldCheck size={14}/> : <Users size={14}/>}</span>}{entry.name}
            <button type="button" aria-label={t("workspace.share.removeName", { name: entry.name })} onClick={() => setPicked(picked.filter((other) => other !== item))}><X size={16}/></button>
          </span>;
        })}
        <input ref={field} value={query} title={t("workspace.share.directoryHint")} aria-description={t("workspace.share.directoryHint")} onChange={(event) => { setQuery(event.target.value); setGuidance(""); }} onKeyDown={keys} disabled={!canShare}
          placeholder={canShare ? t("workspace.share.addPeopleAndGroups") : t("workspace.share.cannotAddPeople")}
          aria-label={t("workspace.share.addPeopleAndGroups")} role="combobox" aria-controls={suggestions.length ? listId : undefined}
          aria-activedescendant={suggestions[active] ? `${listId}-${active}` : undefined} aria-expanded={suggestions.length > 0} aria-autocomplete="list"/>
      </div>
      {view === "adding" && roleSelect(role, (next) => setRole(next as Role), t("workspace.share.roleForNew"))}
      {needle && !suggestions.length && <div className="sh-suggestions pp-end" role="status">
        {loading ? t("workspace.people.searching") : failed ? t("workspace.people.failed") : t("workspace.people.none")}
      </div>}
      {suggestions.length > 0 && <ul id={listId} className="sh-suggestions" role="listbox">
        {suggestions.map((entry, index) => <li id={`${listId}-${index}`} key={`${entry.source ?? entry.kind}:${entry.id}`} role="option" aria-selected={active === index}
          onMouseMove={() => { if (active !== index) setActive(index); }} onMouseDown={(event) => { event.preventDefault(); add(entry); }}>
          {entry.kind === "user" && entry.source !== "label" ? memberAvatar(entry.id, entry.name) : <span className="sh-avatar" aria-hidden>{entry.source === "label" ? <Tag size={16}/> : entry.kind === ORGANIZATION_ROLE_SUBJECT ? <ShieldCheck size={18}/> : <Users size={18}/>}</span>}
          <span className="sh-who">
            <span className="pp-name-row"><strong>{entry.name}</strong>{entry.source && <span className={`pp-badge source-${entry.source}`}>{entry.source === "department" ? t("workspace.share.departmentAccess") : t(`workspace.people.source.${entry.source}`)}</span>}</span>
            {entry.email && <small>{entry.email}</small>}
            {entry.source === "label" && entry.memberCount !== undefined && <small>{t("workspace.people.labelContacts", { count: entry.memberCount })}</small>}
          </span>
        </li>)}
      </ul>}
    </div>}

    {view === "adding" ? <>
      {picked.some((entry) => entry.kind === DEPARTMENT_SUBJECT) && <p className="sh-impact">{t("workspace.share.departmentAccess")}</p>}
      <p className="sh-note">{t("workspace.send.directGrant")}</p>
      <div className="dialog-actions">
        <button type="button" className="sh-text" onClick={() => { setPicked([]); setView("people"); }}>{t("workspace.share.cancel")}</button>
        <button type="button" className="sh-filled" disabled={busy || !picked.length} onClick={() => void send()}>{t("workspace.share.share")}</button>
      </div>
    </> : view === "settings" ? <div className="sh-settings">
      {hidden && <p className="sh-note">{hidden}</p>}
      {access && <>
        <p className="sh-note">{t(canManage ? "workspace.share.settingsHint" : "workspace.share.onlyManagersChangeSettings")}</p>
        {settingRow("copy")}
        {settingRow("take_out")}
        {(!policy || policy.roles.includes("commenter")) && settingRow("comment")}
        <details>
          <summary>{t("workspace.share.outputs")}{limits > 0 && <small className="sh-count">{t("workspace.share.outputCount", { count: limits })}</small>}</summary>
          <p className="sh-note">{t("workspace.share.outputHint")}</p>
          {settingRow("download")}
          {settingRow("export")}
          {settingRow("print")}
          {settingRow("duplicate")}
        </details>
        <details>
          <summary>{t("workspace.share.collaboration")}</summary>
          {settingRow("collaborators.invite")}
          {settingRow("collaborators.view")}
        </details>
        {onParts && <button type="button" className="sh-text sh-parts" disabled={busy} onClick={() => { onClose(); onParts(); }}>
          <Lock size={16}/>{t("workspace.share.parts")}
        </button>}
      </>}
      {showHelp && <p className="sh-impact" role="status">{t("workspace.share.helpText")}</p>}
      <div className="sh-foot">
        {checkAssistant && workspace && canAsk &&
          <button type="button" className="sh-outlined" disabled={busy} onClick={() => {
            onClose();
            // A permission review needs only the file reference, never the document or response contents.
            askSecretary({
              surface: {
                moduleId: "drive", surfaceId: `/file/${encodeURIComponent(file.id)}`, providerId: FILE_RESOURCE_TYPE,
                resources: [fileRef(workspace, file.id)],
              },
              prompt: { starter: t("workspace.share.askPrompt") },
            });
          }}><Sparkles size={17}/>{t("workspace.share.ask")}</button>}
        {(!checkAssistant || canAsk === false) &&
          <button type="button" className="sh-outlined" aria-expanded={showHelp} onClick={() => setShowHelp(!showHelp)}>
            <CircleHelp size={17}/>{t("workspace.share.help")}
          </button>}
        <button type="button" className="sh-filled" disabled={busy} onClick={onClose}>{t("workspace.share.done")}</button>
      </div>
    </div> : <>
      <h3>{t("workspace.share.peopleWithAccess")}</h3>
      {!hidden && access && file.driveId && <p className="sh-note">{t("workspace.share.projectAccessRemains")}</p>}
      {hidden ? <p className="sh-note">{hidden}</p> : <ul className="sh-people">
        {access && (() => {
          const owner = file.driveId ? { name: file.owner?.name || t("workspace.share.teamDrive"), email: undefined } : person({ kind: "user", id: access.owner });
          return <li key="owner">{file.driveId ? <span className="sh-avatar" aria-hidden>{initial(owner.name)}</span> : memberAvatar(access.owner, owner.name)}
            <span className="sh-who"><strong>{owner.name}{!file.driveId && access.owner === me ? ` ${t("workspace.share.you")}` : ""}</strong>{owner.email && <small>{owner.email}</small>}</span>
            <span className="sh-fixed">{t("workspace.share.owner")}</span></li>;
        })()}
        {people.map((entry) => {
          const shown = person(entry.subject);
          const self = entry.subject.kind === "user" && entry.subject.id === me;
          return <li key={keyOf(entry.subject)}>{entry.subject.kind === "user" ? memberAvatar(entry.subject.id, shown.name) : <span className="sh-avatar" aria-hidden>{entry.subject.kind === ORGANIZATION_ROLE_SUBJECT ? <ShieldCheck size={18}/> : <Users size={18}/>}</span>}
            {/* A person's or a group's name shows their card, as everywhere one is named (PEO-002, PEO-009). */}
            <span className="sh-who"><strong>{entry.subject.kind === "group" || entry.subject.kind === "user"
              ? <PersonName id={entry.subject.id} entry={shown}>{shown.name}</PersonName> : shown.name}{self ? ` ${t("workspace.share.you")}` : ""}</strong>
              {shown.email && <small>{shown.email}</small>}
              {entry.inherited && <small>{t("workspace.share.fromFolder", { name: folderName(entry.inherited) })}</small>}</span>
            {entry.inherited || !(canManage || self) ? <span className="sh-fixed">{roleName(entry.role)}</span>
              : roleSelect(entry.role, (next) => {
                if (next === "remove") {
                  if (self) leaving.current = true;
                  void act(() => revoke(entry.subject)).then((done) => { if (done && leaving.current) onClose(); });
                } else void act(() => grant(entry.subject, next as Role));
              }, t("workspace.share.roleOf", { name: shown.name }), true)}
          </li>;
        })}
      </ul>}

      <h3>{t("workspace.share.generalAccess")}</h3>
      <div className="sh-general">
        <span className={`sh-avatar ${general ? "open" : ""}`} aria-hidden>{general ? <Building size={20}/> : <Lock size={20}/>}</span>
        <span className="sh-who">
          {general?.inherited || (general ? !canManage : !canShare) ? <strong>{generalLabel}</strong>
            : <SelectControl className="sh-plain" value={generalValue} disabled={busy} aria-label={t("workspace.share.generalAccess")}
              onChange={(event) => void changeGeneral(event.target.value)}>
              <option value="restricted">{t("workspace.share.restricted")}</option>
              <option value="members">{organization}</option>
              {audiences.map((audience) => <option key={audience.id} value={`audience:${audience.id}`}>
                {t("workspace.share.anyoneInAudience", { name: audience.name })}
              </option>)}
            </SelectControl>}
          <small>{general ? t(`workspace.share.anyoneInOrganization.${general.role}`)
            : t("workspace.share.onlyPeopleWithAccess")}{general?.inherited ? ` · ${t("workspace.share.fromFolder", { name: folderName(general.inherited) })}` : ""}</small>
        </span>
        {general && (general.inherited || !canManage ? <span className="sh-fixed">{roleName(general.role)}</span>
          : roleSelect(general.role, (next) => void act(() => grant(general.subject, next as Role)), t("workspace.share.roleOfOrganization")))}
      </div>
      {canManage && !publication && !policy && ["doc", "smartdoc", "sheet", "slide", "board", "pdf", "base"].includes(file.kind)
        && <PublicLink key={file.id} id={file.id}/>}
      <div className="sh-foot">
        <CopyLink file={file} publication={publication}/>
        <button type="button" className="sh-filled" onClick={onClose}>{t("workspace.share.done")}</button>
      </div>
    </>}
  </>;
}
