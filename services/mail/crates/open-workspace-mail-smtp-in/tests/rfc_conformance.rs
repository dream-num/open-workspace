//! Clean-room RFC 5321 / 2920 / 3207 / 7208 / 6376 / 8463 / 7489 conformance suite
//! for `open-workspace-mail-smtp-in`.

use async_trait::async_trait;
use mail_auth::crypto::{Ed25519Key, RsaKey, Sha256};
use mail_auth::dkim::{Canonicalization, DkimSigner};
use mail_auth::headers::HeaderWriter;
use open_workspace_mail_model::api::{CreateMailboxRequest, DomainProvisionRequest};
use open_workspace_mail_model::bus::{ArrivedEvent, ModseqEvent, QueueWakeEvent};
use open_workspace_mail_model::events::MailEventSink;
use open_workspace_mail_model::gateway::{
    EventsArrivedRequest, GatewayAuthEnvelope, GatewayClient, GatewayRouteEnvelope,
    GatewayRoutePolicy,
};
use open_workspace_mail_model::{
    GatewayAuthRequest, GatewayRouteRequest, GatewayRouteResponse, MailError, MailboxKind,
};
use open_workspace_mail_search::DbSearchBackend;
use open_workspace_mail_smtp_in::{
    InboundIngestInput, MockDnsResolver, SmtpInConfig, SmtpInServer,
};
use open_workspace_mail_store::blob::LocalBlobStore;
use open_workspace_mail_store::db::DbPool;
use open_workspace_mail_store::dkim::DkimKeySealer;
use open_workspace_mail_store::{generate_dkim_keypair, DkimAlg, MailStore};
use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

const TEST_SCHEMA_DDL: &str = r#"
CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, join_policy TEXT NOT NULL DEFAULT 'invitation', created_at INTEGER NOT NULL, created_by TEXT NOT NULL);
CREATE TABLE mail_blobs (blob_key TEXT PRIMARY KEY, sha256 TEXT NOT NULL, compression TEXT NOT NULL DEFAULT 'zstd', raw_size INTEGER NOT NULL, stored_size INTEGER NOT NULL, ref_count INTEGER NOT NULL DEFAULT 1, unreferenced_at INTEGER, created_at INTEGER NOT NULL);
CREATE TABLE mail_domains (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, domain TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0, dkim_selector TEXT NOT NULL, dkim_alg TEXT NOT NULL DEFAULT 'ed25519', dkim_public_key TEXT NOT NULL, dkim_secret_ref TEXT NOT NULL, dkim_next_selector TEXT, dkim_next_public_key TEXT, dkim_next_secret_ref TEXT, outbound_mode TEXT NOT NULL DEFAULT 'direct', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (domain));
CREATE TABLE mail_mailboxes (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, domain_id TEXT NOT NULL, address TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', display_name TEXT NOT NULL DEFAULT '', text_signature TEXT NOT NULL DEFAULT '', vacation_json TEXT, version INTEGER NOT NULL DEFAULT 1, modseq INTEGER NOT NULL DEFAULT 1, quota_bytes INTEGER NOT NULL DEFAULT 10737418240, used_bytes INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE UNIQUE INDEX mail_mailboxes_active_addr ON mail_mailboxes (workspace_id, address) WHERE status = 'active';
CREATE TABLE mail_folders (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, name TEXT NOT NULL, role TEXT, parent_id TEXT, uid_validity INTEGER NOT NULL, next_uid INTEGER NOT NULL DEFAULT 1, total_count INTEGER NOT NULL DEFAULT 0, unread_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, UNIQUE (mailbox_id, role), UNIQUE (mailbox_id, name));
CREATE TABLE mail_threads (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, subject_norm TEXT NOT NULL DEFAULT '', last_received_at INTEGER NOT NULL, message_count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE mail_messages (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, thread_id TEXT NOT NULL, rfc_message_id TEXT NOT NULL, idempotency_key TEXT, in_reply_to_json TEXT NOT NULL DEFAULT '[]', references_json TEXT NOT NULL DEFAULT '[]', from_json TEXT NOT NULL, to_json TEXT NOT NULL DEFAULT '[]', cc_json TEXT NOT NULL DEFAULT '[]', bcc_json TEXT NOT NULL DEFAULT '[]', reply_to_json TEXT NOT NULL DEFAULT '[]', subject TEXT NOT NULL DEFAULT '', preview TEXT NOT NULL DEFAULT '', body_text TEXT NOT NULL DEFAULT '', received_at INTEGER NOT NULL, sent_at INTEGER, sent_offset TEXT, languages_json TEXT NOT NULL DEFAULT '[]', has_attachment INTEGER NOT NULL DEFAULT 0, is_seen INTEGER NOT NULL DEFAULT 0, is_flagged INTEGER NOT NULL DEFAULT 0, is_draft INTEGER NOT NULL DEFAULT 0, is_answered INTEGER NOT NULL DEFAULT 0, ai_generated INTEGER NOT NULL DEFAULT 0, raw_blob_key TEXT NOT NULL, raw_size INTEGER NOT NULL, modseq INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE VIRTUAL TABLE mail_messages_fts USING fts5(subject, body_text, from_json, to_json, content='mail_messages', content_rowid='rowid');
CREATE TRIGGER mail_messages_ai AFTER INSERT ON mail_messages BEGIN INSERT INTO mail_messages_fts(rowid, subject, body_text, from_json, to_json) VALUES (new.rowid, new.subject, new.body_text, new.from_json, new.to_json); END;
CREATE TABLE mail_message_folders (workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, folder_id TEXT NOT NULL, message_id TEXT NOT NULL, imap_uid INTEGER NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (folder_id, message_id), UNIQUE (folder_id, imap_uid));
CREATE TABLE mail_drafts (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, rfc_message_id TEXT NOT NULL, from_address TEXT NOT NULL, to_json TEXT NOT NULL DEFAULT '[]', cc_json TEXT NOT NULL DEFAULT '[]', bcc_json TEXT NOT NULL DEFAULT '[]', subject TEXT NOT NULL DEFAULT '', body_text TEXT NOT NULL DEFAULT '', in_reply_to TEXT, references_json TEXT NOT NULL DEFAULT '[]', attachments_json TEXT NOT NULL DEFAULT '[]', headers_json TEXT NOT NULL DEFAULT '{}', ai_generated INTEGER NOT NULL DEFAULT 0, saved_at INTEGER NOT NULL);
CREATE TABLE mail_attachments (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, message_id TEXT NOT NULL, part_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL, size INTEGER NOT NULL, cid TEXT, is_inline INTEGER NOT NULL DEFAULT 0, blob_key TEXT NOT NULL);
CREATE TABLE mail_outbox_queue (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, send_id TEXT, mailbox_id TEXT, rfc_message_id TEXT NOT NULL, env_id TEXT NOT NULL, mail_from TEXT NOT NULL, rcpt_to TEXT NOT NULL, rcpt_domain TEXT NOT NULL, raw_blob_key TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', attempt_count INTEGER NOT NULL DEFAULT 0, next_retry_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, lease_owner TEXT, lease_until INTEGER, remote_host TEXT, last_smtp_code INTEGER, last_smtp_reply TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE mail_delivery_events (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, send_id TEXT, queue_id TEXT, rfc_message_id TEXT NOT NULL, recipient TEXT NOT NULL, status TEXT NOT NULL, smtp_code INTEGER, smtp_reply TEXT, remote_host TEXT, attempt INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
CREATE TABLE mail_app_passwords (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL, prefix TEXT NOT NULL, secret_hash TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER);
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

struct MockGateway {
    routes: Mutex<HashMap<String, GatewayRouteEnvelope>>,
}

impl MockGateway {
    fn new() -> Self {
        Self {
            routes: Mutex::new(HashMap::new()),
        }
    }

    fn allow(&self, address: &str, workspace_id: &str, mailbox_id: &str) {
        self.routes.lock().unwrap().insert(
            address.to_ascii_lowercase(),
            GatewayRouteEnvelope {
                route: GatewayRouteResponse {
                    action: "accept".to_string(),
                    smtp_code: None,
                    workspace_id: Some(workspace_id.to_string()),
                    mailbox_id: Some(mailbox_id.to_string()),
                    kind: Some(MailboxKind::Personal),
                },
                policy: Some(GatewayRoutePolicy {
                    spam_filter_enabled: true,
                    spam_threshold: Some(5.0),
                    spam_action: Some("spam".to_string()),
                    virus_scan_enabled: true,
                    block_executable_attachments: true,
                    max_inbound_bytes: None,
                    max_outbound_attachment_bytes: None,
                    legal_signature: None,
                    blocked_senders: Vec::new(),
                    org_rules: Vec::new(),
                }),
            },
        );
    }
}

#[async_trait]
impl GatewayClient for MockGateway {
    async fn route(&self, req: &GatewayRouteRequest) -> Result<GatewayRouteEnvelope, MailError> {
        if let Some(env) = self
            .routes
            .lock()
            .unwrap()
            .get(&req.address.trim().to_ascii_lowercase())
            .cloned()
        {
            return Ok(env);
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
        unreachable!()
    }

    async fn events_arrived(&self, _: &EventsArrivedRequest) -> Result<(), MailError> {
        Ok(())
    }
}

struct Harness {
    _dir: TempDir,
    store: Arc<MailStore>,
    search: Arc<DbSearchBackend>,
    gateway: Arc<MockGateway>,
    events: Arc<NoopEvents>,
    dns: Arc<MockDnsResolver>,
    alice_id: String,
    bob_id: String,
}

async fn setup() -> Harness {
    let dir = TempDir::new().unwrap();
    let db = DbPool::connect(":memory:").await.unwrap();
    if let DbPool::Sqlite(ref pool) = db {
        sqlx::raw_sql(TEST_SCHEMA_DDL).execute(pool).await.unwrap();
        sqlx::query(
            "INSERT INTO schema_migrations (id, name, applied_at) VALUES (845, 'mail_native', 1)",
        )
        .execute(pool)
        .await
        .unwrap();
        for ws in ["ws-alpha", "ws-beta"] {
            sqlx::query(
                "INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES (?, ?, 'invitation', 1, 'u1')",
            )
            .bind(ws)
            .bind(ws)
            .execute(pool)
            .await
            .unwrap();
        }
    }

    let blobs = Arc::new(LocalBlobStore::new(dir.path().join("blobs")).unwrap());
    let sealer = Arc::new(DkimKeySealer::ephemeral_test());
    let events = Arc::new(NoopEvents);
    let store = Arc::new(MailStore::new(db, blobs, sealer, events.clone()));
    let search = Arc::new(DbSearchBackend::new(Arc::clone(&store)));

    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-alpha".to_string(),
            domain: "alpha.test".to_string(),
            dkim_selector: Some("s1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .await
        .unwrap();
    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-beta".to_string(),
            domain: "beta.test".to_string(),
            dkim_selector: Some("s1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .await
        .unwrap();

    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-alpha".to_string(),
            domain_id: None,
            address: "alice@alpha.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("Alice".to_string()),
            quota_bytes: None,
        })
        .await
        .unwrap();
    let bob = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-beta".to_string(),
            domain_id: None,
            address: "bob@beta.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("Bob".to_string()),
            quota_bytes: None,
        })
        .await
        .unwrap();

    let gateway = Arc::new(MockGateway::new());
    gateway.allow("alice@alpha.test", "ws-alpha", &alice.id);
    gateway.allow("bob@beta.test", "ws-beta", &bob.id);

    Harness {
        _dir: dir,
        store,
        search,
        gateway,
        events,
        dns: Arc::new(MockDnsResolver::new()),
        alice_id: alice.id,
        bob_id: bob.id,
    }
}

async fn spawn(
    h: &Harness,
    mut cfg: SmtpInConfig,
) -> (SocketAddr, watch::Sender<bool>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    cfg.bind = addr;
    let srv = Arc::new(
        SmtpInServer::new(
            h.store.clone(),
            h.search.clone(),
            h.gateway.clone(),
            h.events.clone(),
            cfg,
        )
        .with_dns_resolver(h.dns.clone()),
    );
    let (tx, rx) = watch::channel(false);
    let handle = tokio::spawn(async move {
        let _ = srv.serve(listener, rx).await;
    });
    (addr, tx, handle)
}

async fn read_reply<R: tokio::io::AsyncBufRead + Unpin>(r: &mut R) -> Vec<String> {
    let mut lines = Vec::new();
    loop {
        let mut line = String::new();
        let n = r.read_line(&mut line).await.unwrap();
        assert!(n > 0, "unexpected EOF waiting for SMTP reply");
        let cont = line.len() >= 4 && line.as_bytes()[3] == b'-';
        lines.push(line);
        if !cont {
            break;
        }
    }
    lines
}

#[tokio::test]
async fn rfc5321_command_sequencing_rset_noop_vrfy_help_and_size_precheck() {
    let h = setup().await;
    let cfg = SmtpInConfig {
        ehlo_domain: "mx.alpha.test".to_string(),
        max_message_bytes: 4096,
        max_unauth_errors: 20,
        ..Default::default()
    };
    let (addr, tx, handle) = spawn(&h, cfg).await;

    let stream = TcpStream::connect(addr).await.unwrap();
    let (r, mut w) = stream.into_split();
    let mut reader = BufReader::new(r);

    let banner = read_reply(&mut reader).await;
    assert!(banner[0].starts_with("220 "));

    // Out-of-order commands before EHLO/HELO
    w.write_all(b"MAIL FROM:<sender@outside.test>\r\n")
        .await
        .unwrap();
    assert!(read_reply(&mut reader).await[0].starts_with("503 "));

    w.write_all(b"RCPT TO:<alice@alpha.test>\r\n")
        .await
        .unwrap();
    assert!(read_reply(&mut reader).await[0].starts_with("503 "));

    w.write_all(b"DATA\r\n").await.unwrap();
    assert!(read_reply(&mut reader).await[0].starts_with("503 "));

    // NOOP, VRFY (anti-harvesting 252), HELP
    w.write_all(b"NOOP\r\n").await.unwrap();
    assert!(read_reply(&mut reader).await[0].starts_with("250 "));

    w.write_all(b"VRFY alice@alpha.test\r\n").await.unwrap();
    assert!(read_reply(&mut reader).await[0].starts_with("252 "));

    w.write_all(b"HELP\r\n").await.unwrap();
    assert!(read_reply(&mut reader).await[0].starts_with("214 "));

    // EHLO advertises required ESMTP extensions
    w.write_all(b"EHLO client.outside.test\r\n").await.unwrap();
    let ehlo = read_reply(&mut reader).await.join("");
    for ext in [
        "SIZE 4096",
        "8BITMIME",
        "SMTPUTF8",
        "ENHANCEDSTATUSCODES",
        "PIPELINING",
        "DSN",
    ] {
        assert!(ehlo.contains(ext), "EHLO missing {ext}: {ehlo}");
    }

    // SIZE pre-check rejection BEFORE DATA (RFC 1870)
    w.write_all(b"MAIL FROM:<sender@outside.test> SIZE=99999\r\n")
        .await
        .unwrap();
    assert!(read_reply(&mut reader).await[0].starts_with("552 5.3.4"));

    // Double MAIL without RSET -> 503
    w.write_all(b"MAIL FROM:<sender@outside.test>\r\n")
        .await
        .unwrap();
    assert!(read_reply(&mut reader).await[0].starts_with("250 "));
    w.write_all(b"MAIL FROM:<other@outside.test>\r\n")
        .await
        .unwrap();
    assert!(read_reply(&mut reader).await[0].starts_with("503 "));

    // DATA before RCPT -> 503
    w.write_all(b"DATA\r\n").await.unwrap();
    assert!(read_reply(&mut reader).await[0].starts_with("503 "));

    // RSET clears MAIL state cleanly so a fresh MAIL succeeds
    w.write_all(b"RSET\r\n").await.unwrap();
    assert!(read_reply(&mut reader).await[0].starts_with("250 "));
    w.write_all(b"MAIL FROM:<>\r\n").await.unwrap(); // RFC 5321 null reverse-path
    assert!(read_reply(&mut reader).await[0].starts_with("250 "));

    w.write_all(b"QUIT\r\n").await.unwrap();
    assert!(read_reply(&mut reader).await[0].starts_with("221 "));

    let _ = tx.send(true);
    let _ = handle.await;
}

#[tokio::test]
async fn rfc2920_pipelining_multiple_transactions_and_rfc5321_dot_unstuffing() {
    let h = setup().await;
    let cfg = SmtpInConfig {
        ehlo_domain: "mx.alpha.test".to_string(),
        ..Default::default()
    };
    let (addr, tx, handle) = spawn(&h, cfg).await;

    let stream = TcpStream::connect(addr).await.unwrap();
    let (r, mut w) = stream.into_split();
    let mut reader = BufReader::new(r);
    assert!(read_reply(&mut reader).await[0].starts_with("220 "));

    // Pipelined command batch in a single TCP write (RFC 2920)
    w.write_all(
        b"EHLO pipe.outside.test\r\nMAIL FROM:<pipe@outside.test> BODY=8BITMIME\r\nRCPT TO:<alice@alpha.test>\r\nDATA\r\n",
    )
    .await
    .unwrap();

    assert!(read_reply(&mut reader)
        .await
        .last()
        .unwrap()
        .starts_with("250 "));
    assert!(read_reply(&mut reader).await[0].starts_with("250 "));
    assert!(read_reply(&mut reader).await[0].starts_with("250 "));
    assert!(read_reply(&mut reader).await[0].starts_with("354 "));

    // Message #1 with dot-stuffed lines (RFC 5321 §4.5.2): ".." -> ".", "..." -> "..", "..hidden" -> ".hidden"
    let msg1 = concat!(
        "From: pipe@outside.test\r\n",
        "To: alice@alpha.test\r\n",
        "Subject: Dot Unstuffing\r\n",
        "Message-ID: <dot-01@outside.test>\r\n",
        "\r\n",
        "First line\r\n",
        "..\r\n",
        "...\r\n",
        "..hidden\r\n",
        "Last line\r\n",
        ".\r\n"
    );
    w.write_all(msg1.as_bytes()).await.unwrap();
    assert!(read_reply(&mut reader).await[0].starts_with("250 "));

    // Message #2 on the SAME TCP connection, targeting mixed recipients (valid + unknown + external relay)
    w.write_all(
        b"MAIL FROM:<pipe@outside.test>\r\nRCPT TO:<alice@alpha.test>\r\nRCPT TO:<nobody@alpha.test>\r\nRCPT TO:<relay@thirdparty.test>\r\nDATA\r\n",
    )
    .await
    .unwrap();
    assert!(read_reply(&mut reader).await[0].starts_with("250 ")); // MAIL
    assert!(read_reply(&mut reader).await[0].starts_with("250 ")); // alice
    assert!(read_reply(&mut reader).await[0].starts_with("550 ")); // nobody
    assert!(read_reply(&mut reader).await[0].starts_with("550 ")); // relay refused
    assert!(read_reply(&mut reader).await[0].starts_with("354 ")); // DATA

    let msg2 = concat!(
        "From: pipe@outside.test\r\n",
        "To: alice@alpha.test\r\n",
        "Subject: Second On Same Connection\r\n",
        "Message-ID: <dot-02@outside.test>\r\n",
        "\r\n",
        "Delivered cleanly.\r\n",
        ".\r\n"
    );
    w.write_all(msg2.as_bytes()).await.unwrap();
    assert!(read_reply(&mut reader).await[0].starts_with("250 "));

    w.write_all(b"QUIT\r\n").await.unwrap();
    assert!(read_reply(&mut reader).await[0].starts_with("221 "));

    // Verify Alice received BOTH messages and Tenant Beta received ZERO (multi-tenant isolation)
    let alice_msgs = h
        .store
        .list_messages("ws-alpha", &h.alice_id, Some("inbox"), None, None, 10, 0)
        .await
        .unwrap();
    assert_eq!(alice_msgs.total, 2);

    let bob_msgs = h
        .store
        .list_messages("ws-beta", &h.bob_id, Some("inbox"), None, None, 10, 0)
        .await
        .unwrap();
    assert_eq!(
        bob_msgs.total, 0,
        "tenant beta must remain strictly isolated"
    );

    // Verify exact dot-unstuffed body of message #1
    let dot_summary = alice_msgs
        .messages
        .iter()
        .find(|m| m.subject == "Dot Unstuffing")
        .expect("dot message");
    let raw = h
        .store
        .get_raw_message("ws-alpha", &h.alice_id, &dot_summary.id)
        .await
        .unwrap()
        .unwrap();
    let raw_str = String::from_utf8_lossy(&raw);
    assert!(
        raw_str.contains("First line\r\n.\r\n..\r\n.hidden\r\nLast line\r\n"),
        "expected exact RFC 5321 §4.5.2 dot-unstuffed body, got:\n{raw_str}"
    );

    let _ = tx.send(true);
    let _ = handle.await;
}

#[tokio::test]
async fn rfc7208_spf_rfc6376_dkim_rsa_ed25519_and_rfc7489_dmarc_alignment_matrix() {
    let h = setup().await;
    let rsa_kp = generate_dkim_keypair("corp.example", "rsa", DkimAlg::Rsa2048).unwrap();
    let ed_kp = generate_dkim_keypair("sub.corp.example", "ed", DkimAlg::Ed25519).unwrap();

    // Publish DKIM public keys for RSA-2048 and Ed25519
    h.dns
        .insert_dkim("rsa", "corp.example", &rsa_kp.dns_value)
        .unwrap();
    h.dns
        .insert_dkim("ed", "sub.corp.example", &ed_kp.dns_value)
        .unwrap();

    // SPF vectors:
    // - corp.example: passes for 203.0.113.0/24 via include, fails otherwise
    h.dns
        .insert_spf("corp.example", "v=spf1 include:_spf.corp.example -all")
        .unwrap();
    h.dns
        .insert_spf("_spf.corp.example", "v=spf1 ip4:203.0.113.0/24 -all")
        .unwrap();
    h.dns.insert_spf("sub.corp.example", "v=spf1 -all").unwrap();

    // DMARC policies:
    h.dns
        .insert_dmarc("corp.example", "v=DMARC1; p=reject; adkim=r; aspf=r")
        .unwrap();
    h.dns
        .insert_dmarc("strict.example", "v=DMARC1; p=quarantine; adkim=s; aspf=s")
        .unwrap();
    h.dns
        .insert_spf("strict.example", "v=spf1 ip4:198.51.100.1 -all")
        .unwrap();

    let srv = SmtpInServer::new(
        h.store.clone(),
        h.search.clone(),
        h.gateway.clone(),
        h.events.clone(),
        SmtpInConfig::default(),
    )
    .with_dns_resolver(h.dns.clone());

    // 1) RSA-2048 DKIM + SPF include pass + DMARC p=reject -> ACCEPT in Inbox
    let raw_rsa = concat!(
        "From: ceo@corp.example\r\n",
        "To: alice@alpha.test\r\n",
        "Subject: RSA Signed\r\n",
        "Message-ID: <rsa-ok@corp.example>\r\n",
        "\r\n",
        "Authentic RSA body.\r\n"
    );
    let (_, rsa_der) = pkcs8::SecretDocument::from_pem(&rsa_kp.private_key_pem).unwrap();
    let rsa_key = RsaKey::<Sha256>::from_key_der(PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(
        rsa_der.as_bytes().to_vec(),
    )))
    .unwrap();
    let rsa_sig = DkimSigner::from_key(rsa_key)
        .domain("corp.example")
        .selector("rsa")
        .headers(["From", "To", "Subject", "Message-ID"])
        .header_canonicalization(Canonicalization::Relaxed)
        .body_canonicalization(Canonicalization::Relaxed)
        .sign(raw_rsa.as_bytes())
        .unwrap();
    let signed_rsa = format!("{}{}", rsa_sig.to_header(), raw_rsa);

    let ok_res = srv
        .ingest_inbound_bytes(InboundIngestInput {
            workspace_id: Some("ws-alpha".to_string()),
            address: "alice@alpha.test".to_string(),
            raw_bytes: signed_rsa.as_bytes().to_vec(),
            sender_ip: Some(IpAddr::V4(Ipv4Addr::new(203, 0, 113, 42))),
            helo_domain: Some("mail.corp.example".to_string()),
            mail_from: Some("ceo@corp.example".to_string()),
            pre_resolved_route: None,
            skip_auth_checks: false,
        })
        .await
        .unwrap();
    assert_eq!(ok_res.status, "accepted");
    assert_eq!(ok_res.folder.as_deref(), Some("inbox"));

    // 2) Body tampering breaks RSA DKIM + bad IP breaks SPF -> DMARC p=reject MUST REJECT
    let tampered_rsa = signed_rsa.replace("Authentic RSA body.", "Tampered RSA body!!");
    let tamper_res = srv
        .ingest_inbound_bytes(InboundIngestInput {
            workspace_id: Some("ws-alpha".to_string()),
            address: "alice@alpha.test".to_string(),
            raw_bytes: tampered_rsa.into_bytes(),
            sender_ip: Some(IpAddr::V4(Ipv4Addr::new(198, 51, 100, 99))),
            helo_domain: Some("evil.example".to_string()),
            mail_from: Some("ceo@corp.example".to_string()),
            pre_resolved_route: None,
            skip_auth_checks: false,
        })
        .await
        .unwrap();
    assert_eq!(
        tamper_res.status, "rejected",
        "tampered DKIM + SPF fail under DMARC p=reject must reject: {tamper_res:?}"
    );

    // 3) Relaxed DMARC subdomain DKIM alignment: From: news@corp.example signed by d=sub.corp.example (Ed25519) -> PASS!
    let raw_sub = concat!(
        "From: news@corp.example\r\n",
        "To: alice@alpha.test\r\n",
        "Subject: Subdomain Relaxed Align\r\n",
        "Message-ID: <sub-align@corp.example>\r\n",
        "\r\n",
        "Subdomain Ed25519 aligned.\r\n"
    );
    let (_, ed_der) = pkcs8::SecretDocument::from_pem(&ed_kp.private_key_pem).unwrap();
    let ed_key = Ed25519Key::from_pkcs8_maybe_unchecked_der(ed_der.as_bytes()).unwrap();
    let ed_sig = DkimSigner::from_key(ed_key)
        .domain("sub.corp.example")
        .selector("ed")
        .headers(["From", "To", "Subject", "Message-ID"])
        .sign(raw_sub.as_bytes())
        .unwrap();
    let signed_sub = format!("{}{}", ed_sig.to_header(), raw_sub);
    let align_res = srv
        .ingest_inbound_bytes(InboundIngestInput {
            workspace_id: Some("ws-alpha".to_string()),
            address: "alice@alpha.test".to_string(),
            raw_bytes: signed_sub.into_bytes(),
            sender_ip: Some(IpAddr::V4(Ipv4Addr::new(198, 51, 100, 99))), // SPF fails, DKIM relaxed aligns
            helo_domain: Some("sub.corp.example".to_string()),
            mail_from: Some("bounce@sub.corp.example".to_string()),
            pre_resolved_route: None,
            skip_auth_checks: false,
        })
        .await
        .unwrap();
    assert_eq!(align_res.status, "accepted");
    assert_eq!(align_res.folder.as_deref(), Some("inbox"));

    // 4) Strict DMARC p=quarantine failure routes to Spam folder instead of Inbox
    let raw_quar = concat!(
        "From: alerts@strict.example\r\n",
        "To: alice@alpha.test\r\n",
        "Subject: Quarantined Spoof\r\n",
        "Message-ID: <quar-01@strict.example>\r\n",
        "\r\n",
        "Unauthenticated spoof.\r\n"
    );
    let quar_res = srv
        .ingest_inbound_bytes(InboundIngestInput {
            workspace_id: Some("ws-alpha".to_string()),
            address: "alice@alpha.test".to_string(),
            raw_bytes: raw_quar.as_bytes().to_vec(),
            sender_ip: Some(IpAddr::V4(Ipv4Addr::new(198, 51, 100, 77))),
            helo_domain: Some("evil.example".to_string()),
            mail_from: Some("alerts@strict.example".to_string()),
            pre_resolved_route: None,
            skip_auth_checks: false,
        })
        .await
        .unwrap();
    assert_eq!(quar_res.status, "quarantined");
    assert_eq!(quar_res.folder.as_deref(), Some("spam"));
    let spam_msgs = h
        .store
        .list_messages("ws-alpha", &h.alice_id, Some("spam"), None, None, 10, 0)
        .await
        .unwrap();
    assert!(
        spam_msgs
            .messages
            .iter()
            .any(|m| m.subject == "Quarantined Spoof"),
        "expected DMARC p=quarantine message in Spam folder"
    );
}
