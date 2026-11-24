import { callCapability } from "@open-workspace/client-core/capabilities";
import type {
  MailAccount, MailAttachment, Mailbox, MailFolder, MailMessage, MailServerAddress, MailStatus, MailSummary, SendOutcome, SharedMailbox,
} from "@open-workspace/mail-contracts";
import type { SearchQuery } from "./search";

/*
 * What Web Mail asks the server: Mail's capabilities, the same programs call (E2). The page never talks to the mail
 * server; every call is checked there against the person and the mailbox (MAIL-004).
 */

export interface MailPageAnswer { mailbox: string; messages: MailSummary[]; total: number; position: number }
export interface ThreadAnswer { mailbox: string; id: string; subject: string; messages: MailMessage[] }
export interface Outgoing { mailbox: string; send: string; to: string[]; cc: string[]; bcc: string[]; subject: string; text: string; attachments: { name: string; type: string; content: string }[] }

export const PAGE_SIZE = 50;

export const mailApi = {
  status: () => callCapability<MailStatus>("mail.status.get"),
  mailboxes: async () => (await callCapability<{ mailboxes: Mailbox[] }>("mail.mailbox.list")).mailboxes,
  search: (mailbox: string, query: SearchQuery & { folder?: MailFolder }, position = 0) =>
    callCapability<MailPageAnswer>("mail.message.search", { mailbox, ...query, limit: PAGE_SIZE, position }),
  thread: (mailbox: string, message: string) => callCapability<ThreadAnswer>("mail.thread.get", { mailbox, message }),
  mark: (mailbox: string, messages: string[], seen: boolean) => callCapability("mail.message.mark", { mailbox, messages, seen }),
  attachment: (mailbox: string, message: string, attachment: MailAttachment) =>
    callCapability<MailAttachment & { content: string }>("mail.attachment.get", { mailbox, message, attachment: attachment.blobId }),
  send: (message: Outgoing) => callCapability<SendOutcome>("mail.message.send", message),
  reply: (message: Outgoing & { message: string; all?: boolean }) => callCapability<SendOutcome>("mail.message.reply", message),
  forward: (message: Outgoing & { message: string }) => callCapability<SendOutcome>("mail.message.forward", message),
  shared: async () => (await callCapability<{ shared: SharedMailbox[] }>("mail.shared.list")).shared,
  // E3: the mailboxes a person connects themselves; the page never sees a credential after it is given.
  accounts: async () => (await callCapability<{ accounts: MailAccount[] }>("mail.account.list")).accounts,
  connect: (provider: "gmail" | "microsoft", loginHint?: string) =>
    callCapability<{ authorizationUrl: string }>("mail.account.connect", { provider, ...(loginHint ? { loginHint } : {}) }),
  addImap: (input: { address: string; name?: string; user?: string; password: string; imap: MailServerAddress; smtp: MailServerAddress }) =>
    callCapability<{ account: MailAccount }>("mail.account.imap.add", input),
  addShared: (mailbox: string, address: string) => callCapability<{ account: MailAccount }>("mail.account.shared.add", { mailbox, address }),
  removeAccount: (address: string) => callCapability("mail.account.remove", { address }),
};

/** A file's bytes in base64, as the capabilities take them. */
export function base64Of(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).slice(String(reader.result).indexOf(",") + 1));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
export function blobOf(content: string, type: string): Blob {
  const bytes = Uint8Array.from(atob(content), (character) => character.charCodeAt(0));
  return new Blob([bytes], { type });
}
