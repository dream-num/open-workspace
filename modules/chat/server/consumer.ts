import { setTimeout as sleep } from "node:timers/promises";
import type { Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import { resolveFileMeta } from "./classification.ts";
import type { ChatProvider } from "./provider.ts";
import { project, rolesBefore, systemContext } from "./projection.ts";
import { scopedWrite, type ChatRepository } from "./repository.ts";

/*
 * The provider's events, read for the workspace (DESIGN, "the event stream"; CAT-05). For each organization with
 * conversations, one long poll of its homeserver as the service account: what it gives is projected (projection.ts)
 * and the place read up to is kept, in one transaction, so a restart starts where the last kept place was and an event
 * handled already is not handled again: one record, one notification, one event.
 */

export interface Consumer {
  /** Reads one round for an organization: what happened since the place kept. Answers how many events it handled. */
  round(workspace: string, timeoutMs?: number): Promise<number>;
  stop(): Promise<void>;
}

const POLL_INTERVAL_MS = 200;

export function startConsumer(options: {
  repository: ChatRepository; provider: ChatProvider; events?: Events; documents?: Documents; roles(workspace: string, users: string[]): Promise<Map<string, string>>;
  /** Hours before ordinary messages accepted while history is off expire; read only when a synced message lands in a history-off conversation. */
  historyOffExpiryHours?(workspace: string): Promise<number>;
  /** How long the organization holds a mention before its person is told; read only when a synced message names someone (MN1). */
  mentionDelay?(workspace: string): Promise<number>;
  /** Whether to run the loops; a consumer that does not still answers `round`, for the tests. */
  run: boolean; log(error: unknown): void; now?: () => number; timeoutMs?: number;
}): Consumer {
  const { repository, provider } = options;
  const now = options.now ?? Date.now;
  const loops = new Map<string, Promise<void>>();
  const stopping = new AbortController();

  async function round(workspace: string, timeoutMs = 0, background = false) {
    const since = await repository.stream(workspace);
    const { events: incoming, next, localEcho } = await provider.sync(workspace, since, since ? timeoutMs : 0, stopping.signal);
    // Another consumer may have advanced this opaque token while our poll was pending.
    const checkpoint = () => scopedWrite(repository, workspace, { kind: "checkpoint" }, async store => {
      if (await store.stream(workspace) === since) await store.putStream(workspace, next, now());
      return 0;
    });
    if (!since) {
      // The first round only finds where the stream is: what was sent until now was recorded as it was sent.
      return checkpoint();
    }
    if (!incoming.length && since === next) return 0;
    // A built-in append wakes the poll before the sender can finish projection.
    // Spend this round's existing batching interval before checking those ids.
    // Direct calls, external events and changes other than posts stay immediate.
    if (background && localEcho && incoming.length && incoming.every(event => event.type === "message")) {
      await sleep(POLL_INTERVAL_MS, undefined, { signal: stopping.signal, ref: false });
    }
    // Most provider echoes were committed by the synchronous send. One bulk read outside
    // the writer avoids fetching the whole room and rechecking each echo under the lock.
    // A concurrent send can still win after this read, so project() keeps its duplicate guard.
    const ids = incoming.flatMap(event => event.type === "message" ? [event.message.id] : []);
    const projected = new Map<string, string>();
    for (let i = 0; i < ids.length; i += 200) {
      for (const row of await repository.messagesById(workspace, ids.slice(i, i + 200))) projected.set(row.id, row.eventId);
    }
    const events = incoming.filter(event => event.type !== "message" || projected.get(event.message.id) !== event.eventId);
    if (!events.length) return checkpoint();
    // Who is told of a message depends on the organization's roles, read before the transaction.
    const rooms = [...new Set(events.filter((event) => event.type === "message").map((event) => event.room))];
    const resolvedConversations = (await Promise.all(rooms.map((room) => repository.conversationByRoom(workspace, room)))).flatMap((found) => found ? [found] : []);
    const conversations = resolvedConversations.map((found) => found.id);
    const needsHistoryOffExpiry = resolvedConversations.some((found) => found.kind !== "self" && found.kind !== "ephemeral" && found.historyEnabled === false);
    const historyOffExpiryHours = needsHistoryOffExpiry && options.historyOffExpiryHours ? await options.historyOffExpiryHours(workspace) : undefined;
    const names = events.some((event) => event.type === "message" && (event.message.mentions.length > 0 || event.message.everyone));
    const mentionDelaySeconds = names && options.mentionDelay ? await options.mentionDelay(workspace) : undefined;
    const roles = await rolesBefore(repository, options.roles, workspace, conversations);
    const eventFileIds = events.flatMap((event) => (event.type === "message" || event.type === "edit") ? event.message.files : []);
    const fileMeta = eventFileIds.length && options.documents ? await resolveFileMeta(options.documents, workspace, eventFileIds) : undefined;
    return repository.atomically(workspace, async (store) => {
      if (await store.stream(workspace) !== since) return 0;
      let handled = 0;
      for (const event of events) {
        const conversation = await store.conversationByRoom(workspace, event.room);
        if (!conversation || conversation.deletedAt) continue;
        const context = systemContext(workspace, event.eventId);
        if (await project(store, { events: options.events, roles, ...(fileMeta ? { fileMeta } : {}), now, ...(historyOffExpiryHours !== undefined ? { historyOffExpiryHours } : {}), ...(mentionDelaySeconds ? { mentionDelaySeconds } : {}) }, conversation, event, context)) handled++;
      }
      await store.putStream(workspace, next, now());
      return handled;
    });
  }

  async function loop(workspace: string) {
    let failures = 0;
    while (!stopping.signal.aborted) {
      try {
        const started = performance.now();
        await round(workspace, options.timeoutMs ?? 25_000, true);
        failures = 0;
        // A busy room wakes the long poll for every send. Let the next sync collect a short batch
        // while the regular send path delivers immediately. Slow polls already exceed the window.
        const remaining = POLL_INTERVAL_MS - (performance.now() - started);
        if (remaining > 0) await sleep(remaining, undefined, { signal: stopping.signal, ref: false });
      } catch (error) {
        if (stopping.signal.aborted) return;
        // A homeserver that is away, or not set up, is asked again later, more slowly each time.
        failures++;
        if (failures === 1) options.log(error);
        await new Promise((resolve) => setTimeout(resolve, Math.min(60_000, 1000 * 2 ** Math.min(failures, 6))).unref?.());
      }
    }
  }

  // Organizations come to Chat as they make their first conversation: looked for again every few seconds.
  let looking: NodeJS.Timeout | undefined;
  if (options.run) {
    const look = async () => {
      try {
        for (const workspace of await repository.workspaces()) if (!loops.has(workspace)) loops.set(workspace, loop(workspace));
      } catch (error) {
        options.log(error);
      }
    };
    void look();
    looking = setInterval(look, 5_000);
    looking.unref();
  }

  return {
    round,
    async stop() {
      if (looking) clearInterval(looking);
      stopping.abort();
      await Promise.allSettled(loops.values());
    },
  };
}
