import type { CalendarCoexistenceRepository, GoogleEventLink } from "@open-workspace/calendar-server/coexistence-repository";
import {
  calendarExternalAccountFromRow,
  calendarExternalAccountValues,
  calendarExternalBusyFromRow,
  calendarExternalBusyValues,
  calendarProviderConnectionFromRow,
  calendarProviderConnectionValues,
  type CalendarExternalAccountRow,
  type CalendarExternalBusyRow,
  type CalendarProviderConnectionRow,
} from "../schema/calendar-coexistence.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

const marks = (n: number) => Array(n).fill("?").join(", ");

export function sqliteCalendarCoexistence(database: SqliteDatabase): CalendarCoexistenceRepository {
  const sql = (text: string) => database.prepare(text);

  const listConnections = sql("SELECT * FROM calendar_provider_connections WHERE workspace_id = ? ORDER BY created_at ASC, id ASC");
  const getConnection = sql("SELECT * FROM calendar_provider_connections WHERE workspace_id = ? AND id = ?");
  const putConnection = sql(`INSERT INTO calendar_provider_connections (
      id, workspace_id, kind, display_name, endpoint_url, client_id, secret_sealed,
      abilities_json, org_write_allowed, enabled, created_by, created_at, updated_at
    ) VALUES (${marks(13)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      kind = excluded.kind,
      display_name = excluded.display_name,
      endpoint_url = excluded.endpoint_url,
      client_id = excluded.client_id,
      secret_sealed = excluded.secret_sealed,
      abilities_json = excluded.abilities_json,
      org_write_allowed = excluded.org_write_allowed,
      enabled = excluded.enabled,
      updated_at = excluded.updated_at`);
  const deleteConnection = sql("DELETE FROM calendar_provider_connections WHERE workspace_id = ? AND id = ?");

  const listAccountsAll = sql("SELECT * FROM calendar_external_accounts WHERE workspace_id = ? ORDER BY created_at ASC, id ASC");
  const listAccountsUser = sql("SELECT * FROM calendar_external_accounts WHERE workspace_id = ? AND user_id = ? ORDER BY created_at ASC, id ASC");
  const listAccountsConn = sql("SELECT * FROM calendar_external_accounts WHERE workspace_id = ? AND connection_id = ? ORDER BY created_at ASC, id ASC");
  const getAccount = sql("SELECT * FROM calendar_external_accounts WHERE workspace_id = ? AND id = ?");
  const putAccount = sql(`INSERT INTO calendar_external_accounts (
      id, workspace_id, user_id, connection_id, external_account_label, credential_sealed,
      user_write_enabled, status, last_synced_at, created_at, updated_at
    ) VALUES (${marks(11)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      external_account_label = excluded.external_account_label,
      credential_sealed = excluded.credential_sealed,
      user_write_enabled = excluded.user_write_enabled,
      status = excluded.status,
      last_synced_at = excluded.last_synced_at,
      updated_at = excluded.updated_at`);
  const deleteAccount = sql("DELETE FROM calendar_external_accounts WHERE workspace_id = ? AND id = ?");

  const listBusy = sql(`SELECT * FROM calendar_external_busy_cache
    WHERE workspace_id = ? AND user_id = ? AND expires_at > ? AND start_at < ? AND end_at > ?
    ORDER BY start_at ASC, end_at ASC`);
  const countBusyForAccount = sql("SELECT COUNT(*) AS cnt FROM calendar_external_busy_cache WHERE workspace_id = ? AND account_id = ? AND expires_at > ?");
  const deleteBusyInRange = sql("DELETE FROM calendar_external_busy_cache WHERE workspace_id = ? AND account_id = ? AND start_at < ? AND end_at > ?");
  const insertBusy = sql(`INSERT INTO calendar_external_busy_cache (
      workspace_id, account_id, user_id, start_at, end_at, busy_kind, fetched_at, expires_at
    ) VALUES (${marks(8)})
    ON CONFLICT (workspace_id, account_id, start_at, end_at, busy_kind) DO UPDATE SET
      fetched_at = excluded.fetched_at,
      expires_at = excluded.expires_at`);
  const clearBusy = sql("DELETE FROM calendar_external_busy_cache WHERE workspace_id = ? AND account_id = ?");
  const pruneBusy = sql("DELETE FROM calendar_external_busy_cache WHERE workspace_id = ? AND expires_at <= ?");

  return repositoryOf<CalendarCoexistenceRepository>(database, {
    googleEventLinks: (workspace, account) => database.prepare(`SELECT workspace_id AS "workspace", account_id AS "accountId", event_id AS "eventId", google_id AS "googleId", etag, event_version AS "version", cancel_requested AS "cancelRequested" FROM calendar_google_event_links WHERE workspace_id = ? AND account_id = ?`).all(workspace, account) as unknown as GoogleEventLink[],
    putGoogleEventLink: link => void sql(`INSERT INTO calendar_google_event_links (workspace_id, account_id, event_id, google_id, etag, event_version, cancel_requested) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, account_id, google_id) DO UPDATE SET etag = excluded.etag, event_version = excluded.event_version, cancel_requested = excluded.cancel_requested`).run(link.workspace, link.accountId, link.eventId, link.googleId, link.etag, link.version, link.cancelRequested ? 1 : 0),
    removeGoogleEventLink: (workspace, account, id) => void sql("DELETE FROM calendar_google_event_links WHERE workspace_id = ? AND account_id = ? AND google_id = ?").run(workspace, account, id),
    providerConnections: (workspace) =>
      (listConnections.all(workspace) as CalendarProviderConnectionRow[]).map(calendarProviderConnectionFromRow),
    providerConnection: (workspace, id) => {
      const row = getConnection.get(workspace, id) as CalendarProviderConnectionRow | undefined;
      return row ? calendarProviderConnectionFromRow(row) : undefined;
    },
    putProviderConnection: (record) => void putConnection.run(...calendarProviderConnectionValues(record)),
    removeProviderConnection: (workspace, id) => deleteConnection.run(workspace, id).changes > 0,

    externalAccounts: (workspace, userId) =>
      ((userId === undefined ? listAccountsAll.all(workspace) : listAccountsUser.all(workspace, userId)) as CalendarExternalAccountRow[])
        .map(calendarExternalAccountFromRow),
    externalAccountsByConnection: (workspace, connectionId) =>
      (listAccountsConn.all(workspace, connectionId) as CalendarExternalAccountRow[]).map(calendarExternalAccountFromRow),
    externalAccount: (workspace, id) => {
      const row = getAccount.get(workspace, id) as CalendarExternalAccountRow | undefined;
      return row ? calendarExternalAccountFromRow(row) : undefined;
    },
    putExternalAccount: (record) => void putAccount.run(...calendarExternalAccountValues(record)),
    removeExternalAccount: (workspace, id) => deleteAccount.run(workspace, id).changes > 0,

    externalBusySpans: (workspace, userId, from, to, now) =>
      (listBusy.all(workspace, userId, now, to, from) as CalendarExternalBusyRow[]).map(calendarExternalBusyFromRow),
    externalBusyCountForAccount: (workspace, accountId, now) =>
      Number((countBusyForAccount.get(workspace, accountId, now) as { cnt?: number } | undefined)?.cnt ?? 0),
    replaceExternalBusySpans: (workspace, accountId, userId, range, spans) => {
      deleteBusyInRange.run(workspace, accountId, range.to, range.from);
      for (const span of spans) {
        if (span.endAt <= span.startAt) continue;
        insertBusy.run(...calendarExternalBusyValues({ workspace, accountId, userId, ...span }));
      }
    },
    clearExternalBusyForAccount: (workspace, accountId) => void clearBusy.run(workspace, accountId),
    pruneExpiredBusySpans: (workspace, now) => pruneBusy.run(workspace, now).changes,
  }, { joinMethods: ["googleEventLinks", "putGoogleEventLink", "removeGoogleEventLink"] });
}
