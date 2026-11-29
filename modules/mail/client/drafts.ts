/*
 * A message being written, kept in the page per person and per mailbox (MAIL-023): a draft keeps the address it was
 * started from, and the mailbox in use shows only its own. The page keeps it for the browser's session, so that
 * switching mailboxes finds it again; where the mailbox's provider keeps drafts (E2), the composer also writes it to
 * the mailbox's Drafts as one types, and `id` names it there.
 */

/** A file of a draft: with its content while only the page has it, with `blobId` once the provider keeps it. */
export interface DraftFile { name: string; type: string; size: number; content?: string; blobId?: string }
export interface Draft {
  /** The send's id, the same for every attempt to send this message (MAIL-021). */
  send: string;
  /** `draft`: one opened again from the Drafts, sent as it is kept there. */
  mode: "new" | "reply" | "replyAll" | "forward" | "draft";
  /** E2: the draft's id in the mailbox's Drafts, as the last save answered it. */
  id?: string;
  /** The provider has confirmed the current draft fields and attachments. */
  synced?: boolean;
  /** The message replied to or forwarded. */
  message?: string;
  /** The mailbox it is sent from, which never changes once the draft is started. */
  from: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  text: string;
  attachments: DraftFile[];
  /** E4: messages of the mailbox attached whole, as Forward as attachment does. */
  messages?: { id: string; subject: string }[];
  /** E4: workspace files put in as cards: only their title and link go out (MAIL-050). */
  cards?: { file: string; name: string; kind?: string }[];
}

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function draftsOf(storage: Store, user: string) {
  const key = (mailbox: string) => `ow-mail.draft.${user}.${mailbox.toLowerCase()}`;
  return {
    get(mailbox: string): Draft | undefined {
      try {
        const draft = JSON.parse(storage.getItem(key(mailbox)) ?? "null") as Draft | null;
        return draft && draft.from.toLowerCase() === mailbox.toLowerCase() ? draft : undefined;
      } catch {
        return undefined;
      }
    },
    /** Keeps the draft under the mailbox it is from; its files are left out when the browser has no room for them. */
    put(draft: Draft) {
      try {
        storage.setItem(key(draft.from), JSON.stringify(draft));
      } catch {
        try { storage.setItem(key(draft.from), JSON.stringify({ ...draft, attachments: [] })); } catch { /* No room at all: it stays on screen only. */ }
      }
    },
    remove(mailbox: string) { storage.removeItem(key(mailbox)); },
  };
}

/** Addresses as a person types them into To, Cc and Bcc: separated by commas, semicolons or spaces. */
export const addressList = (text: string) => text.split(/[\s,;]+/).map((entry) => entry.trim().replace(/^<|>$/g, "")).filter(Boolean);
