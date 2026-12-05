import { useState, type FormEvent } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import type { Contact, ContactChanges, ContactLabel, PhoneNumber, PostalAddress } from "@open-workspace/contacts-contracts";

interface Props {
  contact?: Contact;
  labels?: ContactLabel[];
  busy: boolean;
  error: string;
  onClose(): void;
  onSave(details: ContactChanges): void;
}

export function ContactEditor({ contact, labels = [], busy, error, onClose, onSave }: Props) {
  const t = useT();
  const [name, setName] = useState(contact?.name ?? { full: "" });
  const [company, setCompany] = useState(contact?.company ?? "");
  const [title, setTitle] = useState(contact?.title ?? "");
  const [notes, setNotes] = useState(contact?.notes ?? "");
  const [selectedLabels, setSelectedLabels] = useState<string[]>(contact?.labelIds ?? []);
  const [emails, setEmails] = useState<string[]>(contact?.emails.length ? contact.emails : [""]);
  const [phones, setPhones] = useState<PhoneNumber[]>(contact?.phones.length ? contact.phones : [{ value: "" }]);
  const [addresses, setAddresses] = useState<PostalAddress[]>(contact?.addresses ?? []);
  const [month, setMonth] = useState(String(contact?.birthday?.month ?? ""));
  const [day, setDay] = useState(String(contact?.birthday?.day ?? ""));
  const [year, setYear] = useState(String(contact?.birthday?.year ?? ""));

  function toggleLabel(id: string) {
    setSelectedLabels(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    onSave({
      name,
      emails: emails.filter(value => value.trim()),
      phones: phones.filter(phone => phone.value.trim()),
      addresses,
      ...(company.trim() ? { company: company.trim() } : {}),
      ...(title.trim() ? { title: title.trim() } : {}),
      ...(notes.trim() ? { notes: notes.trim() } : {}),
      ...(labels.length ? { labelIds: selectedLabels } : {}),
      ...(month && day && { birthday: { month: Number(month), day: Number(day), ...(year && { year: Number(year) }) } }),
    });
  }
  function setAddress(index: number, change: Partial<PostalAddress>) {
    setAddresses(rows => rows.map((row, i) => i === index ? { ...row, ...change } : row));
  }
  return <Modal className="ct-modal" labelledBy="ct-editor-title" onClose={onClose}>
    <form onSubmit={submit}>
      <h2 id="ct-editor-title">{t(contact ? "contacts.edit" : "contacts.create")}</h2>
      <fieldset disabled={busy} className="ct-fields">
        <label>{t("contacts.full")}<input autoFocus required maxLength={256} value={name.full}
          onChange={e => setName({ ...name, full: e.target.value })}/></label>
        <div className="ct-columns">{(["given", "family"] as const).map(key => <label key={key}>{t(key === "given" ? "contacts.given" : "contacts.family")}
          <input maxLength={256} value={name[key] ?? ""} onChange={e => setName({ ...name, [key]: e.target.value })}/></label>)}</div>
        <label>{t("contacts.reading")}<input maxLength={256} value={name.phonetic?.full ?? ""}
          onChange={e => setName({ ...name, phonetic: { ...name.phonetic, full: e.target.value } })}/></label>
        <div className="ct-columns">
          <label>{t("contacts.company")}<input maxLength={256} value={company} onChange={e => setCompany(e.target.value)}/></label>
          <label>{t("contacts.jobTitle")}<input maxLength={256} value={title} onChange={e => setTitle(e.target.value)}/></label>
        </div>
        {emails.map((value, index) => <label key={index}>{t("contacts.email")}<input type="email" maxLength={320} value={value}
          onChange={e => setEmails(rows => rows.map((v, i) => i === index ? e.target.value : v))}/></label>)}
        <button className="ct-text" type="button" disabled={emails.length >= 32} onClick={() => setEmails([...emails, ""])}>{t("contacts.addEmail")}</button>
        {phones.map((phone, index) => <label key={index}>{t("contacts.phone")}<input type="tel" maxLength={256} value={phone.value}
          onChange={e => setPhones(rows => rows.map((v, i) => i === index ? { ...v, value: e.target.value } : v))}/></label>)}
        <button className="ct-text" type="button" disabled={phones.length >= 32} onClick={() => setPhones([...phones, { value: "" }])}>{t("contacts.addPhone")}</button>
        {addresses.map((address, index) => <div key={index} className="ct-address">
          <div className="ct-columns">
            <label>{t("contacts.country")}<input required maxLength={2} pattern="[a-zA-Z]{2}" value={address.country}
              onChange={e => setAddress(index, { country: e.target.value })}/></label>
            <label>{t("contacts.locality")}<input maxLength={256} value={address.locality ?? ""} onChange={e => setAddress(index, { locality: e.target.value })}/></label>
          </div>
          <label>{t("contacts.address")}<textarea required={!address.formatted} value={address.lines.join("\n")}
            onChange={e => setAddress(index, { lines: e.target.value.split("\n") })}/></label>
          {address.formatted && <p>{address.formatted}</p>}
          <div className="ct-columns">
            <label>{t("contacts.region")}<input maxLength={256} value={address.region ?? ""} onChange={e => setAddress(index, { region: e.target.value })}/></label>
            <label>{t("contacts.postcode")}<input maxLength={256} value={address.postalCode ?? ""} onChange={e => setAddress(index, { postalCode: e.target.value })}/></label>
          </div>
          <button className="ct-text" type="button" onClick={() => setAddresses(rows => rows.filter((_, i) => i !== index))}>{t("contacts.removeAddress")}</button>
        </div>)}
        <button className="ct-text" type="button" disabled={addresses.length >= 32}
          onClick={() => setAddresses([...addresses, { country: "", lines: [] }])}>{t("contacts.addAddress")}</button>
        <div className="ct-birthday" role="group" aria-label={t("contacts.birthday")}>
          <span>{t("contacts.birthday")}</span>
          <div className="ct-columns">
            <label>{t("contacts.month")}<input type="number" min={1} max={12} required={!!(day || year)} value={month} onChange={e => setMonth(e.target.value)}/></label>
            <label>{t("contacts.day")}<input type="number" min={1} max={31} required={!!(month || year)} value={day} onChange={e => setDay(e.target.value)}/></label>
            <label>{t("contacts.year")}<input type="number" min={1} max={9999} value={year} onChange={e => setYear(e.target.value)}/></label>
          </div>
        </div>
        {labels.length > 0 && <div className="ct-label-picker" role="group" aria-label={t("contacts.labels.assign")}>
          <span>{t("contacts.labels.assign")}</span>
          <div className="ct-label-checks">
            {labels.map(label => <label key={label.id} className="ct-check-chip">
              <input type="checkbox" checked={selectedLabels.includes(label.id)} onChange={() => toggleLabel(label.id)}/>
              <span>{label.name}</span>
            </label>)}
          </div>
        </div>}
        <label>{t("contacts.notes")}<textarea rows={2} maxLength={4000} value={notes} onChange={e => setNotes(e.target.value)}/></label>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <footer><button type="button" disabled={busy} onClick={onClose}>{t("contacts.cancel")}</button>
        <button className="ct-primary" disabled={busy || !name.full.trim()}>{t("contacts.save")}</button></footer>
    </form>
  </Modal>;
}
