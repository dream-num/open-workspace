import type { MailBindingRecord, MailRepository, MailSendRecord, MailSignInRecord, SharedMailboxRecord, SharedMemberRecord } from "./repository.ts";

/** Mail's store in memory, for tests and a server without a database. The databases keep the same contract (testing.ts). */
export function memoryMail(): MailRepository {
  let state = { bindings: [] as MailBindingRecord[], shared: [] as SharedMailboxRecord[], members: [] as SharedMemberRecord[], sends: new Map<string, MailSendRecord>(), signIns: new Map<string, MailSignInRecord>() };
  const copy = <T>(value: T): T => structuredClone(value);
  const sendKey = (workspace: string, id: string) => `${workspace}\u0000${id}`;
  const store: MailRepository = {
    async bindings(workspace, user) {
      return copy(state.bindings.filter((entry) => entry.workspace === workspace && (user === undefined || entry.user === user))
        .sort((left, right) => left.createdAt - right.createdAt || left.address.localeCompare(right.address)));
    },
    async putBinding(binding) {
      const there = state.bindings.find((entry) => entry.workspace === binding.workspace && entry.user === binding.user && entry.address === binding.address);
      if (there) {
        const { workspace: _workspace, user: _user, address: _address, createdAt: _createdAt, ...change } = copy(binding);
        for (const key of ["secret", "kind", "via", "name", "server", "reason"] as const) delete there[key];
        Object.assign(there, change);
      }
      else state.bindings.push(copy(binding));
    },
    async removeBinding(workspace, user, address) {
      const before = state.bindings.length;
      state.bindings = state.bindings.filter((entry) => !(entry.workspace === workspace && entry.user === user && entry.address === address));
      return state.bindings.length < before;
    },
    async sharedMailboxes(workspace) {
      return copy(state.shared.filter((entry) => entry.workspace === workspace).sort((left, right) => left.address.localeCompare(right.address)));
    },
    async sharedMailbox(workspace, address) { return copy(state.shared.find((entry) => entry.workspace === workspace && entry.address === address)); },
    async addSharedMailbox(shared) {
      if (state.shared.some((entry) => entry.workspace === shared.workspace && entry.address === shared.address)) return false;
      state.shared.push(copy(shared));
      return true;
    },
    async removeSharedMailbox(workspace, address) {
      state.shared = state.shared.filter((entry) => !(entry.workspace === workspace && entry.address === address));
      state.members = state.members.filter((entry) => !(entry.workspace === workspace && entry.address === address));
    },
    async members(workspace, address) {
      return copy(state.members.filter((entry) => entry.workspace === workspace && entry.address === address).sort((left, right) => left.user.localeCompare(right.user)));
    },
    async memberships(workspace, user) {
      return copy(state.members.filter((entry) => entry.workspace === workspace && entry.user === user).sort((left, right) => left.address.localeCompare(right.address)));
    },
    async putMember(member) {
      const there = state.members.find((entry) => entry.workspace === member.workspace && entry.address === member.address && entry.user === member.user);
      if (there) Object.assign(there, copy(member));
      else state.members.push(copy(member));
    },
    async removeMember(workspace, address, user) {
      state.members = state.members.filter((entry) => !(entry.workspace === workspace && entry.address === address && entry.user === user));
    },
    async send(workspace, id) { return copy(state.sends.get(sendKey(workspace, id))); },
    async addSend(send) {
      if (state.sends.has(sendKey(send.workspace, send.id))) return false;
      state.sends.set(sendKey(send.workspace, send.id), copy(send));
      return true;
    },
    async updateSend(send) { if (state.sends.has(sendKey(send.workspace, send.id))) state.sends.set(sendKey(send.workspace, send.id), copy(send)); },
    async removeSend(workspace, id) { state.sends.delete(sendKey(workspace, id)); },
    async addSignIn(signIn) { state.signIns.set(signIn.id, copy(signIn)); },
    async takeSignIn(id) {
      const found = state.signIns.get(id);
      state.signIns.delete(id);
      return copy(found);
    },
    async expiredSignIns(before) {
      const gone = [...state.signIns.values()].filter((entry) => entry.expiresAt < before);
      for (const entry of gone) state.signIns.delete(entry.id);
      return copy(gone);
    },
    async atomically(change) {
      const before = { bindings: copy(state.bindings), shared: copy(state.shared), members: copy(state.members), sends: new Map(state.sends), signIns: new Map(state.signIns) };
      try { return await change(store); } catch (problem) { state = before; throw problem; }
    },
  };
  return store;
}
