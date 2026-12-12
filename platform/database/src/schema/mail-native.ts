import type { Migration } from "./migration.ts";

/*
 * Native Apache-2.0 Rust mail engine schema (decision 0105): multi-tenant domains, mailboxes, folders/labels,
 * threads, content-addressed blob references, messages, stable drafts, attachments, durable outbound queue,
 * permanent delivery trace events, and external-client app passwords.
 *
 * Open Workspace owns all DDL migrations in `platform/database`; `open-workspace-mail` verifies the migration
 * version on startup and reads/writes these tables without maintaining a second migration runner.
 */

const coreTables = (big: string) => `
  CREATE TABLE mail_blobs (
    blob_key TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL,
    compression TEXT NOT NULL DEFAULT 'zstd',
    raw_size ${big} NOT NULL,
    stored_size ${big} NOT NULL,
    ref_count INTEGER NOT NULL DEFAULT 1,
    unreferenced_at ${big},
    created_at ${big} NOT NULL
  );
  CREATE INDEX mail_blobs_gc ON mail_blobs (unreferenced_at) WHERE unreferenced_at IS NOT NULL;

  CREATE TABLE mail_domains (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    domain TEXT NOT NULL,
    verified INTEGER NOT NULL DEFAULT 0,
    dkim_selector TEXT NOT NULL,
    dkim_alg TEXT NOT NULL DEFAULT 'ed25519',
    dkim_public_key TEXT NOT NULL,
    dkim_secret_ref TEXT NOT NULL,
    dkim_next_selector TEXT,
    dkim_next_public_key TEXT,
    dkim_next_secret_ref TEXT,
    outbound_mode TEXT NOT NULL DEFAULT 'direct',
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    UNIQUE (domain)
  );
  CREATE INDEX mail_domains_workspace ON mail_domains (workspace_id);

  CREATE TABLE mail_mailboxes (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    domain_id TEXT NOT NULL REFERENCES mail_domains (id) ON DELETE CASCADE,
    address TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    display_name TEXT NOT NULL DEFAULT '',
    text_signature TEXT NOT NULL DEFAULT '',
    vacation_json TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    modseq ${big} NOT NULL DEFAULT 1,
    quota_bytes ${big} NOT NULL DEFAULT 10737418240,
    used_bytes ${big} NOT NULL DEFAULT 0,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL
  );
  CREATE UNIQUE INDEX mail_mailboxes_active_addr ON mail_mailboxes (workspace_id, address) WHERE status = 'active';
  CREATE INDEX mail_mailboxes_workspace_addr ON mail_mailboxes (workspace_id, address);

  CREATE TABLE mail_folders (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    role TEXT,
    parent_id TEXT REFERENCES mail_folders (id) ON DELETE SET NULL,
    uid_validity INTEGER NOT NULL,
    next_uid INTEGER NOT NULL DEFAULT 1,
    total_count INTEGER NOT NULL DEFAULT 0,
    unread_count INTEGER NOT NULL DEFAULT 0,
    created_at ${big} NOT NULL,
    UNIQUE (mailbox_id, role),
    UNIQUE (mailbox_id, name)
  );
  CREATE INDEX mail_folders_mailbox ON mail_folders (workspace_id, mailbox_id);

  CREATE TABLE mail_threads (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
    subject_norm TEXT NOT NULL DEFAULT '',
    last_received_at ${big} NOT NULL,
    message_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX mail_threads_mailbox_time ON mail_threads (workspace_id, mailbox_id, last_received_at DESC);

  CREATE TABLE mail_messages (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL REFERENCES mail_threads (id) ON DELETE CASCADE,
    rfc_message_id TEXT NOT NULL,
    idempotency_key TEXT,
    in_reply_to_json TEXT NOT NULL DEFAULT '[]',
    references_json TEXT NOT NULL DEFAULT '[]',
    from_json TEXT NOT NULL,
    to_json TEXT NOT NULL DEFAULT '[]',
    cc_json TEXT NOT NULL DEFAULT '[]',
    bcc_json TEXT NOT NULL DEFAULT '[]',
    reply_to_json TEXT NOT NULL DEFAULT '[]',
    subject TEXT NOT NULL DEFAULT '',
    preview TEXT NOT NULL DEFAULT '',
    body_text TEXT NOT NULL DEFAULT '',
    received_at ${big} NOT NULL,
    sent_at ${big},
    sent_offset TEXT,
    languages_json TEXT NOT NULL DEFAULT '[]',
    has_attachment INTEGER NOT NULL DEFAULT 0,
    is_seen INTEGER NOT NULL DEFAULT 0,
    is_flagged INTEGER NOT NULL DEFAULT 0,
    is_draft INTEGER NOT NULL DEFAULT 0,
    is_answered INTEGER NOT NULL DEFAULT 0,
    ai_generated INTEGER NOT NULL DEFAULT 0,
    raw_blob_key TEXT NOT NULL REFERENCES mail_blobs (blob_key),
    raw_size ${big} NOT NULL,
    modseq ${big} NOT NULL,
    created_at ${big} NOT NULL
  );
  CREATE UNIQUE INDEX mail_messages_idem ON mail_messages (workspace_id, mailbox_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
  CREATE INDEX mail_messages_mailbox_recv ON mail_messages (workspace_id, mailbox_id, received_at DESC);
  CREATE INDEX mail_messages_thread ON mail_messages (workspace_id, mailbox_id, thread_id, received_at ASC);
  CREATE INDEX mail_messages_rfc_id ON mail_messages (workspace_id, mailbox_id, rfc_message_id);

  CREATE TABLE mail_message_folders (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
    folder_id TEXT NOT NULL REFERENCES mail_folders (id) ON DELETE CASCADE,
    message_id TEXT NOT NULL REFERENCES mail_messages (id) ON DELETE CASCADE,
    imap_uid INTEGER NOT NULL,
    added_at ${big} NOT NULL,
    PRIMARY KEY (folder_id, message_id),
    UNIQUE (folder_id, imap_uid)
  );
  CREATE INDEX mail_message_folders_msg ON mail_message_folders (workspace_id, mailbox_id, message_id);

  CREATE TABLE mail_drafts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
    rfc_message_id TEXT NOT NULL,
    from_address TEXT NOT NULL,
    to_json TEXT NOT NULL DEFAULT '[]',
    cc_json TEXT NOT NULL DEFAULT '[]',
    bcc_json TEXT NOT NULL DEFAULT '[]',
    subject TEXT NOT NULL DEFAULT '',
    body_text TEXT NOT NULL DEFAULT '',
    in_reply_to TEXT,
    references_json TEXT NOT NULL DEFAULT '[]',
    attachments_json TEXT NOT NULL DEFAULT '[]',
    headers_json TEXT NOT NULL DEFAULT '{}',
    ai_generated INTEGER NOT NULL DEFAULT 0,
    saved_at ${big} NOT NULL
  );
  CREATE INDEX mail_drafts_mailbox ON mail_drafts (workspace_id, mailbox_id, saved_at DESC);

  CREATE TABLE mail_attachments (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
    message_id TEXT NOT NULL REFERENCES mail_messages (id) ON DELETE CASCADE,
    part_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size ${big} NOT NULL,
    cid TEXT,
    is_inline INTEGER NOT NULL DEFAULT 0,
    blob_key TEXT NOT NULL REFERENCES mail_blobs (blob_key)
  );
  CREATE INDEX mail_attachments_message ON mail_attachments (workspace_id, message_id);

  CREATE TABLE mail_outbox_queue (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    send_id TEXT,
    mailbox_id TEXT REFERENCES mail_mailboxes (id) ON DELETE SET NULL,
    rfc_message_id TEXT NOT NULL,
    env_id TEXT NOT NULL,
    mail_from TEXT NOT NULL,
    rcpt_to TEXT NOT NULL,
    rcpt_domain TEXT NOT NULL,
    raw_blob_key TEXT NOT NULL REFERENCES mail_blobs (blob_key),
    state TEXT NOT NULL DEFAULT 'queued',
    attempt_count INTEGER NOT NULL DEFAULT 0,
    next_retry_at ${big} NOT NULL,
    expires_at ${big} NOT NULL,
    lease_owner TEXT,
    lease_until ${big},
    remote_host TEXT,
    last_smtp_code INTEGER,
    last_smtp_reply TEXT,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL
  );
  CREATE INDEX mail_outbox_due ON mail_outbox_queue (state, next_retry_at) WHERE state IN ('queued', 'retrying', 'sending');
  CREATE INDEX mail_outbox_env ON mail_outbox_queue (env_id, rcpt_to);
  CREATE INDEX mail_outbox_send ON mail_outbox_queue (workspace_id, send_id);

  CREATE TABLE mail_delivery_events (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    send_id TEXT,
    queue_id TEXT,
    rfc_message_id TEXT NOT NULL,
    recipient TEXT NOT NULL,
    status TEXT NOT NULL,
    smtp_code INTEGER,
    smtp_reply TEXT,
    remote_host TEXT,
    attempt INTEGER NOT NULL DEFAULT 1,
    created_at ${big} NOT NULL
  );
  CREATE INDEX mail_delivery_events_send ON mail_delivery_events (workspace_id, send_id, created_at ASC);
  CREATE INDEX mail_delivery_events_retention ON mail_delivery_events (workspace_id, created_at);

  CREATE TABLE mail_app_passwords (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    secret_hash TEXT NOT NULL,
    created_at ${big} NOT NULL,
    last_used_at ${big},
    revoked_at ${big}
  );
  CREATE INDEX mail_app_passwords_user ON mail_app_passwords (workspace_id, user_id);
  CREATE INDEX mail_app_passwords_prefix ON mail_app_passwords (prefix) WHERE revoked_at IS NULL;
`;

export const mailNativeCoreMigration: Migration = {
  id: 844,
  name: "native rust mail multi-tenant store, durable outbound queue, permanent delivery events and app passwords",
  sqlite: coreTables("INTEGER"),
  postgres: coreTables("BIGINT"),
};

export const mailNativeSearchMigration: Migration = {
  id: 845,
  name: "native mail full-text search indexes for SQLite FTS5 and PostgreSQL GIN",
  sqlite: `
    CREATE VIRTUAL TABLE mail_messages_fts USING fts5(
      subject, body_text, from_json, to_json,
      content='mail_messages', content_rowid='rowid',
      tokenize='unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER mail_messages_fts_insert AFTER INSERT ON mail_messages BEGIN
      INSERT INTO mail_messages_fts(rowid, subject, body_text, from_json, to_json)
      VALUES (new.rowid, new.subject, new.body_text, new.from_json, new.to_json);
    END;
    CREATE TRIGGER mail_messages_fts_delete AFTER DELETE ON mail_messages BEGIN
      INSERT INTO mail_messages_fts(mail_messages_fts, rowid, subject, body_text, from_json, to_json)
      VALUES ('delete', old.rowid, old.subject, old.body_text, old.from_json, old.to_json);
    END;
    CREATE TRIGGER mail_messages_fts_update AFTER UPDATE OF subject, body_text, from_json, to_json ON mail_messages BEGIN
      INSERT INTO mail_messages_fts(mail_messages_fts, rowid, subject, body_text, from_json, to_json)
      VALUES ('delete', old.rowid, old.subject, old.body_text, old.from_json, old.to_json);
      INSERT INTO mail_messages_fts(rowid, subject, body_text, from_json, to_json)
      VALUES (new.rowid, new.subject, new.body_text, new.from_json, new.to_json);
    END;
    UPDATE mail_bindings SET provider = 'native' WHERE provider NOT IN ('native', 'gmail', 'microsoft', 'imap');
    UPDATE mail_shared SET provider = 'native' WHERE provider NOT IN ('native', 'gmail', 'microsoft', 'imap');
  `,
  postgres: `
    CREATE INDEX mail_messages_search_idx ON mail_messages USING GIN (
      to_tsvector(
        'simple',
        coalesce(subject, '') || ' ' || coalesce(body_text, '') || ' ' || coalesce(from_json, '') || ' ' || coalesce(to_json, '')
      )
    );
    UPDATE mail_bindings SET provider = 'native' WHERE provider NOT IN ('native', 'gmail', 'microsoft', 'imap');
    UPDATE mail_shared SET provider = 'native' WHERE provider NOT IN ('native', 'gmail', 'microsoft', 'imap');
  `,
};

export const mailNativeMigrations: readonly Migration[] = [mailNativeCoreMigration, mailNativeSearchMigration];

/** Foreign-key topological order for `db:move` and backup copies: referenced tables come first. */
export const mailNativeTables = [
  "mail_blobs",
  "mail_domains",
  "mail_mailboxes",
  "mail_folders",
  "mail_threads",
  "mail_messages",
  "mail_message_folders",
  "mail_drafts",
  "mail_attachments",
  "mail_outbox_queue",
  "mail_delivery_events",
  "mail_app_passwords",
] as const;
