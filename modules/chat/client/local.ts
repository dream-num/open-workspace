import { chatRoute, type Mention } from "@open-workspace/chat-contracts";
import { MESSAGE_LIMIT } from "@open-workspace/chat-contracts/text";
import { timelineCache } from "./timeline-cache.ts";
import type { Draft } from "./api";
import type { ComposerDraft } from "./mentions";

/*
 * What this device keeps of Chat: unsent replies, so that coming back from a file restores what was being written
 * (CHAT-043, CAT-12), and messages written while offline, sent once when the connection returns (CHAT-010, CAT-04).
 * Kept in the browser's storage for this site; a message is sent with an id of its own, so the server posts it once
 * however often it is tried.
 */

export type SavedDraft = ComposerDraft & { quote?: string; suggestion?: string };
export type VoiceMode = "record" | "dictate";
export interface Pending extends Draft { id: string; conversation: string; at: number; failed?: boolean; mentions?: Mention[] }
export interface SectionDisplay { rows?: number | "all"; alpha?: boolean; unread?: boolean }
export type ChatStorage = ReturnType<typeof chatStorage>;

function read<T>(key: string): T | undefined {
  try { return JSON.parse(localStorage.getItem(key) ?? "") as T; } catch { return undefined; }
}
function write(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full or off */ }
}
function remove(key: string) {
  try { localStorage.removeItem(key); } catch { /* storage off */ }
}

export function prepareChatDraft(input: { workspace: string; user: string; conversation: string; thread?: string; text: string; revision: string }) {
  const { drafts } = chatStorage(input.workspace, input.user);
  const current = drafts.get(input.conversation, input.thread);
  if (current?.suggestion !== input.revision) {
    const text = current?.text ? current.text + "\n\n" + input.text : input.text;
    if (text.length > MESSAGE_LIMIT) return;
    drafts.set(input.conversation, input.thread, { ...current, text, picked: current?.picked ?? [], suggestion: input.revision });
    if (drafts.get(input.conversation, input.thread)?.suggestion !== input.revision) return;
  }
  return chatRoute({ conversation: input.conversation, thread: input.thread });
}

/** Old unscoped drafts and messages have no known author and cannot safely be restored or sent. */
export function chatStorage(workspace: string, user: string) {
  const scope = JSON.stringify([workspace, user]);
  const draftKey = (conversation: string, thread?: string) =>
    `open-workspace.chat.draft.${scope}.${JSON.stringify([conversation, thread ?? ""])}`;
  const splitPaneKey = `open-workspace.chat.splitPane.${scope}`;
  const homeShareKey = `open-workspace.chat.homeShare.${scope}`;
  const voiceKey = `open-workspace.chat.voiceMode.${scope}`;
  const prefix = `open-workspace.chat.pending.${scope}.`;
  function all(): Pending[] {
    const entries: Pending[] = [];
    try {
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (!key?.startsWith(prefix)) continue;
        const entry = read<Pending>(key);
        if (entry && key === prefix + entry.id) entries.push(entry);
      }
    } catch { /* storage off */ }
    return entries.sort((left, right) => left.at - right.at);
  }

  return {
    scope, workspace, user,
    timelines: timelineCache(scope),
    drafts: {
      get: (conversation: string, thread?: string) => read<SavedDraft>(draftKey(conversation, thread)),
      set(conversation: string, thread: string | undefined, draft: SavedDraft) {
        const key = draftKey(conversation, thread);
        if (draft.text.trim() || draft.quote) write(key, { ...draft, suggestion: draft.suggestion ?? read<SavedDraft>(key)?.suggestion });
        else remove(key);
      },
      clear: (conversation: string, thread?: string) => remove(draftKey(conversation, thread)),
    },
    sections: {
      get: (id: string) => read<SectionDisplay>(`open-workspace.chat.section.${scope}.${id}`) ?? {},
      set: (id: string, display: SectionDisplay) => write(`open-workspace.chat.section.${scope}.${id}`, display),
      positions() {
        const value = read<{ direct: number; spaces: number }>(`open-workspace.chat.positions.${scope}`);
        if (!value || !Number.isInteger(value.direct) || !Number.isInteger(value.spaces)) return { direct: 0, spaces: 1 };
        return { direct: value.direct, spaces: value.spaces };
      },
      overrides: () => read<Record<string, "direct" | "spaces">>(`open-workspace.chat.groups.${scope}`) ?? {},
      group: (groups: Record<string, "direct" | "spaces">) => write(`open-workspace.chat.groups.${scope}`, groups),
      place: (direct: number, spaces: number) => write(`open-workspace.chat.positions.${scope}`, { direct, spaces }),
    },
    splitPane: {
      get: () => read<boolean>(splitPaneKey) !== false,
      set: (enabled: boolean) => write(splitPaneKey, enabled),
      share() {
        const value = read<number>(homeShareKey);
        return typeof value === "number" && value > 0 && value < 1 ? value : 0.46;
      },
      setShare: (share: number) => write(homeShareKey, share),
      resetShare: () => remove(homeShareKey),
    },
    voiceMode: {
      get: (): VoiceMode => read<VoiceMode>(voiceKey) === "dictate" ? "dictate" : "record",
      set: (mode: VoiceMode) => write(voiceKey, mode),
    },
    outbox: {
      all,
      of: (conversation: string, thread?: string) => all().filter((entry) => entry.conversation === conversation && entry.thread === thread),
      put: (entry: Pending) => write(prefix + entry.id, entry),
      // An authorized timeline or a successful retry may have already confirmed this send.
      failed(id: string) {
        const entry = read<Pending>(prefix + id);
        if (entry) write(prefix + id, { ...entry, failed: true });
      },
      remove: (id: string) => remove(prefix + id),
    },
  };
}

/** An id for a message, made on this device: 8 to 64 letters, digits and dashes, as the server takes them. */
export const messageId = () => `m-${crypto.randomUUID()}`;
