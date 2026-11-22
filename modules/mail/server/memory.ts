import type { AccessRecord, ImportItem, ImportRecord, InstanceRecord, MailboxRecord, MailRepository, PendingSignIn, ProviderRecord, SendRecord } from "./repository.ts";

/* The mail module's records in a process, for the tests and for a server without a database. */

interface State {
  instances: Map<string, InstanceRecord>;
  mailboxes: Map<string, MailboxRecord>;
  access: Map<string, AccessRecord>;
  sends: Map<string, SendRecord>;
  providers: Map<string, ProviderRecord>;
  imports: Map<string, ImportRecord>;
  items: Map<string, ImportItem>;
  pending: Map<string, PendingSignIn>;
}

const key = (...parts: (string | number)[]) => parts.join("\u0000");
// As the databases keep a record: as JSON, so that a field left undefined is not there when it is read back.
const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export function memoryMail(): MailRepository {
  let state: State = {
    instances: new Map(), mailboxes: new Map(), access: new Map(), sends: new Map(), providers: new Map(), imports: new Map(), items: new Map(), pending: new Map(),
  };
  const store: MailRepository = {
    async instance(workspace) { const found = state.instances.get(workspace); return found && copy(found); },
    async instances() { return [...state.instances.values()].map(copy); },
    async putInstance(record) { state.instances.set(record.workspace, copy(record)); },
    async removeInstance(workspace) { state.instances.delete(workspace); },

    async mailboxes(workspace) {
      return [...state.mailboxes.values()].filter((entry) => entry.workspace === workspace).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).map(copy);
    },
    async mailbox(workspace, id) { const found = state.mailboxes.get(key(workspace, id)); return found && copy(found); },
    async putMailbox(record) { state.mailboxes.set(key(record.workspace, record.id), copy(record)); },
    async removeMailbox(workspace, id) {
      state.mailboxes.delete(key(workspace, id));
      for (const [at, entry] of state.access) if (entry.workspace === workspace && entry.mailbox === id) state.access.delete(at);
    },

    async access(workspace, { mailbox, user }) {
      return [...state.access.values()].filter((entry) => entry.workspace === workspace && (!mailbox || entry.mailbox === mailbox) && (!user || entry.user === user))
        .sort((a, b) => a.mailbox.localeCompare(b.mailbox) || a.user.localeCompare(b.user)).map(copy);
    },
    async putAccess(record) { state.access.set(key(record.workspace, record.mailbox, record.user), copy(record)); },
    async removeAccess(workspace, mailbox, user) { state.access.delete(key(workspace, mailbox, user)); },

    async send(workspace, id) { const found = state.sends.get(key(workspace, id)); return found && copy(found); },
    async sends(workspace, { user, mailbox, since, limit }) {
      return [...state.sends.values()].filter((entry) => entry.workspace === workspace && (!user || entry.user === user) && (!mailbox || entry.mailbox === mailbox)
        && (since === undefined || entry.createdAt >= since))
        .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)).slice(0, limit).map(copy);
    },
    async putSend(record) { state.sends.set(key(record.workspace, record.id), copy(record)); },
    async forgetSends(workspace, before) {
      let count = 0;
      for (const [at, entry] of state.sends) if (entry.workspace === workspace && entry.createdAt < before) { state.sends.delete(at); count++; }
      return count;
    },

    async providers(workspace) {
      return [...state.providers.values()].filter((entry) => entry.workspace === workspace).sort((a, b) => a.provider.localeCompare(b.provider)).map(copy);
    },
    async putProvider(record) { state.providers.set(key(record.workspace, record.provider), copy(record)); },

    async imports(workspace) {
      return [...state.imports.values()].filter((entry) => entry.workspace === workspace).sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)).map(copy);
    },
    async import(workspace, id) { const found = state.imports.get(key(workspace, id)); return found && copy(found); },
    async putImport(record) { state.imports.set(key(record.workspace, record.id), copy(record)); },
    async importItems(workspace, importId) {
      return [...state.items.values()].filter((entry) => entry.workspace === workspace && entry.importId === importId)
        .sort((a, b) => a.folder.localeCompare(b.folder) || a.uidValidity - b.uidValidity || a.uid - b.uid).map(copy);
    },
    async putImportItem(item) { state.items.set(key(item.workspace, item.importId, item.folder, item.uidValidity, item.uid), copy(item)); },

    async putPending(record) { state.pending.set(record.state, copy(record)); },
    async takePending(at) { const found = state.pending.get(at); state.pending.delete(at); return found && copy(found); },

    async atomically(change) {
      const before = { ...state, ...Object.fromEntries(Object.entries(state).map(([name, map]) => [name, new Map([...(map as Map<string, unknown>)].map(([at, value]) => [at, copy(value)]))])) } as State;
      try { return await change(store); } catch (error) { state = before; throw error; }
    },
  };
  return store;
}
