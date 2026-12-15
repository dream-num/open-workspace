import { useMemo, useEffect, useRef, useState, type FormEvent } from "react";
import { callingCodes } from "./calling-codes";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { AVATAR_ACCEPT, cropAndEncodeAvatar } from "@open-workspace/client-core/avatar";
import { ChevronLeft, Plus, Star } from "@open-workspace/client-core/ui/icons";
import { ContactAvatar } from "./ContactList";
import { Modal } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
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
  const t = useT(), locale = useLocale();
  const regions = useMemo(() => {
    const names = new Intl.DisplayNames(locale, { type: "region" });
    return Object.entries(callingCodes).map(([id, code]) => ({ id, code, name: names.of(id) ?? id }))
      .sort((a, b) => a.name.localeCompare(b.name, locale));
  }, [locale]);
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

  const [starred, setStarred] = useState(!!contact?.starred);
  const [photo, setPhoto] = useState(contact?.photo ?? "");
  const [extraFields, setExtraFields] = useState(contact?.extraFields ?? []);
  const [pictureError, setPictureError] = useState("");
  const [encoding, setEncoding] = useState(false);
  const [discard, setDiscard] = useState(false);
  const upload = useRef<HTMLInputElement>(null);
  const state = JSON.stringify([name, company, title, notes, selectedLabels, emails, phones, addresses, month, day, year, starred, photo, extraFields]);
  const initial = useRef(state);
  const dirty = state !== initial.current;
  function back() { if (dirty) setDiscard(true); else onClose(); }
  useEffect(() => {
    if (!dirty) return;
    function warn(e: BeforeUnloadEvent) { e.preventDefault(); e.returnValue = ""; }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  function toggleLabel(id: string) {
    setSelectedLabels(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!dirty || encoding || busy) return;
    onSave({
      starred, photo, extraFields: extraFields.filter(field => field.label.trim() && field.value.trim()),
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
  return <Modal className="ct-modal ct-editor" labelledBy="ct-editor-title" onClose={back}>
    <form onSubmit={submit}>
      <header className="ct-editor-bar"><button type="button" disabled={busy} onClick={back} aria-label={t("contacts.cancel")}><ChevronLeft/></button>
        <h2 id="ct-editor-title">{t(contact ? "contacts.edit" : "contacts.create")}</h2>
        <button type="button" aria-label={t("contacts.star")} aria-pressed={starred} onClick={() => setStarred(!starred)}><Star filled={starred}/></button>
        <button className="ct-primary" disabled={busy || encoding || !dirty || !name.full.trim()}>{t("contacts.save")}</button>
      </header>
      <div className="ct-editor-body">
        <div className="ct-photo-editor"><button type="button" disabled={encoding} onClick={() => upload.current?.click()} aria-label={t("contacts.choosePhoto")}>
          <ContactAvatar contact={{ name, photo }}/><span className="ct-photo-add"><Plus size={20}/></span></button>
          <input type="file" hidden ref={upload} accept={AVATAR_ACCEPT} onChange={async e => {
            const file = e.target.files?.[0]; if (!file) return;
            setEncoding(true); setPictureError("");
            try { const image = await cropAndEncodeAvatar(file); setPhoto(`data:${image.mediaType};base64,${image.dataBase64}`); }
            catch (cause) { setPictureError(t(cause instanceof Error ? cause.message : "workspace.profile.photoUnsupported")); }
            finally { setEncoding(false); }
          }}/>
          <button type="button" onClick={() => upload.current?.click()}>{t("contacts.choosePhoto")}</button>
          {photo && <button type="button" onClick={() => setPhoto("")}>{t("contacts.removePhoto")}</button>}
        </div>
        {pictureError && <p role="alert">{pictureError}</p>}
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
        {phones.map((phone, index) => <div className="ct-phone-fields" key={index}>
          <label>{t("contacts.callingCode")}<SelectControl value="" onChange={e => {
            const prefix = callingCodes[e.target.value];
            if (!prefix) return;
            setPhones(rows => rows.map((row, i) => {
              if (i !== index) return row;
              const previous = regions.find(region => row.value.startsWith("+" + region.code))?.code;
              const national = previous ? row.value.slice(previous.length + 1).trimStart() : row.value;
              return { ...row, value: "+" + prefix + " " + national };
            }));
          }}><option value="">{t("contacts.chooseRegion")}</option>
            {regions.map(region => <option key={region.id} value={region.id}>{region.name} (+{region.code})</option>)}</SelectControl></label>
          <label>{t("contacts.phone")}<input type="tel" maxLength={256} value={phone.value}
            onChange={e => setPhones(rows => rows.map((v, i) => i === index ? { ...v, value: e.target.value } : v))}/></label></div>)}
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
        {extraFields.map((field, index) => <div className="ct-columns" key={index}>
          {(["label", "value"] as const).map(key => <label key={key}>{t(key === "label" ? "contacts.field.label" : "contacts.field.value")}
            <input maxLength={256} required value={field[key]} onChange={e => setExtraFields(rows => rows.map((row, i) => i === index ? { ...row, [key]: e.target.value } : row))}/></label>)}
          <button type="button" onClick={() => setExtraFields(rows => rows.filter((_, i) => i !== index))}>{t("contacts.removeField")}</button></div>)}
        <button type="button" className="ct-text" disabled={extraFields.length >= 32} onClick={() => setExtraFields([...extraFields, { label: "", value: "" }])}>{t("contacts.addField")}</button>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      </div>
    </form>
    {discard && <Modal className="ct-modal" labelledBy="ct-discard" onClose={() => setDiscard(false)}>
      <h2 id="ct-discard">{t("contacts.discardTitle")}</h2><footer>
        <button onClick={() => setDiscard(false)}>{t("contacts.keepEditing")}</button>
        <button className="ct-primary" onClick={onClose}>{t("contacts.discard")}</button>
      </footer></Modal>}
  </Modal>;
}
