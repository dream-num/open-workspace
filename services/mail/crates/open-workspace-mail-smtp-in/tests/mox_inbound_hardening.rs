//! Mox-inspired inbound SMTP hardening suite:
//! - RFC 6531 SMTPUTF8 + Punycode international domain delivery
//! - Rspamd malformed JSON / HTTP 503 fail-open vs fail-closed resilience
//! - ClamAV mid-stream disconnect & malformed verdict fail-closed resilience
//! - RFC 3834 vacation auto-reply loop suppression & per-sender cooldown deduplication.

use async_trait::async_trait;
use open_workspace_mail_model::api::{
    CreateMailboxRequest, DomainProvisionRequest, SetVacationRequest,
};
use open_workspace_mail_model::events::NoopMailEventSink;
use open_workspace_mail_model::gateway::{
    EventsArrivedRequest, GatewayAuthEnvelope, GatewayClient, GatewayRouteEnvelope,
};
use open_workspace_mail_model::{
    FolderRole, GatewayAuthRequest, GatewayAuthResponse, GatewayRouteRequest, GatewayRouteResponse,
    MailError, MailboxKind,
};
use open_workspace_mail_search::DbSearchBackend;
use open_workspace_mail_smtp_in::{
    suppresses_auto_reply, RspamdFailMode, SmtpInConfig, SmtpInServer,
};
use open_workspace_mail_store::{DbPool, DkimKeySealer, LocalBlobStore, MailStore};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::tempdir;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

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
CREATE TABLE mail_vacation_sent (workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, sender_address TEXT NOT NULL, last_sent_at INTEGER NOT NULL, PRIMARY KEY (mailbox_id, sender_address));
"#;

#[derive(Default)]
struct AllowGateway {
    routes: Mutex<HashMap<String, (String, String)>>,
}

#[async_trait]
impl GatewayClient for AllowGateway {
    async fn route(&self, req: &GatewayRouteRequest) -> Result<GatewayRouteEnvelope, MailError> {
        if let Some((ws, mbx)) = self
            .routes
            .lock()
            .unwrap()
            .get(&req.address.to_ascii_lowercase())
            .cloned()
        {
            return Ok(GatewayRouteEnvelope {
                route: GatewayRouteResponse {
                    action: "accept".to_string(),
                    smtp_code: Some(250),
                    workspace_id: Some(ws),
                    mailbox_id: Some(mbx),
                    kind: Some(MailboxKind::Personal),
                },
                policy: None,
            });
        }
        Ok(GatewayRouteEnvelope {
            route: GatewayRouteResponse {
                action: "reject".to_string(),
                smtp_code: Some(550),
                workspace_id: None,
                mailbox_id: None,
                kind: None,
            },
            policy: None,
        })
    }

    async fn auth(&self, _: &GatewayAuthRequest) -> Result<GatewayAuthEnvelope, MailError> {
        Ok(GatewayAuthEnvelope {
            auth: GatewayAuthResponse {
                ok: false,
                workspace_id: None,
                user_id: None,
                mailboxes: vec![],
                reason: None,
            },
            outbound_policy: None,
            security_policy: None,
        })
    }

    async fn events_arrived(&self, _: &EventsArrivedRequest) -> Result<(), MailError> {
        Ok(())
    }
}

async fn read_reply<R: tokio::io::AsyncBufRead + Unpin>(r: &mut R) -> Vec<String> {
    let mut lines = Vec::new();
    loop {
        let mut line = String::new();
        let n = tokio::time::timeout(Duration::from_secs(5), r.read_line(&mut line))
            .await
            .expect("SMTP reply timeout")
            .unwrap();
        assert!(n > 0, "unexpected EOF");
        let is_last = line.len() >= 4 && line.as_bytes()[3] == b' ';
        lines.push(line);
        if is_last {
            break;
        }
    }
    lines
}

async fn setup_store() -> (tempfile::TempDir, Arc<MailStore>, String) {
    let dir = tempdir().unwrap();
    let db = DbPool::connect(dir.path().join("smtp-mox.db").to_str().unwrap())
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
        Arc::new(NoopMailEventSink),
    ));
    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "local.test".to_string(),
            dkim_selector: None,
            dkim_alg: None,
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
    (dir, store, alice.id)
}

async fn spawn_smtp(
    store: Arc<MailStore>,
    gw: Arc<dyn GatewayClient>,
    mut cfg: SmtpInConfig,
) -> (SocketAddr, watch::Sender<bool>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    cfg.bind = addr;
    let search = Arc::new(DbSearchBackend::new(Arc::clone(&store)));
    let (tx, rx) = watch::channel(false);
    let srv = Arc::new(SmtpInServer::new(
        store,
        search,
        gw,
        Arc::new(NoopMailEventSink),
        cfg,
    ));
    tokio::spawn(async move {
        let _ = srv.serve(listener, rx).await;
    });
    (addr, tx)
}

#[tokio::test]
async fn smtputf8_and_punycode_inbound_delivery() {
    let (_dir, store, alice_id) = setup_store().await;
    let gw = Arc::new(AllowGateway::default());
    gw.routes.lock().unwrap().insert(
        "alice@local.test".to_string(),
        ("ws-1".to_string(), alice_id.clone()),
    );

    let (addr, tx) = spawn_smtp(
        Arc::clone(&store),
        gw,
        SmtpInConfig {
            ehlo_domain: "mx.local.test".to_string(),
            ..SmtpInConfig::default()
        },
    )
    .await;

    let stream = TcpStream::connect(addr).await.unwrap();
    let (r, mut w) = stream.into_split();
    let mut r = BufReader::new(r);
    assert!(read_reply(&mut r).await[0].starts_with("220"));

    w.write_all(b"EHLO xn--fiq228c.test\r\n").await.unwrap();
    let ehlo = read_reply(&mut r).await.join("");
    assert!(ehlo.contains("SMTPUTF8") && ehlo.contains("8BITMIME"));

    // RFC 6531 SMTPUTF8 envelope with UTF-8 local-part + Punycode domain
    w.write_all("MAIL FROM:<用户@xn--fiq228c.test> SMTPUTF8 BODY=8BITMIME\r\n".as_bytes())
        .await
        .unwrap();
    let mr = read_reply(&mut r).await;
    assert!(
        mr[0].starts_with("250"),
        "SMTPUTF8 MAIL FROM failed: {mr:?}"
    );

    w.write_all(b"RCPT TO:<alice@local.test>\r\n")
        .await
        .unwrap();
    assert!(read_reply(&mut r).await[0].starts_with("250"));

    w.write_all(b"DATA\r\n").await.unwrap();
    assert!(read_reply(&mut r).await[0].starts_with("354"));

    let msg = concat!(
        "From: 测试发件人 <用户@xn--fiq228c.test>\r\n",
        "To: alice@local.test\r\n",
        "Subject: 国际化邮件 SMTPUTF8 测试\r\n",
        "Date: Sat, 12 Dec 2026 16:00:00 +0000\r\n",
        "Message-ID: <utf8-01@xn--fiq228c.test>\r\n",
        "Content-Type: text/plain; charset=utf-8\r\n",
        "\r\n",
        "你好，这是一封原生 UTF-8 国际邮件。\r\n",
        ".\r\n"
    );
    w.write_all(msg.as_bytes()).await.unwrap();
    let dr = read_reply(&mut r).await;
    assert!(dr[0].starts_with("250"), "SMTPUTF8 DATA failed: {dr:?}");

    w.write_all(b"QUIT\r\n").await.unwrap();
    let _ = read_reply(&mut r).await;
    let _ = tx.send(true);

    // Verify stored message preserves full UTF-8 subject and body
    let list = store
        .list_messages(
            "ws-1",
            &alice_id,
            None,
            Some(FolderRole::Inbox),
            None,
            10,
            0,
        )
        .await
        .unwrap();
    assert_eq!(list.messages.len(), 1);
    assert_eq!(list.messages[0].subject, "国际化邮件 SMTPUTF8 测试");
    assert!(list.messages[0].preview.contains("原生 UTF-8"));
}

#[tokio::test]
async fn scanner_malformed_responses_and_disconnects_respect_fail_mode() {
    let (_dir, store, alice_id) = setup_store().await;
    let gw = Arc::new(AllowGateway::default());
    gw.routes.lock().unwrap().insert(
        "alice@local.test".to_string(),
        ("ws-1".to_string(), alice_id.clone()),
    );

    // 1. Mock Rspamd HTTP server returning malformed JSON + 200 OK
    let bad_rspamd_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let bad_rspamd_addr = bad_rspamd_listener.local_addr().unwrap();
    let rspamd_task = tokio::spawn(async move {
        while let Ok((mut s, _)) = bad_rspamd_listener.accept().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let _ = s.read(&mut buf).await;
                let resp =
                    "HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\n{not-json!";
                let _ = s.write_all(resp.as_bytes()).await;
            });
        }
    });

    // Fail-Closed -> malformed Rspamd JSON must temp-fail (451)
    let (addr_closed, tx_c) = spawn_smtp(
        Arc::clone(&store),
        Arc::clone(&gw) as Arc<dyn GatewayClient>,
        SmtpInConfig {
            ehlo_domain: "mx.local.test".to_string(),
            rspamd_url: Some(format!("http://{bad_rspamd_addr}")),
            rspamd_fail_mode: RspamdFailMode::Closed,
            ..SmtpInConfig::default()
        },
    )
    .await;

    {
        let stream = TcpStream::connect(addr_closed).await.unwrap();
        let (r, mut w) = stream.into_split();
        let mut r = BufReader::new(r);
        let _ = read_reply(&mut r).await;
        w.write_all(b"EHLO sender.test\r\n").await.unwrap();
        let _ = read_reply(&mut r).await;
        w.write_all(b"MAIL FROM:<a@sender.test>\r\n").await.unwrap();
        let _ = read_reply(&mut r).await;
        w.write_all(b"RCPT TO:<alice@local.test>\r\n")
            .await
            .unwrap();
        let _ = read_reply(&mut r).await;
        w.write_all(b"DATA\r\n").await.unwrap();
        let _ = read_reply(&mut r).await;
        w.write_all(b"From: a@sender.test\r\nTo: alice@local.test\r\nSubject: Malformed Rspamd\r\nMessage-ID: <mr1@sender.test>\r\n\r\nhi\r\n.\r\n").await.unwrap();
        let dr = read_reply(&mut r).await;
        assert!(
            dr[0].starts_with("451"),
            "fail-closed malformed Rspamd JSON must return 451: {dr:?}"
        );
    }
    let _ = tx_c.send(true);

    // Fail-Open -> malformed Rspamd JSON allows delivery (250)
    let (addr_open, tx_o) = spawn_smtp(
        Arc::clone(&store),
        Arc::clone(&gw) as Arc<dyn GatewayClient>,
        SmtpInConfig {
            ehlo_domain: "mx.local.test".to_string(),
            rspamd_url: Some(format!("http://{bad_rspamd_addr}")),
            rspamd_fail_mode: RspamdFailMode::Open,
            ..SmtpInConfig::default()
        },
    )
    .await;

    {
        let stream = TcpStream::connect(addr_open).await.unwrap();
        let (r, mut w) = stream.into_split();
        let mut r = BufReader::new(r);
        let _ = read_reply(&mut r).await;
        w.write_all(b"EHLO sender.test\r\n").await.unwrap();
        let _ = read_reply(&mut r).await;
        w.write_all(b"MAIL FROM:<a@sender.test>\r\n").await.unwrap();
        let _ = read_reply(&mut r).await;
        w.write_all(b"RCPT TO:<alice@local.test>\r\n")
            .await
            .unwrap();
        let _ = read_reply(&mut r).await;
        w.write_all(b"DATA\r\n").await.unwrap();
        let _ = read_reply(&mut r).await;
        w.write_all(b"From: a@sender.test\r\nTo: alice@local.test\r\nSubject: FailOpen Rspamd\r\nMessage-ID: <mr2@sender.test>\r\n\r\nhi\r\n.\r\n").await.unwrap();
        let dr = read_reply(&mut r).await;
        assert!(
            dr[0].starts_with("250"),
            "fail-open malformed Rspamd JSON must accept 250: {dr:?}"
        );
    }
    let _ = tx_o.send(true);
    rspamd_task.abort();

    // 2. Mock ClamAV server closing mid-stream / returning garbage -> fail-closed 451 (zero crash)
    let bad_clam_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let bad_clam_addr = bad_clam_listener.local_addr().unwrap();
    let clam_task = tokio::spawn(async move {
        if let Ok((mut s, _)) = bad_clam_listener.accept().await {
            let mut buf = [0u8; 64];
            let _ = s.read(&mut buf).await;
            let _ = s.write_all(b"GARBAGE_VERDICT\0").await;
        }
    });

    let (addr_clam, tx_cl) = spawn_smtp(
        Arc::clone(&store),
        gw,
        SmtpInConfig {
            ehlo_domain: "mx.local.test".to_string(),
            clamav_addr: Some(bad_clam_addr),
            ..SmtpInConfig::default()
        },
    )
    .await;

    {
        let stream = TcpStream::connect(addr_clam).await.unwrap();
        let (r, mut w) = stream.into_split();
        let mut r = BufReader::new(r);
        let _ = read_reply(&mut r).await;
        w.write_all(b"EHLO sender.test\r\n").await.unwrap();
        let _ = read_reply(&mut r).await;
        w.write_all(b"MAIL FROM:<a@sender.test>\r\n").await.unwrap();
        let _ = read_reply(&mut r).await;
        w.write_all(b"RCPT TO:<alice@local.test>\r\n")
            .await
            .unwrap();
        let _ = read_reply(&mut r).await;
        w.write_all(b"DATA\r\n").await.unwrap();
        let _ = read_reply(&mut r).await;
        w.write_all(b"From: a@sender.test\r\nTo: alice@local.test\r\nSubject: ClamGarbage\r\nMessage-ID: <clam1@sender.test>\r\n\r\nhi\r\n.\r\n").await.unwrap();
        let dr = read_reply(&mut r).await;
        assert!(
            dr[0].starts_with("451") || dr[0].starts_with("421"),
            "malformed ClamAV response must fail closed with 4xx: {dr:?}"
        );
    }
    let _ = tx_cl.send(true);
    clam_task.abort();
}

#[tokio::test]
async fn rfc3834_vacation_auto_reply_suppression_and_cooldown_window() {
    let (_dir, store, alice_id) = setup_store().await;

    // All RFC 3834 auto-reply loop suppression vectors
    assert!(suppresses_auto_reply("", None, None, false));
    assert!(suppresses_auto_reply("<>", None, None, false));
    assert!(suppresses_auto_reply(
        "user@remote.test",
        Some("auto-replied"),
        None,
        false
    ));
    assert!(suppresses_auto_reply(
        "user@remote.test",
        Some("auto-generated"),
        None,
        false
    ));
    assert!(suppresses_auto_reply(
        "user@remote.test",
        None,
        Some("bulk"),
        false
    ));
    assert!(suppresses_auto_reply(
        "user@remote.test",
        None,
        Some("list"),
        false
    ));
    assert!(suppresses_auto_reply(
        "user@remote.test",
        None,
        Some("junk"),
        false
    ));
    assert!(suppresses_auto_reply("user@remote.test", None, None, true));
    assert!(!suppresses_auto_reply(
        "human@remote.test",
        Some("no"),
        None,
        false
    ));

    // Store vacation state + per-sender cooldown deduplication
    let eight_days_ms = 8 * 24 * 60 * 60 * 1_000;
    store
        .set_vacation(
            "ws-1",
            &alice_id,
            &SetVacationRequest {
                enabled: true,
                subject: "Out of office".to_string(),
                text_body: "Back next Monday.".to_string(),
                start_at: Some(1_000),
                end_at: Some(10_000 + eight_days_ms * 2),
                expected_version: None,
            },
        )
        .await
        .unwrap();

    // First message from sender-a triggers reply; after marking sent, second within window is suppressed
    assert!(store
        .should_send_vacation_reply("ws-1", &alice_id, "sender-a@remote.test", 10_000)
        .await
        .unwrap());
    store
        .mark_vacation_reply_sent("ws-1", &alice_id, "sender-a@remote.test", 10_000)
        .await
        .unwrap();
    assert!(!store
        .should_send_vacation_reply("ws-1", &alice_id, "sender-a@remote.test", 20_000)
        .await
        .unwrap());
    assert!(store
        .should_send_vacation_reply("ws-1", &alice_id, "sender-b@remote.test", 20_000)
        .await
        .unwrap());
    // Self-address must never trigger auto-reply
    assert!(!store
        .should_send_vacation_reply("ws-1", &alice_id, "alice@local.test", 20_000)
        .await
        .unwrap());
    // After 7-day / cooldown window passes (+8 days), sender-a can receive again
    assert!(store
        .should_send_vacation_reply(
            "ws-1",
            &alice_id,
            "sender-a@remote.test",
            10_000 + eight_days_ms
        )
        .await
        .unwrap());
}
