import type { Mention } from "@open-workspace/chat-contracts";
import type { Draft } from "./api";

/*
 * What this device keeps of Chat: unsent replies, so that coming back from a file restores what was being written
 * (CHAT-043, CAT-12), and messages written while offline, sent once when the connection returns (CHAT-010, CAT-04).
 * Kept in the browser's storage for this site; a message is sent with an id of its own, so the server posts it once
 * however often it is tried.
 */

const DRAFTS = "open-workspace.chat.drafts";
const OUTBOX = "open-workspace.chat.outbox";

function read<T>(key: string, fallback: T): T {
  try { return JSON.parse(localStorage.getItem(key) ?? "") as T; } catch { return fallback; }
}
const write = (key: string, value: unknown) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full or off */ } };
const draftKey = (conversation: string, thread?: string) => `${conversation}/${thread ?? ""}`;

export interface SavedDraft { text: string; picked: { user: string; name: string }[] }

export const drafts = {
  get: (conversation: string, thread?: string): SavedDraft | undefined => read<Record<string, SavedDraft>>(DRAFTS, {})[draftKey(conversation, thread)],
  set(conversation: string, thread: string | undefined, draft: SavedDraft) {
    const all = read<Record<string, SavedDraft>>(DRAFTS, {});
    if (draft.text.trim()) all[draftKey(conversation, thread)] = draft;
    else delete all[draftKey(conversation, thread)];
    write(DRAFTS, all);
  },
  clear(conversation: string, thread?: string) {
    const all = read<Record<string, SavedDraft>>(DRAFTS, {});
    delete all[draftKey(conversation, thread)];
    write(DRAFTS, all);
  },
};

/** A message waiting to be sent, or that could not be. */
export interface Pending extends Draft { id: string; conversation: string; at: number; failed?: boolean; mentions?: Mention[] }

export const outbox = {
  all: (): Pending[] => read<Pending[]>(OUTBOX, []),
  of: (conversation: string, thread?: string) => outbox.all().filter((entry) => entry.conversation === conversation && (entry.thread ?? "") === (thread ?? "")),
  put(entry: Pending) { write(OUTBOX, [...outbox.all().filter((other) => other.id !== entry.id), entry]); },
  remove(id: string) { write(OUTBOX, outbox.all().filter((entry) => entry.id !== id)); },
};

/** An id for a message, made on this device: 8 to 64 letters, digits and dashes, as the server takes them. */
export const messageId = () => `m-${crypto.randomUUID()}`;
