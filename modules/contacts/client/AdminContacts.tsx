import { useCallback, useEffect, useState, type FormEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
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

export default function AdminContacts() {
  const t = useT();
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

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [ext, depts] = await Promise.all([
        callCapability<{ contacts: SharedExternalContact[] }>("contacts.external.list", { limit: 100 }),
        callCapability<{ departments: DeptSummary[] }>("organization.department.list", {}).catch(() => ({ departments: [] })),
      ]);
      setContacts(ext.contacts);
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
      const contact = {
        name: { full: full.trim() },
        emails: email.trim() ? [email.trim()] : [],
        phones: phone.trim() ? [{ value: phone.trim() }] : [],
        addresses: [],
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
      <button type="button" className="ad-button primary" onClick={() => openEditor("new")}><Plus size={16}/>{t("contacts.admin.create")}</button>
    </header>
    {error && !editing && !deleting && <p className="ad-error" role="alert">{error}</p>}
    {notice && <p role="status" className="ct-notice">{notice}</p>}
    {loading ? <p role="status">{t("contacts.loading")}</p> : contacts.length === 0 ? <div className="ad-card"><p className="ad-message">{t("contacts.external.empty")}</p></div> : (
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
