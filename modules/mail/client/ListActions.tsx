import { useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Archive, EllipsisVertical, Mail, MailOpen, MoveToInbox, Trash2 } from "@open-workspace/client-core/ui/icons";
import type { Mailbox } from "@open-workspace/mail-contracts";

export type ListAction = "archive" | "trash" | "inbox" | "read" | "unread";

export function rowActions(mailbox: Mailbox | undefined, view: string, unread: boolean): ListAction[] {
  if (!mailbox?.rights.read || mailbox.state === "reconnect" || (mailbox.provider === "stalwart" && mailbox.kind === "delegated")) return [];
  const available = (ability: "archive" | "trash") => mailbox.abilities?.some(entry => entry.ability === ability && entry.available);
  const actions: ListAction[] = [];
  if (view === "trash" || view === "spam" || view === "archive") {
    if (available("trash") || available("archive")) actions.push("inbox");
  } else if (view !== "drafts" && available("archive")) actions.push("archive");
  if (view !== "trash" && available("trash")) actions.push("trash");
  actions.push(unread ? "read" : "unread");
  return actions;
}

const buttons = {
  archive: [Archive, "mail.web.archive"], trash: [Trash2, "mail.web.delete"], inbox: [MoveToInbox, "mail.web.moveToInbox"],
  read: [MailOpen, "mail.files.markRead"], unread: [Mail, "mail.web.markUnread"],
} as const;

export function ListActions({ actions, run, busy, compact = false }: { actions: ListAction[]; run(action: ListAction): void; busy: boolean; compact?: boolean }) {
  const t = useT(), [open, setOpen] = useState(false);
  if (!actions.length) return null;
  return <div className={compact ? "ml-quick" : "ml-bulk-actions"} data-expanded={open} role="group" aria-label={t("mail.files.actions")}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    onKeyDown={event => { if (event.key === "Escape" && open) { setOpen(false); event.currentTarget.querySelector<HTMLButtonElement>(".ml-quick-toggle")?.focus(); } }}>
    {compact && <button type="button" className="ml-round ml-quick-toggle" title={t("mail.files.actions")} aria-label={t("mail.files.actions")} aria-expanded={open} onClick={() => setOpen(value => !value)}><EllipsisVertical size={20}/></button>}
    <div className="ml-quick-buttons">{actions.map(action => {
      const [Icon, label] = buttons[action];
      return <button key={action} type="button" className="ml-round" title={t(label)} aria-label={t(label)} disabled={busy}
        onClick={() => { setOpen(false); run(action); }}><Icon size={20}/></button>;
    })}</div>
  </div>;
}
