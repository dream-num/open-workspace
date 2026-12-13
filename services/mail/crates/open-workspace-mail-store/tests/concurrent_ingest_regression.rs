use open_workspace_mail_mime::MimeLimits;
use open_workspace_mail_model::api::{
    CreateFolderRequest, CreateMailboxRequest, DomainProvisionRequest, FolderRecord,
};
use open_workspace_mail_model::events::NoopMailEventSink;
use open_workspace_mail_model::{FolderRole, MailboxKind};
use open_workspace_mail_store::{
    DbPool, DkimKeySealer, FlagOp, IngestMessageInput, LocalBlobStore, MailStore,
};
use sqlx::postgres::PgPoolOptions;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;
use tempfile::tempdir;
use uuid::Uuid;

fn test_ddl(big: &str) -> String {
    format!(
        r#"
        CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at {big} NOT NULL);
        INSERT INTO schema_migrations (id, name, applied_at) VALUES (845, 'mail_native_search', 1);
        CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, join_policy TEXT NOT NULL DEFAULT 'invitation', created_at {big} NOT NULL, created_by TEXT NOT NULL);
        INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('ws-1', 'Workspace 1', 'invitation', 1, 'system');
        CREATE TABLE mail_blobs (blob_key TEXT PRIMARY KEY, sha256 TEXT NOT NULL, compression TEXT NOT NULL DEFAULT 'zstd', raw_size {big} NOT NULL, stored_size {big} NOT NULL, ref_count INTEGER NOT NULL DEFAULT 1, unreferenced_at {big}, created_at {big} NOT NULL);
        CREATE TABLE mail_domains (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE, domain TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0, dkim_selector TEXT NOT NULL, dkim_alg TEXT NOT NULL DEFAULT 'ed25519', dkim_public_key TEXT NOT NULL, dkim_secret_ref TEXT NOT NULL, dkim_next_selector TEXT, dkim_next_public_key TEXT, dkim_next_secret_ref TEXT, outbound_mode TEXT NOT NULL DEFAULT 'direct', created_at {big} NOT NULL, updated_at {big} NOT NULL, UNIQUE (domain));
        CREATE TABLE mail_mailboxes (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE, domain_id TEXT NOT NULL REFERENCES mail_domains (id) ON DELETE CASCADE, address TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', display_name TEXT NOT NULL DEFAULT '', text_signature TEXT NOT NULL DEFAULT '', vacation_json TEXT, version INTEGER NOT NULL DEFAULT 1, modseq {big} NOT NULL DEFAULT 1, quota_bytes {big} NOT NULL DEFAULT 10737418240, used_bytes {big} NOT NULL DEFAULT 0, created_at {big} NOT NULL, updated_at {big} NOT NULL);
        CREATE UNIQUE INDEX mail_mailboxes_active_addr ON mail_mailboxes (workspace_id, address) WHERE status = 'active';
        CREATE TABLE mail_folders (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE, mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE, name TEXT NOT NULL, role TEXT, parent_id TEXT REFERENCES mail_folders (id) ON DELETE SET NULL, uid_validity INTEGER NOT NULL, next_uid INTEGER NOT NULL DEFAULT 1, total_count INTEGER NOT NULL DEFAULT 0, unread_count INTEGER NOT NULL DEFAULT 0, created_at {big} NOT NULL, UNIQUE (mailbox_id, role), UNIQUE (mailbox_id, name));
        CREATE TABLE mail_threads (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE, mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE, subject_norm TEXT NOT NULL DEFAULT '', last_received_at {big} NOT NULL, message_count INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE mail_messages (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE, mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE, thread_id TEXT NOT NULL REFERENCES mail_threads (id) ON DELETE CASCADE, rfc_message_id TEXT NOT NULL, idempotency_key TEXT, in_reply_to_json TEXT NOT NULL DEFAULT '[]', references_json TEXT NOT NULL DEFAULT '[]', from_json TEXT NOT NULL, to_json TEXT NOT NULL DEFAULT '[]', cc_json TEXT NOT NULL DEFAULT '[]', bcc_json TEXT NOT NULL DEFAULT '[]', reply_to_json TEXT NOT NULL DEFAULT '[]', subject TEXT NOT NULL DEFAULT '', preview TEXT NOT NULL DEFAULT '', body_text TEXT NOT NULL DEFAULT '', received_at {big} NOT NULL, sent_at {big}, sent_offset TEXT, languages_json TEXT NOT NULL DEFAULT '[]', has_attachment INTEGER NOT NULL DEFAULT 0, is_seen INTEGER NOT NULL DEFAULT 0, is_flagged INTEGER NOT NULL DEFAULT 0, is_draft INTEGER NOT NULL DEFAULT 0, is_answered INTEGER NOT NULL DEFAULT 0, ai_generated INTEGER NOT NULL DEFAULT 0, raw_blob_key TEXT NOT NULL REFERENCES mail_blobs (blob_key), raw_size {big} NOT NULL, modseq {big} NOT NULL, created_at {big} NOT NULL);
        CREATE UNIQUE INDEX mail_messages_idem ON mail_messages (workspace_id, mailbox_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
        CREATE INDEX mail_messages_rfc_id ON mail_messages (workspace_id, mailbox_id, rfc_message_id);
        CREATE TABLE mail_message_folders (workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE, mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE, folder_id TEXT NOT NULL REFERENCES mail_folders (id) ON DELETE CASCADE, message_id TEXT NOT NULL REFERENCES mail_messages (id) ON DELETE CASCADE, imap_uid INTEGER NOT NULL, added_at {big} NOT NULL, PRIMARY KEY (folder_id, message_id), UNIQUE (folder_id, imap_uid));
        CREATE TABLE mail_drafts (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE, mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE, rfc_message_id TEXT NOT NULL, from_address TEXT NOT NULL, to_json TEXT NOT NULL DEFAULT '[]', cc_json TEXT NOT NULL DEFAULT '[]', bcc_json TEXT NOT NULL DEFAULT '[]', subject TEXT NOT NULL DEFAULT '', body_text TEXT NOT NULL DEFAULT '', in_reply_to TEXT, references_json TEXT NOT NULL DEFAULT '[]', attachments_json TEXT NOT NULL DEFAULT '[]', headers_json TEXT NOT NULL DEFAULT '{{}}', ai_generated INTEGER NOT NULL DEFAULT 0, saved_at {big} NOT NULL);
        CREATE TABLE mail_attachments (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE, mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE, message_id TEXT NOT NULL REFERENCES mail_messages (id) ON DELETE CASCADE, part_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL, size {big} NOT NULL, cid TEXT, is_inline INTEGER NOT NULL DEFAULT 0, blob_key TEXT NOT NULL REFERENCES mail_blobs (blob_key));
        "#
    )
}

async fn assert_blob_refs(store: &MailStore) {
    let sql = "SELECT COUNT(*) FROM mail_blobs b WHERE b.ref_count <>
        (SELECT COUNT(*) FROM mail_messages WHERE raw_blob_key = b.blob_key) +
        (SELECT COUNT(*) FROM mail_attachments WHERE blob_key = b.blob_key)
        OR (b.ref_count = 0) <> (b.unreferenced_at IS NOT NULL)";
    let mismatches: i64 = match store.db() {
        DbPool::Sqlite(pool) => sqlx::query_scalar(sql).fetch_one(pool).await.unwrap(),
        DbPool::Postgres(pool) => sqlx::query_scalar(sql).fetch_one(pool).await.unwrap(),
    };
    assert_eq!(mismatches, 0, "raw and attachment references must balance");
}

async fn assert_counts(store: &MailStore, folders: &[&FolderRecord], total: i64, unread: i64) {
    for folder in folders {
        let actual = store
            .get_folder_by_id("ws-1", &folder.mailbox_id, &folder.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            (actual.total_count, actual.unread_count, actual.next_uid),
            (total, unread, folder.next_uid + total),
            "{}",
            folder.name
        );
    }
}

async fn assert_thread_stats(store: &MailStore) {
    // Compare the materialized counts and dates with the messages after each
    // write. A rolled-back insert must not leave an empty thread either.
    let sql = "SELECT COUNT(*) FROM mail_threads t WHERE t.message_count = 0
        OR t.message_count <> (SELECT COUNT(*) FROM mail_messages m WHERE m.thread_id = t.id)
        OR t.last_received_at <> (SELECT MAX(m.received_at) FROM mail_messages m WHERE m.thread_id = t.id)";
    let mismatches: i64 = match store.db() {
        DbPool::Sqlite(pool) => sqlx::query_scalar(sql).fetch_one(pool).await.unwrap(),
        DbPool::Postgres(pool) => sqlx::query_scalar(sql).fetch_one(pool).await.unwrap(),
    };
    assert_eq!(mismatches, 0, "thread metadata must match its messages");
}

async fn assert_thread_merge(store: &MailStore, mut input: IngestMessageInput) {
    input.idempotency_key = None;
    input.label_ids.clear();
    let mut threads = Vec::new();
    // Deliver a reply before its parent, then bridge two existing threads.
    // The final reply has the oldest date and must not move the thread back.
    for (id, refs, offset) in [
        ("reply", "<parent@ext.test>", 30),
        ("other", "", 20),
        ("parent", "", 10),
        ("bridge", "<parent@ext.test> <other@ext.test>", 0),
    ] {
        input.raw_bytes = format!(
            "From: sender@ext.test\r\nMessage-ID: <{id}@ext.test>\r\nSubject: {id}\r\nReferences: {refs}\r\n\r\nBody\r\n"
        ).into_bytes();
        input.received_at = 1_700_000_000_000 + offset;
        let added = store.ingest_message(input.clone()).await.unwrap();
        assert!(!added.duplicate);
        threads.push(added.thread_id);
        assert_thread_stats(store).await;
    }
    assert_ne!(threads[0], threads[1]);
    assert_eq!(threads[0], threads[2]);
    assert_eq!(threads[0], threads[3]);
    let merged = store
        .get_thread("ws-1", &input.mailbox_id, &threads[0], false)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(merged.messages.len(), 4);
}

async fn assert_concurrent_ingest_idempotent(
    store: Arc<MailStore>,
    mailbox_id: &str,
    idempotency_key: Option<&str>,
    rfc_id: &str,
) {
    let raw = format!(
        "From: sender@ext.test\r\nTo: alice@conc.test\r\nSubject: Concurrent Idempotency\r\nMessage-ID: <{rfc_id}>\r\n\r\nBody\r\n"
    )
    .into_bytes();

    let inbox = store
        .get_folder_by_role("ws-1", mailbox_id, FolderRole::Inbox)
        .await
        .unwrap()
        .unwrap();
    let label = store
        .create_label_folder(
            "ws-1",
            mailbox_id,
            &CreateFolderRequest {
                name: "Receipts".into(),
                role: None,
                parent_id: None,
            },
        )
        .await
        .unwrap();
    let mut input = IngestMessageInput {
        workspace_id: "ws-1".to_string(),
        mailbox_id: mailbox_id.to_string(),
        folder_role: Some(FolderRole::Inbox),
        folder_id: None,
        raw_bytes: raw,
        idempotency_key: idempotency_key.map(str::to_string),
        received_at: 1_700_000_000_000,
        is_seen: false,
        is_flagged: false,
        is_draft: false,
        is_answered: false,
        ai_generated: false,
        label_ids: vec![label.id.clone(), inbox.id.clone(), label.id.clone()],
        limits: MimeLimits::default(),
    };

    let mut handles = Vec::with_capacity(8);
    for _ in 0..8 {
        let st = store.clone();
        let message = input.clone();
        handles.push(tokio::spawn(
            async move { st.ingest_message(message).await },
        ));
    }

    let mut inserted = 0usize;
    let mut duplicates = 0usize;
    let mut errors = Vec::new();
    for h in handles {
        match h.await.unwrap() {
            Ok(res) if res.duplicate => duplicates += 1,
            Ok(_) => inserted += 1,
            Err(e) => errors.push(format!("{:?}: {}", e.code, e.message)),
        }
    }

    assert!(
        errors.is_empty(),
        "concurrent ingest_message produced errors: {errors:?}"
    );
    assert_eq!(inserted, 1, "expected exactly 1 primary insert");
    assert_eq!(duplicates, 7, "expected 7 duplicate responses");
    let page = store
        .list_messages("ws-1", mailbox_id, Some("inbox"), None, None, 50, 0)
        .await
        .unwrap();
    assert_eq!(page.total, 1, "expected exactly 1 stored message in INBOX");
    let folders = [&inbox, &label];
    assert_counts(&store, &folders, 1, 1).await;
    assert_blob_refs(&store).await;

    // Fail after linking the primary folder and label. Retrying the same
    // message without the missing label must use the rolled-back UIDs.
    input.raw_bytes = concat!(
        "From: sender@ext.test\r\nMessage-ID: <seen@ext.test>\r\n",
        "Content-Type: multipart/mixed; boundary=test\r\n\r\n",
        "--test\r\nContent-Type: text/plain\r\n\r\nSeen\r\n",
        "--test\r\nContent-Type: application/octet-stream\r\n",
        "Content-Disposition: attachment; filename=a.bin\r\n",
        "Content-Transfer-Encoding: base64\r\n\r\nAAEC\r\n--test--\r\n",
    )
    .as_bytes()
    .to_vec();
    input.idempotency_key = None;
    input.is_seen = true;
    input.label_ids.push("missing".into());
    assert!(store.ingest_message(input.clone()).await.is_err());
    assert_counts(&store, &folders, 1, 1).await;
    assert_blob_refs(&store).await;
    input.label_ids.pop();
    assert_thread_stats(&store).await;
    let added = store.ingest_message(input.clone()).await.unwrap();
    assert_eq!(added.imap_uid, inbox.next_uid + 1);
    assert_blob_refs(&store).await;
    assert_counts(&store, &folders, 2, 1).await;

    // Flags belong to the message, so changing one membership affects both counts.
    let seen = ["\\Seen".to_string()];
    store
        .imap_store_flags(
            "ws-1",
            mailbox_id,
            &label.id,
            &[label.next_uid],
            FlagOp::Add,
            &seen,
        )
        .await
        .unwrap();
    assert_counts(&store, &folders, 2, 0).await;
    store
        .imap_store_flags(
            "ws-1",
            mailbox_id,
            &inbox.id,
            &[added.imap_uid],
            FlagOp::Remove,
            &seen,
        )
        .await
        .unwrap();
    assert_counts(&store, &folders, 2, 1).await;
    assert_thread_merge(&store, input).await;
}

#[tokio::test]
async fn concurrent_ingest_message_is_idempotent_on_sqlite() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("conc.sqlite");
    {
        let opts = SqliteConnectOptions::from_str(&format!("sqlite://{}", db_path.display()))
            .unwrap()
            .create_if_missing(true)
            .foreign_keys(true);
        let pool = SqlitePoolOptions::new().connect_with(opts).await.unwrap();
        sqlx::raw_sql(&test_ddl("INTEGER"))
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;
    }

    let db = DbPool::connect(db_path.to_str().unwrap()).await.unwrap();
    let blobs = Arc::new(LocalBlobStore::new(dir.path().join("blobs")).unwrap());
    let store = Arc::new(MailStore::new(
        db,
        blobs,
        Arc::new(DkimKeySealer::ephemeral_test()),
        Arc::new(NoopMailEventSink),
    ));
    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "conc.test".to_string(),
            dkim_selector: None,
            dkim_alg: None,
        })
        .await
        .unwrap();
    let mbx_idem = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "idem@conc.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: None,
            quota_bytes: None,
        })
        .await
        .unwrap();
    let mbx_rfc = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "rfc@conc.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: None,
            quota_bytes: None,
        })
        .await
        .unwrap();

    assert_concurrent_ingest_idempotent(
        store.clone(),
        &mbx_idem.id,
        Some("conc-idem-key"),
        "conc-idem@ext.test",
    )
    .await;
    assert_concurrent_ingest_idempotent(store, &mbx_rfc.id, None, "conc-rfc@ext.test").await;
}

#[tokio::test]
async fn concurrent_ingest_message_is_idempotent_on_postgres() {
    let mut candidates = Vec::new();
    if let Ok(u) = std::env::var("WORKSPACE_TEST_DATABASE_URL") {
        if !u.trim().is_empty() {
            candidates.push(u.trim().to_string());
        }
    }
    candidates.push("postgres://127.0.0.1:5432/postgres".to_string());
    if let Ok(user) = std::env::var("USER") {
        if !user.trim().is_empty() {
            candidates.push(format!(
                "postgres://{}@127.0.0.1:5432/postgres",
                user.trim()
            ));
        }
    }

    let mut admin = None;
    for url in candidates {
        if let Ok(pool) = PgPoolOptions::new()
            .max_connections(2)
            .acquire_timeout(Duration::from_secs(2))
            .connect(&url)
            .await
        {
            admin = Some((url, pool));
            break;
        }
    }
    let Some((base_url, admin_pool)) = admin else {
        eprintln!("Skipping postgres concurrent_ingest_message test: PostgreSQL unavailable");
        return;
    };

    let tmp_db = format!("mail_conc_reg_{}", Uuid::new_v4().simple());
    sqlx::query(&format!("CREATE DATABASE {tmp_db}"))
        .execute(&admin_pool)
        .await
        .unwrap();
    let pg_url = format!("{}/{tmp_db}", base_url.rsplit_once('/').unwrap().0);

    let outcome = async move {
        {
            let p = PgPoolOptions::new()
                .max_connections(4)
                .connect(&pg_url)
                .await
                .unwrap();
            sqlx::raw_sql(&test_ddl("BIGINT"))
                .execute(&p)
                .await
                .unwrap();
            p.close().await;
        }

        let dir = tempdir().unwrap();
        let db = DbPool::connect(&pg_url).await.unwrap();
        let blobs = Arc::new(LocalBlobStore::new(dir.path().join("pgblobs")).unwrap());
        let store = Arc::new(MailStore::new(
            db.clone(),
            blobs,
            Arc::new(DkimKeySealer::ephemeral_test()),
            Arc::new(NoopMailEventSink),
        ));
        store
            .provision_domain(&DomainProvisionRequest {
                workspace_id: "ws-1".to_string(),
                domain: "conc.test".to_string(),
                dkim_selector: None,
                dkim_alg: None,
            })
            .await
            .unwrap();
        let mbx_idem = store
            .create_mailbox(&CreateMailboxRequest {
                workspace_id: "ws-1".to_string(),
                domain_id: None,
                address: "idem@conc.test".to_string(),
                kind: MailboxKind::Personal,
                display_name: None,
                quota_bytes: None,
            })
            .await
            .unwrap();
        let mbx_rfc = store
            .create_mailbox(&CreateMailboxRequest {
                workspace_id: "ws-1".to_string(),
                domain_id: None,
                address: "rfc@conc.test".to_string(),
                kind: MailboxKind::Personal,
                display_name: None,
                quota_bytes: None,
            })
            .await
            .unwrap();

        assert_concurrent_ingest_idempotent(
            store.clone(),
            &mbx_idem.id,
            Some("conc-idem-key"),
            "conc-idem@ext.test",
        )
        .await;
        assert_concurrent_ingest_idempotent(store.clone(), &mbx_rfc.id, None, "conc-rfc@ext.test")
            .await;

        drop(store);
        if let DbPool::Postgres(p) = db {
            p.close().await;
        }
    };

    let handle = tokio::spawn(outcome);
    let caught = handle.await;
    let _ = sqlx::query(&format!("DROP DATABASE IF EXISTS {tmp_db} WITH (FORCE)"))
        .execute(&admin_pool)
        .await;
    if let Err(join_err) = caught {
        if join_err.is_panic() {
            std::panic::resume_unwind(join_err.into_panic());
        }
        panic!("postgres concurrent test task failed: {join_err}");
    }
}
