import { displayDate } from "@open-workspace/client-core/model";
import { Avatar } from "@open-workspace/client-core/PersonAvatar";
import { useEffect, useRef, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { PageSurface, SurfaceSearchBox } from "@open-workspace/client-core/frames/PageSurface";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useSidebarHeaderAction } from "@open-workspace/client-core/interface";
import { PeoplePicker, type PickerEntry } from "@open-workspace/client-core/people/PeoplePicker";
import { PersonName } from "@open-workspace/client-core/people/PersonCard";
import { errorText, Modal, Popover } from "@open-workspace/client-core/shell";
import {
  ChevronDown, Menu, RotateCcw, Star, Building, ChevronLeft, CloudUpload, Contact as ContactIcon, Copy, Download, Merge, Pencil, Plus, Smartphone, Tag, Trash2, UserPlus, Users, X,
} from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type {
  TrashedContact, Contact, ContactBirthday, ContactChanges, ContactExportFormat, ContactLabel, ContactMatch, DuplicatePair, OtherContact, SharedExternalContact,
} from "@open-workspace/contacts-contracts";
import type { DirectoryBrowseResult } from "@open-workspace/core/address-book";
import { ContactEditor } from "./ContactEditor";
import { ContactList, ContactAvatar, emailAddress } from "./ContactList";
import { ContactActions } from "./ContactActions";
import "./contacts.css";

type Section = "contacts" | "other" | "directory" | "external" | "mergeFix" | "trash" | "frequent";
type ModalKind =
  | "createMany"
  | "create"
  | "edit"
  | "delete"
  | "import"
  | "export"
  | "carddav"
  | "assign" | "combine" | "purge" | "combineAll"
  | "createLabel"
  | { kind: "renameLabel"; label: ContactLabel }
  | { kind: "deleteLabel"; label: ContactLabel }
  | ContactMatch;

type FrequentPerson = {
  id: string;
  name: string;
  email: string;
  saved: boolean;
  phone?: string;
  company?: string;
  title?: string;
  labelIds?: string[];
  starred?: boolean;
  photo?: string;
};
type ContactPage = { contacts: Contact[]; next?: string; total?: number };
type ExternalPage = { contacts: SharedExternalContact[]; next?: string };

const refs = (contacts: Contact[]) => contacts.map(({ id, version }) => ({ id, version }));
function mergeGroups(pairs: DuplicatePair[]) {
  const groups: Contact[][] = [];
  for (const { primary, duplicate } of pairs) {
    const touching = groups.filter(group => group.some(row => row.id === primary.id || row.id === duplicate.id));
    const members = new Map([primary, duplicate, ...touching.flat()].map(row => [row.id, row]));
    for (const group of touching) groups.splice(groups.indexOf(group), 1);
    groups.push([...members.values()]);
  }
  return groups;
}
const initials = (name: string) => Array.from(name)[0] ?? "";

function birthdayText({ year, month, day }: ContactBirthday, locale: string) {
  const date = new Date(0);
  date.setUTCFullYear(year ?? 2000, month - 1, day);
  return new Intl.DateTimeFormat(locale, { month: "long", day: "numeric", ...(year && { year: "numeric" }), timeZone: "UTC" }).format(date);
}

function sourceLabelKey(provider: Contact["sources"][number]["provider"]): string {
  switch (provider) {
    case "personal": return "contacts.personal";
    case "vcard": return "contacts.vcard";
    case "csv": return "contacts.csv";
    case "carddav": return "contacts.carddavSource";
    case "other": return "contacts.otherSource";
  }
}

export default function Contacts({ app, route }: AppPageProps) {
  const t = useT(), locale = useLocale();
  const headerAction = useSidebarHeaderAction();
  const session = useSession();
  const isAdmin = session?.principal?.workspace?.role === "owner" || session?.principal?.workspace?.role === "admin";

  const [section, setSection] = useState<Section>("contacts");
  const [activeLabelId, setActiveLabelId] = useState<string | undefined>();
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<ContactPage>({ contacts: [] });
  const [contactTotal, setContactTotal] = useState(0);
  const [labels, setLabels] = useState<ContactLabel[]>([]);
  const [frequent, setFrequent] = useState<FrequentPerson[]>([]);
  const [otherContacts, setOtherContacts] = useState<OtherContact[]>([]);
  const [autoCaptureEnabled, setAutoCaptureEnabled] = useState(true);
  const [externalPage, setExternalPage] = useState<ExternalPage>({ contacts: [] });
  const [directoryData, setDirectoryData] = useState<DirectoryBrowseResult>({ entries: [], departments: [], groups: [], directoryRestricted: false });
  const [dirDepartmentId, setDirDepartmentId] = useState("");
  const [dirIncludeDescendants, setDirIncludeDescendants] = useState(true);
  const [dirGroupId, setDirGroupId] = useState("");
  const [duplicatePairs, setDuplicatePairs] = useState<DuplicatePair[]>([]);

  const [chosen, setChosen] = useState<Contact[]>([]);
  const [trash, setTrash] = useState<TrashedContact[]>([]);
  const [undoSave, setUndoSave] = useState<{ saved: Contact; before?: Contact }>();
  const [undo, setUndo] = useState<Contact[]>([]);
  const [drawer, setDrawer] = useState(false);
  const [removeLabel, setRemoveLabel] = useState(false);
  const [names, setNames] = useState("");
  const [newLabelName, setNewLabelName] = useState("");
  const [assignLabel, setAssignLabel] = useState("");
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState<Contact>();
  const [matches, setMatches] = useState<ContactMatch[]>([]);
  const [modal, setModal] = useState<ModalKind>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, writeNotice] = useState("");
  function setNotice(text: string, recovery: Contact[] = []) { writeNotice(text); setUndo(recovery); setUndoSave(undefined); }

  const [importMode, setImportMode] = useState<"vcard" | "csv">("vcard");
  const [file, setFile] = useState<File>();
  const [exportFormat, setExportFormat] = useState<ContactExportFormat>("google_csv");
  const [exportScope, setExportScope] = useState<"all" | "label" | "external" | "selected">("all");
  const [labelName, setLabelName] = useState("");
  const [copiedUrl, setCopiedUrl] = useState(false);

  const nextPage = useRef(0), nextDetail = useRef(0);
  const labelMap = new Map(labels.map(l => [l.id, l]));

  function leaveDetail() {
    nextDetail.current++; setSelected(undefined);
    if (location.hash.startsWith("#/contacts/")) location.hash = "#/contacts";
  }
  function openDetail(id: string) { location.hash = "#/contacts/" + encodeURIComponent(id); }
  function switchSection(next: Section, labelId?: string) {
    leaveDetail();
    setSection(next); setChosen([]); setQuery(""); setDrawer(false);
    setActiveLabelId(labelId);
    setError("");
    setNotice("");
  }

  async function showContact(id: string) {
    const request = ++nextDetail.current;
    setError(""); setNotice("");
    try {
      const record = await callCapability<Contact>("contacts.contact.get", { id });
      if (request === nextDetail.current) { setSection("contacts"); setSelected(record); }
    } catch (cause) { if (request === nextDetail.current) setError(errorText(cause)); }
  }

  useEffect(() => {
    const id = route.split("/")[2];
    nextDetail.current++; setSelected(undefined);
    if (id) {
      try { void showContact(decodeURIComponent(id)); } catch { setError(t("contacts.noSearch")); }
    }
    return () => { nextDetail.current++; };
  }, [route]);

  // Keep labels, total personal contact count and duplicate pair counts fresh.
  useEffect(() => {
    let live = true;
    void callCapability<{ labels: ContactLabel[] }>("contacts.label.list", {}).then(res => { if (live) setLabels(res.labels); }, () => undefined);
    void callCapability<ContactPage>("contacts.contact.list", { limit: 1 }).then(res => {
      if (live) setContactTotal(res.total ?? res.contacts.length);
    }, () => undefined);
    void callCapability<{ pairs: DuplicatePair[] }>("contacts.contact.duplicates.all", {}).then(res => { if (live) setDuplicatePairs(res.pairs); }, () => undefined);
    return () => { live = false; };
  }, [refresh]);

  // Load active section list.
  useEffect(() => {
    const request = ++nextPage.current;
    setLoading(true);
    const timer = window.setTimeout(() => {
      if (section === "contacts") {
        void callCapability<ContactPage>("contacts.contact.list", { query, ...(activeLabelId ? { labelId: activeLabelId } : {}) }).then(result => {
          if (request === nextPage.current) {
            setPage(result);
            if (!query && !activeLabelId && result.total !== undefined) setContactTotal(result.total);
            setLoading(false);
          }
        }, cause => { if (request === nextPage.current) { setError(errorText(cause)); setLoading(false); } });
      } else if (section === "trash") {
        void callCapability<TrashedContact[]>("contacts.trash.list", {}).then(result => {
          if (request === nextPage.current) { setTrash(result); setLoading(false); }
        }, cause => { if (request === nextPage.current) { setError(errorText(cause)); setLoading(false); } });
      } else if (section === "frequent") {
        void callCapability<FrequentPerson[]>("contacts.frequent.list", { query }).then(rows => {
          if (request === nextPage.current) { setFrequent(rows); setLoading(false); }
        }, cause => { if (request === nextPage.current) { setError(errorText(cause)); setLoading(false); } });
      } else if (section === "other") {
        void callCapability<{ contacts: OtherContact[]; autoCaptureEnabled: boolean }>("contacts.other.list", { query }).then(result => {
          if (request === nextPage.current) { setOtherContacts(result.contacts); setAutoCaptureEnabled(result.autoCaptureEnabled); setLoading(false); }
        }, cause => { if (request === nextPage.current) { setError(errorText(cause)); setLoading(false); } });
      } else if (section === "directory") {
        void callCapability<DirectoryBrowseResult>("contacts.directory.list", {
          ...(query ? { query } : {}),
          ...(dirDepartmentId ? { departmentId: dirDepartmentId, includeDescendants: dirIncludeDescendants } : {}),
          ...(dirGroupId ? { groupId: dirGroupId } : {}),
        }).then(result => {
          if (request === nextPage.current) { setDirectoryData(result); setLoading(false); }
        }, cause => { if (request === nextPage.current) { setError(errorText(cause)); setLoading(false); } });
      } else if (section === "external") {
        void callCapability<ExternalPage>("contacts.external.list", { query }).then(result => {
          if (request === nextPage.current) { setExternalPage(result); setLoading(false); }
        }, cause => { if (request === nextPage.current) { setError(errorText(cause)); setLoading(false); } });
      } else {
        void callCapability<{ pairs: DuplicatePair[] }>("contacts.contact.duplicates.all", {}).then(result => {
          if (request === nextPage.current) { setDuplicatePairs(result.pairs); setLoading(false); }
        }, cause => { if (request === nextPage.current) { setError(errorText(cause)); setLoading(false); } });
      }
    }, 120);
    return () => { window.clearTimeout(timer); nextPage.current++; };
  }, [section, activeLabelId, query, dirDepartmentId, dirIncludeDescendants, dirGroupId, refresh]);

  useEffect(() => {
    let current = true;
    setMatches([]);
    if (selected) void callCapability<ContactMatch[]>("contacts.contact.duplicates", { id: selected.id }).then(result => {
      if (current) setMatches(result);
    }, cause => { if (current) setError(errorText(cause)); });
    return () => { current = false; };
  }, [selected, refresh]);

  async function more() {
    const request = ++nextPage.current;
    setLoading(true);
    try {
      const result = await callCapability<ContactPage>("contacts.contact.list", { query, ...(activeLabelId ? { labelId: activeLabelId } : {}), after: page.next });
      if (request === nextPage.current) setPage({ contacts: [...page.contacts, ...result.contacts], next: result.next });
    } catch (cause) { if (request === nextPage.current) setError(errorText(cause)); }
    finally { if (request === nextPage.current) setLoading(false); }
  }

  function open(value: ModalKind) {
    nextDetail.current++;
    setError("");
    setNotice(""); setUndo([]);
    setFile(undefined);
    if (value === "import") setImportMode("vcard");
    setDrawer(false);
    if (value === "assign") { setRemoveLabel(false); setNewLabelName(""); setAssignLabel(labels[0]?.id ?? ""); }
    if (value === "export") setExportScope(chosen.length ? "selected" : section === "external" ? "external" : activeLabelId ? "label" : "all");
    if (value === "createMany") setNames("");
    if (value === "createLabel") setLabelName("");
    if (typeof value === "object" && "kind" in value && value.kind === "renameLabel") setLabelName(value.label.name);
    if (value === "carddav") setCopiedUrl(false);
    setModal(value);
  }
  function close() { if (!busy) { setError(""); setModal(undefined); } }

  async function change(run: () => Promise<void>) {
    setBusy(true); setError("");
    try {
      await run();
      nextPage.current++;
      setPage({ contacts: [] }); setTrash([]); setDuplicatePairs([]); setChosen([]);
      setLoading(true); setModal(undefined); setRefresh(value => value + 1);
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }

  async function hideContact(row: Contact) {
    await callCapability("contacts.contact.hide", { id: row.id, expectedVersion: row.version });
    if (selected?.id === row.id) leaveDetail();
    setNotice(t("contacts.hidden"));
  }

  function save(contact: ContactChanges) {
    void change(async () => {
      const record = modal === "edit" && selected
        ? await callCapability<Contact>("contacts.contact.update", { id: selected.id, expectedVersion: selected.version, contact })
        : await callCapability<Contact>("contacts.contact.create", { contact });
      setSelected(record); setNotice(t("contacts.saved")); setUndoSave({ saved: record, before: modal === "edit" ? selected : undefined });
    });
  }

  async function promoteOther(entry: OtherContact) {
    setBusy(true); setError("");
    try {
      await callCapability<Contact>("contacts.other.promote", { id: entry.id });
      setOtherContacts(prev => prev.filter(x => x.id !== entry.id));
      setNotice(t("contacts.other.promoted"));
      setRefresh(v => v + 1);
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }

  async function dismissOther(entry: OtherContact) {
    setBusy(true); setError("");
    try {
      await callCapability("contacts.other.dismiss", { id: entry.id });
      setOtherContacts(prev => prev.filter(x => x.id !== entry.id));
      setNotice(t("contacts.other.dismissed"));
      setRefresh(v => v + 1);
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }

  async function mergePair(pair: DuplicatePair) {
    setBusy(true); setError("");
    try {
      await callCapability<Contact>("contacts.contact.merge", {
        keep: pair.primary.id, keepVersion: pair.primary.version,
        duplicate: pair.duplicate.id, duplicateVersion: pair.duplicate.version,
      });
      setNotice(t("contacts.merged"), [pair.duplicate]);
      setRefresh(v => v + 1);
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }

  function handleQuickPick(entry: PickerEntry) {
    if (entry.source === "contact" && entry.contactId) {
      openDetail(entry.contactId);
    } else if (entry.source === "label" && entry.contactId) {
      switchSection("contacts", entry.contactId);
    } else if (entry.source === "external") {
      switchSection("external");
      setQuery(entry.name);
    } else if (entry.source === "other") {
      switchSection("other");
      setQuery(entry.email ?? entry.name);
    } else {
      switchSection("directory");
      setQuery(entry.name);
    }
  }

  async function confirm() {
    if (modal === "createMany") {
      const contacts = names.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
        const match = /^(.*?)\s*<([^<>]+)>$/.exec(line);
        if (match) return { name: { full: match[1].trim() || match[2] }, emails: [match[2]] };
        return { name: { full: line }, ...(line.includes("@") && { emails: [line] }) };
      });
      await callCapability("contacts.batch.create", { contacts });
      setNotice(t("contacts.saved")); return;
    }
    if (modal === "import" && file) {
      if (importMode === "vcard") {
        if (file.size > 262144) throw new Error(t("contacts.fileSize"));
        const result = await callCapability<{ created: number; existing: number }>("contacts.source.import", { vcard: await file.text() });
        setNotice(t("contacts.imported", result)); return;
      } else {
        if (file.size > 524288) throw new Error(t("contacts.csvFileSize"));
        const result = await callCapability<{ created: number; existing: number; labelsCreated: number }>("contacts.csv.import", { csv: await file.text() });
        setNotice(t("contacts.importedCsv", result)); return;
      }
    }
    if (modal === "export") {
      const result = await callCapability<{ mimeType: string; filename: string; count: number; content: string }>("contacts.source.export", {
        format: exportFormat,
        scope: exportScope,
        ...(exportScope === "selected" && { ids: chosen.map(row => row.id) }),
        ...(exportScope === "label" && activeLabelId ? { labelId: activeLabelId } : {}),
      });
      const blob = new Blob([result.content], { type: result.mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = result.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice(t("contacts.exported", { count: result.count }));
      return;
    }
    if (modal === "createLabel") {
      await callCapability<ContactLabel>("contacts.label.create", { name: labelName.trim() });
      setNotice(t("contacts.labels.created"));
      return;
    }
    if (typeof modal === "object" && "kind" in modal && modal.kind === "renameLabel") {
      await callCapability<ContactLabel>("contacts.label.update", { id: modal.label.id, name: labelName.trim() });
      setNotice(t("contacts.labels.updated"));
      return;
    }
    if (typeof modal === "object" && "kind" in modal && modal.kind === "deleteLabel") {
      await callCapability("contacts.label.delete", { id: modal.label.id });
      if (activeLabelId === modal.label.id) setActiveLabelId(undefined);
      setNotice(t("contacts.labels.deleted"));
      return;
    }
    if (modal === "delete") {
      const rows = selected ? [selected] : chosen;
      await callCapability("contacts.contact.trash", { contacts: refs(rows) });
      leaveDetail(); setChosen([]); setNotice(t("contacts.deleted"), rows);
    } else if (modal === "assign") {
      const label = assignLabel || (await callCapability<ContactLabel>("contacts.label.create", { name: newLabelName.trim() })).id;
      setAssignLabel(label);
      await callCapability("contacts.label.assign", { labelId: label, [removeLabel ? "remove" : "add"]: chosen.map(row => row.id) });
      setChosen([]); setNotice(t("contacts.labels.updated"));
    } else if (modal === "purge") {
      await changeTrash(chosen, "purge");
    } else if (modal === "combine" || modal === "combineAll") {
      const groups = modal === "combine" ? [chosen] : mergeGroups(duplicatePairs);
      await callCapability("contacts.contact.combine", { groups: groups.map(refs) });
      setChosen([]); setNotice(t("contacts.merged"), groups.flatMap(group => group.slice(1)));
    } else if (!selected) return;
    else if (typeof modal === "object" && "duplicate" in modal) {
      const kept = await callCapability<Contact>("contacts.contact.merge", {
        keep: selected.id, keepVersion: selected.version,
        duplicate: modal.duplicate.id, duplicateVersion: modal.duplicate.version,
      });
      setSelected(kept); setNotice(t("contacts.merged"), [modal.duplicate]);
    }
  }

  async function undoSavedContact() {
    if (!undoSave) return;
    const { before, saved } = undoSave;
    if (before) {
      const { id, version: _version, sources: _sources, ...details } = before;
      const row = await callCapability<Contact>("contacts.contact.update", {
        id, expectedVersion: saved.version, contact: { ...details, labelIds: before.labelIds ?? [], photo: before.photo ?? "", starred: !!before.starred, extraFields: before.extraFields ?? [] },
      });
      setSelected(row); setNotice(t("contacts.recovered"));
    } else {
      await callCapability("contacts.contact.trash", { contacts: refs([saved]) });
      leaveDetail(); setNotice(t("contacts.deleted"), [saved]);
    }
  }
  async function changeTrash(rows: Contact[], action: "recover" | "undo" | "purge") {
    await callCapability("contacts.trash.change", { contacts: refs(rows), action });
    leaveDetail(); setChosen([]); setUndo([]); setNotice(t(action === "purge" ? "contacts.purged" : "contacts.recovered"));
  }
  async function toggleStar(row: Contact) {
    const { id, version, sources: _sources, ...details } = row;
    const updated = await callCapability<Contact>("contacts.contact.update", { id, expectedVersion: version, contact: { ...details, starred: !row.starred } });
    if (selected?.id === id) setSelected(updated);
    setChosen(current => current.map(person => person.id === id ? updated : person));
  }
  async function selectAll() {
    const request = nextPage.current;
    let next = page.next;
    const rows = [...page.contacts];
    while (next) {
      const result = await callCapability<ContactPage>("contacts.contact.list", { query, labelId: activeLabelId, after: next, limit: 100 });
      if (request !== nextPage.current) return;
      rows.push(...result.contacts); next = result.next;
    }
    setPage({ contacts: rows }); setChosen(rows);
  }
  const shownTrash = trash.filter(row => row.contact.name.full.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  const cardDavUrl = `${window.location.origin}/workspace-api/carddav/`;
  const activeLabel = activeLabelId ? labelMap.get(activeLabelId) : undefined;
  const headingText = section === "contacts"
    ? (activeLabel ? activeLabel.name : t("contacts.title"))
    : section === "trash" ? t("contacts.trash")
    : section === "frequent" ? t("contacts.frequent")
    : section === "other" ? t("contacts.other.title")
    : section === "directory" ? t("contacts.directory.title")
    : section === "external" ? t("contacts.external.title")
    : t("contacts.mergeFix.title");
  const headingCount = section === "contacts"
    ? (activeLabel ? activeLabel.contactCount : (query ? (page.total ?? page.contacts.length) : contactTotal))
    : section === "frequent" ? frequent.length
    : section === "other" ? otherContacts.length
    : undefined;

  const renderNavigation = (includeCreateFab: boolean) => <nav className="ct-nav" aria-label={t("contacts.title")}>
        {includeCreateFab && <div className="ct-create-group"><button className="ct-create" onClick={() => open("create")}><Plus size={24}/>{t("contacts.create")}</button>
          <button className="ct-create-more" aria-label={t("contacts.createMany")} title={t("contacts.createMany")} onClick={() => open("createMany")}><ChevronDown size={18}/></button></div>}
        <button className={section === "contacts" && !activeLabelId ? "ct-home" : ""} onClick={() => { switchSection("contacts"); setQuery(""); }}>
          <ContactIcon size={20} filled={section === "contacts" && !activeLabelId}/>
          <span className="ct-nav-text">{t("contacts.title")}</span>
          <span className="ct-nav-count" aria-hidden="true">{contactTotal}</span>
        </button>
        <button className={section === "frequent" ? "ct-home" : ""} onClick={() => switchSection("frequent")}><Star size={20}/>{t("contacts.frequent")}</button>
        <button className={section === "other" ? "ct-home" : ""} onClick={() => switchSection("other")}>
          <UserPlus size={20}/>{t("contacts.nav.other")}
        </button>
        <button className={section === "directory" ? "ct-home" : ""} onClick={() => switchSection("directory")}>
          <Users size={20} filled={section === "directory"}/>{t("contacts.nav.directory")}
        </button>
        <button className={section === "external" ? "ct-home" : ""} onClick={() => switchSection("external")}>
          <Building size={20} filled={section === "external"}/>{t("contacts.nav.external")}
        </button>
        <button className={section === "mergeFix" ? "ct-home" : ""} onClick={() => switchSection("mergeFix")}>
          <Merge size={20}/><span>{t("contacts.nav.mergeFix")}</span>
          {duplicatePairs.length > 0 && <span className="ct-count-badge">{duplicatePairs.length}</span>}
        </button>
        <button className={section === "trash" ? "ct-home" : ""} onClick={() => switchSection("trash")}><Trash2 size={20}/>{t("contacts.trash")}</button>
        <div className="ct-nav-divider" role="separator"/>
        <button onClick={() => open("import")}><CloudUpload size={20}/>{t("contacts.import")}</button>
        <button onClick={() => open("export")}><Download size={20}/>{t("contacts.export")}</button>
        <button onClick={() => open("carddav")}><Smartphone size={20}/>{t("contacts.nav.carddav")}</button>
        <div className="ct-nav-divider" role="separator"/>
        <div className="ct-labels-head">
          <span>{t("contacts.labels.heading")}</span>
          <button type="button" onClick={() => open("createLabel")}>{t("contacts.labels.create")}</button>
        </div>
        {labels.map(label => <div key={label.id} className={`ct-label-nav-row${activeLabelId === label.id ? " active" : ""}`}>
          <button type="button" className={`ct-label-btn${activeLabelId === label.id ? " ct-home" : ""}`} onClick={() => switchSection("contacts", label.id)}>
            <Tag size={16} filled={activeLabelId === label.id}/><span className="ct-label-text">{label.name}</span><span className="ct-label-count">{label.contactCount}</span>
          </button>
          <button type="button" className="ct-icon-btn small" aria-label={t("contacts.labels.rename")} onClick={() => open({ kind: "renameLabel", label })}><Pencil size={14}/></button>
          <button type="button" className="ct-icon-btn small" aria-label={t("contacts.labels.delete")} onClick={() => open({ kind: "deleteLabel", label })}><Trash2 size={14}/></button>
        </div>)}
      </nav>;
  return <PageSurface
    mode="workspace"
    app={app}
    className="ph ct-page"
    barLeading={<button className="ct-nav-toggle" aria-label={t("contacts.navigation")} onClick={() => setDrawer(true)}><Menu/></button>}
    barSearch={<SurfaceSearchBox label={t("contacts.search")} value={query} onChange={value => { setChosen([]); setQuery(value); leaveDetail(); setError(""); }}/>}
    sidebarAction={headerAction ? (
      <Popover label={t("contacts.create")} align="start" icon={<Plus size={18}/>}>
        <button type="button" onClick={() => open("create")}><Plus size={18}/>{t("contacts.create")}</button>
        <button type="button" onClick={() => open("createMany")}><UserPlus size={18}/>{t("contacts.createMany")}</button>
      </Popover>
    ) : undefined}
    sidebar={<div className="ct-sidebar">{renderNavigation(!headerAction)}</div>}
    chrome={{ bodyClassName: "ct-layout" }}
    overlays={<>
      {drawer && <Modal className="ct-modal ct-drawer" labelledBy="ct-drawer-title" onClose={() => setDrawer(false)}>
        <header><h2 id="ct-drawer-title">{t("contacts.navigation")}</h2><button aria-label={t("contacts.cancel")} onClick={() => setDrawer(false)}><X/></button></header>{renderNavigation(true)}</Modal>}
    </>}
  >
      <main className="ct-panel">
        {!modal && error && <p role="alert">{error}</p>}
        {notice && <div role="status" className="ct-notice">{notice}
          {undoSave && <button disabled={busy} onClick={() => void change(undoSavedContact)}>{t("contacts.undo")}</button>}
          {undo.length > 0 && <button disabled={busy} onClick={() => void change(() => changeTrash(undo, "undo"))}>{t("contacts.undo")}</button>}
          <button aria-label={t("contacts.done")} onClick={() => { setNotice(""); setUndo([]); }}><X size={16}/></button></div>}

        {selected ? <>
          <header className="ct-actions"><button onClick={leaveDetail} aria-label={t("contacts.back")}><ChevronLeft size={20}/></button>
            <span/><button aria-label={t("contacts.star")} aria-pressed={!!selected.starred} onClick={() => void change(() => toggleStar(selected))}><Star filled={selected.starred}/></button><button className="ct-primary" onClick={() => open("edit")}>{t("contacts.edit")}</button>
            <button onClick={() => open("delete")}>{t("contacts.delete")}</button></header>
          <div className="ct-person"><PersonName id={`contact:${selected.id}`} entry={{ name: selected.name.full, picture: selected.photo }} label={selected.name.full} defer><ContactAvatar contact={selected}/></PersonName>
            <div>
              <h1>{selected.name.full}</h1>
              {(selected.title || selected.company) && <p className="ct-muted">{[selected.title, selected.company].filter(Boolean).join(" · ")}</p>}
              {selected.labelIds && selected.labelIds.length > 0 && <div className="ct-chip-list">
                {selected.labelIds.map(lid => labelMap.get(lid)).filter((l): l is ContactLabel => Boolean(l)).map(l =>
                  <span key={l.id} className="ct-label-chip"><Tag size={14}/>{l.name}</span>)}
              </div>}
            </div>
          </div>
          <ContactActions person={selected} onError={cause => setError(errorText(cause))}/>
          <section className="ct-details"><h2>{t("contacts.details")}</h2>
            <dl>
              {selected.name.phonetic?.full && <><dt>{t("contacts.reading")}</dt><dd>{selected.name.phonetic.full}</dd></>}
              {selected.company && <div><dt>{t("contacts.company")}</dt><dd>{selected.company}</dd></div>}
              {selected.title && <div><dt>{t("contacts.jobTitle")}</dt><dd>{selected.title}</dd></div>}
              {selected.emails.map(email => <div key={email}><dt>{t("contacts.email")}</dt><dd><a href={"mailto:" + emailAddress(email)}>{email}</a></dd></div>)}
              {selected.phones.map(phone => <div key={phone.value}><dt>{t("contacts.phone")}</dt><dd><a href={"tel:" + encodeURIComponent(phone.value)}>{phone.value}</a></dd></div>)}
              {selected.addresses.map((a, i) => <div key={i}><dt>{t("contacts.address")}</dt><dd>{a.formatted ?? [...a.lines, a.dependentLocality, a.locality, a.region, a.postalCode, a.sortingCode, a.country].filter(Boolean).join("\n")}</dd></div>)}
              {selected.birthday && <div><dt>{t("contacts.birthday")}</dt><dd>{birthdayText(selected.birthday, locale)}</dd></div>}
              {selected.extraFields?.map((field, index) => <div key={index}><dt>{field.label}</dt><dd>{field.value}</dd></div>)}
              {selected.notes && <div><dt>{t("contacts.notes")}</dt><dd>{selected.notes}</dd></div>}
              <div><dt>{t("contacts.source")}</dt><dd>{Array.from(new Set(selected.sources.map(s => t(sourceLabelKey(s.provider))))).join(" · ")}</dd></div>
            </dl>
          </section>
          {!!matches.length && <section className="ct-duplicates"><h2>{t("contacts.duplicates")}</h2>
            {matches.map(match => <div className="ct-match" key={match.duplicate.id}>
              <div><strong>{match.duplicate.name.full}</strong><p>{match.duplicate.emails.join(" · ") || match.duplicate.phones[0]?.value}</p>
                <small>{t("contacts.match", { fields: match.reasons.map(id => t("contacts." + id)).join(", ") })}</small></div>
              <button onClick={() => open(match)}>{t("contacts.review")}</button>
            </div>)}
          </section>}
        </> : <>
          <header className="ct-panel-header">
            <button className="ct-mobile-create ct-primary" aria-label={t("contacts.create")} onClick={() => open("create")}><Plus size={20}/></button>
            <div className="ct-panel-title">
              <h1>{headingText}</h1>
              {headingCount !== undefined && <span className="ct-heading-count" aria-hidden="true">({headingCount})</span>}
            </div>
            <div className="ct-quick-lookup">
              <PeoplePicker
                label={t("contacts.quickLookup.label")}
                placeholder={t("contacts.quickLookup.placeholder")}
                includeContacts
                includeLabels
                showSourceBadge
                onPick={handleQuickPick}
              />
            </div>
          </header>

          {section === "contacts" && <>
            {page.contacts.length ? <ContactList rows={page.contacts} chosen={chosen} labels={labels} busy={busy} hasMore={!!page.next}
              onSelect={setChosen} onAll={() => void selectAll().catch(cause => setError(errorText(cause)))} onOpen={row => openDetail(row.id)}
              onEdit={row => { setSelected(row); open("edit"); }} onStar={row => void change(() => toggleStar(row))}
              onHide={row => void change(() => hideContact(row))}
              onError={() => setError(t("contacts.copyFailed"))} onAction={(value, row) => { open(value); if (value === "export") setExportScope(row || chosen.length ? "selected" : "all"); }}/> : !loading && <div className="ct-empty"><ContactIcon size={48}/><h2>{t(query ? "contacts.noSearch" : "contacts.empty")}</h2>
              {!query && <div className="ct-empty-actions">
                <button className="ct-primary" onClick={() => open("create")}>{t("contacts.create")}</button>
                <button onClick={() => open("import")}>{t("contacts.import")}</button>
              </div>}</div>}
            {loading && <p role="status">{t("contacts.loading")}</p>}
            {page.next && <button disabled={loading} onClick={() => void more()}>{t("contacts.more")}</button>}
          </>}

          {section === "trash" && <>
            <div className="ct-section-bar"><p>{t("contacts.retention")}</p>
              {trash.length > 0 && <button onClick={() => { setChosen(trash.map(row => row.contact)); open("purge"); }}>{t("contacts.emptyTrash")}</button>}</div>
            {shownTrash.length > 0 && <div className="ct-book-tools"><label><input type="checkbox" aria-label={t("contacts.selectAll")} checked={chosen.length === shownTrash.length}
              onChange={e => setChosen(e.target.checked ? shownTrash.map(row => row.contact) : [])}/></label>
              <button disabled={!chosen.length || busy} onClick={() => void change(() => changeTrash(chosen, "recover"))}>{t("contacts.recover")}</button>
              <button disabled={!chosen.length || busy} onClick={() => open("purge")}>{t("contacts.purge")}</button></div>}
            {shownTrash.map(({contact, deletedAt, reason}) => <div key={contact.id} className="ct-trash-row">
              <label className="ct-check-target"><input type="checkbox" aria-label={t("contacts.selectPerson", { name: contact.name.full })} checked={chosen.some(row => row.id === contact.id)}
                onChange={e => setChosen(e.target.checked ? [...chosen, contact] : chosen.filter(row => row.id !== contact.id))}/></label>
              <PersonName id="" entry={{ name: contact.name.full, picture: contact.photo }} label={contact.name.full}><ContactAvatar contact={contact}/></PersonName><strong>{contact.name.full}</strong><span>{t(reason === "merged" ? "contacts.reason.merged" : "contacts.reason.deleted")}</span>
              <time>{displayDate(deletedAt, locale, { dateStyle: "medium" })}</time>
              <button disabled={busy} aria-label={t("contacts.recoverPerson", {name: contact.name.full})} onClick={() => void change(() => changeTrash([contact], "recover"))}><RotateCcw size={20}/></button>
            </div>)}
            {!shownTrash.length && !loading && <div className="ct-empty"><Trash2 size={48}/><h2>{t("contacts.trashEmpty")}</h2></div>}
          </>}
          {section === "frequent" && (frequent.length ? <div className="ct-frequent-table">
            <div className="ct-frequent-head">
              <span>{t("contacts.name")}</span>
              <span>{t("contacts.email")}</span>
              <span>{t("contacts.phone")}</span>
              <span>{t("contacts.titleCompany")}</span>
              <span>{t("contacts.labels.heading")}</span>
            </div>
            <div className="ct-list-rows">
              {frequent.map(row => {
                const labelNames = (row.labelIds ?? []).map(lid => labelMap.get(lid)?.name).filter(Boolean).join(", ");
                const titleCompany = [row.title, row.company].filter(Boolean).join(", ");
                return <div key={row.id} className="ct-list-row ct-frequent-row">
                  <span className="ct-name">
                    <PersonName id={row.saved ? `contact:${row.id}` : `other:${row.id}`} entry={{ name: row.name, picture: row.photo }} label={t("contacts.preview", { name: row.name })} defer>
                      <span className="ct-avatar">{row.photo ? <img alt="" src={row.photo}/> : initials(row.name)}</span>
                    </PersonName>
                    {row.saved
                      ? <button className="ct-frequent-name" onClick={() => openDetail(row.id)}>{row.name}</button>
                      : <strong className="ct-name-text">{row.name}</strong>}
                  </span>
                  <span className="ct-frequent-cell">{row.email ? <a href={"mailto:" + emailAddress(row.email)}>{row.email}</a> : ""}</span>
                  <span className="ct-frequent-cell">{row.phone ?? ""}</span>
                  <span className="ct-frequent-cell">{titleCompany}</span>
                  <span className="ct-frequent-cell">
                    {row.saved
                      ? labelNames
                      : <button disabled={busy} onClick={() => void change(async () => { await callCapability("contacts.other.promote", { id: row.id }); setNotice(t("contacts.other.promoted")); })}>{t("contacts.other.add")}</button>}
                  </span>
                </div>;
              })}
            </div>
          </div> : !loading && <p>{t("contacts.noFrequent")}</p>)}
          {section === "other" && <>
            <p className="ct-muted">{t("contacts.other.subtitle")}</p>
            {!autoCaptureEnabled && <p className="ct-banner">{t("contacts.other.autoCaptureOff")}</p>}
            {otherContacts.length ? <div className="ct-list-rows">
              {otherContacts.map(entry => <div key={entry.id} className="ct-list-row">
                <div className="ct-name">
                  <PersonName id={`other:${entry.id}`} entry={{ name: entry.name || entry.email }} label={entry.name || entry.email} defer><span className="ct-avatar">{initials(entry.name || entry.email)}</span></PersonName>
                  <div className="ct-row-meta">
                    <PersonName id={`other:${entry.id}`} entry={{ name: entry.name || entry.email }}/>
                    {(entry.email || entry.phone) && <span className="ct-muted">{entry.email || entry.phone}</span>}
                  </div>
                </div>
                <div className="ct-row-actions">
                  <button type="button" className="ct-primary" disabled={busy} onClick={() => void promoteOther(entry)}>
                    <UserPlus size={16}/>{t("contacts.other.add")}
                  </button>
                  <button type="button" disabled={busy} onClick={() => void dismissOther(entry)}>
                    <X size={16}/>{t("contacts.other.dismiss")}
                  </button>
                </div>
              </div>)}
            </div> : !loading && <div className="ct-empty"><UserPlus size={48}/><h2>{t("contacts.other.empty")}</h2></div>}
            {loading && <p role="status">{t("contacts.loading")}</p>}
          </>}

          {section === "directory" && <>
            {directoryData.directoryRestricted && <p className="ct-banner">{t("contacts.directory.restricted")}</p>}
            <div className="ct-filters">
              {directoryData.departments.length > 0 && <label>{t("contacts.directory.department")}
                <SelectControl aria-label={t("contacts.directory.department")} value={dirDepartmentId} onChange={e => setDirDepartmentId(e.target.value)}>
                  <option value="">{t("contacts.directory.allDepartments")}</option>
                  {directoryData.departments.map(dept => <option key={dept.id} value={dept.id}>{dept.displayPath}</option>)}
                </SelectControl>
              </label>}
              {dirDepartmentId && (
                <label className="ct-inline-check">
                  <input
                    type="checkbox"
                    checked={dirIncludeDescendants}
                    onChange={e => setDirIncludeDescendants(e.target.checked)}
                  />
                  <span>{t("contacts.directory.includeDescendants")}</span>
                </label>
              )}
              <label>{t("contacts.directory.group")}
                <SelectControl aria-label={t("contacts.directory.group")} value={dirGroupId} onChange={e => setDirGroupId(e.target.value)}>
                  <option value="">{t("contacts.directory.allGroups")}</option>
                  {directoryData.groups.map(group => <option key={group.id} value={group.id}>{group.name} ({group.memberCount})</option>)}
                </SelectControl>
              </label>
            </div>
            {directoryData.entries.length ? <div className="ct-table ct-dir-table">
              <div className="ct-head"><b>{t("contacts.name")}</b><b>{t("contacts.email")}</b>{directoryData.departments.length > 0 ? <b>{t("contacts.directory.department")}</b> : <b>{t("contacts.jobTitle")}</b>}</div>
              {directoryData.entries.map(entry => <div key={entry.id} className="ct-dir-row">
                <span className="ct-name">
                  <PersonName id={entry.id} entry={entry} label={entry.name} defer><Avatar user={entry} size={36} className="ct-avatar"/></PersonName>
                  <PersonName id={entry.id} entry={{ name: entry.name }}/>
                </span>
                <span>{entry.email ?? ""}</span>
                <span>{[entry.departmentPath, entry.title].filter(Boolean).join(" · ")}</span>
              </div>)}
            </div> : !loading && <div className="ct-empty"><Users size={48}/><h2>{t("contacts.directory.empty")}</h2></div>}
            {loading && <p role="status">{t("contacts.loading")}</p>}
          </>}

          {section === "external" && <>
            <div className="ct-section-bar">
              <p className="ct-muted">{t("contacts.external.subtitle")}</p>
              {isAdmin && <a className="ct-link-btn" href="#/admin/p/contacts.external">{t("contacts.external.manageInAdmin")}</a>}
            </div>
            {externalPage.contacts.length ? <div className="ct-table ct-dir-table">
              <div className="ct-head"><b>{t("contacts.name")}</b><b>{t("contacts.email")}</b><b>{t("contacts.external.companyTitle")}</b></div>
              {externalPage.contacts.map(entry => <div key={entry.id} className="ct-dir-row">
                <span className="ct-name">
                  <PersonName id={`external:${entry.id}`} entry={{ name: entry.name.full }} label={entry.name.full} defer><span className="ct-avatar">{initials(entry.name.full)}</span></PersonName>
                  <PersonName id={`external:${entry.id}`} entry={{ name: entry.name.full }}/>
                </span>
                <span>{entry.emails[0] ?? ""}</span>
                <span>{[entry.company, entry.title].filter(Boolean).join(" · ")}</span>
              </div>)}
            </div> : !loading && <div className="ct-empty"><Building size={48}/><h2>{t("contacts.external.empty")}</h2></div>}
            {loading && <p role="status">{t("contacts.loading")}</p>}
          </>}

          {section === "mergeFix" && <>
            {duplicatePairs.length ? <div className="ct-list-rows">
              <div className="ct-section-bar"><span>{t("contacts.duplicates") + " (" + duplicatePairs.length + ")"}</span><button className="ct-primary" disabled={busy} onClick={() => open("combineAll")}>{t("contacts.mergeAll")}</button></div>
              {duplicatePairs.map(pair => <div key={`${pair.primary.id}:${pair.duplicate.id}`} className="ct-match-card">
                <div className="ct-match-pair">
                  <div><strong>{pair.primary.name.full}</strong><p>{pair.primary.emails.join(" · ") || pair.primary.phones[0]?.value}</p></div>
                  <div><strong>{pair.duplicate.name.full}</strong><p>{pair.duplicate.emails.join(" · ") || pair.duplicate.phones[0]?.value}</p></div>
                </div>
                <div className="ct-row-actions">
                  <small>{t("contacts.match", { fields: pair.reasons.map(id => t("contacts." + id)).join(", ") })}</small>
                  <button disabled={busy} onClick={() => void change(async () => { await callCapability("contacts.duplicates.dismiss", { contacts: refs([pair.primary, pair.duplicate]) }); setNotice(t("contacts.dismissed")); })}>{t("contacts.dismiss")}</button>
                  <button type="button" className="ct-primary" disabled={busy} onClick={() => void mergePair(pair)}>{t("contacts.mergeFix.merge")}</button>
                </div>
              </div>)}
            </div> : !loading && <div className="ct-empty"><Merge size={48}/><h2>{t("contacts.mergeFix.empty")}</h2></div>}
            {loading && <p role="status">{t("contacts.loading")}</p>}
          </>}
        </>}

    {(modal === "create" || modal === "edit") && <ContactEditor contact={modal === "edit" ? selected : undefined} labels={labels} busy={busy} error={error} onClose={close} onSave={save}/>}

    {modal === "createMany" && <Modal className="ct-modal" labelledBy="ct-create-many" onClose={close}>
      <h2 id="ct-create-many">{t("contacts.createMany")}</h2>
      <label>{t("contacts.enterNames")}<textarea rows={6} value={names} onChange={e => setNames(e.target.value)}/></label>
      {error && <p role="alert">{error}</p>}
      <footer><button disabled={busy} onClick={close}>{t("contacts.cancel")}</button><button className="ct-primary" disabled={busy || !names.trim()} onClick={() => void change(confirm)}>{t("contacts.save")}</button></footer>
    </Modal>}
    {modal === "import" && <Modal className="ct-modal" labelledBy="ct-import-title" onClose={close}>
      <h2 id="ct-import-title">{t("contacts.import")}</h2>
      <div className="ct-format-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={importMode === "vcard"} className={importMode === "vcard" ? "ct-primary" : ""}
          onClick={() => { setImportMode("vcard"); setFile(undefined); }}>{t("contacts.importFormatVcard")}</button>
        <button type="button" role="tab" aria-selected={importMode === "csv"} className={importMode === "csv" ? "ct-primary" : ""}
          onClick={() => { setImportMode("csv"); setFile(undefined); }}>{t("contacts.importFormatCsv")}</button>
      </div>
      {importMode === "vcard"
        ? <label>{t("contacts.file")}<input type="file" accept=".vcf,.vcard,text/vcard,text/x-vcard" onChange={e => setFile(e.target.files?.[0])}/></label>
        : <label>{t("contacts.csvFile")}<input type="file" accept=".csv,text/csv" onChange={e => setFile(e.target.files?.[0])}/></label>}
      {error && <p role="alert">{error}</p>}
      <footer>
        <button disabled={busy} onClick={close}>{t("contacts.cancel")}</button>
        <button className="ct-primary" disabled={busy || !file} onClick={() => void change(confirm)}>{t("contacts.import")}</button>
      </footer>
    </Modal>}

    {modal === "export" && <Modal className="ct-modal" labelledBy="ct-export-title" onClose={close}>
      <h2 id="ct-export-title">{t("contacts.exportTitle")}</h2>
      <div className="ct-fields">
        <label>{t("contacts.exportScope")}
          <SelectControl value={exportScope} onChange={e => setExportScope(e.target.value as "all" | "label" | "external" | "selected")}>
            {chosen.length > 0 && <option value="selected">{t("contacts.selection", { count: chosen.length })}</option>}
            <option value="all">{t("contacts.exportScopeAll")}</option>
            {activeLabelId && <option value="label">{t("contacts.exportScopeLabel")}: {activeLabel?.name}</option>}
            <option value="external">{t("contacts.exportScopeExternal")}</option>
          </SelectControl>
        </label>
        <label>{t("contacts.exportFormat")}
          <SelectControl value={exportFormat} onChange={e => setExportFormat(e.target.value as ContactExportFormat)}>
            <option value="google_csv">{t("contacts.exportFormatGoogleCsv")}</option>
            <option value="outlook_csv">{t("contacts.exportFormatOutlookCsv")}</option>
            <option value="vcard">{t("contacts.exportFormatVcard")}</option>
          </SelectControl>
        </label>
      </div>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button disabled={busy} onClick={close}>{t("contacts.cancel")}</button>
        <button className="ct-primary" disabled={busy} onClick={() => void change(confirm)}>{t("contacts.exportDownload")}</button>
      </footer>
    </Modal>}

    {modal === "carddav" && <Modal className="ct-modal" labelledBy="ct-carddav-title" onClose={close}>
      <h2 id="ct-carddav-title">{t("contacts.carddav.title")}</h2>
      <p className="ct-muted">{t("contacts.carddav.lead")}</p>
      <label>{t("contacts.carddav.url")}
        <input readOnly value={cardDavUrl} onFocus={e => e.currentTarget.select()}/>
      </label>
      <footer>
        <button type="button" onClick={() => { void navigator.clipboard?.writeText(cardDavUrl).then(() => setCopiedUrl(true), () => undefined); }}>
          <Copy size={16}/>{copiedUrl ? t("contacts.carddav.copied") : t("contacts.carddav.copy")}
        </button>
        <button type="button" className="ct-primary" onClick={close}>{t("contacts.cancel")}</button>
      </footer>
    </Modal>}

    {(modal === "createLabel" || (typeof modal === "object" && "kind" in modal && modal.kind === "renameLabel")) && <Modal className="ct-modal" labelledBy="ct-label-modal" onClose={close}>
      <h2 id="ct-label-modal">{t(modal === "createLabel" ? "contacts.labels.create" : "contacts.labels.rename")}</h2>
      <label>{t("contacts.labels.name")}<input autoFocus maxLength={100} value={labelName} onChange={e => setLabelName(e.target.value)}/></label>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button disabled={busy} onClick={close}>{t("contacts.cancel")}</button>
        <button className="ct-primary" disabled={busy || !labelName.trim()} onClick={() => void change(confirm)}>{t("contacts.save")}</button>
      </footer>
    </Modal>}

    {typeof modal === "object" && "kind" in modal && modal.kind === "deleteLabel" && <Modal className="ct-modal" labelledBy="ct-del-label" onClose={close}>
      <h2 id="ct-del-label">{t("contacts.labels.delete")}</h2>
      <p>{t("contacts.labels.deleteConfirm", { name: modal.label.name })}</p>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button disabled={busy} onClick={close}>{t("contacts.cancel")}</button>
        <button className="ct-primary" disabled={busy} onClick={() => void change(confirm)}>{t("contacts.delete")}</button>
      </footer>
    </Modal>}

    {(modal === "assign" || modal === "combine" || modal === "combineAll" || modal === "purge") && <Modal className="ct-modal" labelledBy="ct-bulk" onClose={close}>
      <h2 id="ct-bulk">{t(modal === "assign" ? "contacts.assign" : modal === "purge" ? "contacts.purge" : "contacts.merge")}</h2>
      {modal === "assign" ? <><label>{t("contacts.labels.heading")}<SelectControl value={assignLabel} onChange={e => { setAssignLabel(e.target.value); setRemoveLabel(false); }}>
        {labels.map(label => <option key={label.id} value={label.id}>{label.name}</option>)}<option value="">{t("contacts.labels.create")}</option></SelectControl></label>
          {!assignLabel && <label>{t("contacts.labels.name")}<input maxLength={100} value={newLabelName} onChange={e => setNewLabelName(e.target.value)}/></label>}
          <label><span><input type="checkbox" disabled={!assignLabel} checked={removeLabel} onChange={e => setRemoveLabel(e.target.checked)}/> {t("contacts.removeFromLabel")}</span></label></>
        : <p>{modal === "purge" ? t("contacts.purgeConfirm", {count: chosen.length}) : modal === "combine" ? chosen.map(row => row.name.full).join(" · ") : t("contacts.mergeAll") + " (" + duplicatePairs.length + ")"}</p>}
      {error && <p role="alert">{error}</p>}
      <footer><button onClick={close}>{t("contacts.cancel")}</button><button className="ct-primary" disabled={busy || (modal === "assign" && !assignLabel && !newLabelName.trim())} onClick={() => void change(confirm)}>{t("contacts.confirm")}</button></footer></Modal>}
    {(modal === "delete" || (typeof modal === "object" && "duplicate" in modal)) && <Modal className="ct-modal" labelledBy="ct-confirm" onClose={close}>
      <h2 id="ct-confirm">{t(modal === "delete" ? "contacts.delete" : "contacts.merge")}</h2>
      {modal === "delete"
        ? <p>{t("contacts.trashConfirm", {count: selected ? 1 : chosen.length})}</p>
        : <><p>{t("contacts.mergeConfirm", { name: selected!.name.full, duplicate: modal.duplicate.name.full })}</p>
            <p>{selected!.emails.join(" · ")}<br/>{modal.duplicate.emails.join(" · ")}</p></>}
      {error && <p role="alert">{error}</p>}
      <footer><button disabled={busy} onClick={close}>{t("contacts.cancel")}</button>
        <button className="ct-primary" disabled={busy} onClick={() => void change(confirm)}>
          {t(modal === "delete" ? "contacts.delete" : "contacts.merge")}</button></footer>
    </Modal>}
      </main>
  </PageSurface>;
}
