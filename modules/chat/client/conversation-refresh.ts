import type { ConversationView } from "@open-workspace/chat-contracts";

export type Activity = Pick<ConversationView, "id" | "lastActivityAt" | "last" | "unread" | "threadUnread" | "hasThreads" | "huddle" | "mentions" | "readPosition" | "markedUnread">;

type Row = Pick<ConversationView, "id" | "kind" | "pinnedAt" | "lastActivityAt">;

export function byActivity(a: Row, b: Row) {
  return Number(b.kind === "self") - Number(a.kind === "self")
    || (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0)
    || b.lastActivityAt - a.lastActivityAt
    || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1);
}

/** A missing requested row is a removal. The server alone decides which conversations remain visible. */
export function mergeConversations<T extends Row>(current: T[], ids: string[], updates: T[]) {
  const changed = new Set(ids);
  return current.filter(row => !changed.has(row.id)).concat(updates.filter(row => changed.has(row.id))).sort(byActivity);
}

/** Serialize refreshes so an old response cannot undo a newer read mark or membership change. */
export function conversationRefresh<T extends Row>(options: {
  list(filter: { ids?: string[]; limit?: number }): Promise<T[]>;
  index(): Promise<string[] | undefined>;
  activity(ids: string[]): Promise<Activity[]>;
  show(rows: T[]): void;
  reloadExtras(): void;
}) {
  const changed = new Set<string>();
  let rows: T[] | undefined;
  let shown = false;
  let full = false;
  let busy = false;
  let stopped = false;
  let lastPatch = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function schedule() {
    if (stopped || busy || timer || (!full && !changed.size)) return;
    // Refresh metadata less often than the foreground timeline, without starving a busy conversation.
    const wait = full ? 150 : Math.max(150, 500 - (performance.now() - lastPatch));
    timer = setTimeout(refresh, wait);
  }

  async function refresh() {
    timer = undefined;
    if (stopped || busy) return;
    busy = true;
    const ids = full || !rows ? undefined : [...changed].slice(0, 100);
    full = false;
    if (ids) {
      for (const id of ids) changed.delete(id);
    } else changed.clear();
    try {
      if (!ids || !rows) {
        options.reloadExtras();
        const first = await options.list({ limit: 50 });
        if (stopped || full) return;
        options.show(first);
        shown = true;
        let loaded = first;
        if (first.length === 50) {
          // A changing activity sort makes offset paging unsafe. Take an id
          // index, then reauthorize each bounded page as it is hydrated.
          const index = await options.index();
          if (stopped || full) return;
          if (!index) {
            loaded = await options.list({});
            if (stopped || full) return;
          } else {
            const visible = new Set(index);
            loaded = first.filter(row => visible.has(row.id));
            for (const row of loaded) visible.delete(row.id);
            const missing = [...visible];
            for (let start = 0; start < missing.length; start += 100) {
              const page = missing.slice(start, start + 100);
              const updates = await options.list({ ids: page });
              if (stopped || full) return;
              loaded.push(...updates);
            }
            // Sort once, even for an account with thousands of memberships.
            loaded.sort(byActivity);
          }
        }
        rows = loaded;
        if (rows === first) return;
      } else {
        lastPatch = performance.now();
        const previous = new Map(rows.map(row => [row.id, row]));
        const patches = await options.activity(ids);
        if (stopped || full) return;
        const missing = patches.filter(patch => !previous.has(patch.id)).map(patch => patch.id);
        const updates = missing.length ? await options.list({ ids: missing }) : [];
        if (stopped || full) return;
        for (const patch of patches) {
          const old = previous.get(patch.id);
          if (old) updates.push({ ...old, ...patch, huddle: patch.huddle, last: patch.last });
        }
        rows = mergeConversations(rows, ids, updates);
      }
      if (stopped || full) return;
      options.show(rows);
    } catch {
      if (!stopped && !shown) options.show([]);
      // After a missed delta, reconcile the entire list on the next change.
      rows = undefined;
    } finally {
      busy = false;
      schedule();
    }
  }

  return {
    reload() {
      full = true;
      clearTimeout(timer);
      void refresh();
    },
    apply(patch: Activity) {
      if (stopped || full || busy || !rows || changed.has(patch.id)) return false;
      const old = rows.find(row => row.id === patch.id);
      if (!old || old.lastActivityAt > patch.lastActivityAt) return false;
      rows = mergeConversations(rows, [patch.id], [{ ...old, ...patch, huddle: patch.huddle, last: patch.last }]);
      options.show(rows);
      return true;
    },
    changed(id?: string) {
      if (id && !full) changed.add(id);
      if (!id || changed.size > 1_000) {
        full = true;
        changed.clear();
      }
      schedule();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
