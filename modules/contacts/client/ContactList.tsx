import { PersonName } from "@open-workspace/client-core/people/PersonCard";
import { useEffect, useState } from "react";
import { sessionScope, useSession } from "@open-workspace/client-core/account";
import { usePreference, writePreference } from "@open-workspace/client-core/home/preferences";
import { useT } from "@open-workspace/client-core/i18n";
import {
  Archive, Copy, Download, EllipsisVertical, ExternalLink, Mail, Merge, Pencil, Printer, SlidersHorizontal, Star, Tag, Trash2, Upload, X,
} from "@open-workspace/client-core/ui/icons";
import { Modal } from "@open-workspace/client-core/shell";
import { Popover } from "@open-workspace/client-core/ui/Popover";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { Contact, ContactLabel } from "@open-workspace/contacts-contracts";

type Column = "email" | "phone" | "jobTitle" | "labels.heading";
const defaults: Column[] = ["email", "phone", "jobTitle", "labels.heading"];

export const emailAddress = (value: string) => encodeURIComponent(value).replace(/%40/gi, "@");

export function ContactAvatar({ contact }: { contact: Pick<Contact, "name" | "photo"> }) {
  return <span className="ct-avatar">{contact.photo ? <img alt="" src={contact.photo}/> : Array.from(contact.name.full)[0]}</span>;
}

export function ContactList({ rows, chosen, labels, onSelect, onAll, onOpen, onEdit, onStar, onHide, onAction, onError, hasMore, busy }: {
  rows: Contact[]; chosen: Contact[]; labels: ContactLabel[]; hasMore: boolean; busy: boolean;
  onSelect(rows: Contact[]): void; onAll(): void; onOpen(row: Contact): void; onEdit(row: Contact): void;
  onStar(row: Contact): void; onHide(row: Contact): void;
  onAction(action: "delete" | "export" | "assign" | "combine", row?: Contact): void; onError(): void;
}) {
  const t = useT();
  const [settings, setSettings] = useState(false);
  const owner = sessionScope(useSession()) ?? "local";
  const key = "contacts-list-" + owner;
  const dense = usePreference(key + "-density") === "compact";
  const order = (usePreference(key + "-order") ?? "").split(",") as Column[];
  const columns = order.length === defaults.length && defaults.every(column => order.includes(column)) ? order : defaults;
  const setColumns = (next: Column[]) => writePreference(key + "-order", next.join(","));
  const [menuRowId, setMenuRowId] = useState<string>();
  const [printingId, setPrintingId] = useState<string>();
  const ids = new Set(chosen.map(row => row.id));
  const action = (row: Contact, verb: "export" | "delete") => {
    setMenuRowId(undefined);
    onSelect([row]);
    onAction(verb, row);
  };
  useEffect(() => {
    if (!printingId) return;
    const clear = () => setPrintingId(undefined);
    window.addEventListener("afterprint", clear, { once: true });
    const frame = window.requestAnimationFrame(() => window.print());
    const fallback = window.setTimeout(clear, 1500);
    return () => {
      window.removeEventListener("afterprint", clear);
      window.cancelAnimationFrame(frame);
      window.clearTimeout(fallback);
    };
  }, [printingId]);
  function cell(row: Contact, key: Column) {
    if (key === "email") return row.emails[0];
    if (key === "phone") return row.phones[0]?.value;
    if (key === "jobTitle") return [row.title, row.company].filter(Boolean).join(", ");
    return labels.filter(l => row.labelIds?.includes(l.id)).map(l => l.name).join(", ");
  }
  const email = chosen.flatMap(row => row.emails.slice(0, 1)).map(emailAddress).join(",");
  return <div className={`ct-book${dense ? " ct-dense" : ""}${chosen.length ? " ct-selecting" : ""}${printingId ? " ct-printing-one" : ""}`}>
    <div className="ct-book-tools">
      <label className="ct-check-target"><input type="checkbox" aria-label={t("contacts.selectAll")} checked={!!rows.length && !hasMore && rows.every(row => ids.has(row.id))}
        ref={element => { if (element) element.indeterminate = !!chosen.length && (hasMore || !rows.every(row => ids.has(row.id))); }}
        onChange={event => event.target.checked ? onAll() : onSelect([])}/></label>
      {chosen.length > 0 ? <>
        <span role="status">{t("contacts.selection", { count: chosen.length })}</span>
        <button disabled={busy || chosen.length < 2} title={t("contacts.merge")} aria-label={t("contacts.merge")} onClick={() => onAction("combine")}><Merge size={20}/></button>
        <button disabled={busy} title={t("contacts.assign")} aria-label={t("contacts.assign")} onClick={() => onAction("assign")}><Tag size={20}/></button>
        {email && <a aria-label={t("contacts.sendEmail")} title={t("contacts.sendEmail")} href={`mailto:${email}`}><Mail size={20}/></a>}
        <button disabled={busy} aria-label={t("contacts.delete")} title={t("contacts.delete")} onClick={() => onAction("delete")}><Trash2 size={20}/></button>
        <button aria-label={t("contacts.clearSelection")} title={t("contacts.clearSelection")} onClick={() => onSelect([])}><X size={20}/></button>
      </> : <span className="ct-grow"/>}
      <button aria-label={t("contacts.print")} title={t("contacts.print")} onClick={() => window.print()}><Printer size={20}/></button>
      <button aria-label={t("contacts.exportDownload")} title={t("contacts.exportDownload")} onClick={() => onAction("export")}><Download size={20}/></button>
      <button aria-label={t("contacts.listSettings")} title={t("contacts.listSettings")} onClick={() => setSettings(true)}><SlidersHorizontal size={20}/></button>
    </div>
    <div className="ct-book-head"><span>{t("contacts.name")}</span>{columns.map(key => <span key={key}>{t(key === "jobTitle" ? "contacts.titleCompany" : "contacts." + key)}</span>)}</div>
    {rows.map((row, index) => {
      const group = Array.from(row.name.full)[0]?.toLocaleUpperCase();
      const start = index === 0 || group !== Array.from(rows[index - 1].name.full)[0]?.toLocaleUpperCase();
      const rowClasses = [ids.has(row.id) ? "ct-chosen" : "", printingId === row.id ? "ct-print-target" : ""].filter(Boolean).join(" ") || undefined;
      return <div key={row.id} className={rowClasses}>
        {start && <div className="ct-group">{group}</div>}
        <div className="ct-book-row">
          <label className="ct-check-target ct-row-select"><ContactAvatar contact={row}/><input type="checkbox" aria-label={t("contacts.selectPerson", { name: row.name.full })}
            checked={ids.has(row.id)} onChange={event => onSelect(event.target.checked ? [...chosen, row] : chosen.filter(person => person.id !== row.id))}/></label>
          <button className="ct-open" onClick={() => onOpen(row)}><PersonName id={`contact:${row.id}`} entry={{ name: row.name.full, picture: row.photo }} label={row.name.full} embedded defer>{row.name.full}</PersonName>{columns.map(key => <span key={key} data-column={key}>{cell(row, key)}</span>)}</button>
          <div className="ct-row-tools">
            {row.emails[0] && <button title={t("contacts.copyEmail")} aria-label={t("contacts.copyEmail")} onClick={() => void navigator.clipboard.writeText(row.emails[0]).catch(onError)}><Copy size={20}/></button>}
            <button title={t("contacts.star")} aria-label={t("contacts.star")} aria-pressed={!!row.starred} onClick={() => onStar(row)}><Star size={20} filled={row.starred}/></button>
            <button title={t("contacts.edit")} aria-label={t("contacts.edit")} onClick={() => onEdit(row)}><Pencil size={20}/></button>
            <Popover
              open={menuRowId === row.id}
              onOpenChange={open => setMenuRowId(open ? row.id : undefined)}
              trigger={<EllipsisVertical size={20}/>}
              triggerLabel={t("contacts.moreActions")}
              triggerClassName="ct-row-more-btn"
              align="end"
              sideOffset={4}
              className="ct-row-menu-popover"
            >
              <div className="ct-row-menu" role="menu" aria-label={row.name.full}>
                <button type="button" role="menuitem" onClick={() => { setMenuRowId(undefined); setPrintingId(row.id); }}>
                  <Printer size={20}/><span>{t("contacts.print")}</span><ExternalLink size={16} className="ct-row-menu-ext"/>
                </button>
                <button type="button" role="menuitem" onClick={() => action(row, "export")}>
                  <Upload size={20}/><span>{t("contacts.exportDownload")}</span>
                </button>
                <button type="button" role="menuitem" disabled={busy} onClick={() => { setMenuRowId(undefined); onHide(row); }}>
                  <Archive size={20}/><span>{t("contacts.hideFromContacts")}</span>
                </button>
                <button type="button" role="menuitem" disabled={busy} onClick={() => action(row, "delete")}>
                  <Trash2 size={20}/><span>{t("contacts.deleteShort")}</span>
                </button>
              </div>
            </Popover>
          </div>
        </div>
      </div>;
    })}
    {settings && <Modal className="ct-modal" labelledBy="ct-settings" onClose={() => setSettings(false)}>
      <h2 id="ct-settings">{t("contacts.listSettings")}</h2>
      <label><span><input type="checkbox" checked={dense} onChange={e => writePreference(key + "-density", e.target.checked ? "compact" : null)}/> {t("contacts.compact")}</span></label>
      {columns.map((column, index) => <label key={index}>{t("contacts.column", { count: index + 1 })}
        <SelectControl value={column} onChange={e => { const next = [...columns]; const other = columns.indexOf(e.target.value as Column); [next[index], next[other]] = [next[other], next[index]]; setColumns(next); }}>
          {defaults.map(key => <option key={key} value={key}>{t(key === "jobTitle" ? "contacts.titleCompany" : "contacts." + key)}</option>)}</SelectControl></label>)}
      <footer><button onClick={() => setSettings(false)}>{t("contacts.done")}</button></footer></Modal>}
  </div>;
}
