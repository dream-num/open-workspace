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
import { repositoryOf, type PostgresDatabase } from "./database.ts";

const ph = (n: number) => Array.from({ length: n }, (_, i) => `$${i + 1}`).join(", ");

const UPSERT_CONNECTION_SQL = `INSERT INTO calendar_provider_connections (
    id, workspace_id, kind, display_name, endpoint_url, client_id, secret_sealed,
    abilities_json, org_write_allowed, enabled, created_by, created_at, updated_at
  ) VALUES (${ph(13)})
  ON CONFLICT (workspace_id, id) DO UPDATE SET
    kind = excluded.kind,
    display_name = excluded.display_name,
    endpoint_url = excluded.endpoint_url,
    client_id = excluded.client_id,
    secret_sealed = excluded.secret_sealed,
    abilities_json = excluded.abilities_json,
    org_write_allowed = excluded.org_write_allowed,
    enabled = excluded.enabled,
    updated_at = excluded.updated_at`;

const UPSERT_ACCOUNT_SQL = `INSERT INTO calendar_external_accounts (
    id, workspace_id, user_id, connection_id, external_account_label, credential_sealed,
    user_write_enabled, status, last_synced_at, created_at, updated_at
  ) VALUES (${ph(11)})
  ON CONFLICT (workspace_id, id) DO UPDATE SET
    external_account_label = excluded.external_account_label,
    credential_sealed = excluded.credential_sealed,
    user_write_enabled = excluded.user_write_enabled,
    status = excluded.status,
    last_synced_at = excluded.last_synced_at,
    updated_at = excluded.updated_at`;

const UPSERT_BUSY_SQL = `INSERT INTO calendar_external_busy_cache (
    workspace_id, account_id, user_id, start_at, end_at, busy_kind, fetched_at, expires_at
  ) VALUES (${ph(8)})
  ON CONFLICT (workspace_id, account_id, start_at, end_at, busy_kind) DO UPDATE SET
    fetched_at = excluded.fetched_at,
    expires_at = excluded.expires_at`;

export function postgresCalendarCoexistence(database: PostgresDatabase): CalendarCoexistenceRepository {
  return repositoryOf<CalendarCoexistenceRepository>(database, {
    googleEventLinks: async (on, workspace, account) => (await on.query<GoogleEventLink>(`SELECT workspace_id AS "workspace", account_id AS "accountId", event_id AS "eventId", google_id AS "googleId", etag, event_version AS "version", cancel_requested AS "cancelRequested" FROM calendar_google_event_links WHERE workspace_id = $1 AND account_id = $2`, [workspace, account])).rows,
    putGoogleEventLink: async (on, link) => { await on.query(`INSERT INTO calendar_google_event_links (workspace_id, account_id, event_id, google_id, etag, event_version, cancel_requested) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (workspace_id, account_id, google_id) DO UPDATE SET etag = excluded.etag, event_version = excluded.event_version, cancel_requested = excluded.cancel_requested`, [link.workspace, link.accountId, link.eventId, link.googleId, link.etag, link.version, link.cancelRequested ? 1 : 0]); },
    removeGoogleEventLink: async (on, workspace, account, id) => { await on.query("DELETE FROM calendar_google_event_links WHERE workspace_id = $1 AND account_id = $2 AND google_id = $3", [workspace, account, id]); },
    providerConnections: async (on, workspace) =>
      (await on.query<CalendarProviderConnectionRow>(
        'SELECT * FROM calendar_provider_connections WHERE workspace_id = $1 ORDER BY created_at ASC, id COLLATE "C" ASC',
        [workspace],
      )).rows.map(calendarProviderConnectionFromRow),
    providerConnection: async (on, workspace, id) => {
      const row = (await on.query<CalendarProviderConnectionRow>(
        "SELECT * FROM calendar_provider_connections WHERE workspace_id = $1 AND id = $2",
        [workspace, id],
      )).rows[0];
      return row ? calendarProviderConnectionFromRow(row) : undefined;
    },
    putProviderConnection: async (on, record) => {
      await on.query(UPSERT_CONNECTION_SQL, calendarProviderConnectionValues(record));
    },
    removeProviderConnection: async (on, workspace, id) => {
      const res = await on.query(
        "DELETE FROM calendar_provider_connections WHERE workspace_id = $1 AND id = $2",
        [workspace, id],
      );
      return (res.rowCount ?? 0) > 0;
    },

    externalAccounts: async (on, workspace, userId) => {
      const res = userId === undefined
        ? await on.query<CalendarExternalAccountRow>(
          'SELECT * FROM calendar_external_accounts WHERE workspace_id = $1 ORDER BY created_at ASC, id COLLATE "C" ASC',
          [workspace],
        )
        : await on.query<CalendarExternalAccountRow>(
          'SELECT * FROM calendar_external_accounts WHERE workspace_id = $1 AND user_id = $2 ORDER BY created_at ASC, id COLLATE "C" ASC',
          [workspace, userId],
        );
      return res.rows.map(calendarExternalAccountFromRow);
    },
    externalAccountsByConnection: async (on, workspace, connectionId) =>
      (await on.query<CalendarExternalAccountRow>(
        'SELECT * FROM calendar_external_accounts WHERE workspace_id = $1 AND connection_id = $2 ORDER BY created_at ASC, id COLLATE "C" ASC',
        [workspace, connectionId],
      )).rows.map(calendarExternalAccountFromRow),
    externalAccount: async (on, workspace, id) => {
      const row = (await on.query<CalendarExternalAccountRow>(
        "SELECT * FROM calendar_external_accounts WHERE workspace_id = $1 AND id = $2",
        [workspace, id],
      )).rows[0];
      return row ? calendarExternalAccountFromRow(row) : undefined;
    },
    putExternalAccount: async (on, record) => {
      await on.query(UPSERT_ACCOUNT_SQL, calendarExternalAccountValues(record));
    },
    removeExternalAccount: async (on, workspace, id) => {
      const res = await on.query(
        "DELETE FROM calendar_external_accounts WHERE workspace_id = $1 AND id = $2",
        [workspace, id],
      );
      return (res.rowCount ?? 0) > 0;
    },

    externalBusySpans: async (on, workspace, userId, from, to, now) =>
      (await on.query<CalendarExternalBusyRow>(
        `SELECT * FROM calendar_external_busy_cache
         WHERE workspace_id = $1 AND user_id = $2 AND expires_at > $3 AND start_at < $4 AND end_at > $5
         ORDER BY start_at ASC, end_at ASC`,
        [workspace, userId, now, to, from],
      )).rows.map(calendarExternalBusyFromRow),
    externalBusyCountForAccount: async (on, workspace, accountId, now) => {
      const row = (await on.query<{ cnt: string | number }>(
        "SELECT COUNT(*) AS cnt FROM calendar_external_busy_cache WHERE workspace_id = $1 AND account_id = $2 AND expires_at > $3",
        [workspace, accountId, now],
      )).rows[0];
      return Number(row?.cnt ?? 0);
    },
    replaceExternalBusySpans: async (on, workspace, accountId, userId, range, spans) => {
      await on.query(
        "DELETE FROM calendar_external_busy_cache WHERE workspace_id = $1 AND account_id = $2 AND start_at < $3 AND end_at > $4",
        [workspace, accountId, range.to, range.from],
      );
      for (const span of spans) {
        if (span.endAt <= span.startAt) continue;
        await on.query(UPSERT_BUSY_SQL, calendarExternalBusyValues({ workspace, accountId, userId, ...span }));
      }
    },
    clearExternalBusyForAccount: async (on, workspace, accountId) => {
      await on.query(
        "DELETE FROM calendar_external_busy_cache WHERE workspace_id = $1 AND account_id = $2",
        [workspace, accountId],
      );
    },
    pruneExpiredBusySpans: async (on, workspace, now) => {
      const res = await on.query(
        "DELETE FROM calendar_external_busy_cache WHERE workspace_id = $1 AND expires_at <= $2",
        [workspace, now],
      );
      return res.rowCount ?? 0;
    },
  }, { joinMethods: ["googleEventLinks", "putGoogleEventLink", "removeGoogleEventLink"] });
}
