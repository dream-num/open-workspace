import { randomUUID } from "node:crypto";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { SearchReplicas } from "@open-workspace/server-core/search-replicas";
import { replicaCandidates } from "../search-replica.ts";
import type { ChatProvider, ProviderEvent, ProviderMessage, ProviderState, RedactionDecision } from "../provider.ts";
import { scopedWrite, type ChatRepository, type StoredProviderEvent } from "../repository.ts";

/*
 * Built-in stateless Chat provider: keeps message bodies, edits, reactions, redactions and voice transcripts in the
 * workspace's own database (SQLite or PostgreSQL, migration 704) and voice recordings in BLOB_STORAGE (local directory
 * on one machine, S3-compatible object store in a cluster). Holds no durable in-memory state, so Chat works out of the
 * box on macOS, Windows and Linux without Matrix/Tuwunel and scales horizontally behind a load balancer.
 */

export const BUILTIN_ROOM_PREFIX = "builtin:";
export const BUILTIN_MEDIA_PREFIX = "builtin://media/";
export const BUILTIN_SYNC_PREFIX = "builtin:";
const SYNC_POLL_INTERVAL_MS = 2_000;
const SEARCH_PAGE_SIZE = 50;
const MAX_SEARCH_TOKENS = 8;

export const isBuiltinRoom = (room: string) => room.startsWith(BUILTIN_ROOM_PREFIX);
export const isBuiltinMedia = (uri: string) => uri.startsWith(BUILTIN_MEDIA_PREFIX);
export const isBuiltinSyncToken = (since: string) => since.startsWith(BUILTIN_SYNC_PREFIX);

const msgTxKey = (room: string, subject: string, transaction: string) => `msg:${room}:${subject}:${transaction}`;
const reactTxKey = (room: string, user: string, transaction: string) => `react:${room}:${user}:${transaction}`;

function toProviderEvent(row: StoredProviderEvent): ProviderEvent | undefined {
  if (row.redactedAt !== undefined && row.type !== "redaction") return undefined;
  const base = { room: row.room, eventId: row.eventId, at: row.at, ...(row.sender !== undefined ? { sender: row.sender } : {}) };
  if (row.type === "message") {
    const message = row.payload.message as ProviderMessage | undefined;
    return message ? { ...base, type: "message", message } : undefined;
  }
  if (row.type === "edit") {
    const message = row.payload.message as ProviderMessage | undefined;
    return message && row.target ? { ...base, type: "edit", target: row.target, message } : undefined;
  }
  if (row.type === "transcript") {
    const message = row.payload.message as ProviderMessage | undefined;
    const language = typeof row.payload.language === "string" ? row.payload.language : undefined;
    return message && row.target ? { ...base, type: "transcript", target: row.target, ...(language ? { language } : {}), message } : undefined;
  }
  if (row.type === "reaction") {
    const emoji = typeof row.payload.emoji === "string" ? row.payload.emoji : undefined;
    return emoji && row.target ? { ...base, type: "reaction", target: row.target, emoji } : undefined;
  }
  if (row.type === "redaction") {
    const decision = row.payload.decision as RedactionDecision | undefined;
    return row.target ? { ...base, type: "redaction", target: row.target, ...(decision && { decision }) } : undefined;
  }
  return undefined;
}

function cloneMessage(message: ProviderMessage, includeThread: boolean): ProviderMessage {
  const copy = structuredClone(message);
  if (!includeThread) {
    delete copy.root;
    delete copy.quote;
  }
  return copy;
}

function searchTextOf(text: string | undefined, previewTitle?: string): string | undefined {
  const combined = [text?.trim(), previewTitle?.trim()].filter(Boolean).join("\n");
  if (!combined) return undefined;
  const normalized = combined.toLowerCase();
  return normalized.length ? normalized : undefined;
}

function tokenizeSearch(term: string): string[] {
  return term.trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, MAX_SEARCH_TOKENS);
}

function abortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

export interface BuiltinProviderOptions {
  repository: ChatRepository;
  replicas?: SearchReplicas;
  /** Shared blob area (`chat-voice`) for voice recordings; falls back to an in-memory map only in isolated unit tests. */
  blobs?: BlobStorage;
  now?: () => number;
}

export function builtinChatProvider(options: BuiltinProviderOptions): ChatProvider {
  const { repository, blobs } = options;
  const now = options.now ?? Date.now;
  /** In-process wakeup hints so local sync loops react immediately while remaining stateless across cluster nodes. */
  const waiters = new Map<string, Set<() => void>>();
  /** Fallback store used only when tests omit BLOB_STORAGE. */
  const memoryMedia = new Map<string, Uint8Array>();

  function notify(workspace: string) {
    const pending = waiters.get(workspace);
    if (!pending) return;
    waiters.delete(workspace);
    for (const wake of pending) wake();
  }

  function waitForEvent(workspace: string, ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError());
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const set = waiters.get(workspace);
        if (set) {
          set.delete(done);
          if (set.size === 0) waiters.delete(workspace);
        }
        resolve();
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = waiters.get(workspace);
        if (set) {
          set.delete(done);
          if (set.size === 0) waiters.delete(workspace);
        }
        reject(abortError());
      };
      const set = waiters.get(workspace) ?? new Set<() => void>();
      set.add(done);
      waiters.set(workspace, set);
      const timer = setTimeout(done, ms);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  return {
    async state(_workspace): Promise<ProviderState> {
      return { configured: true, ready: true, server: "Open Workspace built-in", version: "1.0" };
    },
    async createRoom(_workspace, conversation, _members) {
      return conversation.kind === "ephemeral"
        ? `${BUILTIN_ROOM_PREFIX}eph:${randomUUID()}`
        : `${BUILTIN_ROOM_PREFIX}${randomUUID()}`;
    },
    async setMembers(_workspace, _room, _members) {
      // Membership and roles are enforced authoritatively in chat_conversations and chat_members.
    },
    async setRoom(_workspace, _room, _details) {
      // Room metadata lives authoritatively in chat_conversations.
    },
    async send(workspace, room, sender, message, transaction, authorize) {
      if (authorize) await authorize();
      const subject = message.app ? "__service__" : sender;
      const txKey = msgTxKey(room, subject, transaction);
      const stored = cloneMessage(message, true);
      // Voice uses its transcript. Ephemeral rooms never enter search (CHAT-161).
      const searchText = stored.voice || room.startsWith(`${BUILTIN_ROOM_PREFIX}eph:`)
        ? undefined : searchTextOf(stored.text, stored.linkPreview?.title);
      const eventId = `$ow_${randomUUID()}`;
      const entry = {
        workspace, room, eventId, txKey, sender: stored.app ? stored.app.connector : sender,
        at: now(), payload: { message: stored }, ...(searchText ? { searchText } : {}),
      };
      const row = repository.orderedProviderMessage ? await repository.orderedProviderMessage(entry)
        : await scopedWrite(repository, workspace, { kind: "stream", transaction: txKey }, store => store.appendProviderMessage(entry));
      const written = toProviderEvent(row);
      if (written?.type !== "message" || written.room !== room) {
        throw new WorkspaceError("conflict", "The sent message is no longer available.");
      }
      notify(workspace);
      return written;
    },
    async edit(workspace, room, sender, target, message, transaction, authorize) {
      if (authorize) await authorize();
      const subject = message.app ? "__service__" : sender;
      const txKey = msgTxKey(room, subject, transaction);
      const result = await repository.atomically(workspace, async (store) => {
        const existing = await store.providerEventByTx(workspace, txKey);
        if (existing) return { eventId: existing.eventId, at: existing.at };
        const seq = await store.nextProviderSeq(workspace);
        const eventId = `$ow_${randomUUID()}`;
        const at = now();
        const storedMessage = cloneMessage(message, false);
        const eventSender = storedMessage.app ? storedMessage.app.connector : sender;
        const searchText = searchTextOf(storedMessage.text, storedMessage.linkPreview?.title);
        await store.putProviderEvent({
          workspace,
          seq,
          room,
          eventId,
          txKey,
          type: "edit",
          sender: eventSender,
          target,
          at,
          payload: { message: storedMessage },
          ...(searchText ? { searchText } : {}),
        });
        return { eventId, at };
      });
      notify(workspace);
      return result;
    },
    async react(workspace, room, user, target, emoji, transaction) {
      const txKey = reactTxKey(room, user, transaction);
      const result = await repository.atomically(workspace, async (store) => {
        const existing = await store.providerEventByTx(workspace, txKey);
        if (existing) return { eventId: existing.eventId, at: existing.at };
        const seq = await store.nextProviderSeq(workspace);
        const eventId = `$ow_${randomUUID()}`;
        const at = now();
        await store.putProviderEvent({
          workspace,
          seq,
          room,
          eventId,
          txKey,
          type: "reaction",
          sender: user,
          target,
          at,
          payload: { emoji },
        });
        return { eventId, at };
      });
      notify(workspace);
      return result;
    },
    async settleEdit(workspace, room, sender, target, transaction) {
      const subject = transaction.startsWith("app-edit-") ? "__service__" : sender;
      const txKey = msgTxKey(room, subject, transaction);
      const eventId = await repository.atomically(workspace, async (store) => {
        const existing = await store.providerEventByTx(workspace, txKey);
        if (existing) return existing.eventId;
        const seq = await store.nextProviderSeq(workspace);
        const id = `$ow_${randomUUID()}`;
        await store.putProviderEvent({
          workspace,
          seq,
          room,
          eventId: id,
          txKey,
          type: "edit",
          sender: subject === "__service__" ? undefined : sender,
          target,
          at: now(),
          payload: { message: { id: "", text: "", mentions: [], everyone: false, files: [] } },
        });
        return id;
      });
      notify(workspace);
      return eventId;
    },
    async edits(workspace, room, target) {
      return repository.providerEdits(workspace, room, target);
    },
    async putMedia(workspace, _sender, media) {
      const id = randomUUID();
      const blobKey = `cv_${id}`;
      if (blobs) {
        const pending = await blobs.begin(blobKey);
        try {
          await pending.write([media.bytes], { final: true });
          await pending.commit({ size: media.bytes.byteLength });
        } catch (error) {
          await pending.abort().catch(() => undefined);
          throw error;
        }
      } else {
        memoryMedia.set(blobKey, new Uint8Array(media.bytes));
      }
      await repository.putProviderMedia({
        workspace,
        id,
        blobKey,
        mediaType: media.mediaType,
        size: media.bytes.byteLength,
        createdAt: now(),
      });
      return `${BUILTIN_MEDIA_PREFIX}${id}`;
    },
    async media(workspace, uri) {
      const match = /^builtin:\/\/media\/([A-Za-z0-9_-]+)$/.exec(uri);
      if (!match) return undefined;
      const stored = await repository.providerMedia(workspace, match[1]);
      if (!stored) return undefined;
      if (blobs) {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of await blobs.read(stored.blobKey)) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          return { bytes: new Uint8Array(Buffer.concat(chunks)), mediaType: stored.mediaType };
        } catch (error) {
          if (error instanceof WorkspaceError && error.code === "not_found") return undefined;
          throw error;
        }
      }
      const bytes = memoryMedia.get(stored.blobKey);
      return bytes ? { bytes: new Uint8Array(bytes), mediaType: stored.mediaType } : undefined;
    },
    async transcript(workspace, room, target, transcript, transaction) {
      const txKey = msgTxKey(room, "__service__", transaction);
      const result = await repository.atomically(workspace, async (store) => {
        const existing = await store.providerEventByTx(workspace, txKey);
        if (existing) return { eventId: existing.eventId, at: existing.at };
        const seq = await store.nextProviderSeq(workspace);
        const eventId = `$ow_${randomUUID()}`;
        const at = now();
        const searchText = searchTextOf(transcript.text);
        await store.putProviderEvent({
          workspace,
          seq,
          room,
          eventId,
          txKey,
          type: "transcript",
          target,
          at,
          payload: {
            message: { id: transcript.id, text: transcript.text, mentions: [], everyone: false, files: [] },
            ...(transcript.language ? { language: transcript.language } : {}),
          },
          ...(searchText ? { searchText } : {}),
        });
        return { eventId, at };
      });
      notify(workspace);
      return result;
    },
    async redact(workspace, room, target, reason, authorize, decision) {
      if (authorize) await authorize();
      const changed = await repository.atomically(workspace, async (store) => {
        const existing = await store.providerEvent(workspace, target);
        if (!existing || existing.room !== room || existing.redactedAt !== undefined) return false;
        const at = now();
        await store.redactProviderEvent(workspace, room, target, at);
        const seq = await store.nextProviderSeq(workspace);
        await store.putProviderEvent({
          workspace,
          seq,
          room,
          eventId: `$ow_${randomUUID()}`,
          type: "redaction",
          target,
          at,
          payload: { ...(reason && { reason }), ...(decision && { decision }) },
        });
        return true;
      });
      if (changed) notify(workspace);
    },
    async readPreviews(workspace, events) {
      const found = new Map<string, ProviderEvent>();
      for (const row of await repository.providerPreviews(workspace, events)) {
        const event = toProviderEvent(row);
        if (event) found.set(row.eventId, event);
      }
      return found;
    },
    async read(workspace, room, eventIds) {
      const found = new Map<string, ProviderEvent>();
      const unique = [...new Set(eventIds)];
      if (!unique.length) return found;
      const rows = await repository.providerEventsByIds(workspace, room, unique);
      for (const row of rows) {
        const event = toProviderEvent(row);
        if (event) found.set(row.eventId, event);
      }
      return found;
    },
    async readMany(workspace, rooms) {
      const found = new Map<string, Map<string, ProviderEvent>>();
      const unique = new Set<string>();
      for (const [room, ids] of rooms) {
        found.set(room, new Map());
        for (const id of ids) unique.add(id);
      }
      if (!unique.size) return found;
      const rows = await repository.providerEventsByIds(workspace, [...rooms.keys()], [...unique]);
      for (const row of rows) {
        // The database filters both sets independently. A requested event can belong to a different requested room.
        if (!rooms.get(row.room)?.includes(row.eventId)) continue;
        const event = toProviderEvent(row);
        if (event) found.get(row.room)!.set(row.eventId, event);
      }
      return found;
    },
    async search(workspace, rooms, term, next) {
      const tokens = tokenizeSearch(term);
      if (!rooms.length || !tokens.length) return { hits: [] };
      const beforeSeq = next && /^\d+$/.test(next) ? Number(next) : undefined;
      const limit = SEARCH_PAGE_SIZE + 1;
      const candidates = options.replicas && await replicaCandidates(options.replicas, { workspace, rooms, tokens, before: beforeSeq, limit });
      const rows = candidates ?? await repository.searchProviderEvents(workspace, rooms, tokens, beforeSeq, limit);
      const hasMore = rows.length > SEARCH_PAGE_SIZE;
      const page = hasMore ? rows.slice(0, SEARCH_PAGE_SIZE) : rows;
      return {
        hits: page.map(({ room, eventId }) => ({ room, eventId })),
        ...(hasMore ? { next: String(page[page.length - 1].seq) } : {}),
      };
    },
    async revoke(_workspace, _user) {
      // Built-in Chat shares the workspace's own sessions, already revoked by modules/identity.
    },
    async sync(workspace, since, timeoutMs, signal) {
      if (signal?.aborted) throw abortError();
      if (!since || !isBuiltinSyncToken(since)) {
        const latest = await repository.latestProviderSeq(workspace);
        return { events: [], next: `${BUILTIN_SYNC_PREFIX}${latest}` };
      }
      const rawSeq = since.slice(BUILTIN_SYNC_PREFIX.length);
      const afterSeq = /^\d+$/.test(rawSeq) ? Number(rawSeq) : 0;
      let rows = await repository.providerEventsAfter(workspace, afterSeq, 200);
      if (!rows.length && timeoutMs > 0) {
        await waitForEvent(workspace, Math.min(timeoutMs, SYNC_POLL_INTERVAL_MS), signal);
        rows = await repository.providerEventsAfter(workspace, afterSeq, 200);
      }
      if (!rows.length) return { events: [], next: `${BUILTIN_SYNC_PREFIX}${afterSeq}` };
      const events: ProviderEvent[] = [];
      for (const row of rows) {
        const event = toProviderEvent(row);
        if (event) events.push(event);
      }
      return { events, next: `${BUILTIN_SYNC_PREFIX}${rows[rows.length - 1].seq}`, localEcho: true };
    },
    async close() {
      for (const pending of waiters.values()) for (const wake of pending) wake();
      waiters.clear();
      memoryMedia.clear();
    },
  };
}
