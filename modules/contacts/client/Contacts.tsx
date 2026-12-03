import { useEffect, useRef, useState } from "react";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { ChevronLeft, CloudUpload, Contact as ContactIcon, Plus } from "@open-workspace/client-core/ui/icons";
import type { Contact, ContactBirthday, ContactChanges, ContactMatch } from "@open-workspace/contacts-contracts";
import { ContactEditor } from "./ContactEditor";
import "./contacts.css";

type ModalKind = "create" | "edit" | "delete" | "import" | ContactMatch;
type ContactPage = { contacts: Contact[]; next?: string };
const initials = (name: string) => Array.from(name)[0] ?? "";

function birthdayText({ year, month, day }: ContactBirthday, locale: string) {
  const date = new Date(0);
  date.setUTCFullYear(year ?? 2000, month - 1, day);
  return new Intl.DateTimeFormat(locale, { month: "long", day: "numeric", ...(year && { year: "numeric" }), timeZone: "UTC" }).format(date);
}

export default function Contacts({ app, route }: AppPageProps) {
  const t = useT(), locale = useLocale();
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<ContactPage>({ contacts: [] });
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState<Contact>();
  const [matches, setMatches] = useState<ContactMatch[]>([]);
  const [modal, setModal] = useState<ModalKind>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [file, setFile] = useState<File>();
  const nextPage = useRef(0), nextDetail = useRef(0);
  function leaveDetail() { nextDetail.current++; setSelected(undefined); }
  async function showContact(id: string) {
    const request = ++nextDetail.current;
    setError(""); setNotice("");
    try {
      const record = await callCapability<Contact>("contacts.contact.get", { id });
      if (request === nextDetail.current) setSelected(record);
    } catch (cause) { if (request === nextDetail.current) setError(errorText(cause)); }
  }
  useEffect(() => {
    const id = route.split("/")[2];
    leaveDetail();
    if (id) {
      try { void showContact(decodeURIComponent(id)); } catch { setError(t("contacts.noSearch")); }
    }
    return () => { nextDetail.current++; };
  }, [route]);
  useEffect(() => {
    const request = ++nextPage.current;
    setLoading(true);
    const timer = window.setTimeout(() => {
      void callCapability<ContactPage>("contacts.contact.list", { query }).then(result => {
        if (request === nextPage.current) { setPage(result); setLoading(false); }
      }, cause => { if (request === nextPage.current) { setError(errorText(cause)); setLoading(false); } });
    }, 120);
    return () => { window.clearTimeout(timer); nextPage.current++; };
  }, [query, refresh]);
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
      const result = await callCapability<ContactPage>("contacts.contact.list", { query, after: page.next });
      if (request === nextPage.current) setPage({ contacts: [...page.contacts, ...result.contacts], next: result.next });
    } catch (cause) { if (request === nextPage.current) setError(errorText(cause)); }
    finally { if (request === nextPage.current) setLoading(false); }
  }
  function open(value: ModalKind) { nextDetail.current++; setError(""); setNotice(""); setFile(undefined); setModal(value); }
  function close() { if (!busy) { setError(""); setModal(undefined); } }
  async function change(run: () => Promise<void>) {
    setBusy(true); setError("");
    try {
      await run(); setModal(undefined); setRefresh(value => value + 1);
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  function save(contact: ContactChanges) {
    void change(async () => {
      const record = modal === "edit" && selected
        ? await callCapability<Contact>("contacts.contact.update", { id: selected.id, expectedVersion: selected.version, contact })
        : await callCapability<Contact>("contacts.contact.create", { contact });
      setSelected(record); setNotice(t("contacts.saved"));
    });
  }
  async function confirm() {
    if (modal === "import" && file) {
      if (file.size > 262144) throw new Error(t("contacts.fileSize"));
      const result = await callCapability<{created: number; existing: number}>("contacts.source.import", { vcard: await file.text() });
      setNotice(t("contacts.imported", result)); return;
    }
    if (!selected) return;
    if (modal === "delete") {
      await callCapability("contacts.contact.delete", { id: selected.id, expectedVersion: selected.version });
      leaveDetail(); setNotice(t("contacts.deleted"));
    } else if (typeof modal === "object") {
      const kept = await callCapability<Contact>("contacts.contact.merge", { keep: selected.id, keepVersion: selected.version,
        duplicate: modal.duplicate.id, duplicateVersion: modal.duplicate.version });
      setSelected(kept); setNotice(t("contacts.merged"));
    }
  }
  return <div className="ph ct-page">
    <ProductBar app={app} search={{ label: t("contacts.search"), value: query, onChange: value => { setQuery(value); leaveDetail(); setError(""); } }}/>
    <main className="ct-layout">
      <nav className="ct-nav" aria-label={t("contacts.title")}>
        <button className="ct-create" onClick={() => open("create")}><Plus size={22}/>{t("contacts.create")}</button>
        <button className="ct-home" onClick={() => { leaveDetail(); setQuery(""); }}><ContactIcon size={19}/>{t("contacts.title")}</button>
        <button onClick={() => open("import")}><CloudUpload size={19}/>{t("contacts.import")}</button>
      </nav>
      <section className="ct-panel">
        {!modal && error && <p role="alert">{error}</p>}
        {notice && <p role="status" className="ct-notice">{notice}</p>}
        {selected ? <>
          <header className="ct-actions"><button onClick={leaveDetail} aria-label={t("contacts.back")}><ChevronLeft size={20}/></button>
            <span/><button className="ct-primary" onClick={() => open("edit")}>{t("contacts.edit")}</button>
            <button onClick={() => open("delete")}>{t("contacts.delete")}</button></header>
          <div className="ct-person"><span className="ct-avatar">{initials(selected.name.full)}</span><h1>{selected.name.full}</h1></div>
          <section className="ct-details"><h2>{t("contacts.details")}</h2>
            <dl>
              {selected.name.phonetic?.full && <><dt>{t("contacts.reading")}</dt><dd>{selected.name.phonetic.full}</dd></>}
              {selected.emails.map(email => <div key={email}><dt>{t("contacts.email")}</dt><dd>{email}</dd></div>)}
              {selected.phones.map(phone => <div key={phone.value}><dt>{t("contacts.phone")}</dt><dd>{phone.value}</dd></div>)}
              {selected.addresses.map((a,i) => <div key={i}><dt>{t("contacts.address")}</dt><dd>{a.formatted ?? [...a.lines, a.dependentLocality, a.locality, a.region, a.postalCode, a.sortingCode, a.country].filter(Boolean).join("\n")}</dd></div>)}
              {selected.birthday && <div><dt>{t("contacts.birthday")}</dt><dd>{birthdayText(selected.birthday,locale)}</dd></div>}
              <div><dt>{t("contacts.source")}</dt><dd>{Array.from(new Set(selected.sources.map(s => t(s.provider === "personal" ? "contacts.personal" : "contacts.vcard")))).join(" · ")}</dd></div>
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
          <h1>{t("contacts.title")}</h1>
          {page.contacts.length ? <div className="ct-table"><div className="ct-head"><b>{t("contacts.name")}</b><b>{t("contacts.email")}</b><b>{t("contacts.phone")}</b></div>
            {page.contacts.map(person => <button key={person.id} onClick={() => void showContact(person.id)}>
              <span className="ct-name"><span className="ct-avatar">{initials(person.name.full)}</span>{person.name.full}</span>
              <span>{person.emails[0]}</span><span>{person.phones[0]?.value}</span>
            </button>)}
          </div> : !loading && <div className="ct-empty"><ContactIcon size={44}/><h2>{t(query ? "contacts.noSearch" : "contacts.empty")}</h2>
            {!query && <button onClick={() => open("create")}>{t("contacts.create")}</button>}</div>}
          {loading && <p role="status">{t("contacts.loading")}</p>}
          {page.next && <button disabled={loading} onClick={() => void more()}>{t("contacts.more")}</button>}
        </>}
      </section>
    </main>
    {(modal === "create" || modal === "edit") && <ContactEditor contact={modal === "edit" ? selected : undefined} busy={busy} error={error} onClose={close} onSave={save}/>}
    {(modal === "delete" || modal === "import" || typeof modal === "object") && <Modal className="ct-modal" labelledBy="ct-confirm" onClose={close}>
      <h2 id="ct-confirm">{t(modal === "delete" ? "contacts.delete" : modal === "import" ? "contacts.import" : "contacts.merge")}</h2>
      {modal === "import" ? <label>{t("contacts.file")}<input type="file" accept=".vcf,.vcard,text/vcard,text/x-vcard" onChange={e => setFile(e.target.files?.[0])}/></label>
        : modal === "delete" ? <p>{t("contacts.deleteConfirm", { name: selected!.name.full })}</p>
        : <><p>{t("contacts.mergeConfirm", { name: selected!.name.full, duplicate: modal.duplicate.name.full })}</p>
            <p>{selected!.emails.join(" · ")}<br/>{modal.duplicate.emails.join(" · ")}</p></>}
      {error && <p role="alert">{error}</p>}
      <footer><button disabled={busy} onClick={close}>{t("contacts.cancel")}</button>
        <button className="ct-primary" disabled={busy || (modal === "import" && !file)} onClick={() => void change(confirm)}>
          {t(modal === "delete" ? "contacts.delete" : modal === "import" ? "contacts.import" : "contacts.merge")}</button></footer>
    </Modal>}
  </div>;
}
