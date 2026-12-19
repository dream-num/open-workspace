import { useCallback, useEffect, useState, type FormEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { askSecretary } from "@open-workspace/client-core/surface";
import { useModelsConfigured } from "@open-workspace/client-core/account";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { Pencil, Plus, Trash2 } from "@open-workspace/client-core/ui/icons";
import type { SharedExternalContact } from "@open-workspace/contacts-contracts";
import "./contacts.css";

interface DeptSummary {
  id: string;
  name: string;
  displayPath?: string;
}

interface ImportResult {
  pending: number;
  created: number;
  existing: number;
  sample: { name: string; email: string }[];
}

function ImportContacts({ departments, onClose, onDone }: {
  departments: DeptSummary[]; onClose(): void; onDone(result: ImportResult): void;
}) {
  const t = useT();
  const [csv, setCsv] = useState("");
  const [department, setDepartment] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<ImportResult>();
  async function read(file?: File) {
    setPreview(undefined);
    setCsv("");
    setError("");
    if (!file) return;
    if (file.size > 512 * 1024) { setError(t("contacts.admin.csvLimit")); return; }
    setBusy(true);
    try { setCsv(await file.text()); }
    catch { setError(t("contacts.admin.csvInvalid")); }
    finally { setBusy(false); }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !csv || preview?.pending === 0) return;
    setBusy(true);
    setError("");
    try {
      const result = await callCapability<ImportResult>("contacts.external.import", {
        csv, ...(department && { departmentIds: [department] }), commit: Boolean(preview),
      });
      if (preview) onDone(result);
      else setPreview(result);
    } catch (cause) { setError(preview ? errorText(cause) : t("contacts.admin.csvInvalid")); }
    finally { setBusy(false); }
  }
  return <Modal className="ct-modal" labelledBy="ct-csv-title" onClose={() => { if (!busy) onClose(); }}>
    <form onSubmit={submit}>
      <h2 id="ct-csv-title">{t("contacts.admin.csv")}</h2>
      <p className="ad-hint">{t("contacts.admin.csvLimit")}</p>
      <fieldset className="ct-fields" disabled={busy}>
        <label>{t("contacts.admin.csvFile")}<input type="file" accept=".csv,text/csv" onChange={event => void read(event.target.files?.[0])}/></label>
        <label>{t("contacts.admin.csvAudience")}
          <SelectControl value={department} onChange={event => { setDepartment(event.target.value); setPreview(undefined); }}>
            <option value="">{t("contacts.admin.csvAll")}</option>
            {departments.map(item => <option key={item.id} value={item.id}>{item.displayPath || item.name}</option>)}
          </SelectControl>
        </label>
      </fieldset>
      {preview && <div role="status">
        <p>{t("contacts.admin.csvSummary", { count: preview.pending, duplicates: preview.existing })}</p>
        <ul>{preview.sample.map((item, index) => <li key={index}>{item.name} {item.email}</li>)}</ul>
      </div>}
      {error && <p role="alert" className="ad-error">{error}</p>}
      <div className="ad-actions">
        <button type="button" className="ad-button" disabled={busy} onClick={onClose}>{t("contacts.cancel")}</button>
        <button className="ad-button primary" disabled={busy || !csv || preview?.pending === 0} type="submit">{t(preview ? "contacts.admin.csvConfirm" : "contacts.admin.csvPreview")}</button>
      </div>
    </form>
  </Modal>;
}

export default function AdminContacts() {
  const t = useT();
  const models = useModelsConfigured();
  const [importing, setImporting] = useState(false);
  const [next, setNext] = useState<string>();
  const [contacts, setContacts] = useState<SharedExternalContact[]>([]);
  const [departments, setDepartments] = useState<DeptSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState<SharedExternalContact | "new" | null>(null);
  const [deleting, setDeleting] = useState<SharedExternalContact | null>(null);
  const [busy, setBusy] = useState(false);

  const [full, setFull] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [company, setCompany] = useState("");
  const [jobTitle, setJobTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [deptIds, setDeptIds] = useState<string[]>([]);

  const load = useCallback(async (after?: string) => {
    setLoading(true);
    try {
      const [ext, depts] = await Promise.all([
        callCapability<{ contacts: SharedExternalContact[]; next?: string }>("contacts.external.list", { limit: 20, ...(after && { after }) }),
        callCapability<{ departments: DeptSummary[] }>("organization.department.list", {}).catch(() => ({ departments: [] })),
      ]);
      setContacts(current => after ? [...current, ...ext.contacts] : ext.contacts);
      setNext(ext.next);
      setDepartments(depts.departments);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  function openEditor(target: SharedExternalContact | "new") {
    setError("");
    setNotice("");
    setEditing(target);
    if (target === "new") {
      setFull(""); setEmail(""); setPhone(""); setCompany(""); setJobTitle(""); setNotes(""); setDeptIds([]);
    } else {
      setFull(target.name.full);
      setEmail(target.emails[0] ?? "");
      setPhone(target.phones[0]?.value ?? "");
      setCompany(target.company ?? "");
      setJobTitle(target.title ?? "");
      setNotes(target.notes ?? "");
      setDeptIds(target.departmentIds ?? []);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const original = editing && editing !== "new" ? editing : undefined;
      const emails = original?.emails.slice(1) ?? [];
      const phones = original?.phones.slice(1) ?? [];
      const firstPhone = original?.phones[0];
      if (email.trim()) emails.unshift(email.trim());
      if (phone.trim()) phones.unshift(firstPhone?.value === phone.trim() ? firstPhone : { value: phone.trim(), kind: firstPhone?.kind });
      const contact = {
        name: { ...original?.name, full: full.trim() },
        emails,
        phones,
        addresses: original?.addresses ?? [],
        ...(company.trim() ? { company: company.trim() } : {}),
        ...(jobTitle.trim() ? { title: jobTitle.trim() } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        ...(deptIds.length ? { departmentIds: deptIds } : {}),
      };
      if (editing === "new") {
        await callCapability("contacts.external.create", { contact });
      } else if (editing) {
        await callCapability("contacts.external.update", { id: editing.id, expectedVersion: editing.version, contact });
      }
      setEditing(null);
      setNotice(t("contacts.admin.saved"));
      await load();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function confirmDelete() {
    if (!deleting) return;
    setBusy(true);
    setError("");
    try {
      await callCapability("contacts.external.delete", { id: deleting.id, expectedVersion: deleting.version });
      setDeleting(null);
      setNotice(t("contacts.admin.deleted"));
      await load();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  const deptLabel = (ids?: string[]) => {
    if (!ids?.length) return t("contacts.admin.allOrg");
    return ids.map(id => departments.find(d => d.id === id)?.displayPath ?? departments.find(d => d.id === id)?.name ?? id).join(", ");
  };

  return <section className="ct-admin">
    <header className="ct-admin-head">
      <div>
        <h1>{t("contacts.admin.title")}</h1>
        <p className="ad-lead">{t("contacts.admin.lead")}</p>
      </div>
      <div className="ad-actions">
        <button type="button" className="ad-button primary" onClick={() => openEditor("new")}><Plus size={16}/>{t("contacts.admin.create")}</button>
        <button type="button" className="ad-button" onClick={() => setImporting(true)}>{t("contacts.admin.csv")}</button>
        {models && <button type="button" className="ad-button" onClick={() => askSecretary({
          adminContext: { app: "admin", page: window.location.hash.split("/")[3] }, surfaceId: "#/admin/p/contacts.external", prompt: t("contacts.admin.askPrompt"),
        })}>{t("contacts.admin.ask")}</button>}
      </div>
    </header>
    {error && !editing && !deleting && <p className="ad-error" role="alert">{error}</p>}
    {notice && <p role="status" className="ct-notice">{notice}</p>}
    {loading ? <LoadingBar label={t("contacts.loading")}/> : contacts.length === 0 ? <div className="ad-card"><p className="ad-message">{t("contacts.external.empty")}</p></div> : (
      <div className="ct-admin-table">
        {contacts.map(entry => <div key={entry.id} className="ct-admin-row">
          <div className="ct-admin-info">
            <strong>{entry.name.full}</strong>
            <span>{[entry.emails[0], entry.phones[0]?.value, entry.company, entry.title].filter(Boolean).join(" · ")}</span>
            <small>{deptLabel(entry.departmentIds)}</small>
          </div>
          <div className="ct-row-actions">
            <button type="button" aria-label={t("contacts.admin.edit")} onClick={() => openEditor(entry)}><Pencil size={16}/></button>
            <button type="button" aria-label={t("contacts.admin.delete")} onClick={() => { setError(""); setDeleting(entry); }}><Trash2 size={16}/></button>
          </div>
        </div>)}
      </div>
    )}

    {next && <button className="ad-button" disabled={loading} type="button" onClick={() => void load(next)}>{t("contacts.admin.moreContacts")}</button>}
    {importing && <ImportContacts departments={departments} onClose={() => setImporting(false)} onDone={result => {
      setImporting(false);
      setNotice(t("contacts.admin.csvDone", { count: result.created, duplicates: result.existing }));
      void load();
    }}/>}
    {editing && <Modal className="ct-modal" labelledBy="ct-admin-editor" onClose={() => { if (!busy) setEditing(null); }}>
      <form onSubmit={save}>
        <h2 id="ct-admin-editor">{t(editing === "new" ? "contacts.admin.create" : "contacts.admin.edit")}</h2>
        <fieldset disabled={busy} className="ct-fields">
          <label>{t("contacts.full")}<input required autoFocus maxLength={256} value={full} onChange={e => setFull(e.target.value)}/></label>
          <label>{t("contacts.email")}<input type="email" maxLength={320} value={email} onChange={e => setEmail(e.target.value)}/></label>
          <label>{t("contacts.phone")}<input type="tel" maxLength={256} value={phone} onChange={e => setPhone(e.target.value)}/></label>
          <div className="ct-columns">
            <label>{t("contacts.company")}<input maxLength={256} value={company} onChange={e => setCompany(e.target.value)}/></label>
            <label>{t("contacts.jobTitle")}<input maxLength={256} value={jobTitle} onChange={e => setJobTitle(e.target.value)}/></label>
          </div>
          <label>{t("contacts.notes")}<textarea rows={2} maxLength={4000} value={notes} onChange={e => setNotes(e.target.value)}/></label>
          {departments.length > 0 && <div className="ct-label-picker" role="group" aria-label={t("contacts.admin.departments")}>
            <span>{t("contacts.admin.departments")}</span>
            <div className="ct-label-checks">
              {departments.map(dept => <label key={dept.id} className="ct-check-chip">
                <input type="checkbox" checked={deptIds.includes(dept.id)}
                  onChange={() => setDeptIds(prev => prev.includes(dept.id) ? prev.filter(id => id !== dept.id) : [...prev, dept.id])}/>
                <span>{dept.displayPath ?? dept.name}</span>
              </label>)}
            </div>
          </div>}
        </fieldset>
        {error && <p role="alert">{error}</p>}
        <footer>
          <button type="button" disabled={busy} onClick={() => setEditing(null)}>{t("contacts.cancel")}</button>
          <button className="ct-primary" disabled={busy || !full.trim()}>{t("contacts.save")}</button>
        </footer>
      </form>
    </Modal>}

    {deleting && <Modal className="ct-modal" labelledBy="ct-admin-del" onClose={() => { if (!busy) setDeleting(null); }}>
      <h2 id="ct-admin-del">{t("contacts.admin.delete")}</h2>
      <p>{t("contacts.admin.deleteConfirm", { name: deleting.name.full })}</p>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button type="button" disabled={busy} onClick={() => setDeleting(null)}>{t("contacts.cancel")}</button>
        <button type="button" className="ct-primary" disabled={busy} onClick={() => void confirmDelete()}>{t("contacts.delete")}</button>
      </footer>
    </Modal>}
  </section>;
}
