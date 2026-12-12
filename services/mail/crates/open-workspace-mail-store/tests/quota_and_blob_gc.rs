//! Clean-room storage quota enforcement, shared SHA-256 blob refcount, and
//! concurrent GC vs. re-ingest safety tests.

use open_workspace_mail_mime::MimeLimits;
use open_workspace_mail_model::api::{CreateMailboxRequest, DomainProvisionRequest, MoveRequest};
use open_workspace_mail_model::events::NoopMailEventSink;
use open_workspace_mail_model::{ErrorCode, FolderRole, MailboxKind};
use open_workspace_mail_store::blob::LocalBlobStore;
use open_workspace_mail_store::db::DbPool;
use open_workspace_mail_store::dkim::DkimKeySealer;
use open_workspace_mail_store::repo::messages::IngestMessageInput;
use open_workspace_mail_store::{MailStore, BLOB_GC_GRACE_MS};
use std::sync::Arc;
use tempfile::TempDir;

fn test_schema_ddl(big: &str) -> String {
    format!(
        r#"
CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    join_policy TEXT NOT NULL DEFAULT 'invitation',
    created_at {big} NOT NULL,
    created_by TEXT NOT NULL
);
CREATE TABLE mail_blobs (
    blob_key TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL,
    compression TEXT NOT NULL DEFAULT 'zstd',
    raw_size {big} NOT NULL,
    stored_size {big} NOT NULL,
    ref_count INTEGER NOT NULL DEFAULT 1,
    unreferenced_at {big},
    created_at {big} NOT NULL
);
CREATE TABLE mail_domains (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    domain TEXT NOT NULL UNIQUE,
    verified INTEGER NOT NULL DEFAULT 0,
    dkim_selector TEXT NOT NULL,
    dkim_alg TEXT NOT NULL DEFAULT 'ed25519',
    dkim_public_key TEXT NOT NULL,
    dkim_secret_ref TEXT NOT NULL,
    dkim_next_selector TEXT,
    dkim_next_public_key TEXT,
    dkim_next_secret_ref TEXT,
    outbound_mode TEXT NOT NULL DEFAULT 'direct',
    created_at {big} NOT NULL,
    updated_at {big} NOT NULL
);
CREATE TABLE mail_mailboxes (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    domain_id TEXT NOT NULL,
    address TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    display_name TEXT NOT NULL DEFAULT '',
    text_signature TEXT NOT NULL DEFAULT '',
    vacation_json TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    modseq {big} NOT NULL DEFAULT 1,
    quota_bytes {big} NOT NULL DEFAULT 10737418240,
    used_bytes {big} NOT NULL DEFAULT 0,
    created_at {big} NOT NULL,
    updated_at {big} NOT NULL
);
CREATE TABLE mail_folders (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT,
    parent_id TEXT,
    uid_validity INTEGER NOT NULL,
    next_uid INTEGER NOT NULL DEFAULT 1,
    total_count INTEGER NOT NULL DEFAULT 0,
    unread_count INTEGER NOT NULL DEFAULT 0,
    created_at {big} NOT NULL,
    UNIQUE (mailbox_id, role),
    UNIQUE (mailbox_id, name)
);
CREATE TABLE mail_threads (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    subject_norm TEXT NOT NULL DEFAULT '',
    last_received_at {big} NOT NULL,
    message_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE mail_messages (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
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
    received_at {big} NOT NULL,
    sent_at {big},
    sent_offset TEXT,
    languages_json TEXT NOT NULL DEFAULT '[]',
    has_attachment INTEGER NOT NULL DEFAULT 0,
    is_seen INTEGER NOT NULL DEFAULT 0,
    is_flagged INTEGER NOT NULL DEFAULT 0,
    is_draft INTEGER NOT NULL DEFAULT 0,
    is_answered INTEGER NOT NULL DEFAULT 0,
    ai_generated INTEGER NOT NULL DEFAULT 0,
    raw_blob_key TEXT NOT NULL,
    raw_size {big} NOT NULL,
    modseq {big} NOT NULL,
    created_at {big} NOT NULL
);
CREATE TABLE mail_message_folders (
    workspace_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    folder_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    imap_uid INTEGER NOT NULL,
    added_at {big} NOT NULL,
    PRIMARY KEY (folder_id, message_id),
    UNIQUE (folder_id, imap_uid)
);
CREATE TABLE mail_labels (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    name TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '',
    created_at {big} NOT NULL,
    UNIQUE (mailbox_id, name)
);
CREATE TABLE mail_message_labels (
    workspace_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    label_id TEXT NOT NULL,
    PRIMARY KEY (message_id, label_id)
);
CREATE TABLE mail_drafts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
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
    headers_json TEXT NOT NULL DEFAULT '{{}}',
    ai_generated INTEGER NOT NULL DEFAULT 0,
    saved_at {big} NOT NULL
);
CREATE TABLE mail_attachments (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    part_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size {big} NOT NULL,
    cid TEXT,
    is_inline INTEGER NOT NULL DEFAULT 0,
    blob_key TEXT NOT NULL
);
"#
    )
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn ingest_input(mailbox_id: &str, raw_bytes: Vec<u8>, received_at: i64) -> IngestMessageInput {
    IngestMessageInput {
        workspace_id: "ws-1".to_string(),
        mailbox_id: mailbox_id.to_string(),
        folder_role: Some(FolderRole::Inbox),
        folder_id: None,
        raw_bytes,
        idempotency_key: None,
        received_at,
        is_seen: false,
        is_flagged: false,
        is_draft: false,
        is_answered: false,
        ai_generated: false,
        label_ids: vec![],
        limits: MimeLimits::default(),
    }
}

async fn setup_store() -> (TempDir, Arc<MailStore>, DbPool) {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("mail.db");
    let db_url = format!("sqlite://{}?mode=rwc", db_path.display());
    let db = DbPool::connect(&db_url).await.unwrap();
    if let DbPool::Sqlite(ref pool) = db {
        sqlx::raw_sql(&test_schema_ddl("INTEGER"))
            .execute(pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('ws-1', 'WS', 'invitation', 1, 'u1')",
        )
        .execute(pool)
        .await
        .unwrap();
    }
    let blobs = Arc::new(LocalBlobStore::new(dir.path().join("blobs")).unwrap());
    let sealer = Arc::new(DkimKeySealer::new([0x5Au8; 32], true));
    let store = Arc::new(MailStore::new(
        db.clone(),
        blobs,
        sealer,
        Arc::new(NoopMailEventSink),
    ));
    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "quota.test".to_string(),
            dkim_selector: Some("s1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .await
        .unwrap();
    (dir, store, db)
}

fn build_multipart_raw(msg_id: &str, body: &str, att_b64: &str) -> Vec<u8> {
    format!(
        "From: sender@quota.test\r\n\
         To: rcpt@quota.test\r\n\
         Subject: Shared Payload\r\n\
         Date: Sat, 12 Dec 2026 12:00:00 +0000\r\n\
         Message-ID: <{msg_id}@quota.test>\r\n\
         MIME-Version: 1.0\r\n\
         Content-Type: multipart/mixed; boundary=\"bnd-gc\"\r\n\
         \r\n\
         --bnd-gc\r\n\
         Content-Type: text/plain; charset=utf-8\r\n\
         \r\n\
         {body}\r\n\
         --bnd-gc\r\n\
         Content-Type: application/octet-stream; name=\"payload.bin\"\r\n\
         Content-Disposition: attachment; filename=\"payload.bin\"\r\n\
         Content-Transfer-Encoding: base64\r\n\
         \r\n\
         {att_b64}\r\n\
         --bnd-gc--\r\n"
    )
    .into_bytes()
}

#[tokio::test]
async fn mailbox_quota_hard_limit_move_accounting_and_expunge_recovery() {
    let (_dir, store, _db) = setup_store().await;
    let mbx = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@quota.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("Alice".to_string()),
            quota_bytes: Some(2500),
        })
        .await
        .unwrap();

    let raw1 = format!(
        "From: a@quota.test\r\nTo: alice@quota.test\r\nSubject: First\r\nMessage-ID: <q1@quota.test>\r\n\r\n{}\r\n",
        "A".repeat(1100)
    )
    .into_bytes();
    let r1 = store
        .ingest_message(ingest_input(&mbx.id, raw1.clone(), 1_700_000_000_000))
        .await
        .unwrap();

    let after1 = store
        .get_mailbox_by_id("ws-1", &mbx.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after1.used_bytes, raw1.len() as i64);

    // Moving a message across folders must NOT double-count used_bytes.
    store
        .move_messages(
            "ws-1",
            &mbx.id,
            &MoveRequest {
                message_ids: vec![r1.message_id.clone()],
                to_folder_id: None,
                to_role: Some(FolderRole::Archive),
            },
        )
        .await
        .unwrap();
    let after_move = store
        .get_mailbox_by_id("ws-1", &mbx.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        after_move.used_bytes,
        raw1.len() as i64,
        "moving message must preserve exact used_bytes"
    );

    // Ingesting a second message pushing total > 2500 bytes must fail with Forbidden (quota)
    // and roll back blob refcounts so no orphan ref remains.
    let raw2 = format!(
        "From: b@quota.test\r\nTo: alice@quota.test\r\nSubject: Second\r\nMessage-ID: <q2@quota.test>\r\n\r\n{}\r\n",
        "B".repeat(1700)
    )
    .into_bytes();
    let err = store
        .ingest_message(ingest_input(&mbx.id, raw2.clone(), 1_700_000_001_000))
        .await
        .expect_err("over-quota ingest must fail");
    assert_eq!(err.code, ErrorCode::Forbidden);
    assert!(err.message.to_ascii_lowercase().contains("quota"));

    let after_reject = store
        .get_mailbox_by_id("ws-1", &mbx.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after_reject.used_bytes, raw1.len() as i64);

    // Expunging msg 1 from Archive frees used_bytes back to 0.
    let folders = store.list_folders("ws-1", &mbx.id).await.unwrap();
    let archive_id = folders
        .iter()
        .find(|f| f.role == Some(FolderRole::Archive))
        .unwrap()
        .id
        .clone();
    store
        .expunge_folder("ws-1", &mbx.id, &archive_id, &[r1.message_id])
        .await
        .unwrap();
    let after_expunge = store
        .get_mailbox_by_id("ws-1", &mbx.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after_expunge.used_bytes, 0);

    // Retrying msg 2 now succeeds and reads back intact.
    let r2 = store
        .ingest_message(ingest_input(&mbx.id, raw2.clone(), 1_700_000_002_000))
        .await
        .unwrap();
    let after2 = store
        .get_mailbox_by_id("ws-1", &mbx.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after2.used_bytes, raw2.len() as i64);
    let fetched = store
        .get_raw_message("ws-1", &mbx.id, &r2.message_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(fetched.as_ref(), raw2.as_slice());
}

#[tokio::test]
async fn shared_blob_refcount_across_mailboxes_and_gc_grace_period() {
    let (_dir, store, db) = setup_store().await;
    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@quota.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: None,
            quota_bytes: None,
        })
        .await
        .unwrap();
    let bob = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "bob@quota.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: None,
            quota_bytes: None,
        })
        .await
        .unwrap();

    // High-entropy attachment bytes shared verbatim across both mailboxes.
    let att_bytes: Vec<u8> = (0..4096u32).map(|i| ((i * 73 + 19) % 251) as u8).collect();
    let att_b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &att_bytes);
    let shared_raw = build_multipart_raw("shared-01", "Shared newsletter body", &att_b64);

    let a_msg = store
        .ingest_message(ingest_input(
            &alice.id,
            shared_raw.clone(),
            1_700_000_010_000,
        ))
        .await
        .unwrap();
    let b_msg = store
        .ingest_message(ingest_input(&bob.id, shared_raw.clone(), 1_700_000_010_000))
        .await
        .unwrap();

    // Confirm deduplication: exactly 2 rows in mail_blobs (raw + attachment), each ref_count == 2.
    let DbPool::Sqlite(ref pool) = db else {
        unreachable!()
    };
    let counts: Vec<(String, i64)> =
        sqlx::query_as("SELECT blob_key, ref_count FROM mail_blobs ORDER BY blob_key")
            .fetch_all(pool)
            .await
            .unwrap();
    assert_eq!(counts.len(), 2, "expected 2 deduplicated blobs: {counts:?}");
    assert!(
        counts.iter().all(|(_, rc)| *rc == 2),
        "each shared blob must have ref_count == 2: {counts:?}"
    );

    // Alice expunges her copy -> ref_count drops to 1; aggressive GC sweep deletes 0 blobs.
    let a_inbox = store
        .list_folders("ws-1", &alice.id)
        .await
        .unwrap()
        .into_iter()
        .find(|f| f.role == Some(FolderRole::Inbox))
        .unwrap()
        .id;
    store
        .expunge_folder("ws-1", &alice.id, &a_inbox, &[a_msg.message_id])
        .await
        .unwrap();

    let far_future = now_ms() + BLOB_GC_GRACE_MS * 10;
    let swept = store
        .gc_sweep_unreferenced(far_future, BLOB_GC_GRACE_MS)
        .await
        .unwrap();
    assert_eq!(swept, 0, "GC must not delete blobs still referenced by Bob");

    // Bob's raw message and attachment bytes remain 100% readable and intact.
    let bob_raw = store
        .get_raw_message("ws-1", &bob.id, &b_msg.message_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(bob_raw.as_ref(), shared_raw.as_slice());
    let bob_detail = store
        .get_message("ws-1", &bob.id, &b_msg.message_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(bob_detail.attachments.len(), 1);
    let att_key: String =
        sqlx::query_scalar("SELECT blob_key FROM mail_attachments WHERE message_id = $1")
            .bind(&b_msg.message_id)
            .fetch_one(pool)
            .await
            .unwrap();
    let (bob_att, _) = store.get_blob_raw(&att_key).await.unwrap();
    assert_eq!(bob_att.as_ref(), att_bytes.as_slice());

    // Bob expunges -> ref_count drops to 0. Sweep inside grace deletes 0; after grace deletes 2.
    let b_inbox = store
        .list_folders("ws-1", &bob.id)
        .await
        .unwrap()
        .into_iter()
        .find(|f| f.role == Some(FolderRole::Inbox))
        .unwrap()
        .id;
    store
        .expunge_folder("ws-1", &bob.id, &b_inbox, &[b_msg.message_id])
        .await
        .unwrap();

    let inside_grace = store
        .gc_sweep_unreferenced(now_ms() + 1_000, BLOB_GC_GRACE_MS)
        .await
        .unwrap();
    assert_eq!(inside_grace, 0, "GC must honor grace period");

    let after_grace = store
        .gc_sweep_unreferenced(now_ms() + BLOB_GC_GRACE_MS + 60_000, BLOB_GC_GRACE_MS)
        .await
        .unwrap();
    assert_eq!(
        after_grace, 2,
        "GC must sweep both unreferenced blobs after grace"
    );

    let remaining_rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM mail_blobs")
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(remaining_rows, 0);
}

#[tokio::test]
async fn concurrent_gc_sweep_and_same_sha256_reingest_never_loses_data() {
    let (_dir, store, db) = setup_store().await;
    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice-race@quota.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: None,
            quota_bytes: None,
        })
        .await
        .unwrap();
    let bob = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "bob-race@quota.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: None,
            quota_bytes: None,
        })
        .await
        .unwrap();

    let a_inbox = store
        .list_folders("ws-1", &alice.id)
        .await
        .unwrap()
        .into_iter()
        .find(|f| f.role == Some(FolderRole::Inbox))
        .unwrap()
        .id;
    let b_inbox = store
        .list_folders("ws-1", &bob.id)
        .await
        .unwrap()
        .into_iter()
        .find(|f| f.role == Some(FolderRole::Inbox))
        .unwrap()
        .id;

    let DbPool::Sqlite(ref pool) = db else {
        unreachable!()
    };

    for round in 0..25u32 {
        let att_bytes: Vec<u8> = (0..1024u32)
            .map(|i| ((i + round * 17) % 251) as u8)
            .collect();
        let att_b64 =
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &att_bytes);
        let raw = build_multipart_raw(
            &format!("race-{round}"),
            &format!("Round {round}"),
            &att_b64,
        );

        // 1. Ingest into Alice, then expunge so both blobs reach ref_count = 0.
        let m_a = store
            .ingest_message(ingest_input(
                &alice.id,
                raw.clone(),
                1_700_000_100_000 + round as i64,
            ))
            .await
            .unwrap();
        store
            .expunge_folder("ws-1", &alice.id, &a_inbox, &[m_a.message_id])
            .await
            .unwrap();

        // 2. Backdate unreferenced_at so GC is immediately eligible to collect.
        sqlx::query("UPDATE mail_blobs SET unreferenced_at = 1 WHERE ref_count = 0")
            .execute(pool)
            .await
            .unwrap();

        // 3. Race GC sweep directly against concurrent re-ingest of the IDENTICAL SHA-256 bytes!
        let s_gc = store.clone();
        let s_in = store.clone();
        let bob_id = bob.id.clone();
        let raw_clone = raw.clone();

        let (gc_res, ingest_res) = tokio::join!(
            tokio::spawn(async move { s_gc.gc_sweep_unreferenced(10_000_000_000, 1_000).await }),
            tokio::spawn(async move {
                s_in.ingest_message(ingest_input(
                    &bob_id,
                    raw_clone,
                    1_700_000_200_000 + round as i64,
                ))
                .await
            })
        );

        gc_res.unwrap().expect("GC sweep must not fail");
        let m_b = ingest_res.unwrap().expect("re-ingest must succeed");

        // 4. Regardless of which task won the race, Bob's raw message & attachment MUST be readable!
        let read_raw = store
            .get_raw_message("ws-1", &bob.id, &m_b.message_id)
            .await
            .expect("raw blob must survive GC/re-ingest race")
            .expect("message must exist");
        assert_eq!(
            read_raw.as_ref(),
            raw.as_slice(),
            "round {round} raw mismatch"
        );

        let att_key: String =
            sqlx::query_scalar("SELECT blob_key FROM mail_attachments WHERE message_id = $1")
                .bind(&m_b.message_id)
                .fetch_one(pool)
                .await
                .unwrap();
        let (read_att, _) = store
            .get_blob_raw(&att_key)
            .await
            .expect("attachment blob must survive GC/re-ingest race");
        assert_eq!(
            read_att.as_ref(),
            att_bytes.as_slice(),
            "round {round} attachment mismatch"
        );

        // Clean up Bob's message for the next round.
        store
            .expunge_folder("ws-1", &bob.id, &b_inbox, &[m_b.message_id])
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn postgres_concurrent_gc_sweep_and_reingest_if_available() {
    let Ok(base_url) = std::env::var("WORKSPACE_TEST_DATABASE_URL") else {
        return;
    };
    let admin_pool = match sqlx::postgres::PgPoolOptions::new()
        .max_connections(2)
        .acquire_timeout(std::time::Duration::from_secs(2))
        .connect(&base_url)
        .await
    {
        Ok(p) => p,
        Err(_) => return,
    };

    let temp_db = format!("mail_gc_race_{}", uuid::Uuid::new_v4().simple());
    if sqlx::query(&format!("CREATE DATABASE {temp_db}"))
        .execute(&admin_pool)
        .await
        .is_err()
    {
        return;
    }
    let test_url = match base_url.rsplit_once('/') {
        Some((prefix, _)) => format!("{prefix}/{temp_db}"),
        None => format!("{base_url}/{temp_db}"),
    };

    let dir = TempDir::new().unwrap();
    let pg_ddl = test_schema_ddl("BIGINT");

    let run = async {
        let db = DbPool::connect(&test_url).await.unwrap();
        let DbPool::Postgres(ref pool) = db else {
            unreachable!()
        };
        sqlx::raw_sql(&pg_ddl).execute(pool).await.unwrap();
        sqlx::query(
            "INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('ws-1', 'WS', 'invitation', 1, 'u1')",
        )
        .execute(pool)
        .await
        .unwrap();

        let blobs = Arc::new(LocalBlobStore::new(dir.path().join("blobs")).unwrap());
        let sealer = Arc::new(DkimKeySealer::new([0x5Au8; 32], true));
        let store = Arc::new(MailStore::new(
            db.clone(),
            blobs,
            sealer,
            Arc::new(NoopMailEventSink),
        ));
        store
            .provision_domain(&DomainProvisionRequest {
                workspace_id: "ws-1".to_string(),
                domain: "pgquota.test".to_string(),
                dkim_selector: Some("s1".to_string()),
                dkim_alg: Some("ed25519".to_string()),
            })
            .await
            .unwrap();
        let alice = store
            .create_mailbox(&CreateMailboxRequest {
                workspace_id: "ws-1".to_string(),
                domain_id: None,
                address: "alice@pgquota.test".to_string(),
                kind: MailboxKind::Personal,
                display_name: None,
                quota_bytes: None,
            })
            .await
            .unwrap();
        let bob = store
            .create_mailbox(&CreateMailboxRequest {
                workspace_id: "ws-1".to_string(),
                domain_id: None,
                address: "bob@pgquota.test".to_string(),
                kind: MailboxKind::Personal,
                display_name: None,
                quota_bytes: None,
            })
            .await
            .unwrap();
        let a_inbox = store
            .list_folders("ws-1", &alice.id)
            .await
            .unwrap()
            .into_iter()
            .find(|f| f.role == Some(FolderRole::Inbox))
            .unwrap()
            .id;
        let b_inbox = store
            .list_folders("ws-1", &bob.id)
            .await
            .unwrap()
            .into_iter()
            .find(|f| f.role == Some(FolderRole::Inbox))
            .unwrap()
            .id;

        for round in 0..15u32 {
            let att_bytes: Vec<u8> = (0..1024u32)
                .map(|i| ((i + round * 29) % 251) as u8)
                .collect();
            let att_b64 =
                base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &att_bytes);
            let raw = build_multipart_raw(
                &format!("pg-race-{round}"),
                &format!("PG Round {round}"),
                &att_b64,
            );

            let m_a = store
                .ingest_message(ingest_input(
                    &alice.id,
                    raw.clone(),
                    1_700_000_300_000 + round as i64,
                ))
                .await
                .unwrap();
            store
                .expunge_folder("ws-1", &alice.id, &a_inbox, &[m_a.message_id])
                .await
                .unwrap();
            sqlx::query("UPDATE mail_blobs SET unreferenced_at = 1 WHERE ref_count = 0")
                .execute(pool)
                .await
                .unwrap();

            let s_gc = store.clone();
            let s_in = store.clone();
            let bob_id = bob.id.clone();
            let raw_clone = raw.clone();

            let (gc_res, ingest_res) = tokio::join!(
                tokio::spawn(
                    async move { s_gc.gc_sweep_unreferenced(10_000_000_000, 1_000).await }
                ),
                tokio::spawn(async move {
                    s_in.ingest_message(ingest_input(
                        &bob_id,
                        raw_clone,
                        1_700_000_400_000 + round as i64,
                    ))
                    .await
                })
            );
            gc_res.unwrap().expect("PG GC sweep must succeed");
            let m_b = ingest_res.unwrap().expect("PG re-ingest must succeed");

            let read_raw = store
                .get_raw_message("ws-1", &bob.id, &m_b.message_id)
                .await
                .expect("PG raw blob must survive GC/re-ingest race")
                .expect("PG message must exist");
            assert_eq!(read_raw.as_ref(), raw.as_slice());

            store
                .expunge_folder("ws-1", &bob.id, &b_inbox, &[m_b.message_id])
                .await
                .unwrap();
        }
    };
    run.await;

    let _ = sqlx::query(&format!("DROP DATABASE IF EXISTS {temp_db} WITH (FORCE)"))
        .execute(&admin_pool)
        .await;
}
