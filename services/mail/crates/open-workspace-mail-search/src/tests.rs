use super::*;
use open_workspace_mail_model::api::{
    CreateFolderRequest, CreateMailboxRequest, DomainProvisionRequest, MoveRequest,
};
use open_workspace_mail_model::events::NoopMailEventSink;
use open_workspace_mail_model::{FolderRole, MailSearchQuery, MailboxKind, OutgoingDraft};
use open_workspace_mail_store::{
    DbPool, DkimKeySealer, IngestMessageInput, LocalBlobStore, MailStore, MimeLimits,
};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Instant;
use tempfile::tempdir;
use uuid::Uuid;

fn sqlite_test_ddl() -> &'static str {
    r#"
    CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
    CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, join_policy TEXT NOT NULL DEFAULT 'invitation', created_at INTEGER NOT NULL, created_by TEXT NOT NULL);
    CREATE TABLE mail_blobs (blob_key TEXT PRIMARY KEY, sha256 TEXT NOT NULL, compression TEXT NOT NULL DEFAULT 'zstd', raw_size INTEGER NOT NULL, stored_size INTEGER NOT NULL, ref_count INTEGER NOT NULL DEFAULT 1, unreferenced_at INTEGER, created_at INTEGER NOT NULL);
    CREATE TABLE mail_domains (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, domain TEXT NOT NULL UNIQUE, verified INTEGER NOT NULL DEFAULT 0, dkim_selector TEXT NOT NULL, dkim_alg TEXT NOT NULL DEFAULT 'ed25519', dkim_public_key TEXT NOT NULL, dkim_secret_ref TEXT NOT NULL, dkim_next_selector TEXT, dkim_next_public_key TEXT, dkim_next_secret_ref TEXT, outbound_mode TEXT NOT NULL DEFAULT 'direct', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE mail_mailboxes (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, domain_id TEXT NOT NULL, address TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', display_name TEXT NOT NULL DEFAULT '', text_signature TEXT NOT NULL DEFAULT '', vacation_json TEXT, version INTEGER NOT NULL DEFAULT 1, modseq INTEGER NOT NULL DEFAULT 1, quota_bytes INTEGER NOT NULL DEFAULT 10737418240, used_bytes INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE mail_folders (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, name TEXT NOT NULL, role TEXT, parent_id TEXT, uid_validity INTEGER NOT NULL, next_uid INTEGER NOT NULL DEFAULT 1, total_count INTEGER NOT NULL DEFAULT 0, unread_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE TABLE mail_threads (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, subject_norm TEXT NOT NULL DEFAULT '', last_received_at INTEGER NOT NULL, message_count INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE mail_messages (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, thread_id TEXT NOT NULL, rfc_message_id TEXT NOT NULL, idempotency_key TEXT, in_reply_to_json TEXT NOT NULL DEFAULT '[]', references_json TEXT NOT NULL DEFAULT '[]', from_json TEXT NOT NULL, to_json TEXT NOT NULL DEFAULT '[]', cc_json TEXT NOT NULL DEFAULT '[]', bcc_json TEXT NOT NULL DEFAULT '[]', reply_to_json TEXT NOT NULL DEFAULT '[]', subject TEXT NOT NULL DEFAULT '', preview TEXT NOT NULL DEFAULT '', body_text TEXT NOT NULL DEFAULT '', received_at INTEGER NOT NULL, sent_at INTEGER, sent_offset TEXT, languages_json TEXT NOT NULL DEFAULT '[]', has_attachment INTEGER NOT NULL DEFAULT 0, is_seen INTEGER NOT NULL DEFAULT 0, is_flagged INTEGER NOT NULL DEFAULT 0, is_draft INTEGER NOT NULL DEFAULT 0, is_answered INTEGER NOT NULL DEFAULT 0, ai_generated INTEGER NOT NULL DEFAULT 0, raw_blob_key TEXT NOT NULL, raw_size INTEGER NOT NULL, modseq INTEGER NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE mail_message_folders (workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, folder_id TEXT NOT NULL, message_id TEXT NOT NULL, imap_uid INTEGER NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (folder_id, message_id), UNIQUE (folder_id, imap_uid));
    CREATE TABLE mail_drafts (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, rfc_message_id TEXT NOT NULL, from_address TEXT NOT NULL, to_json TEXT NOT NULL DEFAULT '[]', cc_json TEXT NOT NULL DEFAULT '[]', bcc_json TEXT NOT NULL DEFAULT '[]', subject TEXT NOT NULL DEFAULT '', body_text TEXT NOT NULL DEFAULT '', in_reply_to TEXT, references_json TEXT NOT NULL DEFAULT '[]', attachments_json TEXT NOT NULL DEFAULT '[]', headers_json TEXT NOT NULL DEFAULT '{}', ai_generated INTEGER NOT NULL DEFAULT 0, saved_at INTEGER NOT NULL);
    CREATE TABLE mail_attachments (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, message_id TEXT NOT NULL, part_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL, size INTEGER NOT NULL, cid TEXT, is_inline INTEGER NOT NULL DEFAULT 0, blob_key TEXT NOT NULL);
    CREATE TABLE mail_outbox_queue (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, send_id TEXT, mailbox_id TEXT, rfc_message_id TEXT NOT NULL, env_id TEXT NOT NULL, mail_from TEXT NOT NULL, rcpt_to TEXT NOT NULL, rcpt_domain TEXT NOT NULL, raw_blob_key TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', attempt_count INTEGER NOT NULL DEFAULT 0, next_retry_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, lease_owner TEXT, lease_until INTEGER, remote_host TEXT, last_smtp_code INTEGER, last_smtp_reply TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE mail_delivery_events (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, send_id TEXT, queue_id TEXT, rfc_message_id TEXT NOT NULL, recipient TEXT NOT NULL, status TEXT NOT NULL, smtp_code INTEGER, smtp_reply TEXT, remote_host TEXT, attempt INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
    CREATE TABLE mail_app_passwords (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL, prefix TEXT NOT NULL, secret_hash TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER);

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
    "#
}

async fn setup_store_with_messages() -> (Arc<MailStore>, String, tempfile::TempDir) {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("search.db");
    let db = DbPool::connect(db_path.to_str().unwrap()).await.unwrap();
    if let DbPool::Sqlite(ref pool) = db {
        sqlx::raw_sql(sqlite_test_ddl())
            .execute(pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO schema_migrations (id, name, applied_at) VALUES (845, 'mail-search', 1)",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('ws-1', 'Default', 1, 'admin')")
            .execute(pool)
            .await
            .unwrap();
    }
    let blobs = Arc::new(LocalBlobStore::new(dir.path().join("blobs")).unwrap());
    let sealer = Arc::new(DkimKeySealer::ephemeral_test());
    let store = Arc::new(MailStore::new(
        db,
        blobs,
        sealer,
        Arc::new(NoopMailEventSink),
    ));

    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "example.test".to_string(),
            dkim_selector: None,
            dkim_alg: None,
        })
        .await
        .unwrap();
    let mbx = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@example.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: None,
            quota_bytes: None,
        })
        .await
        .unwrap();

    let vip = store
        .create_label_folder(
            "ws-1",
            &mbx.id,
            &CreateFolderRequest {
                name: "VIP".to_string(),
                role: None,
                parent_id: None,
            },
        )
        .await
        .unwrap();

    let m1 = b"From: vendor@acme.test\r\nTo: alice@example.test\r\nSubject: Q4 Invoice #102\r\nMessage-ID: <m1@acme.test>\r\n\r\nPlease pay invoice 102.";
    let m2 = b"From: hr@example.test\r\nTo: alice@example.test\r\nSubject: Holiday Policy\r\nMessage-ID: <m2@example.test>\r\n\r\nUpdated policy attached.";
    let m3 = b"From: spam@bad.test\r\nTo: alice@example.test\r\nSubject: Win Invoice Prize\r\nMessage-ID: <m3@bad.test>\r\n\r\nClick here";
    let m4 = b"From: qa@example.test\r\nTo: alice@example.test\r\nSubject: MAT-01 Fast Local\r\nMessage-ID: <m4@example.test>\r\n\r\nHyphenated code MAT-01 verification.";

    store
        .ingest_message(IngestMessageInput {
            workspace_id: "ws-1".to_string(),
            mailbox_id: mbx.id.clone(),
            folder_role: Some(FolderRole::Inbox),
            folder_id: None,
            raw_bytes: m1.to_vec(),
            idempotency_key: None,
            received_at: 10_000,
            is_seen: false,
            is_flagged: false,
            is_draft: false,
            is_answered: false,
            ai_generated: false,
            label_ids: vec![vip.id.clone()],
            limits: MimeLimits::default(),
        })
        .await
        .unwrap();

    let r2 = store
        .ingest_message(IngestMessageInput {
            workspace_id: "ws-1".to_string(),
            mailbox_id: mbx.id.clone(),
            folder_role: Some(FolderRole::Inbox),
            folder_id: None,
            raw_bytes: m2.to_vec(),
            idempotency_key: None,
            received_at: 20_000,
            is_seen: false,
            is_flagged: false,
            is_draft: false,
            is_answered: false,
            ai_generated: false,
            label_ids: vec![],
            limits: MimeLimits::default(),
        })
        .await
        .unwrap();
    store
        .move_messages(
            "ws-1",
            &mbx.id,
            &MoveRequest {
                message_ids: vec![r2.message_id],
                to_folder_id: None,
                to_role: Some(FolderRole::Archive),
            },
        )
        .await
        .unwrap();

    store
        .ingest_message(IngestMessageInput {
            workspace_id: "ws-1".to_string(),
            mailbox_id: mbx.id.clone(),
            folder_role: Some(FolderRole::Spam),
            folder_id: None,
            raw_bytes: m3.to_vec(),
            idempotency_key: None,
            received_at: 30_000,
            is_seen: false,
            is_flagged: false,
            is_draft: false,
            is_answered: false,
            ai_generated: false,
            label_ids: vec![],
            limits: MimeLimits::default(),
        })
        .await
        .unwrap();

    store
        .ingest_message(IngestMessageInput {
            workspace_id: "ws-1".to_string(),
            mailbox_id: mbx.id.clone(),
            folder_role: Some(FolderRole::Inbox),
            folder_id: None,
            raw_bytes: m4.to_vec(),
            idempotency_key: None,
            received_at: 40_000,
            is_seen: false,
            is_flagged: false,
            is_draft: false,
            is_answered: false,
            ai_generated: false,
            label_ids: vec![],
            limits: MimeLimits::default(),
        })
        .await
        .unwrap();

    store
        .save_draft(
            "ws-1",
            &mbx.id,
            &OutgoingDraft {
                message_id: "draft-search-1@example.test".to_string(),
                from: "alice@example.test".to_string(),
                to: vec!["bob@example.test".to_string()],
                cc: vec![],
                bcc: vec![],
                subject: "Draft MAT-01 Roadmap".to_string(),
                text: "Pending draft body text".to_string(),
                in_reply_to: None,
                references: vec![],
                attachments: vec![],
                ai_generated: false,
                headers: BTreeMap::new(),
            },
            None,
            None,
        )
        .await
        .unwrap();

    (store, mbx.id, dir)
}

async fn verify_search_queries(backend: &dyn SearchBackend, mbx_id: &str) {
    // 1. Default inbox search excludes Spam & Archive
    let res = backend
        .search(
            "ws-1",
            mbx_id,
            &MailSearchQuery {
                folder: None,
                from: None,
                to: None,
                subject: Some("Invoice".to_string()),
                body: None,
                text: None,
                after: None,
                before: None,
                has_attachment: None,
                label: None,
                limit: 20,
                position: 0,
            },
        )
        .await
        .unwrap();
    assert_eq!(res.total, 1);
    assert_eq!(res.messages[0].from, "vendor@acme.test");

    // 2. Folder = "all" finds Archive too, still excludes Spam
    let all_res = backend
        .search(
            "ws-1",
            mbx_id,
            &MailSearchQuery {
                folder: Some("all".to_string()),
                from: None,
                to: None,
                subject: None,
                body: None,
                text: None,
                after: None,
                before: None,
                has_attachment: None,
                label: None,
                limit: 20,
                position: 0,
            },
        )
        .await
        .unwrap();
    assert_eq!(all_res.total, 3);

    // 3. FTS5 syntax injection / punctuation must not error
    let inj = backend
        .search(
            "ws-1",
            mbx_id,
            &MailSearchQuery {
                folder: Some("all".to_string()),
                from: Some("vendor@acme.test".to_string()),
                to: None,
                subject: Some("Q4 \"Invoice\" ^:()*".to_string()),
                body: None,
                text: None,
                after: None,
                before: None,
                has_attachment: None,
                label: None,
                limit: 20,
                position: 0,
            },
        )
        .await
        .unwrap();
    assert_eq!(inj.total, 1);

    // 4. Label search
    let lbl_res = backend
        .search(
            "ws-1",
            mbx_id,
            &MailSearchQuery {
                folder: None,
                from: None,
                to: None,
                subject: None,
                body: None,
                text: None,
                after: None,
                before: None,
                has_attachment: None,
                label: Some("VIP".to_string()),
                limit: 20,
                position: 0,
            },
        )
        .await
        .unwrap();
    assert_eq!(lbl_res.total, 1);

    // 5. Partial `from` match + invalid date range check
    let partial_from = backend
        .search(
            "ws-1",
            mbx_id,
            &MailSearchQuery {
                folder: Some("all".to_string()),
                from: Some("vendor".to_string()),
                to: None,
                subject: None,
                body: None,
                text: None,
                after: None,
                before: None,
                has_attachment: None,
                label: None,
                limit: 20,
                position: 0,
            },
        )
        .await
        .unwrap();
    assert_eq!(partial_from.total, 1);

    let bad_range = backend
        .search(
            "ws-1",
            mbx_id,
            &MailSearchQuery {
                folder: None,
                from: None,
                to: None,
                subject: None,
                body: None,
                text: None,
                after: Some(2),
                before: Some(1),
                has_attachment: None,
                label: None,
                limit: 20,
                position: 0,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(
        bad_range.code,
        open_workspace_mail_model::ErrorCode::InvalidInput
    );

    // 6. Hyphenated / punctuated subject & text queries ("MAT-01 Fast Local")
    let hyphen_subj = backend
        .search(
            "ws-1",
            mbx_id,
            &MailSearchQuery {
                folder: None,
                from: None,
                to: None,
                subject: Some("MAT-01 Fast Local".to_string()),
                body: None,
                text: None,
                after: None,
                before: None,
                has_attachment: None,
                label: None,
                limit: 20,
                position: 0,
            },
        )
        .await
        .unwrap();
    assert_eq!(hyphen_subj.total, 1);
    assert_eq!(hyphen_subj.messages[0].subject, "MAT-01 Fast Local");

    let hyphen_text = backend
        .search(
            "ws-1",
            mbx_id,
            &MailSearchQuery {
                folder: None,
                from: None,
                to: None,
                subject: None,
                body: None,
                text: Some("MAT-01 Fast Local".to_string()),
                after: None,
                before: None,
                has_attachment: None,
                label: None,
                limit: 20,
                position: 0,
            },
        )
        .await
        .unwrap();
    assert_eq!(hyphen_text.total, 1);
}

#[tokio::test]
async fn sqlite_fts5_and_tantivy_search_work() {
    let (store, mbx_id, _dir) = setup_store_with_messages().await;
    let db_search = DbSearchBackend::new(store.clone());
    assert_eq!(db_search.kind(), SearchBackendKind::SqliteFts5);
    verify_search_queries(&db_search, &mbx_id).await;
    verify_draft_search(&db_search, &mbx_id).await;

    #[cfg(feature = "tantivy-search")]
    {
        let tantivy = TantivySearchBackend::in_memory(store.clone()).unwrap();
        assert_eq!(tantivy.kind(), SearchBackendKind::Tantivy);
        let indexed = tantivy.rebuild_mailbox("ws-1", &mbx_id).await.unwrap();
        assert_eq!(indexed, 4);
        verify_search_queries(&tantivy, &mbx_id).await;
    }
}

async fn verify_draft_search(backend: &dyn SearchBackend, mbx_id: &str) {
    let drafts = backend
        .search(
            "ws-1",
            mbx_id,
            &MailSearchQuery {
                folder: Some("drafts".to_string()),
                from: None,
                to: Some("bob".to_string()),
                subject: Some("MAT-01".to_string()),
                body: None,
                text: None,
                after: None,
                before: None,
                has_attachment: Some(false),
                label: None,
                limit: 20,
                position: 0,
            },
        )
        .await
        .unwrap();
    assert_eq!(drafts.total, 1);
    assert_eq!(drafts.messages[0].subject, "Draft MAT-01 Roadmap");
}

#[tokio::test]
async fn benchmark_100k_messages_search_under_2s() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("bench100k.db");
    let db = DbPool::connect(db_path.to_str().unwrap()).await.unwrap();
    let pool = match db {
        DbPool::Sqlite(ref p) => p.clone(),
        _ => unreachable!(),
    };

    sqlx::raw_sql(sqlite_test_ddl())
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO schema_migrations (id, name, applied_at) VALUES (845, 'mail-search', 1)",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('ws-1', 'Default', 1, 'admin')")
        .execute(&pool)
        .await
        .unwrap();

    let blobs = Arc::new(LocalBlobStore::new(dir.path().join("blobs")).unwrap());
    let sealer = Arc::new(DkimKeySealer::ephemeral_test());
    let store = Arc::new(MailStore::new(
        db,
        blobs,
        sealer,
        Arc::new(NoopMailEventSink),
    ));

    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "bench.test".to_string(),
            dkim_selector: None,
            dkim_alg: None,
        })
        .await
        .unwrap();
    let mbx = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "bench@bench.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: None,
            quota_bytes: None,
        })
        .await
        .unwrap();
    let inbox = store
        .get_folder_by_role("ws-1", &mbx.id, FolderRole::Inbox)
        .await
        .unwrap()
        .unwrap();

    let blob = store
        .store_blob("message/rfc822", b"From: a@bench.test\r\n\r\nhello")
        .await
        .unwrap();

    // Seed 100,000 synthetic messages + thread + folder memberships efficiently in a single transaction.
    let mut tx = pool.begin().await.unwrap();
    sqlx::query(
        "INSERT INTO mail_threads (id, workspace_id, mailbox_id, subject_norm, last_received_at, message_count)
         VALUES ('t-bench', 'ws-1', $1, 'bench', 100000, 100000)",
    )
    .bind(&mbx.id)
    .execute(&mut *tx)
    .await
    .unwrap();

    for i in 0..100_000i64 {
        let mid = format!("msg-{i:06}");
        let subject = if i % 10_000 == 42 {
            format!("Quarterly Needle Audit #{i}")
        } else {
            format!("Routine Notification #{i}")
        };
        let body = if i % 10_000 == 42 {
            "Confidential quarterly needle reconciliation report."
        } else {
            "Automated workspace status digest message body."
        };
        sqlx::query(
            "INSERT INTO mail_messages (
               id, workspace_id, mailbox_id, thread_id, rfc_message_id, from_json, to_json,
               subject, preview, body_text, received_at, raw_blob_key, raw_size, modseq, created_at
             ) VALUES (
               $1, 'ws-1', $2, 't-bench', $3, '[{\"email\":\"bot@bench.test\"}]', '[{\"email\":\"bench@bench.test\"}]',
               $4, $5, $6, $7, $8, 128, $9, $7
             )",
        )
        .bind(&mid)
        .bind(&mbx.id)
        .bind(format!("{mid}@bench.test"))
        .bind(&subject)
        .bind(&subject)
        .bind(body)
        .bind(1_700_000_000_000i64 + i)
        .bind(&blob.blob_key)
        .bind(i + 1)
        .execute(&mut *tx)
        .await
        .unwrap();

        sqlx::query(
            "INSERT INTO mail_message_folders (workspace_id, mailbox_id, folder_id, message_id, imap_uid, added_at)
             VALUES ('ws-1', $1, $2, $3, $4, 1700000000000)",
        )
        .bind(&mbx.id)
        .bind(&inbox.id)
        .bind(&mid)
        .bind(i + 1)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();

    // Include the production mailbox indexes. Without them SQLite always starts at
    // FTS5 and this benchmark misses one MATCH probe per message in the count query.
    sqlx::raw_sql(
        "CREATE INDEX mail_messages_mailbox_recv ON mail_messages (workspace_id, mailbox_id, received_at DESC);
         CREATE INDEX mail_messages_thread ON mail_messages (workspace_id, mailbox_id, thread_id, received_at ASC);
         CREATE INDEX mail_messages_rfc_id ON mail_messages (workspace_id, mailbox_id, rfc_message_id);",
    )
    .execute(&pool)
    .await
    .unwrap();

    let backend = DbSearchBackend::new(store);
    let started = Instant::now();
    let res = backend
        .search(
            "ws-1",
            &mbx.id,
            &MailSearchQuery {
                folder: Some("inbox".to_string()),
                from: None,
                to: None,
                subject: None,
                body: None,
                text: Some("needle reconciliation".to_string()),
                after: None,
                before: None,
                has_attachment: None,
                label: None,
                limit: 3,
                position: 2,
            },
        )
        .await
        .unwrap();
    let elapsed = started.elapsed();
    assert_eq!(res.total, 10);
    let ids: Vec<_> = res.messages.iter().map(|msg| msg.id.as_str()).collect();
    assert_eq!(ids, ["msg-070042", "msg-060042", "msg-050042"]);
    println!("Indexed SQLite 100k search took {elapsed:?}");
    assert!(
        elapsed.as_millis() < 2_000,
        "100k FTS5 search took {:?} (must be < 2s)",
        elapsed
    );
}

#[tokio::test]
async fn postgres_gin_search_works_if_available() {
    let base_url = std::env::var("WORKSPACE_TEST_DATABASE_URL")
        .unwrap_or_else(|_| "postgres://127.0.0.1:5432/postgres".to_string());
    let admin_pool = match sqlx::postgres::PgPoolOptions::new()
        .max_connections(2)
        .acquire_timeout(std::time::Duration::from_secs(2))
        .connect(&base_url)
        .await
    {
        Ok(p) => p,
        Err(_) => return,
    };

    let temp_db = format!("mail_search_test_{}", Uuid::new_v4().simple());
    if sqlx::query(&format!("CREATE DATABASE {temp_db}"))
        .execute(&admin_pool)
        .await
        .is_err()
    {
        return;
    }
    let test_url = if let Some((prefix, _)) = base_url.rsplit_once('/') {
        format!("{prefix}/{temp_db}")
    } else {
        format!("{base_url}/{temp_db}")
    };

    let dir = tempdir().unwrap();
    let result = async {
        let db = DbPool::connect(&test_url).await.unwrap();
        if let DbPool::Postgres(ref pool) = db {
            let ddl = r#"
                CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at BIGINT NOT NULL);
                CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, join_policy TEXT NOT NULL DEFAULT 'invitation', created_at BIGINT NOT NULL, created_by TEXT NOT NULL);
                CREATE TABLE mail_blobs (blob_key TEXT PRIMARY KEY, sha256 TEXT NOT NULL, compression TEXT NOT NULL DEFAULT 'zstd', raw_size BIGINT NOT NULL, stored_size BIGINT NOT NULL, ref_count INTEGER NOT NULL DEFAULT 1, unreferenced_at BIGINT, created_at BIGINT NOT NULL);
                CREATE TABLE mail_domains (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, domain TEXT NOT NULL UNIQUE, verified INTEGER NOT NULL DEFAULT 0, dkim_selector TEXT NOT NULL, dkim_alg TEXT NOT NULL DEFAULT 'ed25519', dkim_public_key TEXT NOT NULL, dkim_secret_ref TEXT NOT NULL, dkim_next_selector TEXT, dkim_next_public_key TEXT, dkim_next_secret_ref TEXT, outbound_mode TEXT NOT NULL DEFAULT 'direct', created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL);
                CREATE TABLE mail_mailboxes (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, domain_id TEXT NOT NULL, address TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', display_name TEXT NOT NULL DEFAULT '', text_signature TEXT NOT NULL DEFAULT '', vacation_json TEXT, version INTEGER NOT NULL DEFAULT 1, modseq BIGINT NOT NULL DEFAULT 1, quota_bytes BIGINT NOT NULL DEFAULT 10737418240, used_bytes BIGINT NOT NULL DEFAULT 0, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL);
                CREATE TABLE mail_folders (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, name TEXT NOT NULL, role TEXT, parent_id TEXT, uid_validity INTEGER NOT NULL, next_uid INTEGER NOT NULL DEFAULT 1, total_count INTEGER NOT NULL DEFAULT 0, unread_count INTEGER NOT NULL DEFAULT 0, created_at BIGINT NOT NULL);
                CREATE TABLE mail_threads (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, subject_norm TEXT NOT NULL DEFAULT '', last_received_at BIGINT NOT NULL, message_count INTEGER NOT NULL DEFAULT 0);
                CREATE TABLE mail_messages (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, thread_id TEXT NOT NULL, rfc_message_id TEXT NOT NULL, idempotency_key TEXT, in_reply_to_json TEXT NOT NULL DEFAULT '[]', references_json TEXT NOT NULL DEFAULT '[]', from_json TEXT NOT NULL, to_json TEXT NOT NULL DEFAULT '[]', cc_json TEXT NOT NULL DEFAULT '[]', bcc_json TEXT NOT NULL DEFAULT '[]', reply_to_json TEXT NOT NULL DEFAULT '[]', subject TEXT NOT NULL DEFAULT '', preview TEXT NOT NULL DEFAULT '', body_text TEXT NOT NULL DEFAULT '', received_at BIGINT NOT NULL, sent_at BIGINT, sent_offset TEXT, languages_json TEXT NOT NULL DEFAULT '[]', has_attachment INTEGER NOT NULL DEFAULT 0, is_seen INTEGER NOT NULL DEFAULT 0, is_flagged INTEGER NOT NULL DEFAULT 0, is_draft INTEGER NOT NULL DEFAULT 0, is_answered INTEGER NOT NULL DEFAULT 0, ai_generated INTEGER NOT NULL DEFAULT 0, raw_blob_key TEXT NOT NULL, raw_size BIGINT NOT NULL, modseq BIGINT NOT NULL, created_at BIGINT NOT NULL);
                CREATE INDEX mail_messages_search_idx ON mail_messages USING GIN (to_tsvector('simple', coalesce(subject, '') || ' ' || coalesce(body_text, '') || ' ' || coalesce(from_json, '') || ' ' || coalesce(to_json, '')));
                CREATE TABLE mail_message_folders (workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, folder_id TEXT NOT NULL, message_id TEXT NOT NULL, imap_uid INTEGER NOT NULL, added_at BIGINT NOT NULL, PRIMARY KEY (folder_id, message_id), UNIQUE (folder_id, imap_uid));
                CREATE TABLE mail_drafts (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, rfc_message_id TEXT NOT NULL, from_address TEXT NOT NULL, to_json TEXT NOT NULL DEFAULT '[]', cc_json TEXT NOT NULL DEFAULT '[]', bcc_json TEXT NOT NULL DEFAULT '[]', subject TEXT NOT NULL DEFAULT '', body_text TEXT NOT NULL DEFAULT '', in_reply_to TEXT, references_json TEXT NOT NULL DEFAULT '[]', attachments_json TEXT NOT NULL DEFAULT '[]', headers_json TEXT NOT NULL DEFAULT '{}', ai_generated INTEGER NOT NULL DEFAULT 0, saved_at BIGINT NOT NULL);
                CREATE TABLE mail_attachments (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, message_id TEXT NOT NULL, part_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL, size BIGINT NOT NULL, cid TEXT, is_inline INTEGER NOT NULL DEFAULT 0, blob_key TEXT NOT NULL);
                CREATE TABLE mail_outbox_queue (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, send_id TEXT, mailbox_id TEXT, rfc_message_id TEXT NOT NULL, env_id TEXT NOT NULL, mail_from TEXT NOT NULL, rcpt_to TEXT NOT NULL, rcpt_domain TEXT NOT NULL, raw_blob_key TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', attempt_count INTEGER NOT NULL DEFAULT 0, next_retry_at BIGINT NOT NULL, expires_at BIGINT NOT NULL, lease_owner TEXT, lease_until BIGINT, remote_host TEXT, last_smtp_code INTEGER, last_smtp_reply TEXT, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL);
                CREATE TABLE mail_delivery_events (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, send_id TEXT, queue_id TEXT, rfc_message_id TEXT NOT NULL, recipient TEXT NOT NULL, status TEXT NOT NULL, smtp_code INTEGER, smtp_reply TEXT, remote_host TEXT, attempt INTEGER NOT NULL DEFAULT 1, created_at BIGINT NOT NULL);
                CREATE TABLE mail_app_passwords (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL, prefix TEXT NOT NULL, secret_hash TEXT NOT NULL, created_at BIGINT NOT NULL, last_used_at BIGINT, revoked_at BIGINT);
            "#;
            sqlx::raw_sql(ddl).execute(pool).await.unwrap();
            sqlx::query("INSERT INTO schema_migrations (id, name, applied_at) VALUES (845, 'mail-search', 1)").execute(pool).await.unwrap();
            sqlx::query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('ws-1', 'Default', 1, 'admin')").execute(pool).await.unwrap();
        }
        let blobs = Arc::new(LocalBlobStore::new(dir.path().join("blobs")).unwrap());
        let sealer = Arc::new(DkimKeySealer::ephemeral_test());
        let store = Arc::new(MailStore::new(db, blobs, sealer, Arc::new(NoopMailEventSink)));
        store.provision_domain(&DomainProvisionRequest { workspace_id: "ws-1".to_string(), domain: "example.test".to_string(), dkim_selector: None, dkim_alg: None }).await.unwrap();
        let mbx = store.create_mailbox(&CreateMailboxRequest { workspace_id: "ws-1".to_string(), domain_id: None, address: "alice@example.test".to_string(), kind: MailboxKind::Personal, display_name: None, quota_bytes: None }).await.unwrap();
        let vip = store.create_label_folder("ws-1", &mbx.id, &CreateFolderRequest { name: "VIP".to_string(), role: None, parent_id: None }).await.unwrap();
        let m1 = b"From: vendor@acme.test\r\nTo: alice@example.test\r\nSubject: Q4 Invoice #102\r\nMessage-ID: <m1@acme.test>\r\n\r\nPlease pay invoice 102.";
        let m2 = b"From: hr@example.test\r\nTo: alice@example.test\r\nSubject: Holiday Policy\r\nMessage-ID: <m2@example.test>\r\n\r\nUpdated policy attached.";
        let m3 = b"From: spam@bad.test\r\nTo: alice@example.test\r\nSubject: Win Invoice Prize\r\nMessage-ID: <m3@bad.test>\r\n\r\nClick here";
        let m4 = b"From: qa@example.test\r\nTo: alice@example.test\r\nSubject: MAT-01 Fast Local\r\nMessage-ID: <m4@example.test>\r\n\r\nHyphenated code MAT-01 verification.";
        store.ingest_message(IngestMessageInput { workspace_id: "ws-1".to_string(), mailbox_id: mbx.id.clone(), folder_role: Some(FolderRole::Inbox), folder_id: None, raw_bytes: m1.to_vec(), idempotency_key: None, received_at: 10_000, is_seen: false, is_flagged: false, is_draft: false, is_answered: false, ai_generated: false, label_ids: vec![vip.id], limits: MimeLimits::default() }).await.unwrap();
        let r2 = store.ingest_message(IngestMessageInput { workspace_id: "ws-1".to_string(), mailbox_id: mbx.id.clone(), folder_role: Some(FolderRole::Inbox), folder_id: None, raw_bytes: m2.to_vec(), idempotency_key: None, received_at: 20_000, is_seen: false, is_flagged: false, is_draft: false, is_answered: false, ai_generated: false, label_ids: vec![], limits: MimeLimits::default() }).await.unwrap();
        store.move_messages("ws-1", &mbx.id, &MoveRequest { message_ids: vec![r2.message_id], to_folder_id: None, to_role: Some(FolderRole::Archive) }).await.unwrap();
        store.ingest_message(IngestMessageInput { workspace_id: "ws-1".to_string(), mailbox_id: mbx.id.clone(), folder_role: Some(FolderRole::Spam), folder_id: None, raw_bytes: m3.to_vec(), idempotency_key: None, received_at: 30_000, is_seen: false, is_flagged: false, is_draft: false, is_answered: false, ai_generated: false, label_ids: vec![], limits: MimeLimits::default() }).await.unwrap();
        store.ingest_message(IngestMessageInput { workspace_id: "ws-1".to_string(), mailbox_id: mbx.id.clone(), folder_role: Some(FolderRole::Inbox), folder_id: None, raw_bytes: m4.to_vec(), idempotency_key: None, received_at: 40_000, is_seen: false, is_flagged: false, is_draft: false, is_answered: false, ai_generated: false, label_ids: vec![], limits: MimeLimits::default() }).await.unwrap();
        store.save_draft("ws-1", &mbx.id, &OutgoingDraft { message_id: "draft-search-1@example.test".to_string(), from: "alice@example.test".to_string(), to: vec!["bob@example.test".to_string()], cc: vec![], bcc: vec![], subject: "Draft MAT-01 Roadmap".to_string(), text: "Pending draft body text".to_string(), in_reply_to: None, references: vec![], attachments: vec![], ai_generated: false, headers: BTreeMap::new() }, None, None).await.unwrap();

        let backend = DbSearchBackend::new(store);
        assert_eq!(backend.kind(), SearchBackendKind::PostgresGin);
        verify_search_queries(&backend, &mbx.id).await;
        verify_draft_search(&backend, &mbx.id).await;
    }
    .await;

    let _ = sqlx::query(&format!("DROP DATABASE IF EXISTS {temp_db} WITH (FORCE)"))
        .execute(&admin_pool)
        .await;
    let () = result;
}
