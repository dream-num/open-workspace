import { verifyAppPasswordHash, type MailAliasRecord, type MailAppPasswordRecord, type MailBindingRecord, type MailBlockedSenderRecord, type MailDeliveryRecord, type MailExternalSyncRecord, type MailGroupRoute, type MailReplyRoute, type MailHold, type MailImportItemRecord, type MailImportJobRecord, type MailImportRecord, type MailOrgRuleRecord, type MailRepository, type MailSendRecord, type MailSignInRecord, type MailStarOperation, type SharedMailboxRecord, type SharedMemberRecord } from "./repository.ts";

/** Mail's store in memory, for tests and a server without a database. The databases keep the same contract (testing.ts). */
export function memoryMail(): MailRepository {
  let state = {
    groupRoutes: new Map<string, MailGroupRoute>(), replies: new Map<string, MailReplyRoute>(),
    holds: new Map<string, MailHold>(), stars: new Map<string, MailStarOperation>(), imports: new Map<string, MailImportRecord>(), bindings: [] as MailBindingRecord[], shared: [] as SharedMailboxRecord[],
    members: [] as SharedMemberRecord[], sends: new Map<string, MailSendRecord>(), signIns: new Map<string, MailSignInRecord>(), deliveries: [] as MailDeliveryRecord[],
    aliases: [] as MailAliasRecord[], orgRules: [] as MailOrgRuleRecord[], blockedSenders: [] as MailBlockedSenderRecord[],
    importJobs: new Map<string, MailImportJobRecord>(), importItems: new Map<string, MailImportItemRecord>(), externalSyncs: [] as MailExternalSyncRecord[],
    appPasswords: [] as MailAppPasswordRecord[],
  };
  const copy = <T>(value: T): T => structuredClone(value);
  const sendKey = (workspace: string, id: string) => `${workspace}\u0000${id}`;
  const store: MailRepository = {
    async groupRoutes(workspace) { return copy([...state.groupRoutes.values()].filter(route => route.workspace === workspace)); },
    async groupRoute(address) { return copy([...state.groupRoutes.values()].find(route => route.address === address)); },
    async putGroupRoute(route, expected) {
      const key = sendKey(route.workspace, route.groupId);
      if ((state.groupRoutes.get(key)?.version ?? 0) !== expected) return false;
      if ([...state.groupRoutes.entries()].some(([other, entry]) => other !== key && entry.address === route.address)) return false;
      state.groupRoutes.set(key, copy(route));
      return true;
    },
    async replyRoute(workspace, address, messageId) { return copy(state.replies.get(JSON.stringify([workspace, address, messageId]))); },
    async putReplyRoute(route) {
      const key = JSON.stringify([route.workspace, route.address, route.messageId]);
      if (state.replies.has(key)) return false;
      state.replies.set(key, copy(route));
      return true;
    },
    async hold(workspace, send) { return copy(state.holds.get(sendKey(workspace, send))); },
    async holdByTask(workspace, task) { return copy([...state.holds.values()].find(row => row.workspace === workspace && row.task === task)); },
    async heldDraft(workspace, mailbox, draft) {
      return [...state.holds.values()].some(row => row.workspace === workspace && row.mailbox === mailbox && row.draft === draft && (row.state === "waiting" || row.state === "sending"));
    },
    async putHold(record, expected) {
      const key = sendKey(record.workspace, record.send);
      if ((state.holds.get(key)?.state ?? null) !== expected) return false;
      if (record.draft && expected === null && await store.heldDraft(record.workspace, record.mailbox, record.draft)) return false;
      state.holds.set(key, copy(record));
      return true;
    },
    async starOperation(workspace, id) { return copy(state.stars.get(sendKey(workspace, id))); },
    async putStarOperation(workspace, id, expected, next) {
      const key = sendKey(workspace, id);
      if ((state.stars.get(key)?.version ?? null) !== expected) return false;
      if (next) state.stars.set(key, copy(next)); else state.stars.delete(key);
      return true;
    },
    async importRecord(workspace, id) { return copy(state.imports.get(sendKey(workspace, id))); },
    async imports(workspace) { return copy([...state.imports.values()].filter((row) => row.workspace === workspace).sort((a, b) => a.id.localeCompare(b.id))); },
    async putImport(record, expected) {
      const key = sendKey(record.workspace, record.id);
      const previous = state.imports.get(key);
      if ((previous?.revision ?? null) !== expected) return false;
      state.imports.set(key, copy(record));
      return true;
    },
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
    async takeSignIn(id, workspace, user) {
      const found = state.signIns.get(id);
      if (workspace !== undefined && (found?.workspace !== workspace || found.user !== user)) return;
      state.signIns.delete(id);
      return copy(found);
    },
    async expiredSignIns(before) {
      const gone = [...state.signIns.values()].filter((entry) => entry.expiresAt < before);
      for (const entry of gone) state.signIns.delete(entry.id);
      return copy(gone);
    },
    async sendByMessageId(workspace, mailbox, messageId) {
      return copy([...state.sends.values()].find((entry) => entry.workspace === workspace && entry.mailbox === mailbox && entry.messageId === messageId));
    },
    async deliveries(workspace, send) {
      return copy(state.deliveries.filter((entry) => entry.workspace === workspace && entry.send === send).sort((left, right) => left.recipient.localeCompare(right.recipient)));
    },
    async putDelivery(record) {
      const there = state.deliveries.find((entry) => entry.workspace === record.workspace && entry.send === record.send && entry.recipient === record.recipient);
      if (there) {
        delete there.reason;
        delete there.tries; delete there.nextAt; delete there.queue; delete there.host;
        Object.assign(there, copy(record), { firstAt: there.firstAt });
      } else state.deliveries.push(copy(record));
    },
    async searchDeliveries(workspace, search) {
      const has = (value: string, part: string | undefined) => !part || value.includes(part.toLowerCase());
      return copy([...state.sends.values()].filter((entry) => entry.workspace === workspace
        && has(entry.mailbox, search.from) && (!search.messageId || entry.messageId === search.messageId)
        && (!search.mailboxes || search.mailboxes.includes(entry.mailbox))
        && (search.after === undefined || entry.createdAt >= search.after) && (search.before === undefined || entry.createdAt < search.before)
        && state.deliveries.some((delivery) => delivery.workspace === workspace && delivery.send === entry.id && has(delivery.recipient, search.recipient)))
        .sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id)).slice(0, search.limit));
    },
    async pruneSends(workspace, before) {
      for (const [key, reply] of state.replies) if (reply.workspace === workspace && reply.createdAt < before) state.replies.delete(key);
      for (const [key, hold] of state.holds) if (hold.workspace === workspace && hold.undoUntil < before && (hold.state === "cancelled" || hold.state === "finished")) state.holds.delete(key);
      const gone = [...state.sends.values()].filter((entry) => entry.workspace === workspace && entry.createdAt < before && state.holds.get(sendKey(workspace, entry.id))?.state !== "sending");
      for (const entry of gone) state.sends.delete(sendKey(workspace, entry.id));
      state.deliveries = state.deliveries.filter((entry) => !(entry.workspace === workspace && gone.some((send) => send.id === entry.send)));
      return gone.length;
    },
    async aliases(workspace, mailbox) {
      return copy(state.aliases.filter((entry) => entry.workspace === workspace && (mailbox === undefined || entry.mailbox === mailbox))
        .sort((left, right) => left.alias.localeCompare(right.alias)));
    },
    async alias(workspace, aliasAddress) {
      return copy(state.aliases.find((entry) => entry.workspace === workspace && entry.alias === aliasAddress));
    },
    async addAlias(record) {
      if (state.aliases.some((entry) => entry.workspace === record.workspace && entry.alias === record.alias)) return false;
      state.aliases.push(copy(record));
      return true;
    },
    async removeAlias(workspace, aliasAddress) {
      const before = state.aliases.length;
      state.aliases = state.aliases.filter((entry) => !(entry.workspace === workspace && entry.alias === aliasAddress));
      return state.aliases.length < before;
    },
    async orgRules(workspace) {
      return copy(state.orgRules.filter((entry) => entry.workspace === workspace)
        .sort((left, right) => left.priority - right.priority || left.id.localeCompare(right.id)));
    },
    async orgRule(workspace, id) {
      return copy(state.orgRules.find((entry) => entry.workspace === workspace && entry.id === id));
    },
    async putOrgRule(rule) {
      const there = state.orgRules.find((entry) => entry.workspace === rule.workspace && entry.id === rule.id);
      if (there) Object.assign(there, copy(rule), { createdAt: there.createdAt, createdBy: there.createdBy });
      else state.orgRules.push(copy(rule));
    },
    async removeOrgRule(workspace, id) {
      const before = state.orgRules.length;
      state.orgRules = state.orgRules.filter((entry) => !(entry.workspace === workspace && entry.id === id));
      return state.orgRules.length < before;
    },
    async blockedSenders(workspace, user) {
      return copy(state.blockedSenders.filter((entry) => entry.workspace === workspace && entry.user === user)
        .sort((left, right) => left.sender.localeCompare(right.sender)));
    },
    async putBlockedSender(record) {
      const there = state.blockedSenders.find((entry) => entry.workspace === record.workspace && entry.user === record.user && entry.sender === record.sender);
      if (there) Object.assign(there, copy(record), { createdAt: there.createdAt });
      else state.blockedSenders.push(copy(record));
    },
    async removeBlockedSender(workspace, user, sender) {
      const before = state.blockedSenders.length;
      state.blockedSenders = state.blockedSenders.filter((entry) => !(entry.workspace === workspace && entry.user === user && entry.sender === sender));
      return state.blockedSenders.length < before;
    },
    async importJobs(workspace, filter) {
      return copy([...state.importJobs.values()]
        .filter((job) => job.workspace === workspace && (!filter?.scope || job.scope === filter.scope) && (!filter?.ownerId || job.ownerId === filter.ownerId))
        .sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id)));
    },
    async importJob(workspace, id) { return copy(state.importJobs.get(sendKey(workspace, id))); },
    async putImportJob(job) { state.importJobs.set(sendKey(job.workspace, job.id), copy(job)); },
    async importItems(workspace, jobId) {
      return copy([...state.importItems.values()]
        .filter((item) => item.workspace === workspace && item.jobId === jobId)
        .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)));
    },
    async importItem(workspace, jobId, id) { return copy(state.importItems.get(`${workspace}\u0000${jobId}\u0000${id}`)); },
    async putImportItem(item) { state.importItems.set(`${item.workspace}\u0000${item.jobId}\u0000${item.id}`, copy(item)); },
    async externalSyncs(workspace, user) {
      return copy(state.externalSyncs.filter((entry) => entry.workspace === workspace && (user === undefined || entry.user === user))
        .sort((left, right) => left.address.localeCompare(right.address) || left.user.localeCompare(right.user)));
    },
    async externalSync(workspace, user, address) {
      return copy(state.externalSyncs.find((entry) => entry.workspace === workspace && entry.user === user && entry.address === address));
    },
    async putExternalSync(record) {
      const there = state.externalSyncs.find((entry) => entry.workspace === record.workspace && entry.user === record.user && entry.address === record.address);
      if (there) {
        delete there.lastSyncedAt; delete there.cursor; delete there.lastError;
        Object.assign(there, copy(record));
      } else {
        state.externalSyncs.push(copy(record));
      }
    },
    async removeExternalSync(workspace, user, address) {
      const before = state.externalSyncs.length;
      state.externalSyncs = state.externalSyncs.filter((entry) => !(entry.workspace === workspace && entry.user === user && entry.address === address));
      return state.externalSyncs.length < before;
    },
    async listAppPasswords(workspace, user) {
      return copy(state.appPasswords
        .filter((entry) => entry.workspace === workspace && entry.user === user && entry.revokedAt === undefined)
        .sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id)));
    },
    async appPasswordsByPrefix(prefix) {
      return copy(state.appPasswords.filter((entry) => entry.prefix === prefix && entry.revokedAt === undefined));
    },
    async createAppPassword(record) {
      state.appPasswords.push(copy(record));
    },
    async verifyAppPassword(prefix, secret) {
      const candidates = state.appPasswords.filter((entry) => entry.prefix === prefix && entry.revokedAt === undefined);
      for (const candidate of candidates) {
        if (await verifyAppPasswordHash(secret, candidate.secretHash).catch(() => false)) return copy(candidate);
      }
      return undefined;
    },
    async revokeAppPassword(workspace, user, id, revokedAt) {
      const target = state.appPasswords.find((entry) => entry.workspace === workspace && entry.user === user && entry.id === id && entry.revokedAt === undefined);
      if (!target) return false;
      target.revokedAt = revokedAt;
      return true;
    },
    async revokeAllAppPasswords(workspace, user, revokedAt) {
      let count = 0;
      for (const entry of state.appPasswords) {
        if (entry.workspace === workspace && entry.user === user && entry.revokedAt === undefined) {
          entry.revokedAt = revokedAt;
          count++;
        }
      }
      return count;
    },
    async touchAppPassword(workspace, id, usedAt) {
      const target = state.appPasswords.find((entry) => entry.workspace === workspace && entry.id === id);
      if (target) target.lastUsedAt = usedAt;
    },
    async bindingsByAddress(address) {
      const normalized = address.trim().toLowerCase();
      return copy(state.bindings.filter((entry) => entry.address.toLowerCase() === normalized));
    },
    async sharedMailboxByAddress(address) {
      const normalized = address.trim().toLowerCase();
      return copy(state.shared.filter((entry) => entry.address.toLowerCase() === normalized));
    },
    async aliasByAddress(aliasAddress) {
      const normalized = aliasAddress.trim().toLowerCase();
      return copy(state.aliases.filter((entry) => entry.alias.toLowerCase() === normalized));
    },
    async atomically(change) {
      const before = {
        holds: new Map(state.holds), stars: new Map(state.stars), imports: new Map(state.imports), bindings: copy(state.bindings), shared: copy(state.shared),
        members: copy(state.members), sends: new Map(state.sends), signIns: new Map(state.signIns), deliveries: copy(state.deliveries),
        groupRoutes: copy(state.groupRoutes), replies: copy(state.replies),
        aliases: copy(state.aliases), orgRules: copy(state.orgRules), blockedSenders: copy(state.blockedSenders),
        importJobs: new Map(state.importJobs), importItems: new Map(state.importItems), externalSyncs: copy(state.externalSyncs),
        appPasswords: copy(state.appPasswords),
      };
      try { return await change(store); } catch (problem) { state = before; throw problem; }
    },
  };
  return store;
}
