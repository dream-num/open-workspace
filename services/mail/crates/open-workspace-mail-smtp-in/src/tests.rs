use crate::*;
use async_trait::async_trait;
use axum::routing::post;
use axum::{Json, Router};
use mail_auth::crypto::Ed25519Key;
use mail_auth::dkim::DkimSigner;
use mail_auth::headers::HeaderWriter;
use open_workspace_mail_mime::{build_dsn, DsnAction, DsnInput, MAX_MIME_DEPTH, MAX_MIME_PARTS};
use open_workspace_mail_model::api::{
    CreateMailboxRequest, DeliverySearchQuery, DomainProvisionRequest,
};
use open_workspace_mail_model::bus::{ArrivedEvent, ModseqEvent, QueueWakeEvent};
use open_workspace_mail_model::events::MailEventSink;
use open_workspace_mail_model::gateway::{
    EventsArrivedRequest, GatewayAuthEnvelope, GatewayClient, GatewayRouteEnvelope,
    GatewayRoutePolicy,
};
use open_workspace_mail_model::{
    GatewayAuthRequest, GatewayRouteRequest, GatewayRouteResponse, MailError, MailboxKind,
    OutboxState,
};
use open_workspace_mail_search::DbSearchBackend;
use open_workspace_mail_store::blob::LocalBlobStore;
use open_workspace_mail_store::db::DbPool;
use open_workspace_mail_store::dkim::DkimKeySealer;
use open_workspace_mail_store::{
    generate_dkim_keypair, DkimAlg, EnqueueOutboundRequest, MailStore,
};
use ppp::v2::{
    Builder as ProxyV2Builder, Command as ProxyCommand, IPv4, Protocol as ProxyProtocol,
};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex, Once};
use std::time::Duration;
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio_rustls::TlsConnector;

static RUSTLS_INIT: Once = Once::new();

fn ensure_rustls_provider() {
    RUSTLS_INIT.call_once(|| {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    });
}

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
struct RecordingEventSink {
    arrived: Mutex<Vec<(String, ArrivedEvent)>>,
    modseq: Mutex<Vec<(String, ModseqEvent)>>,
}

#[async_trait]
impl MailEventSink for RecordingEventSink {
    async fn publish_arrived(
        &self,
        workspace_id: &str,
        event: &ArrivedEvent,
    ) -> Result<(), MailError> {
        self.arrived
            .lock()
            .unwrap()
            .push((workspace_id.to_string(), event.clone()));
        Ok(())
    }

    async fn publish_modseq(&self, mailbox_id: &str, event: &ModseqEvent) -> Result<(), MailError> {
        self.modseq
            .lock()
            .unwrap()
            .push((mailbox_id.to_string(), event.clone()));
        Ok(())
    }

    async fn publish_queue_wake(&self, _event: &QueueWakeEvent) -> Result<(), MailError> {
        Ok(())
    }
}

struct MockGateway {
    routes: Mutex<HashMap<String, GatewayRouteEnvelope>>,
    seen_route_requests: Mutex<Vec<GatewayRouteRequest>>,
    arrived_events: Mutex<Vec<EventsArrivedRequest>>,
}

impl MockGateway {
    fn new() -> Self {
        Self {
            routes: Mutex::new(HashMap::new()),
            seen_route_requests: Mutex::new(Vec::new()),
            arrived_events: Mutex::new(Vec::new()),
        }
    }

    fn allow_mailbox(
        &self,
        address: &str,
        workspace_id: &str,
        mailbox_id: &str,
        policy: GatewayRoutePolicy,
    ) {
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
                policy: Some(policy),
            },
        );
    }
}

#[async_trait]
impl GatewayClient for MockGateway {
    async fn route(&self, req: &GatewayRouteRequest) -> Result<GatewayRouteEnvelope, MailError> {
        self.seen_route_requests.lock().unwrap().push(req.clone());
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

    async fn auth(&self, _req: &GatewayAuthRequest) -> Result<GatewayAuthEnvelope, MailError> {
        unreachable!("auth is not called by smtp-in")
    }

    async fn events_arrived(&self, event: &EventsArrivedRequest) -> Result<(), MailError> {
        self.arrived_events.lock().unwrap().push(event.clone());
        Ok(())
    }
}

fn default_policy() -> GatewayRoutePolicy {
    GatewayRoutePolicy {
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
    }
}

struct TestHarness {
    _dir: TempDir,
    store: Arc<MailStore>,
    search: Arc<DbSearchBackend>,
    gateway: Arc<MockGateway>,
    events: Arc<RecordingEventSink>,
    dns: Arc<MockDnsResolver>,
    mailbox_id: String,
}

async fn setup_harness() -> TestHarness {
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
        sqlx::query("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('ws-1', 'Test WS', 'invitation', 1, 'admin')")
            .execute(pool)
            .await
            .unwrap();
    }

    let blobs = Arc::new(LocalBlobStore::new(dir.path().to_path_buf()).unwrap());
    let sealer = Arc::new(DkimKeySealer::ephemeral_test());
    let events = Arc::new(RecordingEventSink::default());
    let store = Arc::new(MailStore::new(db, blobs, sealer, events.clone()));
    let search = Arc::new(DbSearchBackend::new(store.clone()));

    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "openworkspace.test".to_string(),
            dkim_selector: None,
            dkim_alg: None,
        })
        .await
        .unwrap();

    let mbx = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@openworkspace.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("Alice".to_string()),
            quota_bytes: None,
        })
        .await
        .unwrap();

    let gateway = Arc::new(MockGateway::new());
    gateway.allow_mailbox(
        "alice@openworkspace.test",
        "ws-1",
        &mbx.id,
        default_policy(),
    );

    let dns = Arc::new(MockDnsResolver::new());

    TestHarness {
        _dir: dir,
        store,
        search,
        gateway,
        events,
        dns,
        mailbox_id: mbx.id,
    }
}

async fn spawn_smtp_server(
    h: &TestHarness,
    mut cfg: SmtpInConfig,
) -> (SocketAddr, watch::Sender<bool>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    cfg.bind = addr;
    cfg.ehlo_domain = "mx.openworkspace.test".to_string();

    let server = Arc::new(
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
        let _ = server.serve(listener, rx).await;
    });
    (addr, tx, handle)
}

async fn read_smtp_reply<R: tokio::io::AsyncBufRead + Unpin>(reader: &mut R) -> Vec<String> {
    let mut lines = Vec::new();
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await.unwrap();
        assert!(n > 0, "unexpected EOF waiting for SMTP reply");
        let trimmed = line.trim_end_matches(['\r', '\n']).to_string();
        let is_last = trimmed.len() >= 4 && trimmed.as_bytes()[3] == b' ';
        lines.push(trimmed);
        if is_last || lines.last().unwrap().len() < 4 {
            break;
        }
    }
    lines
}

#[tokio::test]
async fn valid_smtp_transaction_ingests_prepends_auth_results_and_fires_events() {
    let h = setup_harness().await;
    let (addr, shutdown, handle) = spawn_smtp_server(&h, SmtpInConfig::default()).await;

    let stream = TcpStream::connect(addr).await.unwrap();
    let (r, mut w) = stream.into_split();
    let mut reader = BufReader::new(r);

    let banner = read_smtp_reply(&mut reader).await;
    assert!(banner[0].starts_with("220 "));

    w.write_all(b"EHLO sender.example.org\r\n").await.unwrap();
    let ehlo = read_smtp_reply(&mut reader).await;
    assert!(ehlo.last().unwrap().starts_with("250 "));

    w.write_all(b"MAIL FROM:<bob@example.org>\r\n")
        .await
        .unwrap();
    assert!(read_smtp_reply(&mut reader).await[0].starts_with("250 "));

    w.write_all(b"RCPT TO:<alice@openworkspace.test>\r\n")
        .await
        .unwrap();
    assert!(read_smtp_reply(&mut reader).await[0].starts_with("250 "));

    w.write_all(b"DATA\r\n").await.unwrap();
    assert!(read_smtp_reply(&mut reader).await[0].starts_with("354 "));

    let msg = concat!(
        "From: Bob <bob@example.org>\r\n",
        "To: alice@openworkspace.test\r\n",
        "Subject: Hello SMTP\r\n",
        "Message-ID: <valid-1@example.org>\r\n",
        "Auto-Submitted: no\r\n",
        "List-Unsubscribe: <mailto:unsub@example.org>\r\n",
        "\r\n",
        "..dot-stuffed line\r\n",
        "Plain body\r\n",
        ".\r\n"
    );
    w.write_all(msg.as_bytes()).await.unwrap();
    let data_reply = read_smtp_reply(&mut reader).await;
    assert!(data_reply[0].starts_with("250 "), "reply={data_reply:?}");

    w.write_all(b"QUIT\r\n").await.unwrap();
    assert!(read_smtp_reply(&mut reader).await[0].starts_with("221 "));

    let page = h
        .store
        .list_messages("ws-1", &h.mailbox_id, Some("inbox"), None, None, 10, 0)
        .await
        .unwrap();
    assert_eq!(page.total, 1);
    let detail = h
        .store
        .get_message("ws-1", &h.mailbox_id, &page.messages[0].id)
        .await
        .unwrap()
        .unwrap();
    assert!(detail.body_text.contains(".dot-stuffed line"));
    assert!(!detail.body_text.contains("..dot-stuffed line"));

    let raw = h
        .store
        .get_raw_message("ws-1", &h.mailbox_id, &detail.id)
        .await
        .unwrap()
        .unwrap();
    let raw_str = String::from_utf8_lossy(&raw);
    assert!(
        raw_str.starts_with("Authentication-Results: mx.openworkspace.test;"),
        "raw={raw_str}"
    );

    assert_eq!(h.events.arrived.lock().unwrap().len(), 1);
    {
        let arrived = h.gateway.arrived_events.lock().unwrap();
        assert_eq!(arrived.len(), 1);
        assert_eq!(arrived[0].auto_submitted.as_deref(), Some("no"));
        assert!(arrived[0].list_unsubscribe.is_some());
    }

    let _ = shutdown.send(true);
    let _ = handle.await;
}

#[tokio::test]
async fn starttls_upgrades_stream_and_resets_session_per_rfc3207() {
    ensure_rustls_provider();
    let cert =
        rcgen::generate_simple_self_signed(vec!["mx.openworkspace.test".to_string()]).unwrap();
    let cert_der: CertificateDer<'static> = cert.cert.der().clone();
    let key_der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(cert.key_pair.serialize_der()));

    let server_tls = Arc::new(
        rustls::ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(vec![cert_der.clone()], key_der)
            .unwrap(),
    );

    let mut roots = rustls::RootCertStore::empty();
    roots.add(cert_der).unwrap();
    let client_tls = Arc::new(
        rustls::ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth(),
    );

    let h = setup_harness().await;
    let cfg = SmtpInConfig {
        tls: Some(server_tls),
        ..Default::default()
    };
    let (addr, shutdown, handle) = spawn_smtp_server(&h, cfg).await;

    let tcp = TcpStream::connect(addr).await.unwrap();
    let mut reader = BufReader::new(tcp);

    assert!(read_smtp_reply(&mut reader).await[0].starts_with("220 "));
    reader
        .get_mut()
        .write_all(b"EHLO client.example\r\n")
        .await
        .unwrap();
    let ehlo = read_smtp_reply(&mut reader).await;
    assert!(ehlo.iter().any(|l| l.contains("STARTTLS")));

    reader.get_mut().write_all(b"STARTTLS\r\n").await.unwrap();
    assert!(read_smtp_reply(&mut reader).await[0].starts_with("220 "));

    let tcp_plain = reader.into_inner();
    let connector = TlsConnector::from(client_tls);
    let server_name = ServerName::try_from("mx.openworkspace.test").unwrap();
    let tls_stream = connector.connect(server_name, tcp_plain).await.unwrap();
    let (r, mut w) = tokio::io::split(tls_stream);
    let mut tls_reader = BufReader::new(r);

    // Session state was reset by STARTTLS; MAIL FROM before EHLO must fail with 503.
    w.write_all(b"MAIL FROM:<bob@example.org>\r\n")
        .await
        .unwrap();
    assert!(read_smtp_reply(&mut tls_reader).await[0].starts_with("503 "));

    w.write_all(b"EHLO tls-client.example\r\n").await.unwrap();
    let ehlo_tls = read_smtp_reply(&mut tls_reader).await;
    assert!(!ehlo_tls.iter().any(|l| l.contains("STARTTLS")));

    w.write_all(b"MAIL FROM:<bob@example.org>\r\n")
        .await
        .unwrap();
    assert!(read_smtp_reply(&mut tls_reader).await[0].starts_with("250 "));
    w.write_all(b"RCPT TO:<alice@openworkspace.test>\r\n")
        .await
        .unwrap();
    assert!(read_smtp_reply(&mut tls_reader).await[0].starts_with("250 "));
    w.write_all(b"DATA\r\n").await.unwrap();
    assert!(read_smtp_reply(&mut tls_reader).await[0].starts_with("354 "));
    w.write_all(b"From: bob@example.org\r\nSubject: Over TLS\r\n\r\nSecret\r\n.\r\n")
        .await
        .unwrap();
    assert!(read_smtp_reply(&mut tls_reader).await[0].starts_with("250 "));

    let page = h
        .store
        .list_messages("ws-1", &h.mailbox_id, Some("inbox"), None, None, 10, 0)
        .await
        .unwrap();
    assert_eq!(page.total, 1);

    let _ = shutdown.send(true);
    let _ = handle.await;
}

#[tokio::test]
async fn proxy_protocol_v2_extracts_peer_ip_and_drops_malformed_preambles() {
    let h = setup_harness().await;
    let cfg = SmtpInConfig {
        proxy_protocol: true,
        ..Default::default()
    };
    let (addr, shutdown, handle) = spawn_smtp_server(&h, cfg).await;

    // 1. Malformed preamble must drop immediately without sending 220 banner.
    {
        let mut bad = TcpStream::connect(addr).await.unwrap();
        bad.write_all(b"EHLO spoof.example\r\n").await.unwrap();
        let mut buf = [0u8; 64];
        match bad.read(&mut buf).await {
            Ok(0) | Err(_) => {}
            Ok(n) => panic!(
                "expected immediate drop without SMTP banner, got {:?}",
                String::from_utf8_lossy(&buf[..n])
            ),
        }
    }

    // 2. Valid PROXY Protocol v2 IPv4 preamble extracts real peer IP 203.0.113.42.
    {
        let mut good = TcpStream::connect(addr).await.unwrap();
        let hdr = ProxyV2Builder::with_addresses(
            ppp::v2::Version::Two | ProxyCommand::Proxy,
            ProxyProtocol::Stream,
            IPv4::new([203, 0, 113, 42], [198, 51, 100, 1], 54321, 25),
        )
        .build()
        .unwrap();
        good.write_all(&hdr).await.unwrap();

        let (r, mut w) = good.into_split();
        let mut reader = BufReader::new(r);
        assert!(read_smtp_reply(&mut reader).await[0].starts_with("220 "));
        w.write_all(b"EHLO proxy.example\r\n").await.unwrap();
        read_smtp_reply(&mut reader).await;
        w.write_all(b"MAIL FROM:<bob@example.org>\r\n")
            .await
            .unwrap();
        read_smtp_reply(&mut reader).await;
        w.write_all(b"RCPT TO:<alice@openworkspace.test>\r\n")
            .await
            .unwrap();
        assert!(read_smtp_reply(&mut reader).await[0].starts_with("250 "));
        w.write_all(b"QUIT\r\n").await.unwrap();
    }

    {
        let seen = h.gateway.seen_route_requests.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].sender_ip, "203.0.113.42");
    }

    let _ = shutdown.send(true);
    let _ = handle.await;
}

#[tokio::test]
async fn refuses_open_relay_and_closes_after_max_unauth_errors() {
    let h = setup_harness().await;
    let cfg = SmtpInConfig {
        max_unauth_errors: 3,
        ..Default::default()
    };
    let (addr, shutdown, handle) = spawn_smtp_server(&h, cfg).await;

    let stream = TcpStream::connect(addr).await.unwrap();
    let (r, mut w) = stream.into_split();
    let mut reader = BufReader::new(r);
    read_smtp_reply(&mut reader).await;

    w.write_all(b"EHLO relay-probe.test\r\n").await.unwrap();
    read_smtp_reply(&mut reader).await;
    w.write_all(b"MAIL FROM:<attacker@evil.test>\r\n")
        .await
        .unwrap();
    read_smtp_reply(&mut reader).await;

    for i in 0..3 {
        w.write_all(format!("RCPT TO:<victim{i}@external.com>\r\n").as_bytes())
            .await
            .unwrap();
        let reply = read_smtp_reply(&mut reader).await;
        assert!(reply[0].starts_with("550 5.7.1"), "reply={reply:?}");
    }
    let close_reply = read_smtp_reply(&mut reader).await;
    assert!(
        close_reply[0].starts_with("421 4.7.0"),
        "close={close_reply:?}"
    );

    let _ = shutdown.send(true);
    let _ = handle.await;
}

#[tokio::test]
async fn prevents_smtp_smuggling_on_bare_lf_and_bare_cr_dot_sequences() {
    let h = setup_harness().await;
    let cfg = SmtpInConfig {
        command_timeout: Duration::from_millis(250),
        ..Default::default()
    };
    let (addr, shutdown, handle) = spawn_smtp_server(&h, cfg).await;

    // Case 1: Smuggling attempt `\n.\nMAIL FROM:...` followed by real `\r\n.\r\n` MUST NOT start a second transaction.
    {
        let stream = TcpStream::connect(addr).await.unwrap();
        let (r, mut w) = stream.into_split();
        let mut reader = BufReader::new(r);
        read_smtp_reply(&mut reader).await;

        w.write_all(b"EHLO smuggle.test\r\n").await.unwrap();
        read_smtp_reply(&mut reader).await;
        w.write_all(b"MAIL FROM:<a@example.org>\r\n").await.unwrap();
        read_smtp_reply(&mut reader).await;
        w.write_all(b"RCPT TO:<alice@openworkspace.test>\r\n")
            .await
            .unwrap();
        read_smtp_reply(&mut reader).await;
        w.write_all(b"DATA\r\n").await.unwrap();
        read_smtp_reply(&mut reader).await;

        let smuggled = concat!(
            "From: a@example.org\r\n",
            "Subject: Outer\r\n\r\n",
            "body\n.\n",
            "MAIL FROM:<spoof@evil.com>\r\n",
            "RCPT TO:<alice@openworkspace.test>\r\n",
            "DATA\r\n",
            "From: spoof@evil.com\r\n",
            "Subject: Smuggled Second Message\r\n\r\n",
            "hijacked\r.\r",
            "still body\r\n",
            ".\r\n"
        );
        w.write_all(smuggled.as_bytes()).await.unwrap();
        let reply = read_smtp_reply(&mut reader).await;
        assert!(reply[0].starts_with("250 "));
        w.write_all(b"QUIT\r\n").await.unwrap();
        let quit_reply = read_smtp_reply(&mut reader).await;
        assert!(quit_reply[0].starts_with("221 "));
    }

    let page = h
        .store
        .list_messages("ws-1", &h.mailbox_id, Some("inbox"), None, None, 10, 0)
        .await
        .unwrap();
    assert_eq!(
        page.total, 1,
        "smuggled commands must stay inside single message"
    );

    // Case 2: Bare `\n.\n` or `\r.\r` alone without `\r\n.\r\n` must never terminate DATA.
    {
        let stream = TcpStream::connect(addr).await.unwrap();
        let (r, mut w) = stream.into_split();
        let mut reader = BufReader::new(r);
        read_smtp_reply(&mut reader).await;
        w.write_all(b"EHLO smuggle2.test\r\n").await.unwrap();
        read_smtp_reply(&mut reader).await;
        w.write_all(b"MAIL FROM:<b@example.org>\r\n").await.unwrap();
        read_smtp_reply(&mut reader).await;
        w.write_all(b"RCPT TO:<alice@openworkspace.test>\r\n")
            .await
            .unwrap();
        read_smtp_reply(&mut reader).await;
        w.write_all(b"DATA\r\n").await.unwrap();
        read_smtp_reply(&mut reader).await;
        w.write_all(b"From: b@example.org\r\nSubject: Incomplete\r\n\r\nhi\n.\n")
            .await
            .unwrap();
        let reply = read_smtp_reply(&mut reader).await;
        assert!(
            reply[0].starts_with("421 "),
            "expected timeout close, got {reply:?}"
        );
    }

    let page2 = h
        .store
        .list_messages("ws-1", &h.mailbox_id, Some("inbox"), None, None, 10, 0)
        .await
        .unwrap();
    assert_eq!(page2.total, 1);

    let _ = shutdown.send(true);
    let _ = handle.await;
}

#[tokio::test]
async fn enforces_line_length_max_recipients_size_and_per_ip_concurrency() {
    let h = setup_harness().await;
    let cfg = SmtpInConfig {
        max_message_bytes: 1024,
        max_unauth_errors: 10,
        ..Default::default()
    };
    let (addr, shutdown, handle) = spawn_smtp_server(&h, cfg).await;

    // 1. Line length > 1000 -> 500 5.5.2; SIZE > 1024 -> 552 5.3.4; > 100 RCPT -> 452 4.5.3.
    {
        let stream = TcpStream::connect(addr).await.unwrap();
        let (r, mut w) = stream.into_split();
        let mut reader = BufReader::new(r);
        read_smtp_reply(&mut reader).await;

        let long_cmd = format!("NOOP {}\r\n", "x".repeat(MAX_SMTP_LINE_BYTES + 20));
        w.write_all(long_cmd.as_bytes()).await.unwrap();
        assert!(read_smtp_reply(&mut reader).await[0].starts_with("500 5.5.2"));

        w.write_all(b"EHLO limits.test\r\n").await.unwrap();
        read_smtp_reply(&mut reader).await;

        w.write_all(b"MAIL FROM:<a@b.test> SIZE=2048\r\n")
            .await
            .unwrap();
        assert!(read_smtp_reply(&mut reader).await[0].starts_with("552 5.3.4"));

        w.write_all(b"MAIL FROM:<a@b.test>\r\n").await.unwrap();
        assert!(read_smtp_reply(&mut reader).await[0].starts_with("250 "));

        for i in 0..MAX_RECIPIENTS_PER_TRANSACTION {
            w.write_all(b"RCPT TO:<alice@openworkspace.test>\r\n")
                .await
                .unwrap();
            let rep = read_smtp_reply(&mut reader).await;
            assert!(rep[0].starts_with("250 "), "idx={i} rep={rep:?}");
        }
        w.write_all(b"RCPT TO:<alice@openworkspace.test>\r\n")
            .await
            .unwrap();
        assert!(read_smtp_reply(&mut reader).await[0].starts_with("452 4.5.3"));
        w.write_all(b"QUIT\r\n").await.unwrap();
    }

    // 2. Per-IP concurrency > MAX_CONNECTIONS_PER_IP (20) -> 421.
    let mut conns = Vec::new();
    for _ in 0..MAX_CONNECTIONS_PER_IP {
        let s = TcpStream::connect(addr).await.unwrap();
        let mut reader = BufReader::new(s);
        let banner = read_smtp_reply(&mut reader).await;
        assert!(banner[0].starts_with("220 "));
        conns.push(reader);
    }
    let extra = TcpStream::connect(addr).await.unwrap();
    let mut extra_reader = BufReader::new(extra);
    let extra_reply = read_smtp_reply(&mut extra_reader).await;
    assert!(extra_reply[0].starts_with("421 4.7.0"));

    drop(conns);
    let _ = shutdown.send(true);
    let _ = handle.await;
}

#[tokio::test]
async fn rejects_mime_bombs_eicar_and_executable_attachments_with_expected_codes() {
    let h = setup_harness().await;
    let (addr, shutdown, handle) = spawn_smtp_server(&h, SmtpInConfig::default()).await;

    let send_raw = |raw: Vec<u8>| async move {
        let stream = TcpStream::connect(addr).await.unwrap();
        let (r, mut w) = stream.into_split();
        let mut reader = BufReader::new(r);
        read_smtp_reply(&mut reader).await;
        w.write_all(b"EHLO sec.test\r\n").await.unwrap();
        read_smtp_reply(&mut reader).await;
        w.write_all(b"MAIL FROM:<sender@example.org>\r\n")
            .await
            .unwrap();
        read_smtp_reply(&mut reader).await;
        w.write_all(b"RCPT TO:<alice@openworkspace.test>\r\n")
            .await
            .unwrap();
        read_smtp_reply(&mut reader).await;
        w.write_all(b"DATA\r\n").await.unwrap();
        read_smtp_reply(&mut reader).await;
        w.write_all(&raw).await.unwrap();
        w.write_all(b"\r\n.\r\n").await.unwrap();
        let rep = read_smtp_reply(&mut reader).await;
        w.write_all(b"QUIT\r\n").await.unwrap();
        rep
    };

    // 1. MIME depth > 16 -> 552 5.6.0
    let mut deep = String::from("From: a@example.org\r\nSubject: Deep\r\n");
    let depth = MAX_MIME_DEPTH + 3;
    for i in 0..depth {
        deep.push_str(&format!(
            "Content-Type: multipart/mixed; boundary=\"b{i}\"\r\n\r\n--b{i}\r\n"
        ));
    }
    deep.push_str("Content-Type: text/plain\r\n\r\nhi\r\n");
    for i in (0..depth).rev() {
        deep.push_str(&format!("--b{i}--\r\n"));
    }
    let rep_depth = send_raw(deep.into_bytes()).await;
    assert!(rep_depth[0].starts_with("552 5.6.0"), "rep={rep_depth:?}");

    // 2. MIME parts > 500 -> 552 5.6.0
    let mut many = String::from(
        "From: a@example.org\r\nSubject: Many\r\nContent-Type: multipart/mixed; boundary=\"m\"\r\n\r\n",
    );
    for i in 0..=MAX_MIME_PARTS {
        many.push_str(&format!("--m\r\nContent-Type: text/plain\r\n\r\np{i}\r\n"));
    }
    many.push_str("--m--\r\n");
    let rep_parts = send_raw(many.into_bytes()).await;
    assert!(rep_parts[0].starts_with("552 5.6.0"), "rep={rep_parts:?}");

    // 3. EICAR test signature -> 550 5.7.1
    let eicar_msg = format!(
        "From: a@example.org\r\nSubject: EICAR\r\n\r\n{}\r\n",
        EICAR_TEST_SIGNATURE
    );
    let rep_eicar = send_raw(eicar_msg.into_bytes()).await;
    assert!(rep_eicar[0].starts_with("550 5.7.1"), "rep={rep_eicar:?}");

    // 4. Executable attachment (.exe) -> 550 5.7.1
    let exe_msg = concat!(
        "From: a@example.org\r\n",
        "Subject: Payload\r\n",
        "Content-Type: multipart/mixed; boundary=\"ex\"\r\n\r\n",
        "--ex\r\nContent-Type: text/plain\r\n\r\nSee attached\r\n",
        "--ex\r\nContent-Type: application/octet-stream\r\n",
        "Content-Disposition: attachment; filename=\"invoice.exe\"\r\n",
        "Content-Transfer-Encoding: base64\r\n\r\n",
        "TVqQAAMAAAA=\r\n",
        "--ex--\r\n"
    );
    let rep_exe = send_raw(exe_msg.as_bytes().to_vec()).await;
    assert!(rep_exe[0].starts_with("550 5.7.1"), "rep={rep_exe:?}");

    let _ = shutdown.send(true);
    let _ = handle.await;
}

#[tokio::test]
async fn rspamd_fail_open_vs_fail_closed_and_spam_routing() {
    // 1. Unreachable Rspamd with FailMode::Open -> delivers normally.
    let dead_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_addr = dead_listener.local_addr().unwrap();
    drop(dead_listener);

    let h = setup_harness().await;
    let open_server = SmtpInServer::new(
        h.store.clone(),
        h.search.clone(),
        h.gateway.clone(),
        h.events.clone(),
        SmtpInConfig {
            rspamd_url: Some(format!("http://{dead_addr}")),
            rspamd_fail_mode: RspamdFailMode::Open,
            ..Default::default()
        },
    )
    .with_dns_resolver(h.dns.clone());

    let res_open = open_server
        .ingest_inbound_bytes(InboundIngestInput {
            workspace_id: Some("ws-1".to_string()),
            address: "alice@openworkspace.test".to_string(),
            raw_bytes: b"From: a@example.org\r\nSubject: Open\r\nMessage-ID: <open1@example.org>\r\n\r\nhi\r\n".to_vec(),
            sender_ip: None,
            helo_domain: None,
            mail_from: Some("a@example.org".to_string()),
            pre_resolved_route: None,
            skip_auth_checks: true,
        })
        .await
        .unwrap();
    assert_eq!(res_open.status, "accepted");
    assert_eq!(res_open.folder.as_deref(), Some("inbox"));

    // 2. Unreachable Rspamd with FailMode::Closed -> returns Unavailable (SMTP 451).
    let closed_server = SmtpInServer::new(
        h.store.clone(),
        h.search.clone(),
        h.gateway.clone(),
        h.events.clone(),
        SmtpInConfig {
            rspamd_url: Some(format!("http://{dead_addr}")),
            rspamd_fail_mode: RspamdFailMode::Closed,
            ..Default::default()
        },
    )
    .with_dns_resolver(h.dns.clone());

    let (addr, shutdown, handle) = {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let a = l.local_addr().unwrap();
        let srv = Arc::new(closed_server);
        let (tx, rx) = watch::channel(false);
        let jh = tokio::spawn(async move {
            let _ = srv.serve(l, rx).await;
        });
        (a, tx, jh)
    };
    {
        let stream = TcpStream::connect(addr).await.unwrap();
        let (r, mut w) = stream.into_split();
        let mut reader = BufReader::new(r);
        read_smtp_reply(&mut reader).await;
        w.write_all(b"EHLO rspamd.test\r\n").await.unwrap();
        read_smtp_reply(&mut reader).await;
        w.write_all(b"MAIL FROM:<a@example.org>\r\n").await.unwrap();
        read_smtp_reply(&mut reader).await;
        w.write_all(b"RCPT TO:<alice@openworkspace.test>\r\n")
            .await
            .unwrap();
        read_smtp_reply(&mut reader).await;
        w.write_all(b"DATA\r\n").await.unwrap();
        read_smtp_reply(&mut reader).await;
        w.write_all(b"From: a@example.org\r\nSubject: Closed\r\n\r\nhi\r\n.\r\n")
            .await
            .unwrap();
        let rep = read_smtp_reply(&mut reader).await;
        assert!(rep[0].starts_with("451 "), "expected 451, got {rep:?}");
        w.write_all(b"QUIT\r\n").await.unwrap();
    }
    let _ = shutdown.send(true);
    let _ = handle.await;

    // 3. Mock Rspamd HTTP `/checkv2` returning spam score >= required_score -> routes to Spam.
    let rspamd_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rspamd_addr = rspamd_listener.local_addr().unwrap();
    let app = Router::new().route(
        "/checkv2",
        post(|| async {
            Json(serde_json::json!({
                "score": 12.5,
                "required_score": 5.0,
                "action": "add header"
            }))
        }),
    );
    let rspamd_task = tokio::spawn(async move {
        let _ = axum::serve(rspamd_listener, app).await;
    });

    let mock_rspamd_server = SmtpInServer::new(
        h.store.clone(),
        h.search.clone(),
        h.gateway.clone(),
        h.events.clone(),
        SmtpInConfig {
            rspamd_url: Some(format!("http://{rspamd_addr}")),
            rspamd_fail_mode: RspamdFailMode::Closed,
            ..Default::default()
        },
    )
    .with_dns_resolver(h.dns.clone());

    let res_spam = mock_rspamd_server
        .ingest_inbound_bytes(InboundIngestInput {
            workspace_id: Some("ws-1".to_string()),
            address: "alice@openworkspace.test".to_string(),
            raw_bytes: b"From: a@example.org\r\nSubject: Spammy\r\nMessage-ID: <spam1@example.org>\r\n\r\nhi\r\n".to_vec(),
            sender_ip: None,
            helo_domain: None,
            mail_from: Some("a@example.org".to_string()),
            pre_resolved_route: None,
            skip_auth_checks: true,
        })
        .await
        .unwrap();
    assert_eq!(res_spam.status, "spam");
    assert_eq!(res_spam.folder.as_deref(), Some("spam"));

    rspamd_task.abort();
}

#[tokio::test]
async fn clamav_mock_zinstream_found_rejects_with_550() {
    let clam_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let clam_addr = clam_listener.local_addr().unwrap();

    let clam_task = tokio::spawn(async move {
        if let Ok((mut sock, _)) = clam_listener.accept().await {
            let mut cmd = [0u8; 10];
            sock.read_exact(&mut cmd).await.unwrap();
            assert_eq!(&cmd, b"zINSTREAM\0");
            loop {
                let mut len_buf = [0u8; 4];
                sock.read_exact(&mut len_buf).await.unwrap();
                let len = u32::from_be_bytes(len_buf) as usize;
                if len == 0 {
                    break;
                }
                let mut payload = vec![0u8; len];
                sock.read_exact(&mut payload).await.unwrap();
            }
            sock.write_all(b"stream: Win.Test.Trojan FOUND\0")
                .await
                .unwrap();
        }
    });

    let h = setup_harness().await;
    let cfg = SmtpInConfig {
        clamav_addr: Some(clam_addr),
        ..Default::default()
    };
    let (addr, shutdown, handle) = spawn_smtp_server(&h, cfg).await;

    let stream = TcpStream::connect(addr).await.unwrap();
    let (r, mut w) = stream.into_split();
    let mut reader = BufReader::new(r);
    read_smtp_reply(&mut reader).await;
    w.write_all(b"EHLO clam.test\r\n").await.unwrap();
    read_smtp_reply(&mut reader).await;
    w.write_all(b"MAIL FROM:<a@example.org>\r\n").await.unwrap();
    read_smtp_reply(&mut reader).await;
    w.write_all(b"RCPT TO:<alice@openworkspace.test>\r\n")
        .await
        .unwrap();
    read_smtp_reply(&mut reader).await;
    w.write_all(b"DATA\r\n").await.unwrap();
    read_smtp_reply(&mut reader).await;
    w.write_all(b"From: a@example.org\r\nSubject: ClamTest\r\n\r\nClean text\r\n.\r\n")
        .await
        .unwrap();
    let rep = read_smtp_reply(&mut reader).await;
    assert!(rep[0].starts_with("550 5.7.1"), "rep={rep:?}");
    assert!(rep[0].contains("ClamAV"));

    let _ = shutdown.send(true);
    let _ = handle.await;
    clam_task.abort();
}

#[tokio::test]
async fn dsn_bounce_correlation_updates_outbox_and_delivery_events_to_bounced() {
    let h = setup_harness().await;
    let raw_blob = h
        .store
        .store_blob(
            "message/rfc822",
            b"From: alice@openworkspace.test\r\nSubject: Out\r\n\r\nhi",
        )
        .await
        .unwrap();
    let now = chrono::Utc::now().timestamp_millis();
    h.store
        .enqueue_outbound(&EnqueueOutboundRequest {
            workspace_id: "ws-1".to_string(),
            send_id: Some("send-bounce-1".to_string()),
            mailbox_id: Some(h.mailbox_id.clone()),
            rfc_message_id: "orig-bounce-1@openworkspace.test".to_string(),
            env_id: "env-bounce-99".to_string(),
            mail_from: "alice@openworkspace.test".to_string(),
            recipients: vec!["bob@remote.org".to_string()],
            raw_blob_key: raw_blob.blob_key,
            next_retry_at: now,
            expires_at: now + 3_600_000,
        })
        .await
        .unwrap();

    let dsn_bytes = build_dsn(&DsnInput {
        reporting_mta: "mx.remote.org".to_string(),
        from_address: "mailer-daemon@remote.org".to_string(),
        original_mail_from: "alice@openworkspace.test".to_string(),
        original_auto_submitted: Some("no".to_string()),
        original_env_id: Some("env-bounce-99".to_string()),
        original_message_id: Some("orig-bounce-1@openworkspace.test".to_string()),
        recipient: "bob@remote.org".to_string(),
        action: DsnAction::Failed,
        status_code: "5.1.1".to_string(),
        diagnostic: "550 5.1.1 User unknown".to_string(),
        original_headers: None,
    })
    .unwrap()
    .unwrap();

    let srv = SmtpInServer::new(
        h.store.clone(),
        h.search.clone(),
        h.gateway.clone(),
        h.events.clone(),
        SmtpInConfig::default(),
    )
    .with_dns_resolver(h.dns.clone());

    let res = srv
        .ingest_inbound_bytes(InboundIngestInput {
            workspace_id: Some("ws-1".to_string()),
            address: "alice@openworkspace.test".to_string(),
            raw_bytes: dsn_bytes,
            sender_ip: None,
            helo_domain: None,
            mail_from: Some("".to_string()),
            pre_resolved_route: None,
            skip_auth_checks: true,
        })
        .await
        .unwrap();
    assert_eq!(res.status, "accepted");

    let delivery = h
        .store
        .search_delivery(&DeliverySearchQuery {
            workspace_id: "ws-1".to_string(),
            sender: None,
            recipient: None,
            message_id: None,
            send_id: Some("send-bounce-1".to_string()),
            after: None,
            before: None,
            limit: None,
            cursor: None,
        })
        .await
        .unwrap();
    assert_eq!(delivery.items.len(), 1);
    assert_eq!(delivery.items[0].state, OutboxState::Bounced);
    assert!(delivery.items[0].recipients[0]
        .reason
        .as_deref()
        .unwrap()
        .contains("User unknown"));
}

#[tokio::test]
async fn spf_dkim_dmarc_matrix_via_mock_dns_and_dnsbl_rejection() {
    let h = setup_harness().await;

    // Generate Ed25519 DKIM keypair using store helper and sign a message.
    let kp = generate_dkim_keypair("sender.test", "s1", DkimAlg::Ed25519).unwrap();
    let (_, signing_key_der) = pkcs8::SecretDocument::from_pem(&kp.private_key_pem).unwrap();
    let dkim_key = Ed25519Key::from_pkcs8_der(signing_key_der.as_bytes()).unwrap();

    let unsigned_msg = b"From: carol@sender.test\r\nTo: alice@openworkspace.test\r\nSubject: Auth Matrix\r\nMessage-ID: <auth1@sender.test>\r\n\r\nAuthenticated payload\r\n";
    let sig = DkimSigner::from_key(dkim_key)
        .domain("sender.test")
        .selector("s1")
        .headers(["From", "To", "Subject", "Message-ID"])
        .sign(unsigned_msg)
        .unwrap();
    let mut signed_msg = sig.to_header().into_bytes();
    signed_msg.extend_from_slice(unsigned_msg);

    // Populate MockDnsResolver: SPF passes for 198.51.100.10, DKIM pubkey matches, DMARC p=reject.
    h.dns
        .insert_spf("sender.test", "v=spf1 ip4:198.51.100.10 -all")
        .unwrap();
    h.dns
        .insert_dkim("s1", "sender.test", &kp.dns_value)
        .unwrap();
    h.dns
        .insert_dmarc("sender.test", "v=DMARC1; p=reject")
        .unwrap();
    h.dns
        .insert_dmarc("quar.test", "v=DMARC1; p=quarantine")
        .unwrap();
    h.dns
        .insert_spf("quar.test", "v=spf1 ip4:198.51.100.10 -all")
        .unwrap();
    h.dns
        .insert_ipv4("99.100.51.198.zen.test.", vec![Ipv4Addr::new(127, 0, 0, 2)]);

    let srv = SmtpInServer::new(
        h.store.clone(),
        h.search.clone(),
        h.gateway.clone(),
        h.events.clone(),
        SmtpInConfig {
            dnsbl_zones: vec!["zen.test".to_string()],
            ..Default::default()
        },
    )
    .with_dns_resolver(h.dns.clone());

    // 1. Valid SPF + DKIM + DMARC p=reject -> accepted into Inbox with Authentication-Results.
    let ok_res = srv
        .ingest_inbound_bytes(InboundIngestInput {
            workspace_id: Some("ws-1".to_string()),
            address: "alice@openworkspace.test".to_string(),
            raw_bytes: signed_msg.clone(),
            sender_ip: Some(IpAddr::V4(Ipv4Addr::new(198, 51, 100, 10))),
            helo_domain: Some("mail.sender.test".to_string()),
            mail_from: Some("carol@sender.test".to_string()),
            pre_resolved_route: None,
            skip_auth_checks: false,
        })
        .await
        .unwrap();
    assert_eq!(ok_res.status, "accepted");
    assert_eq!(ok_res.folder.as_deref(), Some("inbox"));

    let raw_stored = h
        .store
        .get_raw_message("ws-1", &h.mailbox_id, ok_res.message_id.as_deref().unwrap())
        .await
        .unwrap()
        .unwrap();
    let raw_text = String::from_utf8_lossy(&raw_stored);
    assert!(raw_text.contains("dkim=pass"), "raw={raw_text}");
    assert!(raw_text.contains("spf=pass"), "raw={raw_text}");
    assert!(raw_text.contains("dmarc=pass"), "raw={raw_text}");

    // 2. Forged From: sender.test without DKIM and non-authorized IP -> DMARC p=reject refuses!
    let forged_reject = b"From: evil@sender.test\r\nTo: alice@openworkspace.test\r\nSubject: Spoof\r\nMessage-ID: <spoof1@sender.test>\r\n\r\nforged\r\n";
    let rej_res = srv
        .ingest_inbound_bytes(InboundIngestInput {
            workspace_id: Some("ws-1".to_string()),
            address: "alice@openworkspace.test".to_string(),
            raw_bytes: forged_reject.to_vec(),
            sender_ip: Some(IpAddr::V4(Ipv4Addr::new(192, 0, 2, 50))),
            helo_domain: Some("bad.test".to_string()),
            mail_from: Some("evil@sender.test".to_string()),
            pre_resolved_route: None,
            skip_auth_checks: false,
        })
        .await
        .unwrap();
    assert_eq!(rej_res.status, "rejected");

    // 3. Forged From: quar.test with DMARC p=quarantine -> routed to Spam folder!
    let forged_quar = b"From: evil@quar.test\r\nTo: alice@openworkspace.test\r\nSubject: Quar\r\nMessage-ID: <quar1@quar.test>\r\n\r\nquarantine me\r\n";
    let quar_res = srv
        .ingest_inbound_bytes(InboundIngestInput {
            workspace_id: Some("ws-1".to_string()),
            address: "alice@openworkspace.test".to_string(),
            raw_bytes: forged_quar.to_vec(),
            sender_ip: Some(IpAddr::V4(Ipv4Addr::new(192, 0, 2, 50))),
            helo_domain: Some("bad.test".to_string()),
            mail_from: Some("evil@quar.test".to_string()),
            pre_resolved_route: None,
            skip_auth_checks: false,
        })
        .await
        .unwrap();
    assert_eq!(quar_res.status, "quarantined");
    assert_eq!(quar_res.folder.as_deref(), Some("spam"));

    // 4. DNSBL listed IP 198.51.100.99 -> rejected!
    let dnsbl_res = srv
        .ingest_inbound_bytes(InboundIngestInput {
            workspace_id: Some("ws-1".to_string()),
            address: "alice@openworkspace.test".to_string(),
            raw_bytes: signed_msg,
            sender_ip: Some(IpAddr::V4(Ipv4Addr::new(198, 51, 100, 99))),
            helo_domain: Some("mail.sender.test".to_string()),
            mail_from: Some("carol@sender.test".to_string()),
            pre_resolved_route: None,
            skip_auth_checks: false,
        })
        .await
        .unwrap();
    assert_eq!(dnsbl_res.status, "rejected");
    assert!(dnsbl_res.reason.unwrap().contains("DNSBL"));
}

#[tokio::test]
async fn enforces_blocked_senders_and_org_rules_on_inbound() {
    let h = setup_harness().await;
    let mut policy = default_policy();
    policy.blocked_senders = vec!["@blocked.example".to_string()];
    policy.org_rules = vec![serde_json::json!({
        "id": "r1",
        "name": "Tag VIP",
        "enabled": true,
        "direction": "inbound",
        "conditions": { "subjectContains": "invoice" },
        "action": { "type": "tag", "tag": "Finance" }
    })];
    h.gateway
        .allow_mailbox("alice@openworkspace.test", "ws-1", &h.mailbox_id, policy);

    let srv = SmtpInServer::new(
        h.store.clone(),
        h.search.clone(),
        h.gateway.clone(),
        h.events.clone(),
        SmtpInConfig::default(),
    )
    .with_dns_resolver(h.dns.clone());

    // 1. Blocked sender domain -> Trash
    let blk = srv
        .ingest_inbound_bytes(InboundIngestInput {
            workspace_id: Some("ws-1".to_string()),
            address: "alice@openworkspace.test".to_string(),
            raw_bytes: b"From: spammer@blocked.example\r\nSubject: Buy\r\nMessage-ID: <blk1@blocked.example>\r\n\r\nhi\r\n".to_vec(),
            sender_ip: None,
            helo_domain: None,
            mail_from: Some("spammer@blocked.example".to_string()),
            pre_resolved_route: None,
            skip_auth_checks: true,
        })
        .await
        .unwrap();
    assert_eq!(blk.status, "blocked");
    assert_eq!(blk.folder.as_deref(), Some("trash"));

    // 2. Org rule `tag` -> Finance label applied in Inbox
    let tagged = srv
        .ingest_inbound_bytes(InboundIngestInput {
            workspace_id: Some("ws-1".to_string()),
            address: "alice@openworkspace.test".to_string(),
            raw_bytes: b"From: vendor@partner.example\r\nSubject: Q4 Invoice\r\nMessage-ID: <inv1@partner.example>\r\n\r\nAttached\r\n".to_vec(),
            sender_ip: None,
            helo_domain: None,
            mail_from: Some("vendor@partner.example".to_string()),
            pre_resolved_route: None,
            skip_auth_checks: true,
        })
        .await
        .unwrap();
    assert_eq!(tagged.status, "accepted");
    let detail = h
        .store
        .get_message("ws-1", &h.mailbox_id, tagged.message_id.as_deref().unwrap())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(detail.labels.len(), 1);
}
