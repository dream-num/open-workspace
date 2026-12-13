use super::*;
use crate::blob::LocalBlobStore;
use crate::db::DbPool;
use crate::dkim::DkimKeySealer;
use crate::repo::messages::IngestMessageInput;
use crate::repo::outbox::{EnqueueOutboundRequest, FlagOp, ImapFlagUpdate, ImapSearchCriteria};
use crate::BLOB_GC_GRACE_MS;
use bytes::Bytes;
use open_workspace_mail_mime::MimeLimits;
use open_workspace_mail_model::api::{
    CreateFolderRequest, CreateMailboxRequest, DeliverySearchQuery, DkimRotateRequest,
    DomainProvisionRequest, LabelRequest, MoveRequest, PatchMailboxRequest, RenameFolderRequest,
    SetSignatureRequest, SetVacationRequest, StarRequest,
};
use open_workspace_mail_model::events::NoopMailEventSink;
use open_workspace_mail_model::{
    blob_key_for_sha256, DeliveryStatus, ErrorCode, FolderRole, MailboxKind, MailboxStatus,
    OutboxState, OutgoingDraft,
};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::Arc;
use tempfile::tempdir;
use uuid::Uuid;

fn core_tables_ddl(big: &str) -> String {
    format!(
        r#"
        CREATE TABLE schema_migrations (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at {big} NOT NULL
        );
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
            created_at {big} NOT NULL,
            updated_at {big} NOT NULL,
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
            modseq {big} NOT NULL DEFAULT 1,
            quota_bytes {big} NOT NULL DEFAULT 10737418240,
            used_bytes {big} NOT NULL DEFAULT 0,
            created_at {big} NOT NULL,
            updated_at {big} NOT NULL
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
            created_at {big} NOT NULL,
            UNIQUE (mailbox_id, role),
            UNIQUE (mailbox_id, name)
        );
        CREATE INDEX mail_folders_mailbox ON mail_folders (workspace_id, mailbox_id);

        CREATE TABLE mail_threads (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
            mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
            subject_norm TEXT NOT NULL DEFAULT '',
            last_received_at {big} NOT NULL,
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
            raw_blob_key TEXT NOT NULL REFERENCES mail_blobs (blob_key),
            raw_size {big} NOT NULL,
            modseq {big} NOT NULL,
            created_at {big} NOT NULL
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
            added_at {big} NOT NULL,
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
            headers_json TEXT NOT NULL DEFAULT '{{}}',
            ai_generated INTEGER NOT NULL DEFAULT 0,
            saved_at {big} NOT NULL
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
            size {big} NOT NULL,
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
            next_retry_at {big} NOT NULL,
            expires_at {big} NOT NULL,
            lease_owner TEXT,
            lease_until {big},
            remote_host TEXT,
            last_smtp_code INTEGER,
            last_smtp_reply TEXT,
            created_at {big} NOT NULL,
            updated_at {big} NOT NULL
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
            created_at {big} NOT NULL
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
            created_at {big} NOT NULL,
            last_used_at {big},
            revoked_at {big}
        );
        CREATE INDEX mail_app_passwords_user ON mail_app_passwords (workspace_id, user_id);
        CREATE INDEX mail_app_passwords_prefix ON mail_app_passwords (prefix) WHERE revoked_at IS NULL;
        "#
    )
}

async fn setup_sqlite_store() -> (MailStore, tempfile::TempDir) {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("mail.db");
    let db = DbPool::connect(db_path.to_str().unwrap()).await.unwrap();
    if let DbPool::Sqlite(ref pool) = db {
        sqlx::raw_sql(&core_tables_ddl("INTEGER"))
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
    let events = Arc::new(NoopMailEventSink);
    (MailStore::new(db, blobs, sealer, events), dir)
}

async fn run_full_store_suite(store: &MailStore) {
    // 1. Migration check
    let ver = store.db().verify_migrations().await.unwrap();
    assert!(ver >= 845);

    // 2. Blob dedup, Zstd compression, and 24h GC
    let repetitive = vec![b'A'; 4096];
    let b1 = store
        .store_blob("message/rfc822", &repetitive)
        .await
        .unwrap();
    assert_eq!(b1.compression, "zstd");
    assert!(b1.stored_size < b1.raw_size);
    let b2 = store
        .store_blob("message/rfc822", &repetitive)
        .await
        .unwrap();
    assert_eq!(b1.blob_key, b2.blob_key);

    let (raw_back, _) = store.get_blob_raw(&b1.blob_key).await.unwrap();
    assert_eq!(raw_back.as_ref(), repetitive.as_slice());

    let now = MailStore::now_ms();
    store
        .release_blob_refs(std::slice::from_ref(&b1.blob_key), now)
        .await
        .unwrap();
    // ref_count went 2 -> 1, so GC must NOT delete it
    assert_eq!(
        store
            .gc_sweep_unreferenced(now + BLOB_GC_GRACE_MS + 1000, BLOB_GC_GRACE_MS)
            .await
            .unwrap(),
        0
    );
    store
        .release_blob_refs(std::slice::from_ref(&b1.blob_key), now)
        .await
        .unwrap();
    // ref_count is now 0, within grace period -> not swept yet
    assert_eq!(
        store
            .gc_sweep_unreferenced(now + 1000, BLOB_GC_GRACE_MS)
            .await
            .unwrap(),
        0
    );
    // Past 24h grace -> swept!
    assert_eq!(
        store
            .gc_sweep_unreferenced(now + BLOB_GC_GRACE_MS + 1000, BLOB_GC_GRACE_MS)
            .await
            .unwrap(),
        1
    );
    assert!(!store.blobs().exists(&b1.blob_key).await.unwrap());

    // 3. Decompression bomb check (>10:1)
    let bomb_raw = vec![b'Z'; 500_000];
    let bomb_compressed = zstd::bulk::compress(&bomb_raw, 3).unwrap();
    let bomb_sha = hex::encode(Sha256::digest(&bomb_raw));
    let bomb_key = blob_key_for_sha256(&bomb_sha, true);
    store
        .blobs()
        .put_if_absent(&bomb_key, Bytes::from(bomb_compressed))
        .await
        .unwrap();
    let bomb_err = store.get_blob_raw(&bomb_key).await.unwrap_err();
    assert_eq!(bomb_err.code, ErrorCode::InvalidInput);

    // 4. Domain, DKIM rotation & Aliases
    let dom = store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "example.test".to_string(),
            dkim_selector: Some("ow1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .await
        .unwrap();
    assert_eq!(dom.domain, "example.test");
    let mat = store
        .get_dkim_signing_material("example.test")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(mat.selector, "ow1");

    let rot = store
        .rotate_dkim(
            "ws-1",
            "example.test",
            &DkimRotateRequest {
                promote: Some(false),
                selector: Some("ow2".to_string()),
                alg: None,
            },
        )
        .await
        .unwrap();
    assert!(!rot.promoted);
    assert_eq!(rot.dkim_next_selector.as_deref(), Some("ow2"));
    assert_eq!(
        store
            .get_dkim_records("ws-1", "example.test")
            .await
            .unwrap()
            .len(),
        2
    );
    let prom = store
        .rotate_dkim(
            "ws-1",
            "example.test",
            &DkimRotateRequest {
                promote: Some(true),
                selector: None,
                alg: None,
            },
        )
        .await
        .unwrap();
    assert!(prom.promoted);
    assert_eq!(prom.dkim_selector, "ow2");

    // 5. Mailboxes, Retention & Aliases
    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@example.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("Alice".to_string()),
            quota_bytes: None,
        })
        .await
        .unwrap();
    assert_eq!(
        store.list_folders("ws-1", &alice.id).await.unwrap().len(),
        6
    );

    store
        .set_alias("ws-1", &alice.id, "sales@example.test", true)
        .await
        .unwrap();
    let resolved = store
        .resolve_alias("ws-1", "sales@example.test")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(resolved.id, alice.id);

    // Retained mailbox + new active mailbox at same address
    let retained = store
        .patch_mailbox(
            "ws-1",
            &alice.id,
            &PatchMailboxRequest {
                status: Some(MailboxStatus::Retained),
                display_name: None,
                text_signature: None,
                quota_bytes: None,
                version: Some(alice.version),
            },
        )
        .await
        .unwrap();
    assert_eq!(retained.status, MailboxStatus::Retained);
    assert!(
        store
            .check_retained_access("ws-1", &alice.id)
            .await
            .unwrap()
            .readable
    );

    let alice_new = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@example.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("Alice New".to_string()),
            quota_bytes: None,
        })
        .await
        .unwrap();
    assert_ne!(alice_new.id, alice.id);

    // 6. Out-of-order thread merging + 30-day subject fallback + dedup
    let r1 = b"From: bob@example.test\r\nTo: alice@example.test\r\nMessage-ID: <reply-1@example.test>\r\nIn-Reply-To: <root@example.test>\r\nReferences: <root@example.test>\r\nSubject: Re: Project X\r\n\r\nFirst reply";
    let r2 = b"From: carol@example.test\r\nTo: alice@example.test\r\nBcc: blind@example.test\r\nMessage-ID: <reply-2@example.test>\r\nReferences: <root@example.test>\r\nSubject: Re: Project X\r\n\r\nSecond reply";
    let root = b"From: alice@example.test\r\nTo: bob@example.test\r\nMessage-ID: <root@example.test>\r\nSubject: Project X\r\nContent-Type: text/html\r\n\r\n<p>Root HTML</p>";

    let m_r1 = store
        .ingest_message(IngestMessageInput {
            workspace_id: "ws-1".to_string(),
            mailbox_id: alice_new.id.clone(),
            folder_role: Some(FolderRole::Inbox),
            folder_id: None,
            raw_bytes: r1.to_vec(),
            idempotency_key: Some("idem-r1".to_string()),
            received_at: 2_000_000,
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
    let m_r2 = store
        .ingest_message(IngestMessageInput {
            workspace_id: "ws-1".to_string(),
            mailbox_id: alice_new.id.clone(),
            folder_role: Some(FolderRole::Inbox),
            folder_id: None,
            raw_bytes: r2.to_vec(),
            idempotency_key: None,
            received_at: 2_100_000,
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
    // Out-of-order root bridges both replies into one thread!
    let m_root = store
        .ingest_message(IngestMessageInput {
            workspace_id: "ws-1".to_string(),
            mailbox_id: alice_new.id.clone(),
            folder_role: Some(FolderRole::Inbox),
            folder_id: None,
            raw_bytes: root.to_vec(),
            idempotency_key: None,
            received_at: 1_900_000,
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
    assert_eq!(m_r1.thread_id, m_root.thread_id);

    // 30-day subject fallback (no References/In-Reply-To, reply prefix)
    let subj_reply = b"From: dan@example.test\r\nTo: alice@example.test\r\nMessage-ID: <subj-reply@example.test>\r\nSubject: Re: Project X\r\n\r\nSubject fallback";
    let m_subj = store
        .ingest_message(IngestMessageInput {
            workspace_id: "ws-1".to_string(),
            mailbox_id: alice_new.id.clone(),
            folder_role: Some(FolderRole::Inbox),
            folder_id: None,
            raw_bytes: subj_reply.to_vec(),
            idempotency_key: None,
            received_at: 2_500_000,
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
    assert_eq!(m_subj.thread_id, m_root.thread_id);

    // Search reads selected originals only, even when four messages share one thread.
    let selected = [m_root.message_id.clone(), m_subj.message_id.clone()];
    let details = store
        .search_messages_by_id("ws-1", &alice_new.id, &selected)
        .await
        .unwrap();
    assert_eq!(details.len(), 2);
    let messages = serde_json::to_value(details).unwrap();
    assert!(messages.as_array().unwrap().iter().any(|message| {
        message["id"] == m_root.message_id && message["html"] == "<p>Root HTML</p>"
    }));
    assert!(store
        .search_messages_by_id("other", &alice_new.id, &selected)
        .await
        .unwrap()
        .is_empty());
    assert!(store
        .search_messages_by_id("ws-1", &alice_new.id, &vec![m_root.message_id.clone(); 21])
        .await
        .is_err());

    let thread = store
        .get_thread("ws-1", &alice_new.id, &m_root.thread_id, true)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(thread.messages.len(), 4);
    assert!(thread.messages.iter().all(|m| m.is_seen));
    assert_eq!(
        thread.messages[0].body_html.as_deref(),
        Some("<p>Root HTML</p>")
    );

    // Idempotency dedup
    let dup = store
        .ingest_message(IngestMessageInput {
            workspace_id: "ws-1".to_string(),
            mailbox_id: alice_new.id.clone(),
            folder_role: Some(FolderRole::Inbox),
            folder_id: None,
            raw_bytes: r1.to_vec(),
            idempotency_key: Some("idem-r1".to_string()),
            received_at: 3_000_000,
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
    assert!(dup.duplicate);
    assert_eq!(dup.message_id, m_r1.message_id);

    // 7. Labels, move, star, mark, draft, signature, vacation
    // Dovecot imaptest uidvalidity and uidvalidity-rename. Reusing a
    // path cannot make cached UIDs refer to a different mailbox.
    let urgent = CreateFolderRequest {
        name: "Urgent".to_string(),
        role: None,
        parent_id: None,
    };
    let lbl = store
        .create_label_folder("ws-1", &alice_new.id, &urgent)
        .await
        .unwrap();
    let original_validity = lbl.uid_validity;
    let lbl = store
        .rename_label_folder(
            "ws-1",
            &alice_new.id,
            &lbl.id,
            &RenameFolderRequest {
                name: "Priority".to_string(),
            },
        )
        .await
        .unwrap();
    assert_eq!(lbl.uid_validity, original_validity);
    let mut last_validity = original_validity;
    for _ in 0..3 {
        let fresh = store
            .create_label_folder("ws-1", &alice_new.id, &urgent)
            .await
            .unwrap();
        assert!(
            fresh.uid_validity > last_validity,
            "UIDVALIDITY reused on recreation"
        );
        last_validity = fresh.uid_validity;
        store
            .delete_label_folder("ws-1", &alice_new.id, &fresh.id)
            .await
            .unwrap();
    }
    store
        .label_messages(
            "ws-1",
            &alice_new.id,
            &LabelRequest {
                message_ids: vec![m_r2.message_id.clone()],
                add: vec![lbl.id.clone()],
                remove: vec![],
            },
        )
        .await
        .unwrap();
    store
        .star_messages(
            "ws-1",
            &alice_new.id,
            &StarRequest {
                message_ids: vec![m_r2.message_id.clone()],
                flagged: true,
            },
        )
        .await
        .unwrap();
    // A received copy with a real Bcc header must not disclose the blind recipient.
    let ids = [m_r2.message_id.clone()];
    let received = store
        .search_messages_by_id("ws-1", &alice_new.id, &ids)
        .await
        .unwrap();
    assert_eq!(received.len(), 1);
    assert_eq!(
        serde_json::to_value(received).unwrap()[0]["bcc"],
        serde_json::json!([])
    );
    for role in [FolderRole::Spam, FolderRole::Trash] {
        store
            .move_messages(
                "ws-1",
                &alice_new.id,
                &MoveRequest {
                    message_ids: ids.to_vec(),
                    to_folder_id: None,
                    to_role: Some(role),
                },
            )
            .await
            .unwrap();
        assert!(store
            .search_messages_by_id("ws-1", &alice_new.id, &ids)
            .await
            .unwrap()
            .is_empty());
    }
    store
        .move_messages(
            "ws-1",
            &alice_new.id,
            &MoveRequest {
                message_ids: vec![m_r2.message_id.clone()],
                to_folder_id: None,
                to_role: Some(FolderRole::Archive),
            },
        )
        .await
        .unwrap();

    let draft_saved = store
        .save_draft(
            "ws-1",
            &alice_new.id,
            &OutgoingDraft {
                message_id: "d1@example.test".to_string(),
                from: "alice@example.test".to_string(),
                to: vec!["bob@example.test".to_string()],
                cc: vec![],
                bcc: vec![],
                subject: "Draft 1".to_string(),
                text: "Hello".to_string(),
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
    let updated_draft = store
        .save_draft(
            "ws-1",
            &alice_new.id,
            &OutgoingDraft {
                message_id: "d1@example.test".to_string(),
                from: "alice@example.test".to_string(),
                to: vec!["bob@example.test".to_string()],
                cc: vec![],
                bcc: vec![],
                subject: "Draft 1 edited".to_string(),
                text: "Updated".to_string(),
                in_reply_to: None,
                references: vec![],
                attachments: vec![],
                ai_generated: false,
                headers: BTreeMap::new(),
            },
            Some(&draft_saved.draft_id),
            None,
        )
        .await
        .unwrap();
    assert_eq!(updated_draft.draft_id, draft_saved.draft_id);

    // Bug #5 checks: get_draft_detail, get_message/get_thread fallback, list_messages(drafts), and list_folders Drafts count.
    let draft_detail = store
        .get_draft_detail("ws-1", &alice_new.id, &updated_draft.draft_id)
        .await
        .unwrap()
        .expect("get_draft_detail should return saved draft");
    assert_eq!(draft_detail.id, updated_draft.draft_id);
    assert_eq!(draft_detail.subject, "Draft 1 edited");
    assert_eq!(draft_detail.body_text, "Updated");
    assert!(draft_detail.is_draft);
    assert!(draft_detail.is_seen);
    assert_eq!(draft_detail.folder_ids.len(), 1);
    assert_eq!(
        store
            .get_message("ws-1", &alice_new.id, &updated_draft.draft_id)
            .await
            .unwrap()
            .unwrap()
            .subject,
        "Draft 1 edited"
    );
    assert_eq!(
        store
            .get_thread("ws-1", &alice_new.id, &updated_draft.draft_id, false)
            .await
            .unwrap()
            .unwrap()
            .messages
            .len(),
        1
    );
    let drafts_page = store
        .list_messages("ws-1", &alice_new.id, Some("drafts"), None, None, 20, 0)
        .await
        .unwrap();
    assert_eq!(drafts_page.total, 1);
    assert_eq!(drafts_page.messages[0].id, updated_draft.draft_id);
    let drafts_folder = store
        .list_folders("ws-1", &alice_new.id)
        .await
        .unwrap()
        .into_iter()
        .find(|f| f.role == Some(FolderRole::Drafts))
        .unwrap();
    assert_eq!(drafts_folder.total_count, 1);

    store
        .discard_draft("ws-1", &alice_new.id, &draft_saved.draft_id)
        .await
        .unwrap();
    assert!(store
        .get_draft_detail("ws-1", &alice_new.id, &updated_draft.draft_id)
        .await
        .unwrap()
        .is_none());
    let drafts_folder_after = store
        .list_folders("ws-1", &alice_new.id)
        .await
        .unwrap()
        .into_iter()
        .find(|f| f.role == Some(FolderRole::Drafts))
        .unwrap();
    assert_eq!(drafts_folder_after.total_count, 0);

    let sig0 = store.get_signature("ws-1", &alice_new.id).await.unwrap();
    let sig1 = store
        .set_signature(
            "ws-1",
            &alice_new.id,
            &SetSignatureRequest {
                expected_state: Some(sig0.state.clone()),
                text: "-- Alice".to_string(),
            },
        )
        .await
        .unwrap();
    assert_eq!(sig1.text, "-- Alice");
    // Stale CAS rejected
    assert_eq!(
        store
            .set_signature(
                "ws-1",
                &alice_new.id,
                &SetSignatureRequest {
                    expected_state: Some(sig0.state),
                    text: "stale".to_string(),
                },
            )
            .await
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );

    let vac0 = store.get_vacation("ws-1", &alice_new.id).await.unwrap();
    store
        .set_vacation(
            "ws-1",
            &alice_new.id,
            &SetVacationRequest {
                enabled: true,
                subject: "OOO".to_string(),
                text_body: "Back Monday".to_string(),
                start_at: Some(1_000),
                end_at: Some(10_000_000_000_000),
                expected_version: Some(vac0.version),
            },
        )
        .await
        .unwrap();
    assert!(store
        .should_send_vacation_reply("ws-1", &alice_new.id, "outsider@remote.org", 5_000)
        .await
        .unwrap());
    store
        .mark_vacation_reply_sent("ws-1", &alice_new.id, "outsider@remote.org", 5_000)
        .await
        .unwrap();
    assert!(!store
        .should_send_vacation_reply("ws-1", &alice_new.id, "outsider@remote.org", 10_000)
        .await
        .unwrap());
    assert!(store
        .should_send_vacation_reply(
            "ws-1",
            &alice_new.id,
            "outsider@remote.org",
            5_000 + VACATION_DEDUP_WINDOW_MS + 1
        )
        .await
        .unwrap());

    // 8. Outbox lease claim & reclaim + delivery search
    let msg_blob = store.store_blob("message/rfc822", root).await.unwrap();
    let enqueued = store
        .enqueue_outbound(&EnqueueOutboundRequest {
            workspace_id: "ws-1".to_string(),
            send_id: Some("send-1".to_string()),
            mailbox_id: Some(alice_new.id.clone()),
            rfc_message_id: "out-1@example.test".to_string(),
            env_id: "env-1".to_string(),
            mail_from: "alice@example.test".to_string(),
            recipients: vec!["bob@remote.org".to_string()],
            raw_blob_key: msg_blob.blob_key.clone(),
            next_retry_at: 1_000,
            expires_at: 9_999_999_999,
        })
        .await
        .unwrap();
    assert_eq!(enqueued.len(), 1);
    let claimed = store
        .claim_outbox_batch("node-a", 2_000, 60_000, 10)
        .await
        .unwrap();
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].state, OutboxState::Sending);
    let query = DeliverySearchQuery {
        workspace_id: "ws-1".to_string(),
        sender: None,
        recipient: None,
        message_id: None,
        send_id: Some("send-1".to_string()),
        after: None,
        before: None,
        limit: None,
        cursor: None,
    };
    let first = store.search_delivery(&query).await.unwrap();
    let recipient = &first.items[0].recipients[0];
    assert_eq!(recipient.status, DeliveryStatus::Queued);
    assert_eq!(recipient.tries, Some(0));
    assert_eq!(recipient.reason, None);
    // Still leased -> second claim returns empty
    assert!(store
        .claim_outbox_batch("node-b", 10_000, 60_000, 10)
        .await
        .unwrap()
        .is_empty());
    // Lease expired -> node-b reclaims
    let reclaimed = store
        .claim_outbox_batch("node-b", 70_000, 60_000, 10)
        .await
        .unwrap();
    assert_eq!(reclaimed.len(), 1);
    assert_eq!(reclaimed[0].lease_owner.as_deref(), Some("node-b"));
    store
        .reschedule_outbox(
            &reclaimed[0].id,
            1,
            80_000,
            Some("mx.remote.org"),
            Some(451),
            "451 Try later",
            71_000,
        )
        .await
        .unwrap();
    let retry = store
        .claim_outbox_batch("node-b", 80_000, 60_000, 10)
        .await
        .unwrap();
    assert_eq!(retry.len(), 1);
    let pending = store.search_delivery(&query).await.unwrap();
    let recipient = &pending.items[0].recipients[0];
    assert_eq!(recipient.status, DeliveryStatus::Retrying);
    assert_eq!(recipient.tries, Some(1));
    assert_eq!(recipient.reason.as_deref(), Some("451 Try later"));
    store
        .mark_outbox_delivered(&retry[0].id, "mx.remote.org", 250, "250 OK", 81_000)
        .await
        .unwrap();
    let dsr = store.search_delivery(&query).await.unwrap();
    assert_eq!(dsr.items.len(), 1);
    assert_eq!(dsr.items[0].state, OutboxState::Accepted);

    // 9. IMAP helpers
    let inbox = store
        .get_folder_by_role("ws-1", &alice_new.id, FolderRole::Inbox)
        .await
        .unwrap()
        .unwrap();
    let archive = store
        .get_folder_by_role("ws-1", &alice_new.id, FolderRole::Archive)
        .await
        .unwrap()
        .unwrap();
    let uids = store
        .imap_uid_search(&alice_new.id, &inbox.id, &ImapSearchCriteria::default())
        .await
        .unwrap();
    assert!(!uids.is_empty());
    let limit = store
        .imap_store_flags(
            "ws-1",
            &alice_new.id,
            &inbox.id,
            &[uids[0]],
            FlagOp::Add,
            &["\\Flagged".to_string()],
        )
        .await
        .unwrap();
    // Two writers share a snapshot. Only one can commit, and a rejected
    // STORE must leave the mailbox clock and the winning flags unchanged.
    let change = |flags| {
        store.imap_update_flags(
            "ws-1",
            &alice_new.id,
            &inbox.id,
            &uids[..1],
            ImapFlagUpdate {
                op: FlagOp::Set,
                flags,
                unchanged_since: Some(limit as u64),
            },
        )
    };
    let seen = ["\\Seen".to_string()];
    let answered = ["\\Answered".to_string()];
    let (a, b) = tokio::join!(change(&seen), change(&answered));
    let (a_clock, a_conflicts) = a.unwrap();
    let (b_clock, b_conflicts) = b.unwrap();
    assert_eq!((a_clock, b_clock), (limit + 1, limit + 1));
    assert_ne!(
        a_conflicts.contains(&uids[0]),
        b_conflicts.contains(&uids[0])
    );
    assert_eq!(
        store.current_modseq("ws-1", &alice_new.id).await.unwrap(),
        limit + 1
    );
    let messages = store
        .imap_fetch_uids(&alice_new.id, &inbox.id, None)
        .await
        .unwrap();
    let updated = messages.iter().find(|m| m.imap_uid == uids[0]).unwrap();
    assert_eq!(updated.is_seen, a_conflicts.is_empty());
    assert_eq!(updated.is_answered, b_conflicts.is_empty());
    let copied = store
        .imap_copy_uids("ws-1", &alice_new.id, &inbox.id, &archive.id, &[uids[0]])
        .await
        .unwrap();
    assert_eq!(copied.len(), 1);
    let copy = store
        .imap_fetch_uids(&alice_new.id, &archive.id, None)
        .await
        .unwrap();
    let destination = copy.iter().find(|m| m.imap_uid == copied[0].1).unwrap();
    assert!(destination.modseq > updated.modseq);
    let moved = store
        .imap_move_uids("ws-1", &alice_new.id, &inbox.id, &archive.id, &[uids[0]])
        .await
        .unwrap();
    assert_eq!(moved, copied);

    // Two sessions selected Archive before either issued UID MOVE. Exactly one
    // can consume the source membership, including when both see the same UID.
    let trash = store
        .get_folder_by_role("ws-1", &alice_new.id, FolderRole::Trash)
        .await
        .unwrap()
        .unwrap();
    let source = [moved[0].1];
    // Fail destination allocation after taking the source row. The failed
    // transaction must restore both the row and the mailbox clock.
    let before = store.current_modseq("ws-1", &alice_new.id).await.unwrap();
    assert!(store
        .imap_move_uids(
            "ws-1",
            &alice_new.id,
            &archive.id,
            "missing-folder",
            &source
        )
        .await
        .is_err());
    assert_eq!(
        store.current_modseq("ws-1", &alice_new.id).await.unwrap(),
        before
    );
    let (a, b) = tokio::join!(
        store.imap_move_uids("ws-1", &alice_new.id, &archive.id, &inbox.id, &source),
        store.imap_move_uids("ws-1", &alice_new.id, &archive.id, &trash.id, &source)
    );
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_eq!(a.len() + b.len(), 1, "two sessions moved the same UID");
    assert_eq!(
        store.current_modseq("ws-1", &alice_new.id).await.unwrap(),
        before + 1
    );
    for (folder, pairs) in [
        (&inbox, a.as_slice()),
        (&trash, b.as_slice()),
        (&archive, &[]),
    ] {
        let rows = store
            .imap_fetch_uids(&alice_new.id, &folder.id, None)
            .await
            .unwrap();
        let current = rows.iter().find(|m| m.message_id == updated.message_id);
        assert_eq!(
            current.map(|m| m.imap_uid),
            pairs.first().map(|pair| pair.1)
        );
    }

    // 10. Gate 2 Regression checks (SQLite + PostgreSQL):
    // 10a. Store & read back > 64 KiB repetitive payload (> 10:1 compressible) without self-rejection.
    let repetitive = vec![0x41u8; 100_000];
    let rep_blob = store.store_blob("text/plain", &repetitive).await.unwrap();
    assert_eq!(rep_blob.compression, "none");
    let (rep_read, rep_comp) = store.get_blob_raw(&rep_blob.blob_key).await.unwrap();
    assert_eq!(rep_comp, "none");
    assert_eq!(rep_read.as_ref(), repetitive.as_slice());

    // 10b. Cross-mailbox draft_id collision returns Conflict and does not overwrite.
    let bob = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "bob@example.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("Bob".to_string()),
            quota_bytes: None,
        })
        .await
        .unwrap();
    let owned_draft = store
        .save_draft(
            "ws-1",
            &alice_new.id,
            &OutgoingDraft {
                message_id: "owned-draft@example.test".to_string(),
                from: "alice@example.test".to_string(),
                to: vec!["bob@example.test".to_string()],
                cc: vec![],
                bcc: vec![],
                subject: "Alice Exclusive Draft".to_string(),
                text: "Keep safe".to_string(),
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
    let collision_err = store
        .save_draft(
            "ws-1",
            &bob.id,
            &OutgoingDraft {
                message_id: "hijack-draft@example.test".to_string(),
                from: "bob@example.test".to_string(),
                to: vec![],
                cc: vec![],
                bcc: vec![],
                subject: "Hijacked".to_string(),
                text: "Overwrite".to_string(),
                in_reply_to: None,
                references: vec![],
                attachments: vec![],
                ai_generated: false,
                headers: BTreeMap::new(),
            },
            Some(&owned_draft.draft_id),
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(collision_err.code, ErrorCode::Conflict);
    assert_eq!(
        store
            .get_draft_detail("ws-1", &alice_new.id, &owned_draft.draft_id)
            .await
            .unwrap()
            .unwrap()
            .subject,
        "Alice Exclusive Draft"
    );

    // 10c. Out-of-order thread merge updates `last_received_at` to MAX(received_at) across merged messages.
    let m1 = b"From: x@example.test\r\nTo: bob@example.test\r\nSubject: Thread Merge TS\r\nMessage-ID: <tm-root@example.test>\r\n\r\nroot\r\n";
    let m3 = b"From: x@example.test\r\nTo: bob@example.test\r\nSubject: Re: Thread Merge TS\r\nMessage-ID: <tm-leaf@example.test>\r\nIn-Reply-To: <tm-mid@example.test>\r\n\r\nleaf\r\n";
    let m2 = b"From: x@example.test\r\nTo: bob@example.test\r\nSubject: Re: Thread Merge TS\r\nMessage-ID: <tm-mid@example.test>\r\nIn-Reply-To: <tm-root@example.test>\r\nReferences: <tm-root@example.test>\r\n\r\nmid\r\n";
    let r1 = store
        .ingest_message(IngestMessageInput {
            workspace_id: "ws-1".to_string(),
            mailbox_id: bob.id.clone(),
            folder_role: Some(FolderRole::Inbox),
            folder_id: None,
            raw_bytes: m1.to_vec(),
            idempotency_key: None,
            received_at: 1_000,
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
    let _r3 = store
        .ingest_message(IngestMessageInput {
            workspace_id: "ws-1".to_string(),
            mailbox_id: bob.id.clone(),
            folder_role: Some(FolderRole::Inbox),
            folder_id: None,
            raw_bytes: m3.to_vec(),
            idempotency_key: None,
            received_at: 9_000,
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
    let r2 = store
        .ingest_message(IngestMessageInput {
            workspace_id: "ws-1".to_string(),
            mailbox_id: bob.id.clone(),
            folder_role: Some(FolderRole::Inbox),
            folder_id: None,
            raw_bytes: m2.to_vec(),
            idempotency_key: None,
            received_at: 5_000,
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
    assert_eq!(r2.thread_id, r1.thread_id);
    let merged_last_ts: i64 = match store.db() {
        DbPool::Sqlite(pool) => {
            sqlx::query_scalar("SELECT last_received_at FROM mail_threads WHERE id = $1")
                .bind(&r1.thread_id)
                .fetch_one(pool)
                .await
                .unwrap()
        }
        DbPool::Postgres(pool) => {
            sqlx::query_scalar("SELECT last_received_at FROM mail_threads WHERE id = $1")
                .bind(&r1.thread_id)
                .fetch_one(pool)
                .await
                .unwrap()
        }
    };
    assert_eq!(merged_last_ts, 9_000);

    // 10d. Concurrent vacation/alias/dedup updates preserve all metadata fields.
    let vac_req = SetVacationRequest {
        enabled: true,
        subject: "Bob OOO".to_string(),
        text_body: "Away".to_string(),
        start_at: Some(1_000),
        end_at: Some(10_000_000_000_000),
        expected_version: None,
    };
    let (a_res, v_res, d1_res, d2_res) = tokio::join!(
        store.set_alias("ws-1", &bob.id, "bob-alias@example.test", true),
        store.set_vacation("ws-1", &bob.id, &vac_req),
        store.mark_vacation_reply_sent("ws-1", &bob.id, "sender-a@remote.org", 5_000),
        store.mark_vacation_reply_sent("ws-1", &bob.id, "sender-b@remote.org", 5_000),
    );
    a_res.unwrap();
    v_res.unwrap();
    d1_res.unwrap();
    d2_res.unwrap();
    assert_eq!(
        store
            .resolve_alias("ws-1", "bob-alias@example.test")
            .await
            .unwrap()
            .unwrap()
            .id,
        bob.id
    );
    let bob_vac = store.get_vacation("ws-1", &bob.id).await.unwrap();
    assert!(bob_vac.enabled);
    assert_eq!(bob_vac.subject, "Bob OOO");
    assert!(!store
        .should_send_vacation_reply("ws-1", &bob.id, "sender-a@remote.org", 6_000)
        .await
        .unwrap());
    assert!(!store
        .should_send_vacation_reply("ws-1", &bob.id, "sender-b@remote.org", 6_000)
        .await
        .unwrap());
}

#[tokio::test]
async fn sqlite_store_full_lifecycle() {
    let (store, _dir) = setup_sqlite_store().await;
    run_full_store_suite(&store).await;
}

#[tokio::test]
async fn postgres_store_full_lifecycle_if_available() {
    let base_url = std::env::var("WORKSPACE_TEST_DATABASE_URL")
        .unwrap_or_else(|_| "postgres://127.0.0.1:5432/postgres".to_string());
    let admin_pool = match sqlx::postgres::PgPoolOptions::new()
        .max_connections(2)
        .acquire_timeout(std::time::Duration::from_secs(2))
        .connect(&base_url)
        .await
    {
        Ok(p) => p,
        Err(_) => return, // Skip cleanly if no local PG server is reachable.
    };

    let temp_db = format!("mail_native_test_{}", Uuid::new_v4().simple());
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
            sqlx::raw_sql(&core_tables_ddl("BIGINT"))
                .execute(pool)
                .await
                .unwrap();
            sqlx::query("INSERT INTO schema_migrations (id, name, applied_at) VALUES (845, 'mail-search', 1)")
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
        let events = Arc::new(NoopMailEventSink);
        let store = MailStore::new(db, blobs, sealer, events);
        run_full_store_suite(&store).await;
    }
    .await;

    let _ = sqlx::query(&format!("DROP DATABASE IF EXISTS {temp_db} WITH (FORCE)"))
        .execute(&admin_pool)
        .await;
    let () = result;
}

#[tokio::test]
async fn sqlite_concurrent_outbound_submissions_queue_each_send_once() {
    let (store, _dir) = setup_sqlite_store().await;
    let blob = store
        .store_blob("message/rfc822", b"Subject: test\r\n\r\nbody")
        .await
        .unwrap();
    let request = |id: &str| EnqueueOutboundRequest {
        workspace_id: "ws-1".to_string(),
        send_id: Some(id.to_string()),
        mailbox_id: None,
        rfc_message_id: format!("{id}@example.test"),
        env_id: id.to_string(),
        mail_from: "alice@example.test".to_string(),
        recipients: vec!["bob@remote.test".to_string()],
        raw_blob_key: blob.blob_key.clone(),
        next_retry_at: 1000,
        expires_at: 100_000,
    };
    let first = request("first");
    let second = request("second");
    let (a, b, replay) = tokio::try_join!(
        store.enqueue_outbound(&first),
        store.enqueue_outbound(&second),
        store.enqueue_outbound(&first),
    )
    .unwrap();
    assert_ne!(a[0].id, b[0].id);
    assert_eq!(a[0].id, replay[0].id);
    assert_eq!(
        store
            .claim_outbox_batch("node", 2000, 60_000, 10)
            .await
            .unwrap()
            .len(),
        2
    );
}
