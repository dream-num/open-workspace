import { cardLinksOf, mailCardLink } from "@open-workspace/mail-contracts";
import { appendCardLinksHtml, hasRichFormatting, sanitizeComposerHtml, stripTrailingCardLinksHtml } from "./rich-text.ts";

/*
 * A message being written, kept in the page per person and per mailbox (MAIL-023): a draft keeps the address it was
 * started from, and the mailbox in use shows only its own. The page keeps it for the browser's session, so that
 * switching mailboxes finds it again; where the mailbox's provider keeps drafts (E2), the composer also writes it to
 * the mailbox's Drafts as one types, and `id` names it there.
 */

/** A file of a draft: with its content while only the page has it, with `blobId` once the provider keeps it. */
export interface DraftFile { name: string; type: string; size: number; content?: string; blobId?: string }
export interface DraftCard { file: string; name: string; kind?: string; mediaType?: string; canAttach?: boolean }

export const attachmentSize = (bytes: number, locale: string) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024
  ? `${new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(bytes / 1024)} KB` : `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(bytes / 1024 / 1024)} MB`;

export interface Draft {
  groupFrom?: string;
  inReplyTo?: string;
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
  /** Optional sanitized HTML body when the composer uses rich-text formatting. */
  html?: string;
  attachments: DraftFile[];
  /** E4: messages of the mailbox attached whole, as Forward as attachment does. */
  messages?: { id: string; subject: string }[];
  /** E4: workspace files put in as cards: only their title and link go out (MAIL-050). */
  cards?: DraftCard[];
}

export const attachmentBytes = (files: DraftFile[]) => files.reduce((sum, file) => sum + file.size, 0);

/** A different file may have finished reading while this batch was in flight. Replace a Drive link only if the copy fits. */
export function addDraftAttachments(draft: Pick<Draft, "attachments" | "cards">, added: DraftFile[], limit: number, copy?: DraftCard) {
  const attachments = [...draft.attachments, ...added];
  if (attachmentBytes(attachments) > limit) return undefined;
  const cards = copy ? draft.cards?.filter(card => card.file !== copy.file) : draft.cards;
  return { attachments, cards };
}

/** Keep Drive cards in the provider's plain-text draft in the same form recipients receive. */
export function draftText(draft: Pick<Draft, "text" | "cards">, origin: string): string {
  if (!draft.cards?.length) return draft.text;
  const links = draft.cards.map(card => `${card.name.replace(/[\r\n]+/g, " ")}\n${mailCardLink(origin, card.file)}`);
  return [draft.text, ...links].join("\n\n") + "\n";
}

/** Sanitized outgoing HTML with Drive card links appended when the draft uses rich formatting. */
export function draftHtml(draft: Pick<Draft, "html" | "cards">, origin: string): string | undefined {
  if (!draft.html || !hasRichFormatting(draft.html)) return undefined;
  const clean = sanitizeComposerHtml(draft.html);
  if (!hasRichFormatting(clean)) return undefined;
  return appendCardLinksHtml(clean, draft.cards, origin);
}

export function reopenDraftBody(
  text: string,
  origin: string,
  cached?: Draft,
  html?: string,
): Pick<Draft, "text" | "html" | "cards" | "synced"> {
  const cleanHtml = html ? sanitizeComposerHtml(html) : undefined;
  const strippedHtml = cleanHtml && hasRichFormatting(cleanHtml) ? stripTrailingCardLinksHtml(cleanHtml, origin) : undefined;
  const cachedHtml = cached?.html && hasRichFormatting(cached.html) ? sanitizeComposerHtml(cached.html) : undefined;
  const restoredHtml = strippedHtml?.html && hasRichFormatting(strippedHtml.html) ? strippedHtml.html : cachedHtml;
  if (cached?.cards?.length) {
    if (draftText(cached, origin) === text) return { text: cached.text, ...(restoredHtml ? { html: restoredHtml } : {}), cards: cached.cards, synced: true };
    // Older clients saved the body alone. A matching provider draft ID can still recover its local cards.
    if (cached.text === text) return { text, ...(restoredHtml ? { html: restoredHtml } : {}), cards: cached.cards, synced: false };
  }
  let body = text.replace(/\r\n/g, "\n").replace(/\n$/, "");
  const cards: NonNullable<Draft["cards"]> = [];
  while (true) {
    const start = body.lastIndexOf("\n\n");
    if (start < 0) break;
    const [name, link, ...rest] = body.slice(start + 2).split("\n");
    if (!name || !link || rest.length) break;
    const [card] = cardLinksOf(link, origin);
    if (!card || link !== mailCardLink(origin, card.file)) break;
    cards.push({ name, file: card.file });
    body = body.slice(0, start);
  }
  const foundCards = cards.length ? cards.reverse() : strippedHtml?.cards.length ? strippedHtml.cards : undefined;
  return {
    text: foundCards && cards.length ? body : text,
    ...(restoredHtml ? { html: restoredHtml } : {}),
    ...(foundCards ? { cards: foundCards } : {}),
    synced: true,
  };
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
    /** The provider already has uploaded files. Only local files need their bytes in the session. */
    put(draft: Draft) {
      const attachments = draft.attachments.map(file => draft.id && file.blobId
        ? { name: file.name, type: file.type, size: file.size, blobId: file.blobId } : file);
      try {
        storage.setItem(key(draft.from), JSON.stringify({ ...draft, attachments }));
      } catch {
        try { storage.setItem(key(draft.from), JSON.stringify({ ...draft, attachments: attachments.filter(file => file.blobId) })); } catch { /* No room at all: it stays on screen only. */ }
      }
    },
    remove(mailbox: string) { storage.removeItem(key(mailbox)); },
  };
}

/** Addresses as a person types them into To, Cc and Bcc: separated by commas, semicolons or spaces. */
export const addressList = (text: string) => text.split(/[\s,;]+/).map((entry) => entry.trim().replace(/^<|>$/g, "")).filter(Boolean);
