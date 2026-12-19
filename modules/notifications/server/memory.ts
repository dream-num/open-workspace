import { matchesNotification, type NotificationBucket } from "@open-workspace/core/notification";
import type {
  NotificationsRepository,
  StoredAttentionHistory,
  StoredAttentionItem,
  StoredAttentionMetricEvent,
  StoredAttentionPreferences,
  StoredDelivery,
  StoredDevice,
  StoredMailState,
  StoredNotice,
  StoredNotification,
  StoredP0CapAlert,
  StoredPendingMention,
  StoredPreference,
  StoredResourceSubscription,
} from "./repository.ts";

/* Notifications, choices, devices, and Part K attention items in memory: the repository's second implementation, for tests. */
export function memoryNotifications(): NotificationsRepository {
  let state = {
    notifications: [] as StoredNotification[],
    preferences: [] as StoredPreference[],
    resourceSubscriptions: [] as StoredResourceSubscription[],
    devices: [] as StoredDevice[],
    deliveries: [] as StoredDelivery[],
    notices: [] as StoredNotice[],
    mail: [] as StoredMailState[],
    attentionItems: [] as StoredAttentionItem[],
    attentionHistory: [] as StoredAttentionHistory[],
    attentionPreferences: [] as StoredAttentionPreferences[],
    attentionMetrics: [] as StoredAttentionMetricEvent[],
    p0CapAlerts: [] as StoredP0CapAlert[],
    pendingMentions: [] as StoredPendingMention[],
  };
  const copy = <T>(value: T): T => structuredClone(value);
  const newest = (left: StoredNotification, right: StoredNotification) => right.at - left.at || right.id.localeCompare(left.id);
  const of = (workspace: string, user: string) => state.notifications.filter((entry) => entry.workspace === workspace && entry.user === user);
  /** What its person sees: one kept only for their phones or mailbox is not in their list. */
  const listed = (workspace: string, user: string) => of(workspace, user).filter((entry) => entry.listed !== false);
  const active = (entry: StoredNotification) => !state.attentionItems.some(item =>
    item.workspaceId === entry.workspace && item.id === entry.id && item.state === "dismissed");
  const store: NotificationsRepository = {
    async add(notification) {
      if (state.notifications.some((entry) => entry.workspace === notification.workspace && entry.user === notification.user && entry.key === notification.key)) return false;
      state.notifications.push(copy(notification));
      return true;
    },
    async get(workspace, id) { const found = state.notifications.find((entry) => entry.workspace === workspace && entry.id === id); return found && copy(found); },
    async list(workspace, user, { before, unread, app, limit, sources, since, resourceId }) {
      const sorted = listed(workspace, user).sort(newest);
      const from = before ? sorted.findIndex((entry) => entry.id === before) + 1 : 0;
      return (before && from === 0 ? [] : sorted.slice(from))
        .filter(entry => (!resourceId || entry.resource?.id === resourceId) && (since === undefined || entry.at >= since) && (!sources || (active(entry) && sources.some(source => matchesNotification(source, entry)))))
        .filter((entry) => (!unread || entry.readAt === undefined) && (!app || entry.app === app)).slice(0, limit).map(copy);
    },
    async unreadBySource(workspace, user) {
      const buckets: NotificationBucket[] = [];
      for (const entry of listed(workspace, user)) {
        if (entry.readAt !== undefined || !active(entry)) continue;
        const bucket = buckets.find(item => matchesNotification(item, entry));
        if (bucket) bucket.unread++;
        else buckets.push({ app: entry.app, category: entry.category, unread: 1 });
      }
      return buckets;
    },
    async unread(workspace, user) { return listed(workspace, user).filter((entry) => entry.readAt === undefined).length; },
    async mark(workspace, user, ids, readAt) {
      const changed: string[] = [];
      for (const entry of listed(workspace, user)) {
        if (ids && !ids.includes(entry.id)) continue;
        if ((readAt === null) === (entry.readAt === undefined)) continue;
        if (readAt === null) delete entry.readAt; else entry.readAt = readAt;
        changed.push(entry.id);
      }
      return changed;
    },
    async remove(workspace, user, ids) {
      const removed = of(workspace, user).filter((entry) => ids.includes(entry.id)).map((entry) => entry.id);
      state.notifications = state.notifications.filter((entry) => !removed.includes(entry.id));
      state.deliveries = state.deliveries.filter((entry) => !removed.includes(entry.notification));
      state.attentionItems = state.attentionItems.filter((entry) => !(entry.workspaceId === workspace && removed.includes(entry.id)));
      state.attentionHistory = state.attentionHistory.filter((entry) => !(entry.workspaceId === workspace && removed.includes(entry.itemId)));
      return removed;
    },
    async withdraw(workspace, key, users, selection = "unread", except) {
      const gone = state.notifications.filter((entry) => entry.workspace === workspace && entry.key === key &&
        (selection === "all" || entry.readAt === undefined) && (!users || users.includes(entry.user)) && entry.category !== except);
      const goneIds = new Set(gone.map((entry) => entry.id));
      state.notifications = state.notifications.filter((entry) => !gone.includes(entry));
      state.deliveries = state.deliveries.filter((entry) => !goneIds.has(entry.notification));
      state.attentionItems = state.attentionItems.filter((entry) => !(entry.workspaceId === workspace && goneIds.has(entry.id)));
      state.attentionHistory = state.attentionHistory.filter((entry) => !(entry.workspaceId === workspace && goneIds.has(entry.itemId)));
      return gone.sort((left, right) => left.id.localeCompare(right.id)).map(copy);
    },
    async sweep(workspace, before) {
      const gone = state.notifications.filter((entry) => entry.workspace === workspace && entry.at < before);
      const goneIds = new Set(gone.map((entry) => entry.id));
      state.notifications = state.notifications.filter((entry) => !gone.includes(entry));
      state.deliveries = state.deliveries.filter((entry) => !goneIds.has(entry.notification));
      state.attentionItems = state.attentionItems.filter((entry) => !(entry.workspaceId === workspace && goneIds.has(entry.id)));
      state.attentionHistory = state.attentionHistory.filter((entry) => !(entry.workspaceId === workspace && goneIds.has(entry.itemId)));
      return gone.length;
    },
    async preferences(workspace, user) {
      return state.preferences.filter((entry) => entry.workspace === workspace && entry.user === user).sort((left, right) => left.app.localeCompare(right.app)).map(copy);
    },
    async putPreference(preference) {
      state.preferences = [...state.preferences.filter((entry) => entry.workspace !== preference.workspace || entry.user !== preference.user || entry.app !== preference.app), copy(preference)];
    },
    async resourceSubscription(workspace, user, resource) {
      const found = state.resourceSubscriptions.find((entry) => entry.workspace === workspace && entry.user === user && entry.resourceType === resource.type && entry.resourceId === resource.id);
      return found && copy(found);
    },
    async putResourceSubscription(subscription) {
      state.resourceSubscriptions = [
        ...state.resourceSubscriptions.filter((entry) => !(entry.workspace === subscription.workspace && entry.user === subscription.user && entry.resourceType === subscription.resourceType && entry.resourceId === subscription.resourceId)),
        copy(subscription),
      ];
    },
    async deleteResourceSubscription(workspace, user, resource) {
      state.resourceSubscriptions = state.resourceSubscriptions.filter((entry) => !(entry.workspace === workspace && entry.user === user && entry.resourceType === resource.type && entry.resourceId === resource.id));
    },
    async listUserResourceSubscriptions(workspace, user, resourceType) {
      return state.resourceSubscriptions
        .filter((entry) => entry.workspace === workspace && entry.user === user && (resourceType === undefined || entry.resourceType === resourceType))
        .sort((left, right) => right.updatedAt - left.updatedAt || left.resourceId.localeCompare(right.resourceId))
        .map(copy);
    },
    async listResourceSubscribers(workspace, resource, kind) {
      return state.resourceSubscriptions
        .filter((entry) => entry.workspace === workspace && entry.resourceType === resource.type && entry.resourceId === resource.id && (kind === "comments" ? entry.comments === "all" : entry.edits === "all"))
        .map((entry) => entry.user)
        .sort();
    },
    async devices(workspace, user) {
      return state.devices.filter((entry) => entry.workspace === workspace && entry.user === user)
        .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)).map(copy);
    },
    async device(workspace, id) { const found = state.devices.find((entry) => entry.workspace === workspace && entry.id === id); return found && copy(found); },
    async deviceByToken(workspace, service, token) {
      const found = state.devices.find((entry) => entry.workspace === workspace && entry.service === service && entry.token === token);
      return found && copy(found);
    },
    async putDevice(device) {
      state.devices = [...state.devices.filter((entry) => entry.id !== device.id
        && !(entry.workspace === device.workspace && entry.service === device.service && entry.token === device.token)), copy(device)];
    },
    async finishDevice(entry, at, by) {
      const current = state.devices.find((item) => item.workspace === entry.workspace && item.user === entry.user &&
        item.id === entry.id && item.registration === entry.registration && item.revokedAt === undefined);
      if (!current) return false;
      if (by) { current.revokedAt = at; current.revokedBy = by; }
      else current.seenAt = Math.max(current.seenAt, at);
      return true;
    },
    async deliveries(notification) {
      return state.deliveries.filter((entry) => entry.notification === notification).sort((left, right) => left.at - right.at || left.device.localeCompare(right.device)).map(copy);
    },
    async putDelivery(delivery) {
      const at = state.deliveries.findIndex((entry) => entry.notification === delivery.notification && entry.device === delivery.device);
      if (at >= 0) state.deliveries[at] = copy(delivery); else state.deliveries.push(copy(delivery));
    },
    async putNotice(notice) {
      state.notices = [...state.notices.filter((entry) => entry.id !== notice.id), copy(notice)];
    },
    async notice(workspace, id) { const found = state.notices.find((entry) => entry.workspace === workspace && entry.id === id); return found && copy(found); },
    async notices(workspace, { before, limit }) {
      const sorted = state.notices.filter((entry) => entry.workspace === workspace).sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id));
      const from = before ? sorted.findIndex((entry) => entry.id === before) + 1 : 0;
      return (before && from === 0 ? [] : sorted.slice(from)).slice(0, limit).map(copy);
    },
    async mailState(scope) { const found = state.mail.find((entry) => entry.scope === scope); return found && copy(found); },
    async recordMail(scope, outcome) {
      const kept: StoredMailState = { ...state.mail.find((entry) => entry.scope === scope) ?? { scope } };
      if ("sentAt" in outcome) { if ((kept.sentAt ?? -1) < outcome.sentAt) kept.sentAt = outcome.sentAt; }
      else if ((kept.failedAt ?? -1) < outcome.failedAt) { kept.failedAt = outcome.failedAt; kept.failure = outcome.failure; }
      state.mail = [...state.mail.filter((entry) => entry.scope !== scope), kept];
    },
    async putAttentionItem(item) {
      state.attentionItems = [
        ...state.attentionItems.filter((entry) => !(entry.workspaceId === item.workspaceId && entry.id === item.id)),
        copy(item),
      ];
    },
    async getAttentionItem(workspace, id) {
      const found = state.attentionItems.find((entry) => entry.workspaceId === workspace && entry.id === id);
      return found && copy(found);
    },
    async listAttentionItems(workspace, userId, filter = {}) {
      let rows = state.attentionItems.filter((entry) => entry.workspaceId === workspace && entry.userId === userId);
      if (filter.states?.length) rows = rows.filter((entry) => filter.states!.includes(entry.state));
      if (filter.kind) rows = rows.filter((entry) => entry.kind === filter.kind);
      if (filter.level) rows = rows.filter((entry) => entry.level === filter.level);
      rows.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
      return (filter.limit ? rows.slice(0, filter.limit) : rows).map(copy);
    },
    async listEscalationCandidates(workspace, nowMs, limit = 500) {
      const notifByKey = new Map(state.notifications.map((n) => [`${n.workspace}\0${n.id}`, n]));
      return state.attentionItems
        .filter((entry) => {
          if (workspace && entry.workspaceId !== workspace) return false;
          const isOpenP0 = entry.level === "P0"
            && (entry.state === "new" || entry.state === "presented" || entry.state === "seen")
            && entry.escalatedCount < 2
            && entry.onBehalfOfUserId === undefined;
          const isSnoozeDue = entry.state === "snoozed" && entry.snoozeUntil !== undefined && entry.snoozeUntil <= nowMs;
          const notif = notifByKey.get(`${entry.workspaceId}\0${entry.id}`);
          const isExpired = (entry.state === "new" || entry.state === "presented" || entry.state === "seen" || entry.state === "snoozed")
            && notif?.expiresAt !== undefined && notif.expiresAt <= nowMs;
          return isOpenP0 || isSnoozeDue || isExpired;
        })
        .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .slice(0, limit)
        .map(copy);
    },
    async listDigestCandidates(workspace, userId) {
      return state.attentionItems
        .filter((entry) => {
          if (entry.workspaceId !== workspace || entry.userId !== userId || entry.digestedAt !== undefined) return false;
          if (entry.kind === "notifications.digest") return false;
          const isP3 = entry.level === "P3" && entry.state === "new";
          const isCollapsedUnseen = entry.collapsedAt !== undefined && entry.openedAt === undefined && entry.state === "new";
          return isP3 || isCollapsedUnseen;
        })
        .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map(copy);
    },
    async listDigestPendingUsers(workspace, limit = 500) {
      const seen = new Set<string>();
      const out: { workspaceId: string; userId: string }[] = [];
      for (const entry of state.attentionItems) {
        if (workspace && entry.workspaceId !== workspace) continue;
        if (entry.digestedAt !== undefined || entry.kind === "notifications.digest" || entry.state !== "new") continue;
        const eligible = entry.level === "P3" || (entry.collapsedAt !== undefined && entry.openedAt === undefined);
        if (!eligible) continue;
        const key = `${entry.workspaceId}\0${entry.userId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ workspaceId: entry.workspaceId, userId: entry.userId });
        if (out.length >= limit) break;
      }
      return out;
    },
    async countP0ForDay(workspace, userId, dayStartMs, dayEndMs) {
      const matching = state.attentionItems.filter(
        (entry) => entry.workspaceId === workspace && entry.userId === userId && entry.level === "P0"
          && entry.createdAt >= dayStartMs && entry.createdAt < dayEndMs,
      );
      return { count: matching.length, kinds: matching.map((entry) => entry.kind) };
    },
    async addAttentionHistory(entry) {
      state.attentionHistory.push(copy(entry));
    },
    async listAttentionHistory(workspace, itemId) {
      return state.attentionHistory
        .filter((entry) => entry.workspaceId === workspace && entry.itemId === itemId)
        .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
        .map(copy);
    },
    async getAttentionPreferences(workspace, userId) {
      const found = state.attentionPreferences.find((entry) => entry.workspaceId === workspace && entry.userId === userId);
      return found && copy(found);
    },
    async putAttentionPreferences(prefs) {
      state.attentionPreferences = [
        ...state.attentionPreferences.filter((entry) => !(entry.workspaceId === prefs.workspaceId && entry.userId === prefs.userId)),
        copy(prefs),
      ];
    },
    async addAttentionMetricEvent(entry) {
      state.attentionMetrics.push(copy(entry));
    },
    async listAttentionMetricEvents(workspace, filter) {
      return state.attentionMetrics
        .filter((entry) => entry.workspaceId === workspace
          && entry.at >= filter.from && entry.at <= filter.to
          && (!filter.departmentId || entry.departmentId === filter.departmentId)
          && (!filter.kind || entry.kind === filter.kind))
        .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map(copy);
    },
    async upsertP0CapAlert(alert) {
      const idx = state.p0CapAlerts.findIndex(
        (entry) => entry.workspaceId === alert.workspaceId && entry.day === alert.day && entry.userKey === alert.userKey,
      );
      if (idx >= 0) {
        state.p0CapAlerts[idx] = { ...state.p0CapAlerts[idx], p0Count: alert.p0Count, cap: alert.cap, topKindsJson: alert.topKindsJson };
      } else {
        state.p0CapAlerts.push(copy(alert));
      }
    },
    async listP0CapAlerts(workspace, filter = {}) {
      let rows = state.p0CapAlerts.filter((entry) => entry.workspaceId === workspace);
      if (filter.unacknowledgedOnly) rows = rows.filter((entry) => entry.acknowledgedAt === undefined);
      rows.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
      return (filter.limit ? rows.slice(0, filter.limit) : rows).map(copy);
    },
    async acknowledgeP0CapAlert(workspace, id, actorId, at) {
      const found = state.p0CapAlerts.find((entry) => entry.workspaceId === workspace && entry.id === id);
      if (!found) return undefined;
      found.acknowledgedAt = at;
      found.acknowledgedBy = actorId;
      return copy(found);
    },
    async told(workspace, user, key, category) { return state.notifications.some((entry) => entry.workspace === workspace && entry.user === user && entry.key === key && (category === undefined || entry.category === category)); },
    async mentionOf(workspace, user, key) { const found = state.pendingMentions.find((entry) => entry.workspace === workspace && entry.user === user && entry.key === key); return found && copy(found); },
    async mentionsAt(workspace, key) { return state.pendingMentions.filter((entry) => entry.workspace === workspace && entry.key === key).sort((left, right) => left.id.localeCompare(right.id)).map(copy); },
    async putMention(mention) {
      state.pendingMentions = state.pendingMentions.filter((entry) => !(entry.workspace === mention.workspace && entry.user === mention.user && entry.key === mention.key));
      state.pendingMentions.push(copy(mention));
    },
    async pendingMention(workspace, id) { const found = state.pendingMentions.find((entry) => entry.workspace === workspace && entry.id === id); return found && copy(found); },
    async pendingMentions(workspace, author) {
      return state.pendingMentions.filter((entry) => entry.workspace === workspace && entry.author === author && entry.user !== "" && entry.state === "held" && entry.claimedAt === undefined)
        .sort((left, right) => left.dueAt - right.dueAt || left.id.localeCompare(right.id)).map(copy);
    },
    async claimMention(workspace, id, at) {
      const found = state.pendingMentions.find((entry) => entry.workspace === workspace && entry.id === id && entry.state === "held");
      if (!found) return undefined;
      found.claimedAt ??= at;
      return copy(found);
    },
    async settleMention(workspace, id, end) {
      const found = state.pendingMentions.find((entry) => entry.workspace === workspace && entry.id === id && entry.state === "held" && (!end.unclaimed || entry.claimedAt === undefined));
      if (!found) return false;
      found.state = end.state;
      if (end.reason) found.reason = end.reason;
      found.settledAt = end.at;
      if (end.order !== undefined) found.order = end.order;
      return true;
    },
    async sweepMentions(settledBefore, dueBefore) {
      const gone = (entry: StoredPendingMention) => entry.state === "held" ? entry.dueAt < dueBefore : entry.settledAt !== undefined && entry.settledAt < settledBefore;
      const count = state.pendingMentions.filter(gone).length;
      state.pendingMentions = state.pendingMentions.filter((entry) => !gone(entry));
      return count;
    },
    async atomically(change) {
      const before = structuredClone(state);
      try { return await change(store); } catch (error) { state = before; throw error; }
    },
  };
  return store;
}
