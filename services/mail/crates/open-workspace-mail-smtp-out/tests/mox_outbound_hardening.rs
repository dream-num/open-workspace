//! Mox / Postfix-inspired outbound MTA fault-tolerance suite:
//! - Multi-MX preference failover (primary MX 421 / TCP close -> secondary MX 250 OK)
//! - Multiline 451- / 550- SMTP response classification
//! - Abrupt TCP disconnect mid-DATA treated as transient retryable failure (zero message loss)
//! - RFC 5321 §4.5.3.1.6 long-line (>998-byte) outbound wire-safety & round-trip fidelity.

use async_trait::async_trait;
use open_workspace_mail_mime::{parse_rfc5322, MimeLimits};
use open_workspace_mail_model::api::{
    CreateMailboxRequest, DeliverySearchQuery, DomainProvisionRequest,
};
use open_workspace_mail_model::bus::{ArrivedEvent, ModseqEvent, QueueWakeEvent};
use open_workspace_mail_model::events::{LocalMxRateLimiter, MailEventSink};
use open_workspace_mail_model::{MailError, MailboxKind, OutboxState, SendRequest};
use open_workspace_mail_smtp_out::smtp_client::{deliver_direct_to_addr, SmtpDeliveryOutcome};
use open_workspace_mail_smtp_out::{OutboxWorker, OutboxWorkerConfig};
use open_workspace_mail_store::{DbPool, DkimKeySealer, LocalBlobStore, MailStore};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::tempdir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

const DDL: &str = r#"
CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, join_policy TEXT NOT NULL DEFAULT 'invitation', created_at INTEGER NOT NULL, created_by TEXT NOT NULL);
CREATE TABLE mail_blobs (blob_key TEXT PRIMARY KEY, sha256 TEXT NOT NULL, compression TEXT NOT NULL DEFAULT 'zstd', raw_size INTEGER NOT NULL, stored_size INTEGER NOT NULL, ref_count INTEGER NOT NULL DEFAULT 1, unreferenced_at INTEGER, created_at INTEGER NOT NULL);
CREATE TABLE mail_domains (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, domain TEXT NOT NULL UNIQUE, verified INTEGER NOT NULL DEFAULT 0, dkim_selector TEXT NOT NULL, dkim_alg TEXT NOT NULL DEFAULT 'ed25519', dkim_public_key TEXT NOT NULL, dkim_secret_ref TEXT NOT NULL, dkim_next_selector TEXT, dkim_next_public_key TEXT, dkim_next_secret_ref TEXT, outbound_mode TEXT NOT NULL DEFAULT 'direct', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE mail_mailboxes (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, domain_id TEXT NOT NULL, address TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', display_name TEXT NOT NULL DEFAULT '', text_signature TEXT NOT NULL DEFAULT '', vacation_json TEXT, version INTEGER NOT NULL DEFAULT 1, modseq INTEGER NOT NULL DEFAULT 1, quota_bytes INTEGER NOT NULL DEFAULT 10737418240, used_bytes INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE mail_folders (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, name TEXT NOT NULL, role TEXT, parent_id TEXT, uid_validity INTEGER NOT NULL, next_uid INTEGER NOT NULL DEFAULT 1, total_count INTEGER NOT NULL DEFAULT 0, unread_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, UNIQUE (mailbox_id, role), UNIQUE (mailbox_id, name));
CREATE TABLE mail_threads (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, subject_norm TEXT NOT NULL DEFAULT '', last_received_at INTEGER NOT NULL, message_count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE mail_messages (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, thread_id TEXT NOT NULL, rfc_message_id TEXT NOT NULL, idempotency_key TEXT, in_reply_to_json TEXT NOT NULL DEFAULT '[]', references_json TEXT NOT NULL DEFAULT '[]', from_json TEXT NOT NULL, to_json TEXT NOT NULL DEFAULT '[]', cc_json TEXT NOT NULL DEFAULT '[]', bcc_json TEXT NOT NULL DEFAULT '[]', reply_to_json TEXT NOT NULL DEFAULT '[]', subject TEXT NOT NULL DEFAULT '', preview TEXT NOT NULL DEFAULT '', body_text TEXT NOT NULL DEFAULT '', received_at INTEGER NOT NULL, sent_at INTEGER, sent_offset TEXT, languages_json TEXT NOT NULL DEFAULT '[]', has_attachment INTEGER NOT NULL DEFAULT 0, is_seen INTEGER NOT NULL DEFAULT 0, is_flagged INTEGER NOT NULL DEFAULT 0, is_draft INTEGER NOT NULL DEFAULT 0, is_answered INTEGER NOT NULL DEFAULT 0, ai_generated INTEGER NOT NULL DEFAULT 0, raw_blob_key TEXT NOT NULL, raw_size INTEGER NOT NULL, modseq INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE mail_message_folders (workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, folder_id TEXT NOT NULL, message_id TEXT NOT NULL, imap_uid INTEGER NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (folder_id, message_id), UNIQUE (folder_id, imap_uid));
CREATE TABLE mail_labels (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, name TEXT NOT NULL, color TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, UNIQUE (mailbox_id, name));
CREATE TABLE mail_message_labels (workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, message_id TEXT NOT NULL, label_id TEXT NOT NULL, PRIMARY KEY (message_id, label_id));
CREATE TABLE mail_drafts (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, rfc_message_id TEXT NOT NULL, from_address TEXT NOT NULL, to_json TEXT NOT NULL DEFAULT '[]', cc_json TEXT NOT NULL DEFAULT '[]', bcc_json TEXT NOT NULL DEFAULT '[]', subject TEXT NOT NULL DEFAULT '', body_text TEXT NOT NULL DEFAULT '', in_reply_to TEXT, references_json TEXT NOT NULL DEFAULT '[]', attachments_json TEXT NOT NULL DEFAULT '[]', headers_json TEXT NOT NULL DEFAULT '{}', ai_generated INTEGER NOT NULL DEFAULT 0, saved_at INTEGER NOT NULL);
CREATE TABLE mail_attachments (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, message_id TEXT NOT NULL, part_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL, size INTEGER NOT NULL, cid TEXT, is_inline INTEGER NOT NULL DEFAULT 0, blob_key TEXT NOT NULL);
CREATE TABLE mail_outbox_queue (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, send_id TEXT, mailbox_id TEXT, rfc_message_id TEXT NOT NULL, env_id TEXT NOT NULL, mail_from TEXT NOT NULL, rcpt_to TEXT NOT NULL, rcpt_domain TEXT NOT NULL, raw_blob_key TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', attempt_count INTEGER NOT NULL DEFAULT 0, next_retry_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, lease_owner TEXT, lease_until INTEGER, remote_host TEXT, last_smtp_code INTEGER, last_smtp_reply TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE mail_delivery_events (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, send_id TEXT, queue_id TEXT, rfc_message_id TEXT NOT NULL, recipient TEXT NOT NULL, status TEXT NOT NULL, smtp_code INTEGER, smtp_reply TEXT, remote_host TEXT, attempt INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
"#;

#[derive(Default)]
struct NoopEvents;

#[async_trait]
impl MailEventSink for NoopEvents {
    async fn publish_arrived(&self, _: &str, _: &ArrivedEvent) -> Result<(), MailError> {
        Ok(())
    }
    async fn publish_modseq(&self, _: &str, _: &ModseqEvent) -> Result<(), MailError> {
        Ok(())
    }
    async fn publish_queue_wake(&self, _: &QueueWakeEvent) -> Result<(), MailError> {
        Ok(())
    }
}

#[tokio::test]
async fn outbound_multiline_451_550_and_data_midstream_disconnect() {
    let raw = b"From: alice@local.test\r\nTo: bob@remote.test\r\nSubject: Fault Test\r\nMessage-ID: <f1@local.test>\r\n\r\nHello\r\n";

    // 1. Multiline 451 greylisting -> TransientFailure(451)
    let l451 = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let a451 = l451.local_addr().unwrap();
    let t451 = tokio::spawn(async move {
        if let Ok((s, _)) = l451.accept().await {
            let (r, mut w) = s.into_split();
            let mut r = BufReader::new(r);
            let _ = w.write_all(b"220 mx1.remote.test ESMTP\r\n").await;
            let mut line = String::new();
            loop {
                line.clear();
                if r.read_line(&mut line).await.unwrap_or(0) == 0 {
                    break;
                }
                let upper = line.to_ascii_uppercase();
                if upper.starts_with("EHLO") {
                    let _ = w
                        .write_all(b"250-mx1.remote.test\r\n250 8BITMIME\r\n")
                        .await;
                } else if upper.starts_with("MAIL ") {
                    let _ = w.write_all(b"250 2.1.0 OK\r\n").await;
                } else if upper.starts_with("RCPT ") {
                    let _ = w
                        .write_all(
                            b"451-4.7.1 Greylisted temporarily\r\n451 4.7.1 Try again later\r\n",
                        )
                        .await;
                } else if upper.starts_with("QUIT") {
                    let _ = w.write_all(b"221 Bye\r\n").await;
                    break;
                }
            }
        }
    });
    let out451 = deliver_direct_to_addr(
        a451,
        "mx1.remote.test",
        "mx1.remote.test",
        "mail.local.test",
        "alice@local.test",
        "bob@remote.test",
        "env-451",
        raw,
        true,
        Duration::from_secs(5),
    )
    .await;
    t451.abort();
    assert!(
        matches!(
            out451,
            SmtpDeliveryOutcome::TransientFailure {
                smtp_code: Some(451),
                ..
            }
        ),
        "multiline 451 must classify as TransientFailure(451): {out451:?}"
    );

    // 2. Multiline 550 permanent user-unknown -> PermanentFailure(550)
    let l550 = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let a550 = l550.local_addr().unwrap();
    let t550 = tokio::spawn(async move {
        if let Ok((s, _)) = l550.accept().await {
            let (r, mut w) = s.into_split();
            let mut r = BufReader::new(r);
            let _ = w.write_all(b"220 mx2.remote.test ESMTP\r\n").await;
            let mut line = String::new();
            loop {
                line.clear();
                if r.read_line(&mut line).await.unwrap_or(0) == 0 {
                    break;
                }
                let upper = line.to_ascii_uppercase();
                if upper.starts_with("EHLO") {
                    let _ = w
                        .write_all(b"250-mx2.remote.test\r\n250 8BITMIME\r\n")
                        .await;
                } else if upper.starts_with("MAIL ") {
                    let _ = w.write_all(b"250 2.1.0 OK\r\n").await;
                } else if upper.starts_with("RCPT ") {
                    let _ = w
                        .write_all(
                            b"550-5.1.1 The email account that you tried to reach\r\n550 5.1.1 does not exist\r\n",
                        )
                        .await;
                } else if upper.starts_with("QUIT") {
                    let _ = w.write_all(b"221 Bye\r\n").await;
                    break;
                }
            }
        }
    });
    let out550 = deliver_direct_to_addr(
        a550,
        "mx2.remote.test",
        "mx2.remote.test",
        "mail.local.test",
        "alice@local.test",
        "nobody@remote.test",
        "env-550",
        raw,
        true,
        Duration::from_secs(5),
    )
    .await;
    t550.abort();
    assert!(
        matches!(
            out550,
            SmtpDeliveryOutcome::PermanentFailure {
                smtp_code: Some(550),
                ..
            }
        ),
        "multiline 550 must classify as PermanentFailure(550): {out550:?}"
    );

    // 3. Abrupt TCP drop right after 354 Start mail input -> TransientFailure (must retry!)
    let ldrop = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adrop = ldrop.local_addr().unwrap();
    let tdrop = tokio::spawn(async move {
        if let Ok((s, _)) = ldrop.accept().await {
            let (r, mut w) = s.into_split();
            let mut r = BufReader::new(r);
            let _ = w.write_all(b"220 mx3.remote.test ESMTP\r\n").await;
            let mut line = String::new();
            loop {
                line.clear();
                if r.read_line(&mut line).await.unwrap_or(0) == 0 {
                    break;
                }
                let upper = line.to_ascii_uppercase();
                if upper.starts_with("EHLO") {
                    let _ = w
                        .write_all(b"250-mx3.remote.test\r\n250 8BITMIME\r\n")
                        .await;
                } else if upper.starts_with("MAIL ") || upper.starts_with("RCPT ") {
                    let _ = w.write_all(b"250 OK\r\n").await;
                } else if upper.starts_with("DATA") {
                    let _ = w.write_all(b"354 Go ahead\r\n").await;
                    let _ = w.flush().await;
                    // Drop TCP connection mid-DATA without 250!
                    break;
                }
            }
        }
    });
    let out_drop = deliver_direct_to_addr(
        adrop,
        "mx3.remote.test",
        "mx3.remote.test",
        "mail.local.test",
        "alice@local.test",
        "bob@remote.test",
        "env-drop",
        raw,
        true,
        Duration::from_secs(5),
    )
    .await;
    tdrop.abort();
    assert!(
        matches!(out_drop, SmtpDeliveryOutcome::TransientFailure { .. }),
        "mid-DATA TCP disconnect must classify as TransientFailure: {out_drop:?}"
    );
}

#[tokio::test]
async fn outbound_primary_mx_421_failover_to_secondary_mx_and_long_line_safety() {
    let dir = tempdir().unwrap();
    let db = DbPool::connect(dir.path().join("mox-out.db").to_str().unwrap())
        .await
        .unwrap();
    if let DbPool::Sqlite(ref pool) = db {
        sqlx::raw_sql(DDL).execute(pool).await.unwrap();
        sqlx::query(
            "INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('ws-1', 'WS', 1, 'admin')",
        )
        .execute(pool)
        .await
        .unwrap();
    }
    let blobs = Arc::new(LocalBlobStore::new(dir.path().join("blobs")).unwrap());
    let store = Arc::new(MailStore::new(
        db,
        blobs,
        Arc::new(DkimKeySealer::ephemeral_test()),
        Arc::new(NoopEvents),
    ));
    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "local.test".to_string(),
            dkim_selector: Some("s1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .await
        .unwrap();
    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@local.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("Alice".to_string()),
            quota_bytes: None,
        })
        .await
        .unwrap();

    // Primary MX (pref 10): responds 421 Service not available at greeting
    let primary_hits = Arc::new(Mutex::new(0u32));
    let l_pri = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let a_pri = l_pri.local_addr().unwrap();
    let ph = Arc::clone(&primary_hits);
    let t_pri = tokio::spawn(async move {
        if let Ok((mut s, _)) = l_pri.accept().await {
            *ph.lock().unwrap() += 1;
            let _ = s.write_all(b"421 4.3.2 Primary MX busy\r\n").await;
        }
    });

    // Secondary MX (pref 20): accepts delivery and captures exact wire bytes
    let captured_wire = Arc::new(Mutex::new(Vec::<u8>::new()));
    let l_sec = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let a_sec = l_sec.local_addr().unwrap();
    let cw = Arc::clone(&captured_wire);
    let t_sec = tokio::spawn(async move {
        if let Ok((s, _)) = l_sec.accept().await {
            let (r, mut w) = s.into_split();
            let mut r = BufReader::new(r);
            let _ = w.write_all(b"220 mx2.failover.test ESMTP\r\n").await;
            let mut line = String::new();
            let mut in_data = false;
            loop {
                line.clear();
                if r.read_line(&mut line).await.unwrap_or(0) == 0 {
                    break;
                }
                if in_data {
                    if line == ".\r\n" || line == ".\n" {
                        in_data = false;
                        let _ = w.write_all(b"250 2.0.0 Queued on secondary MX\r\n").await;
                    } else {
                        let unstuffed = line
                            .strip_prefix("..")
                            .map(|s| format!(".{s}"))
                            .unwrap_or_else(|| line.clone());
                        cw.lock().unwrap().extend_from_slice(unstuffed.as_bytes());
                    }
                    continue;
                }
                let upper = line.to_ascii_uppercase();
                if upper.starts_with("EHLO") {
                    let _ = w
                        .write_all(b"250-mx2.failover.test\r\n250 8BITMIME\r\n")
                        .await;
                } else if upper.starts_with("MAIL ") || upper.starts_with("RCPT ") {
                    let _ = w.write_all(b"250 OK\r\n").await;
                } else if upper.starts_with("DATA") {
                    in_data = true;
                    let _ = w.write_all(b"354 Send data\r\n").await;
                } else if upper.starts_with("QUIT") {
                    let _ = w.write_all(b"221 Bye\r\n").await;
                    break;
                }
            }
        }
    });

    let mut mx_routes = HashMap::new();
    mx_routes.insert(
        "failover.test".to_string(),
        vec![
            ("mx1.failover.test".to_string(), a_pri),
            ("mx2.failover.test".to_string(), a_sec),
        ],
    );

    let worker = OutboxWorker::new(
        Arc::clone(&store),
        Arc::new(MimeLimits::default()),
        Arc::new(NoopEvents),
        Arc::new(LocalMxRateLimiter::default()),
        OutboxWorkerConfig {
            ehlo_domain: "mail.local.test".to_string(),
            allow_loopback_in_test: true,
            test_mx_routes: Some(mx_routes),
            ..OutboxWorkerConfig::default()
        },
    );

    // Send a message with a 2,500-char unbroken line (tests RFC 5321 §4.5.3.1.6 line folding/QP)
    let long_body = "L".repeat(2500);
    let outcome = worker
        .submit_send(
            "ws-1",
            &alice.id,
            &SendRequest {
                visible_to: None,
                visible_cc: None,
                reply_to: Vec::new(),
                send: "send-failover-1".to_string(),
                message_id: "<failover-long-1@local.test>".to_string(),
                from: "alice@local.test".to_string(),
                to: vec!["bob@failover.test".to_string()],
                cc: vec![],
                bcc: vec![],
                subject: "MX Failover & Long Line".to_string(),
                text: long_body.clone(),
                html: None,
                in_reply_to: None,
                references: vec![],
                attachments: vec![],
                ai_generated: false,
                headers: BTreeMap::new(),
                retry: false,
            },
        )
        .await
        .unwrap();

    worker.process_once().await.unwrap();
    t_pri.abort();
    t_sec.abort();

    // Primary MX was tried first (hit == 1), failed 421, then seamlessly failed over to secondary MX!
    assert_eq!(
        *primary_hits.lock().unwrap(),
        1,
        "primary MX must be tried first"
    );
    let wire = captured_wire.lock().unwrap().clone();
    assert!(
        !wire.is_empty(),
        "secondary MX must have received the message"
    );

    // Verify EVERY wire line <= 998 octets (RFC 5321 §4.5.3.1.6)
    for line in wire.split(|&b| b == b'\n') {
        let len = line.strip_suffix(b"\r").unwrap_or(line).len();
        assert!(
            len <= 998,
            "outbound wire line exceeded RFC 5321 998-byte limit: {len} bytes"
        );
    }

    // Verify decoded body matches the exact 2,500-char original string without corruption
    let parsed = parse_rfc5322(&wire, &MimeLimits::default()).unwrap();
    assert_eq!(parsed.body_text.trim(), long_body);

    // Verify delivery event recorded Delivered via secondary MX
    let events = store
        .search_delivery(&DeliverySearchQuery {
            workspace_id: "ws-1".to_string(),
            send_id: Some(outcome.send),
            sender: None,
            recipient: None,
            message_id: None,
            after: None,
            before: None,
            limit: Some(10),
            cursor: None,
        })
        .await
        .unwrap();
    assert!(
        events
            .items
            .iter()
            .any(|e| e.state == OutboxState::Accepted),
        "expected Accepted outbox state after MX failover: {events:?}"
    );
}
