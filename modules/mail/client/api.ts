import { callCapability } from "@open-workspace/client-core/capabilities";
import type { Address, MailboxView } from "@open-workspace/mail-contracts";

/*
 * What Web Mail and Admin › Apps › Mail share: calling the mail module's capabilities, and the small rules of how
 * mail is shown. Every call names the mailbox it is for; the server answers nothing of another (MAIL-023).
 */

export const capability = <T,>(id: string, input: object = {}) => callCapability<T>(id, input);

/** A fresh id for one send, made once when a message is started, so that sending it again never sends it twice. */
export const newSendId = () => `web-${crypto.randomUUID()}`;

/** The name a person reads for an address: its name, or the part before the @. */
export const shownName = (address?: Address) => (address ? address.name || address.email.slice(0, address.email.indexOf("@")) || address.email : "");

/** The letter on a mailbox's or a sender's round picture. */
export const initial = (text: string) => (text.trim()[0] ?? "?").toUpperCase();

/** A color for a round picture, the same each time for the same address. */
export function colorOf(text: string) {
  const colors = ["#1a73e8", "#e8710a", "#188038", "#d93025", "#9334e6", "#007b83", "#b06000", "#c5221f"];
  let sum = 0;
  for (const char of text) sum = (sum * 31 + char.charCodeAt(0)) % 9973;
  return colors[sum % colors.length];
}

/** Gmail's date in a list: the time today, the day this year, the date before (docs/ui/mail.md, Rows). */
export function listDate(at: number, locale: string, now = Date.now()) {
  const date = new Date(at);
  const today = new Date(now);
  if (date.toDateString() === today.toDateString()) return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(date);
  if (date.getFullYear() === today.getFullYear()) return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(date);
  return new Intl.DateTimeFormat(locale, { year: "2-digit", month: "numeric", day: "numeric" }).format(date);
}

export const fullDate = (at: number, locale: string) => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(at));

export function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The menu of mailboxes is the mailbox's address: one can be opened directly by its id, as the address says. */
export const mailboxPath = (mailbox: Pick<MailboxView, "id">, view = "inbox") => `#/mail/${encodeURIComponent(mailbox.id)}/${view}`;
