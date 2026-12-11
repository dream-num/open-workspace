import type {
  CalendarCoexistenceRepository,
  CalendarExternalAccountRecord,
  CalendarExternalBusySpanRecord,
  CalendarProviderConnectionRecord,
  GoogleEventLink,
} from "./coexistence-repository.ts";

/* In-memory CalendarCoexistenceRepository for fast unit tests. */
export function memoryCalendarCoexistence(): CalendarCoexistenceRepository {
  let state = {
    links: new Map<string, GoogleEventLink>(),
    connections: new Map<string, CalendarProviderConnectionRecord>(),
    accounts: new Map<string, CalendarExternalAccountRecord>(),
    busy: new Map<string, CalendarExternalBusySpanRecord>(),
  };
  const copy = <T>(v: T): T => structuredClone(v);
  const k2 = (w: string, id: string) => `${w}\n${id}`;
  const busyKey = (s: CalendarExternalBusySpanRecord) => `${s.workspace}\n${s.accountId}\n${s.startAt}\n${s.endAt}\n${s.busyKind}`;

  const store: Omit<CalendarCoexistenceRepository, "atomically"> = {
    async googleEventLinks(workspace, accountId) {
      return [...state.links.values()].filter(link => link.workspace === workspace && link.accountId === accountId).map(copy);
    },
    async putGoogleEventLink(link) { state.links.set(JSON.stringify([link.workspace, link.accountId, link.googleId]), copy(link)); },
    async removeGoogleEventLink(workspace, accountId, id) { state.links.delete(JSON.stringify([workspace, accountId, id])); },
    async providerConnections(workspace) {
      return [...state.connections.values()]
        .filter((c) => c.workspace === workspace)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .map(copy);
    },
    async providerConnection(workspace, id) {
      const found = state.connections.get(k2(workspace, id));
      return found ? copy(found) : undefined;
    },
    async putProviderConnection(record) {
      state.connections.set(k2(record.workspace, record.id), copy(record));
    },
    async removeProviderConnection(workspace, id) {
      const existed = state.connections.delete(k2(workspace, id));
      if (existed) {
        for (const [ak, acct] of state.accounts) {
          if (acct.workspace === workspace && acct.connectionId === id) {
            state.accounts.delete(ak);
            for (const [key, link] of state.links) if (link.workspace === workspace && link.accountId === acct.id) state.links.delete(key);
            for (const [bk, span] of state.busy) {
              if (span.workspace === workspace && span.accountId === acct.id) state.busy.delete(bk);
            }
          }
        }
      }
      return existed;
    },

    async externalAccounts(workspace, userId) {
      return [...state.accounts.values()]
        .filter((a) => a.workspace === workspace && (userId === undefined || a.userId === userId))
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .map(copy);
    },
    async externalAccountsByConnection(workspace, connectionId) {
      return [...state.accounts.values()]
        .filter((a) => a.workspace === workspace && a.connectionId === connectionId)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .map(copy);
    },
    async externalAccount(workspace, id) {
      const found = state.accounts.get(k2(workspace, id));
      return found ? copy(found) : undefined;
    },
    async putExternalAccount(record) {
      state.accounts.set(k2(record.workspace, record.id), copy(record));
    },
    async removeExternalAccount(workspace, id) {
      const existed = state.accounts.delete(k2(workspace, id));
      if (existed) {
        for (const [key, link] of state.links) if (link.workspace === workspace && link.accountId === id) state.links.delete(key);
        for (const [bk, span] of state.busy) {
          if (span.workspace === workspace && span.accountId === id) state.busy.delete(bk);
        }
      }
      return existed;
    },

    async externalBusySpans(workspace, userId, from, to, now) {
      return [...state.busy.values()]
        .filter((s) => s.workspace === workspace && s.userId === userId && s.expiresAt > now && s.startAt < to && s.endAt > from)
        .sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt)
        .map(copy);
    },
    async externalBusyCountForAccount(workspace, accountId, now) {
      let count = 0;
      for (const s of state.busy.values()) {
        if (s.workspace === workspace && s.accountId === accountId && s.expiresAt > now) count++;
      }
      return count;
    },
    async replaceExternalBusySpans(workspace, accountId, userId, range, spans) {
      for (const [bk, existing] of state.busy) {
        if (existing.workspace === workspace && existing.accountId === accountId && existing.startAt < range.to && existing.endAt > range.from) {
          state.busy.delete(bk);
        }
      }
      for (const span of spans) {
        if (span.endAt <= span.startAt) continue;
        const row: CalendarExternalBusySpanRecord = { workspace, accountId, userId, ...span };
        state.busy.set(busyKey(row), copy(row));
      }
    },
    async clearExternalBusyForAccount(workspace, accountId) {
      for (const [bk, existing] of state.busy) {
        if (existing.workspace === workspace && existing.accountId === accountId) state.busy.delete(bk);
      }
    },
    async pruneExpiredBusySpans(workspace, now) {
      let removed = 0;
      for (const [bk, existing] of state.busy) {
        if (existing.workspace === workspace && existing.expiresAt <= now) {
          state.busy.delete(bk);
          removed++;
        }
      }
      return removed;
    },
  };

  let turn: Promise<unknown> = Promise.resolve();
  const inside: CalendarCoexistenceRepository = { ...store, atomically: (change) => change(inside) };
  return {
    ...store,
    atomically<T>(change: (s: CalendarCoexistenceRepository) => Promise<T>): Promise<T> {
      const run = turn.then(async () => {
        const before = structuredClone(state);
        try { return await change(inside); } catch (error) { state = before; throw error; }
      });
      turn = run.catch(() => undefined);
      return run;
    },
  };
}
