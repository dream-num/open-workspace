import type { NotificationsRepository, StoredDelivery, StoredDevice, StoredMailState, StoredNotice, StoredNotification, StoredPreference } from "./repository.ts";

/* Notifications, choices and devices in memory: the repository's second implementation, for tests. */
export function memoryNotifications(): NotificationsRepository {
  let state = { notifications: [] as StoredNotification[], preferences: [] as StoredPreference[], devices: [] as StoredDevice[], deliveries: [] as StoredDelivery[], notices: [] as StoredNotice[], mail: [] as StoredMailState[] };
  const copy = <T>(value: T): T => structuredClone(value);
  const newest = (left: StoredNotification, right: StoredNotification) => right.at - left.at || right.id.localeCompare(left.id);
  const of = (workspace: string, user: string) => state.notifications.filter((entry) => entry.workspace === workspace && entry.user === user);
  /** What its person sees: one kept only for their phones or mailbox is not in their list. */
  const listed = (workspace: string, user: string) => of(workspace, user).filter((entry) => entry.listed !== false);
  const store: NotificationsRepository = {
    async add(notification) {
      if (state.notifications.some((entry) => entry.workspace === notification.workspace && entry.user === notification.user && entry.key === notification.key)) return false;
      state.notifications.push(copy(notification));
      return true;
    },
    async get(workspace, id) { const found = state.notifications.find((entry) => entry.workspace === workspace && entry.id === id); return found && copy(found); },
    async list(workspace, user, { before, unread, app, limit }) {
      const sorted = listed(workspace, user).sort(newest);
      const from = before ? sorted.findIndex((entry) => entry.id === before) + 1 : 0;
      return (before && from === 0 ? [] : sorted.slice(from))
        .filter((entry) => (!unread || entry.readAt === undefined) && (!app || entry.app === app)).slice(0, limit).map(copy);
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
      return removed;
    },
    async withdraw(workspace, key, users, selection = "unread") {
      const gone = state.notifications.filter((entry) => entry.workspace === workspace && entry.key === key &&
        (selection === "all" || entry.readAt === undefined) && (!users || users.includes(entry.user)));
      state.notifications = state.notifications.filter((entry) => !gone.includes(entry));
      state.deliveries = state.deliveries.filter((entry) => !gone.some((notification) => notification.id === entry.notification));
      return gone.sort((left, right) => left.id.localeCompare(right.id)).map(copy);
    },
    async sweep(workspace, before) {
      const gone = state.notifications.filter((entry) => entry.workspace === workspace && entry.at < before);
      state.notifications = state.notifications.filter((entry) => !gone.includes(entry));
      state.deliveries = state.deliveries.filter((entry) => !gone.some((notification) => notification.id === entry.notification));
      return gone.length;
    },
    async preferences(workspace, user) {
      return state.preferences.filter((entry) => entry.workspace === workspace && entry.user === user).sort((left, right) => left.app.localeCompare(right.app)).map(copy);
    },
    async putPreference(preference) {
      state.preferences = [...state.preferences.filter((entry) => entry.workspace !== preference.workspace || entry.user !== preference.user || entry.app !== preference.app), copy(preference)];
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
    async atomically(change) {
      const before = structuredClone(state);
      try { return await change(store); } catch (error) { state = before; throw error; }
    },
  };
  return store;
}
