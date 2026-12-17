//! Real-binary end-to-end hardening & cross-implementation interoperability suite:
//! 1. `SIGKILL` crash recovery: SQLite WAL integrity, monotonic UID/MODSEQ, search survival,
//!    and durable outbox delivery after ungraceful kill & restart.
//! 2. Full closed loop on the real `open-workspace-mail` binary:
//!    Inbound SMTP (:25) -> Internal API + IMAPS (:993) -> Submission (:587) -> Outbound MX
//!    with live cryptographic DKIM signature verification.
//! 3. Heterogeneous cross-implementation black-box interoperability using Python 3's
//!    standard library `imaplib.IMAP4_SSL`, `smtplib.SMTP` (STARTTLS), and `email` parser.

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use axum::{Json, Router};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use mail_auth::dkim::DomainKey;
use mail_auth::dns::cache::{DnsCache, ResolverCache};
use mail_auth::dns::TxtRecordParser;
use mail_auth::{
    AuthenticatedMessage, DkimResult, MessageAuthenticator, Mx, Negative, Parameters, RecordSet,
    TxtRecord,
};
use open_workspace_mail_model::api::{CreateMailboxRequest, DomainProvisionRequest};
use open_workspace_mail_model::gateway::{GatewayAuthEnvelope, GatewayRouteEnvelope};
use open_workspace_mail_model::{
    AuthorizedMailbox, GatewayAuthRequest, GatewayAuthResponse, GatewayRouteRequest,
    GatewayRouteResponse, MailboxKind,
};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use std::borrow::Borrow;
use std::collections::HashMap;
use std::hash::Hash;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener as StdTcpListener};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tempfile::tempdir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::TlsConnector;

const SQLITE_DDL: &str = r#"
CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
INSERT INTO schema_migrations (id, name, applied_at) VALUES (845, 'mail-search', 1);
CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, join_policy TEXT NOT NULL DEFAULT 'invitation', created_at INTEGER NOT NULL, created_by TEXT NOT NULL);
INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('ws-1', 'Default', 'invitation', 1, 'admin');
CREATE TABLE mail_blobs (blob_key TEXT PRIMARY KEY, sha256 TEXT NOT NULL, compression TEXT NOT NULL DEFAULT 'zstd', raw_size INTEGER NOT NULL, stored_size INTEGER NOT NULL, ref_count INTEGER NOT NULL DEFAULT 1, unreferenced_at INTEGER, created_at INTEGER NOT NULL);
CREATE TABLE mail_domains (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE, domain TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0, dkim_selector TEXT NOT NULL, dkim_alg TEXT NOT NULL DEFAULT 'ed25519', dkim_public_key TEXT NOT NULL, dkim_secret_ref TEXT NOT NULL, dkim_next_selector TEXT, dkim_next_public_key TEXT, dkim_next_secret_ref TEXT, outbound_mode TEXT NOT NULL DEFAULT 'direct', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (domain));
CREATE TABLE mail_mailboxes (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE, domain_id TEXT NOT NULL REFERENCES mail_domains (id) ON DELETE CASCADE, address TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', display_name TEXT NOT NULL DEFAULT '', text_signature TEXT NOT NULL DEFAULT '', vacation_json TEXT, version INTEGER NOT NULL DEFAULT 1, modseq INTEGER NOT NULL DEFAULT 1, quota_bytes INTEGER NOT NULL DEFAULT 10737418240, used_bytes INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE UNIQUE INDEX mail_mailboxes_active_addr ON mail_mailboxes (workspace_id, address) WHERE status = 'active';
CREATE TABLE mail_folders (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE, mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE, name TEXT NOT NULL, role TEXT, parent_id TEXT, uid_validity INTEGER NOT NULL, next_uid INTEGER NOT NULL DEFAULT 1, total_count INTEGER NOT NULL DEFAULT 0, unread_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, UNIQUE (mailbox_id, role), UNIQUE (mailbox_id, name));
CREATE TABLE mail_threads (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE, mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE, subject_norm TEXT NOT NULL DEFAULT '', last_received_at INTEGER NOT NULL, message_count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE mail_messages (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE, mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE, thread_id TEXT NOT NULL REFERENCES mail_threads (id) ON DELETE CASCADE, rfc_message_id TEXT NOT NULL, idempotency_key TEXT, in_reply_to_json TEXT NOT NULL DEFAULT '[]', references_json TEXT NOT NULL DEFAULT '[]', from_json TEXT NOT NULL, to_json TEXT NOT NULL DEFAULT '[]', cc_json TEXT NOT NULL DEFAULT '[]', bcc_json TEXT NOT NULL DEFAULT '[]', reply_to_json TEXT NOT NULL DEFAULT '[]', subject TEXT NOT NULL DEFAULT '', preview TEXT NOT NULL DEFAULT '', body_text TEXT NOT NULL DEFAULT '', received_at INTEGER NOT NULL, sent_at INTEGER, sent_offset TEXT, languages_json TEXT NOT NULL DEFAULT '[]', has_attachment INTEGER NOT NULL DEFAULT 0, is_seen INTEGER NOT NULL DEFAULT 0, is_flagged INTEGER NOT NULL DEFAULT 0, is_draft INTEGER NOT NULL DEFAULT 0, is_answered INTEGER NOT NULL DEFAULT 0, ai_generated INTEGER NOT NULL DEFAULT 0, raw_blob_key TEXT NOT NULL REFERENCES mail_blobs (blob_key), raw_size INTEGER NOT NULL, modseq INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE VIRTUAL TABLE mail_messages_fts USING fts5(subject, body_text, from_json, to_json, content='mail_messages', content_rowid='rowid');
CREATE TRIGGER mail_messages_ai AFTER INSERT ON mail_messages BEGIN INSERT INTO mail_messages_fts(rowid, subject, body_text, from_json, to_json) VALUES (new.rowid, new.subject, new.body_text, new.from_json, new.to_json); END;
CREATE TRIGGER mail_messages_ad AFTER DELETE ON mail_messages BEGIN INSERT INTO mail_messages_fts(mail_messages_fts, rowid, subject, body_text, from_json, to_json) VALUES ('delete', old.rowid, old.subject, old.body_text, old.from_json, old.to_json); END;
CREATE TABLE mail_message_folders (workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, folder_id TEXT NOT NULL, message_id TEXT NOT NULL, imap_uid INTEGER NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (folder_id, message_id), UNIQUE (folder_id, imap_uid));
CREATE TABLE mail_labels (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, name TEXT NOT NULL, color TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, UNIQUE (mailbox_id, name));
CREATE TABLE mail_message_labels (workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, message_id TEXT NOT NULL, label_id TEXT NOT NULL, PRIMARY KEY (message_id, label_id));
CREATE TABLE mail_drafts (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, rfc_message_id TEXT NOT NULL, from_address TEXT NOT NULL, to_json TEXT NOT NULL DEFAULT '[]', cc_json TEXT NOT NULL DEFAULT '[]', bcc_json TEXT NOT NULL DEFAULT '[]', subject TEXT NOT NULL DEFAULT '', body_text TEXT NOT NULL DEFAULT '', in_reply_to TEXT, references_json TEXT NOT NULL DEFAULT '[]', attachments_json TEXT NOT NULL DEFAULT '[]', headers_json TEXT NOT NULL DEFAULT '{}', ai_generated INTEGER NOT NULL DEFAULT 0, saved_at INTEGER NOT NULL);
CREATE TABLE mail_attachments (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, message_id TEXT NOT NULL, part_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL, size INTEGER NOT NULL, cid TEXT, is_inline INTEGER NOT NULL DEFAULT 0, blob_key TEXT NOT NULL);
CREATE TABLE mail_outbox_queue (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, send_id TEXT, mailbox_id TEXT, rfc_message_id TEXT NOT NULL, env_id TEXT NOT NULL, mail_from TEXT NOT NULL, rcpt_to TEXT NOT NULL, rcpt_domain TEXT NOT NULL, raw_blob_key TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', attempt_count INTEGER NOT NULL DEFAULT 0, next_retry_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, lease_owner TEXT, lease_until INTEGER, remote_host TEXT, last_smtp_code INTEGER, last_smtp_reply TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE mail_delivery_events (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, send_id TEXT, queue_id TEXT, rfc_message_id TEXT NOT NULL, recipient TEXT NOT NULL, status TEXT NOT NULL, smtp_code INTEGER, smtp_reply TEXT, remote_host TEXT, attempt INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
CREATE TABLE mail_app_passwords (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL, prefix TEXT NOT NULL, secret_hash TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER);
"#;

fn free_port() -> u16 {
    let l = StdTcpListener::bind("127.0.0.1:0").unwrap();
    l.local_addr().unwrap().port()
}

struct ChildGuard(Option<Child>);
impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut c) = self.0.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

#[derive(Debug)]
struct NoVerify;
impl ServerCertVerifier for NoVerify {
    fn verify_server_cert(
        &self,
        _: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        _: &[u8],
        _: &CertificateDer<'_>,
        _: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }
    fn verify_tls13_signature(
        &self,
        _: &[u8],
        _: &CertificateDer<'_>,
        _: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        vec![
            SignatureScheme::RSA_PKCS1_SHA256,
            SignatureScheme::ECDSA_NISTP256_SHA256,
            SignatureScheme::ED25519,
            SignatureScheme::RSA_PSS_SHA256,
        ]
    }
}

fn insecure_tls_client() -> Arc<rustls::ClientConfig> {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    Arc::new(
        rustls::ClientConfig::builder()
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(NoVerify))
            .with_no_client_auth(),
    )
}

async fn init_sqlite(db_path: &Path) {
    let url = format!("sqlite://{}", db_path.display());
    let opts = SqliteConnectOptions::from_str(&url)
        .unwrap()
        .create_if_missing(true)
        .foreign_keys(true);
    let pool = SqlitePoolOptions::new().connect_with(opts).await.unwrap();
    sqlx::raw_sql(SQLITE_DDL).execute(&pool).await.unwrap();
    pool.close().await;
}

async fn wait_healthz(http: &reqwest::Client, endpoint: &str, secret: &str) {
    let url = format!("{endpoint}/internal/v1/healthz");
    for _ in 0..150 {
        if let Ok(r) = http.get(&url).bearer_auth(secret).send().await {
            if r.status().is_success() {
                if let Ok(v) = r.json::<serde_json::Value>().await {
                    if v["ok"] == true {
                        return;
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("open-workspace-mail did not become healthy at {endpoint}");
}

async fn start_mock_gateway(
    secret: String,
    domain: String,
    app_pass: String,
    mailboxes: Arc<Mutex<Vec<AuthorizedMailbox>>>,
) -> (String, tokio::task::JoinHandle<()>) {
    #[derive(Clone)]
    struct GwState {
        secret: String,
        domain: String,
        app_pass: String,
        mailboxes: Arc<Mutex<Vec<AuthorizedMailbox>>>,
    }

    async fn route_fn(
        State(st): State<GwState>,
        Json(req): Json<GatewayRouteRequest>,
    ) -> Json<GatewayRouteEnvelope> {
        let addr = req.address.trim().to_ascii_lowercase();
        if addr.ends_with(&format!("@{}", st.domain)) {
            Json(GatewayRouteEnvelope {
                route: GatewayRouteResponse {
                    action: "accept".to_string(),
                    smtp_code: Some(250),
                    workspace_id: Some("ws-1".to_string()),
                    mailbox_id: Some(addr),
                    kind: Some(MailboxKind::Personal),
                },
                policy: None,
            })
        } else {
            Json(GatewayRouteEnvelope {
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
    }

    async fn auth_fn(
        State(st): State<GwState>,
        headers: HeaderMap,
        Json(req): Json<GatewayAuthRequest>,
    ) -> (StatusCode, Json<GatewayAuthEnvelope>) {
        let bearer = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "));
        if bearer != Some(st.secret.as_str()) {
            return (
                StatusCode::UNAUTHORIZED,
                Json(GatewayAuthEnvelope {
                    auth: GatewayAuthResponse {
                        ok: false,
                        workspace_id: None,
                        user_id: None,
                        mailboxes: vec![],
                        reason: Some("unauthorized".to_string()),
                    },
                    outbound_policy: None,
                    security_policy: None,
                }),
            );
        }
        let ok = req.secret == st.app_pass;
        let mbxs = if ok {
            st.mailboxes.lock().unwrap().clone()
        } else {
            vec![]
        };
        (
            StatusCode::OK,
            Json(GatewayAuthEnvelope {
                auth: GatewayAuthResponse {
                    ok,
                    workspace_id: ok.then(|| "ws-1".to_string()),
                    user_id: ok.then(|| "alice".to_string()),
                    mailboxes: mbxs,
                    reason: (!ok).then(|| "bad credentials".to_string()),
                },
                outbound_policy: None,
                security_policy: None,
            }),
        )
    }

    async fn arrived_fn() -> Json<serde_json::Value> {
        Json(serde_json::json!({ "ok": true }))
    }

    let app = Router::new()
        .route("/internal/mail-gateway/v1/route", post(route_fn))
        .route("/internal/mail-gateway/v1/auth", post(auth_fn))
        .route(
            "/internal/mail-gateway/v1/message",
            post(|| async { Json(serde_json::json!({ "allowed": true })) }),
        )
        .route("/internal/mail-gateway/v1/events/arrived", post(arrived_fn))
        .with_state(GwState {
            secret,
            domain,
            app_pass,
            mailboxes,
        });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), handle)
}

async fn spawn_sink_mx() -> (
    SocketAddr,
    Arc<Mutex<Vec<Vec<u8>>>>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let captured: Arc<Mutex<Vec<Vec<u8>>>> = Arc::new(Mutex::new(Vec::new()));
    let cap = Arc::clone(&captured);
    let handle = tokio::spawn(async move {
        loop {
            let Ok((sock, _)) = listener.accept().await else {
                break;
            };
            let cap_c = Arc::clone(&cap);
            tokio::spawn(async move {
                let (r, mut w) = sock.into_split();
                let mut reader = BufReader::new(r);
                let _ = w.write_all(b"220 sink.remote.test ESMTP\r\n").await;
                let mut line = String::new();
                let mut in_data = false;
                let mut raw = Vec::new();
                loop {
                    line.clear();
                    if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                        break;
                    }
                    if in_data {
                        if line == ".\r\n" || line == ".\n" {
                            in_data = false;
                            cap_c.lock().unwrap().push(std::mem::take(&mut raw));
                            let _ = w.write_all(b"250 2.0.0 Delivered\r\n").await;
                        } else if let Some(stripped) = line.strip_prefix("..") {
                            raw.push(b'.');
                            raw.extend_from_slice(stripped.as_bytes());
                        } else {
                            raw.extend_from_slice(line.as_bytes());
                        }
                        continue;
                    }
                    let upper = line.to_ascii_uppercase();
                    if upper.starts_with("EHLO") || upper.starts_with("HELO") {
                        let _ = w
                            .write_all(b"250-sink.remote.test\r\n250-8BITMIME\r\n250 SMTPUTF8\r\n")
                            .await;
                    } else if upper.starts_with("MAIL ") || upper.starts_with("RCPT ") {
                        let _ = w.write_all(b"250 2.1.0 OK\r\n").await;
                    } else if upper.starts_with("DATA") {
                        in_data = true;
                        let _ = w
                            .write_all(b"354 End data with <CR><LF>.<CR><LF>\r\n")
                            .await;
                    } else if upper.starts_with("QUIT") {
                        let _ = w.write_all(b"221 Bye\r\n").await;
                        break;
                    } else {
                        let _ = w.write_all(b"250 OK\r\n").await;
                    }
                }
            });
        }
    });
    (addr, captured, handle)
}

async fn send_raw_smtp(addr: SocketAddr, from: &str, to: &str, raw: &[u8]) {
    let s = TcpStream::connect(addr).await.unwrap();
    let (r, mut w) = s.into_split();
    let mut r = BufReader::new(r);
    let mut line = String::new();
    r.read_line(&mut line).await.unwrap();
    assert!(line.starts_with("220"), "bad greeting: {line}");

    w.write_all(b"EHLO ext.sender.test\r\n").await.unwrap();
    loop {
        line.clear();
        r.read_line(&mut line).await.unwrap();
        if line.starts_with("250 ") {
            break;
        }
    }
    w.write_all(format!("MAIL FROM:<{from}>\r\n").as_bytes())
        .await
        .unwrap();
    line.clear();
    r.read_line(&mut line).await.unwrap();
    assert!(line.starts_with("250"), "MAIL FROM failed: {line}");

    w.write_all(format!("RCPT TO:<{to}>\r\n").as_bytes())
        .await
        .unwrap();
    line.clear();
    r.read_line(&mut line).await.unwrap();
    assert!(line.starts_with("250"), "RCPT TO failed: {line}");

    w.write_all(b"DATA\r\n").await.unwrap();
    line.clear();
    r.read_line(&mut line).await.unwrap();
    assert!(line.starts_with("354"), "DATA failed: {line}");

    w.write_all(raw).await.unwrap();
    w.write_all(b"\r\n.\r\n").await.unwrap();
    line.clear();
    r.read_line(&mut line).await.unwrap();
    assert!(line.starts_with("250"), "DATA commit failed: {line}");

    w.write_all(b"QUIT\r\n").await.unwrap();
}

struct MapCache<K, V>(Mutex<HashMap<K, (V, Instant)>>);
impl<K, V> MapCache<K, V> {
    fn new() -> Self {
        Self(Mutex::new(HashMap::new()))
    }
}
impl<K: Hash + Eq, V: Clone> ResolverCache<K, V> for MapCache<K, V> {
    fn get<Q>(&self, name: &Q) -> Option<V>
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        let map = self.0.lock().unwrap();
        let (v, exp) = map.get(name)?;
        (*exp > Instant::now()).then(|| v.clone())
    }
    fn remove<Q>(&self, name: &Q) -> Option<V>
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        self.0.lock().unwrap().remove(name).map(|(v, _)| v)
    }
    fn insert(&self, key: K, value: V, valid_until: Instant) {
        self.0.lock().unwrap().insert(key, (value, valid_until));
    }
}

type Answer<T> = Result<RecordSet<T>, Negative>;
struct DkimVerifyCache {
    txt: MapCache<Box<str>, TxtRecord>,
    mx: MapCache<Box<str>, Answer<Mx>>,
    ipv4: MapCache<Box<str>, Answer<Ipv4Addr>>,
    ipv6: MapCache<Box<str>, Answer<Ipv6Addr>>,
    ptr: MapCache<IpAddr, Answer<Box<str>>>,
}
impl DkimVerifyCache {
    fn new() -> Self {
        Self {
            txt: MapCache::new(),
            mx: MapCache::new(),
            ipv4: MapCache::new(),
            ipv6: MapCache::new(),
            ptr: MapCache::new(),
        }
    }
    fn add_dkim(&self, fqdn: &str, txt_value: &str) {
        let name = if fqdn.ends_with('.') {
            fqdn.to_ascii_lowercase()
        } else {
            format!("{}.", fqdn.to_ascii_lowercase())
        };
        let key = DomainKey::parse(txt_value.as_bytes()).unwrap();
        self.txt.insert(
            name.into_boxed_str(),
            TxtRecord::from(key),
            Instant::now() + Duration::from_secs(3600),
        );
    }
}
impl DnsCache for DkimVerifyCache {
    type Txt = MapCache<Box<str>, TxtRecord>;
    type Mx = MapCache<Box<str>, Answer<Mx>>;
    type Ipv4 = MapCache<Box<str>, Answer<Ipv4Addr>>;
    type Ipv6 = MapCache<Box<str>, Answer<Ipv6Addr>>;
    type Ptr = MapCache<IpAddr, Answer<Box<str>>>;
    fn txt(&self) -> Option<&Self::Txt> {
        Some(&self.txt)
    }
    fn mx(&self) -> Option<&Self::Mx> {
        Some(&self.mx)
    }
    fn ipv4(&self) -> Option<&Self::Ipv4> {
        Some(&self.ipv4)
    }
    fn ipv6(&self) -> Option<&Self::Ipv6> {
        Some(&self.ipv6)
    }
    fn ptr(&self) -> Option<&Self::Ptr> {
        Some(&self.ptr)
    }
}

#[tokio::test]
async fn crash_recovery_sigkill_preserves_wal_uids_modseq_search_and_outbox() {
    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    let db_path = data_dir.join("workspace.sqlite");
    init_sqlite(&db_path).await;

    let secret = "crash-secret";
    let secret_key = BASE64.encode([0x19u8; 32]);
    let gw_mbxs = Arc::new(Mutex::new(Vec::<AuthorizedMailbox>::new()));
    let (gw_url, gw_task) = start_mock_gateway(
        secret.to_string(),
        "crash.test".to_string(),
        "crash-pass".to_string(),
        Arc::clone(&gw_mbxs),
    )
    .await;

    let bin = env!("CARGO_BIN_EXE_open-workspace-mail");
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap();

    // Dead peer for first boot so outbound message remains durably queued in outbox before SIGKILL.
    let dead_port = free_port();
    let http_port_1 = free_port();
    let smtp_port_1 = free_port();
    let endpoint_1 = format!("http://127.0.0.1:{http_port_1}");

    let child_1 = Command::new(bin)
        .args(["--mode", "standalone", "--test"])
        .env("WORKSPACE_DATA", &data_dir)
        .env("WORKSPACE_DATABASE", "sqlite")
        .env("WORKSPACE_STORAGE", "local")
        .env("WORKSPACE_MAIL_ENDPOINT", &endpoint_1)
        .env("WORKSPACE_MAIL_INTERNAL_SECRET", secret)
        .env("WORKSPACE_MAIL_GATEWAY_URL", &gw_url)
        .env("WORKSPACE_SECRET_KEY", &secret_key)
        .env(
            "WORKSPACE_MAIL_SMTP_BIND",
            format!("127.0.0.1:{smtp_port_1}"),
        )
        .env("WORKSPACE_MAIL_SUBMISSION_BIND", "off")
        .env("WORKSPACE_MAIL_IMAP_BIND", "off")
        .env(
            "WORKSPACE_MAIL_TEST_PEER_ADDR",
            format!("127.0.0.1:{dead_port}"),
        )
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut guard_1 = ChildGuard(Some(child_1));
    wait_healthz(&http, &endpoint_1, secret).await;

    // Provision domain & mailbox
    let r = http
        .post(format!("{endpoint_1}/internal/v1/domains"))
        .bearer_auth(secret)
        .header("x-workspace-id", "ws-1")
        .json(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "crash.test".to_string(),
            dkim_selector: Some("s1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .send()
        .await
        .unwrap();
    assert!(r.status().is_success());

    let mbx: serde_json::Value = http
        .post(format!("{endpoint_1}/internal/v1/mailboxes"))
        .bearer_auth(secret)
        .header("x-workspace-id", "ws-1")
        .json(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@crash.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("Alice".to_string()),
            quota_bytes: None,
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let alice_id = mbx["id"].as_str().unwrap().to_string();
    gw_mbxs.lock().unwrap().push(AuthorizedMailbox {
        mailbox_id: alice_id.clone(),
        address: "alice@crash.test".to_string(),
        kind: MailboxKind::Personal,
        can_read: true,
        can_send_as: true,
    });

    // Deliver 2 inbound messages over SMTP
    send_raw_smtp(
        format!("127.0.0.1:{smtp_port_1}").parse().unwrap(),
        "ext@remote.test",
        "alice@crash.test",
        b"From: ext@remote.test\r\nTo: alice@crash.test\r\nSubject: CrashSurvivor Alpha\r\nMessage-ID: <c1@remote.test>\r\n\r\nUniqueTokenOmega\r\n",
    )
    .await;
    send_raw_smtp(
        format!("127.0.0.1:{smtp_port_1}").parse().unwrap(),
        "ext@remote.test",
        "alice@crash.test",
        b"From: ext@remote.test\r\nTo: alice@crash.test\r\nSubject: CrashSurvivor Beta\r\nMessage-ID: <c2@remote.test>\r\n\r\nSecondPayload\r\n",
    )
    .await;

    // Enqueue an outbound email while remote peer is down -> stays queued/retrying on disk
    let send_resp = http
        .post(format!(
            "{endpoint_1}/internal/v1/mailboxes/{alice_id}/send"
        ))
        .bearer_auth(secret)
        .header("x-workspace-id", "ws-1")
        .json(&serde_json::json!({
            "send": "crash-out-1",
            "messageId": "<crash-out-1@crash.test>",
            "from": "alice@crash.test",
            "to": ["partner@remote.test"],
            "subject": "Survives SIGKILL",
            "text": "Must be delivered after daemon restart."
        }))
        .send()
        .await
        .unwrap();
    assert!(send_resp.status().is_success());

    // Capture pre-crash folder UIDVALIDITY / UIDNEXT and mailbox MODSEQ
    let folders_before_resp: serde_json::Value = http
        .get(format!(
            "{endpoint_1}/internal/v1/mailboxes/{alice_id}/folders"
        ))
        .bearer_auth(secret)
        .header("x-workspace-id", "ws-1")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let modseq_before = folders_before_resp["modseq"].as_i64().unwrap();
    let inbox_before = folders_before_resp["folders"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["role"].as_str() == Some("inbox"))
        .unwrap();
    let uid_validity_before = inbox_before["uidValidity"].as_i64().unwrap();
    let next_uid_before = inbox_before["nextUid"].as_i64().unwrap();
    assert!(next_uid_before >= 3);

    // HARD KILL (SIGKILL) — zero graceful shutdown!
    if let Some(mut c) = guard_1.0.take() {
        c.kill().unwrap();
        let _ = c.wait();
    }

    // Force queued outbox entry immediately due so restart picks it up without waiting 60s backoff
    {
        let opts = SqliteConnectOptions::from_str(&format!("sqlite://{}", db_path.display()))
            .unwrap()
            .foreign_keys(true);
        let pool = SqlitePoolOptions::new().connect_with(opts).await.unwrap();
        sqlx::query(
            "UPDATE mail_outbox_queue SET state = 'queued', next_retry_at = 0, lease_until = NULL",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool.close().await;
    }

    // Boot fresh daemon on SAME data_dir with a healthy outbound sink MX
    let (sink_addr, sink_msgs, sink_task) = spawn_sink_mx().await;
    let http_port_2 = free_port();
    let smtp_port_2 = free_port();
    let endpoint_2 = format!("http://127.0.0.1:{http_port_2}");

    let child_2 = Command::new(bin)
        .args(["--mode", "standalone", "--test"])
        .env("WORKSPACE_DATA", &data_dir)
        .env("WORKSPACE_DATABASE", "sqlite")
        .env("WORKSPACE_STORAGE", "local")
        .env("WORKSPACE_MAIL_ENDPOINT", &endpoint_2)
        .env("WORKSPACE_MAIL_INTERNAL_SECRET", secret)
        .env("WORKSPACE_MAIL_GATEWAY_URL", &gw_url)
        .env("WORKSPACE_SECRET_KEY", &secret_key)
        .env(
            "WORKSPACE_MAIL_SMTP_BIND",
            format!("127.0.0.1:{smtp_port_2}"),
        )
        .env("WORKSPACE_MAIL_SUBMISSION_BIND", "off")
        .env("WORKSPACE_MAIL_IMAP_BIND", "off")
        .env("WORKSPACE_MAIL_TEST_PEER_ADDR", sink_addr.to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let _guard_2 = ChildGuard(Some(child_2));
    wait_healthz(&http, &endpoint_2, secret).await;

    // 1. Pre-crash messages survived WAL recovery and are immediately searchable!
    let search_res: serde_json::Value = http
        .get(format!(
            "{endpoint_2}/internal/v1/mailboxes/{alice_id}/search?text=UniqueTokenOmega"
        ))
        .bearer_auth(secret)
        .header("x-workspace-id", "ws-1")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        search_res["messages"].as_array().unwrap().len(),
        1,
        "pre-crash message must remain searchable after SIGKILL: {search_res}"
    );

    // 2. Deliver a 3rd message post-recovery -> UIDVALIDITY preserved & UIDNEXT strictly monotonic!
    send_raw_smtp(
        format!("127.0.0.1:{smtp_port_2}").parse().unwrap(),
        "ext@remote.test",
        "alice@crash.test",
        b"From: ext@remote.test\r\nTo: alice@crash.test\r\nSubject: PostCrash Gamma\r\nMessage-ID: <c3@remote.test>\r\n\r\nAfterRecovery\r\n",
    )
    .await;

    let folders_after_resp: serde_json::Value = http
        .get(format!(
            "{endpoint_2}/internal/v1/mailboxes/{alice_id}/folders"
        ))
        .bearer_auth(secret)
        .header("x-workspace-id", "ws-1")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let modseq_after = folders_after_resp["modseq"].as_i64().unwrap();
    let inbox_after = folders_after_resp["folders"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["role"].as_str() == Some("inbox"))
        .unwrap();
    assert_eq!(
        inbox_after["uidValidity"].as_i64().unwrap(),
        uid_validity_before,
        "UIDVALIDITY must NEVER change across crash/restart"
    );
    assert!(
        inbox_after["nextUid"].as_i64().unwrap() > next_uid_before,
        "UIDNEXT must advance strictly monotonically after crash/restart"
    );
    assert!(
        modseq_after > modseq_before,
        "MODSEQ must advance strictly monotonically after crash/restart"
    );

    // 3. Pre-crash queued outbox message is automatically delivered by restarted daemon!
    let mut delivered = false;
    for _ in 0..80 {
        if !sink_msgs.lock().unwrap().is_empty() {
            delivered = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        delivered,
        "queued outbox message must survive SIGKILL and deliver after restart"
    );
    let sent_raw = String::from_utf8_lossy(&sink_msgs.lock().unwrap()[0]).into_owned();
    assert!(sent_raw.contains("Survives SIGKILL"));

    sink_task.abort();
    gw_task.abort();
}

#[tokio::test]
async fn full_loop_inbound_25_to_api_and_imaps_to_submission_587_outbound_dkim() {
    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    init_sqlite(&data_dir.join("workspace.sqlite")).await;

    let secret = "loop-secret";
    let secret_key = BASE64.encode([0x2Au8; 32]);
    let gw_mbxs = Arc::new(Mutex::new(Vec::<AuthorizedMailbox>::new()));
    let (gw_url, gw_task) = start_mock_gateway(
        secret.to_string(),
        "loop.test".to_string(),
        "loop-pass".to_string(),
        Arc::clone(&gw_mbxs),
    )
    .await;
    let (sink_addr, sink_msgs, sink_task) = spawn_sink_mx().await;

    let http_port = free_port();
    let smtp_port = free_port();
    let sub_port = free_port();
    let imaps_port = free_port();
    let endpoint = format!("http://127.0.0.1:{http_port}");

    let child = Command::new(env!("CARGO_BIN_EXE_open-workspace-mail"))
        .args(["--mode", "standalone", "--test"])
        .env("WORKSPACE_DATA", &data_dir)
        .env("WORKSPACE_DATABASE", "sqlite")
        .env("WORKSPACE_STORAGE", "local")
        .env("WORKSPACE_MAIL_ENDPOINT", &endpoint)
        .env("WORKSPACE_MAIL_INTERNAL_SECRET", secret)
        .env("WORKSPACE_MAIL_GATEWAY_URL", &gw_url)
        .env("WORKSPACE_SECRET_KEY", &secret_key)
        .env("WORKSPACE_MAIL_SMTP_BIND", format!("127.0.0.1:{smtp_port}"))
        .env(
            "WORKSPACE_MAIL_SUBMISSION_BIND",
            format!("127.0.0.1:{sub_port}"),
        )
        .env(
            "WORKSPACE_MAIL_IMAP_BIND",
            format!("127.0.0.1:{imaps_port}"),
        )
        .env("WORKSPACE_MAIL_TEST_PEER_ADDR", sink_addr.to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let _guard = ChildGuard(Some(child));

    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap();
    wait_healthz(&http, &endpoint, secret).await;

    // Provision domain with Ed25519 DKIM key + Alice mailbox
    let dom: serde_json::Value = http
        .post(format!("{endpoint}/internal/v1/domains"))
        .bearer_auth(secret)
        .header("x-workspace-id", "ws-1")
        .json(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "loop.test".to_string(),
            dkim_selector: Some("ow1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let dkim_dns_name = dom["dkimDnsName"].as_str().unwrap().to_string();
    let dkim_dns_value = dom["dkimDnsValue"].as_str().unwrap().to_string();

    let mbx: serde_json::Value = http
        .post(format!("{endpoint}/internal/v1/mailboxes"))
        .bearer_auth(secret)
        .header("x-workspace-id", "ws-1")
        .json(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@loop.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("Alice".to_string()),
            quota_bytes: None,
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let alice_id = mbx["id"].as_str().unwrap().to_string();
    gw_mbxs.lock().unwrap().push(AuthorizedMailbox {
        mailbox_id: alice_id.clone(),
        address: "alice@loop.test".to_string(),
        kind: MailboxKind::Personal,
        can_read: true,
        can_send_as: true,
    });

    // Step 1: Inbound SMTP :25 delivers CJK multipart email with inline CID + attachment
    let att_b64 = BASE64.encode(b"Release checklist v1.0");
    let inbound_raw = format!(
        concat!(
            "From: partner@remote.test\r\n",
            "To: alice@loop.test\r\n",
            "Subject: =?UTF-8?B?5a2j5bqm5Y+R5biD56Gu6K6k?=\r\n",
            "Date: Sat, 12 Dec 2026 17:00:00 +0000\r\n",
            "Message-ID: <inbound-loop-01@remote.test>\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: multipart/mixed; boundary=\"LOOPB\"\r\n",
            "\r\n",
            "--LOOPB\r\n",
            "Content-Type: text/plain; charset=utf-8\r\n",
            "\r\n",
            "请确认季度发布清单。\r\n",
            "--LOOPB\r\n",
            "Content-Type: text/plain; name=\"checklist.txt\"\r\n",
            "Content-Disposition: attachment; filename=\"checklist.txt\"\r\n",
            "Content-Transfer-Encoding: base64\r\n",
            "\r\n",
            "{att_b64}\r\n",
            "--LOOPB--\r\n"
        ),
        att_b64 = att_b64
    );
    send_raw_smtp(
        format!("127.0.0.1:{smtp_port}").parse().unwrap(),
        "partner@remote.test",
        "alice@loop.test",
        inbound_raw.as_bytes(),
    )
    .await;

    // Step 2: Verify via Internal API + mark \Seen via IMAPS -> verify bidirectional sync!
    let msgs: serde_json::Value = http
        .get(format!(
            "{endpoint}/internal/v1/mailboxes/{alice_id}/messages"
        ))
        .bearer_auth(secret)
        .header("x-workspace-id", "ws-1")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(msgs["messages"].as_array().unwrap().len(), 1);
    let msg_id = msgs["messages"][0]["id"].as_str().unwrap().to_string();
    assert_eq!(
        msgs["messages"][0]["subject"].as_str().unwrap(),
        "季度发布确认"
    );
    assert!(msgs["messages"][0]["unread"].as_bool().unwrap());

    // Connect over IMAPS, fetch & mark \Seen
    let tls_cli = insecure_tls_client();
    {
        let tcp = TcpStream::connect(format!("127.0.0.1:{imaps_port}"))
            .await
            .unwrap();
        let tls = TlsConnector::from(tls_cli.clone())
            .connect(ServerName::try_from("localhost").unwrap(), tcp)
            .await
            .unwrap();
        let (r, mut w) = tokio::io::split(tls);
        let mut r = BufReader::new(r);
        let mut line = String::new();
        r.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("* OK"));

        for (tag, cmd) in [
            ("L1", "LOGIN \"alice@loop.test\" \"loop-pass\""),
            ("L2", "SELECT INBOX"),
            ("L3", "STORE 1 +FLAGS (\\Seen)"),
            ("L4", "LOGOUT"),
        ] {
            w.write_all(format!("{tag} {cmd}\r\n").as_bytes())
                .await
                .unwrap();
            w.flush().await.unwrap();
            loop {
                line.clear();
                r.read_line(&mut line).await.unwrap();
                if line.starts_with(&format!("{tag} ")) {
                    assert!(line.contains(" OK "), "{cmd} failed: {line}");
                    break;
                }
            }
        }
    }

    // Internal API now sees seen == true!
    let detail: serde_json::Value = http
        .get(format!(
            "{endpoint}/internal/v1/mailboxes/{alice_id}/messages/{msg_id}"
        ))
        .bearer_auth(secret)
        .header("x-workspace-id", "ws-1")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(detail["isSeen"].as_bool().unwrap());
    assert_eq!(detail["attachments"].as_array().unwrap().len(), 1);

    // Step 3: Reply over Submission :587 (STARTTLS + AUTH PLAIN)
    {
        let tcp = TcpStream::connect(format!("127.0.0.1:{sub_port}"))
            .await
            .unwrap();
        let (r, mut w) = tokio::io::split(tcp);
        let mut r = BufReader::new(r);
        let mut line = String::new();
        r.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("220"));
        w.write_all(b"EHLO client.loop.test\r\n").await.unwrap();
        loop {
            line.clear();
            r.read_line(&mut line).await.unwrap();
            if line.starts_with("250 ") {
                break;
            }
        }
        w.write_all(b"STARTTLS\r\n").await.unwrap();
        line.clear();
        r.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("220"));

        let tcp_back = r.into_inner().unsplit(w);
        let tls = TlsConnector::from(tls_cli)
            .connect(ServerName::try_from("localhost").unwrap(), tcp_back)
            .await
            .unwrap();
        let (tr, mut tw) = tokio::io::split(tls);
        let mut tr = BufReader::new(tr);
        tw.write_all(b"EHLO client.loop.test\r\n").await.unwrap();
        loop {
            line.clear();
            tr.read_line(&mut line).await.unwrap();
            if line.starts_with("250 ") {
                break;
            }
        }
        let creds = BASE64.encode("\0alice@loop.test\0loop-pass");
        tw.write_all(format!("AUTH PLAIN {creds}\r\n").as_bytes())
            .await
            .unwrap();
        line.clear();
        tr.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("235"), "Submission AUTH failed: {line}");

        tw.write_all(b"MAIL FROM:<alice@loop.test>\r\n")
            .await
            .unwrap();
        line.clear();
        tr.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("250"));

        tw.write_all(b"RCPT TO:<partner@remote.test>\r\n")
            .await
            .unwrap();
        line.clear();
        tr.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("250"));

        tw.write_all(b"DATA\r\n").await.unwrap();
        line.clear();
        tr.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("354"));

        let reply_raw = concat!(
            "From: Alice <alice@loop.test>\r\n",
            "To: partner@remote.test\r\n",
            "Subject: Re: =?UTF-8?B?5a2j5bqm5Y+R5biD56Gu6K6k?=\r\n",
            "In-Reply-To: <inbound-loop-01@remote.test>\r\n",
            "References: <inbound-loop-01@remote.test>\r\n",
            "Date: Sat, 12 Dec 2026 17:05:00 +0000\r\n",
            "Message-ID: <reply-loop-01@loop.test>\r\n",
            "\r\n",
            "Confirmed! Approved for release.\r\n",
            ".\r\n"
        );
        tw.write_all(reply_raw.as_bytes()).await.unwrap();
        line.clear();
        tr.read_line(&mut line).await.unwrap();
        assert!(line.starts_with("250"), "Submission DATA failed: {line}");
        tw.write_all(b"QUIT\r\n").await.unwrap();
    }

    // Step 4: Wait for OutboxWorker to DKIM-sign and deliver to mock remote MX sink!
    let mut wire = Vec::new();
    for _ in 0..80 {
        if let Some(m) = sink_msgs.lock().unwrap().first().cloned() {
            wire = m;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        !wire.is_empty(),
        "outbound reply was never delivered to sink MX"
    );
    let wire_str = String::from_utf8_lossy(&wire);
    assert!(wire_str.contains("In-Reply-To: <inbound-loop-01@remote.test>"));
    assert!(wire_str.contains("References: <inbound-loop-01@remote.test>"));
    assert!(wire_str.contains("DKIM-Signature:"));

    // Cryptographically verify DKIM signature on the delivered wire bytes!
    let cache = DkimVerifyCache::new();
    cache.add_dkim(&dkim_dns_name, &dkim_dns_value);
    let authenticator = MessageAuthenticator::new_system_conf().unwrap();
    let parsed = AuthenticatedMessage::parse(&wire).unwrap();
    let dkim_out = authenticator
        .verify_dkim(Parameters::new(&parsed).with_cache(&cache))
        .await;
    assert!(
        dkim_out.iter().any(|o| o.result() == &DkimResult::Pass),
        "DKIM verification on full-loop outbound reply must PASS: {dkim_out:?}"
    );

    sink_task.abort();
    gw_task.abort();
}

#[tokio::test]
async fn python_imaplib_and_smtplib_cross_implementation_interop() {
    // Verify python3 is available (present on macOS and Ubuntu 24.04 CI; skip cleanly if absent).
    let py_check = Command::new("python3").arg("--version").output();
    if !matches!(py_check, Ok(out) if out.status.success()) {
        eprintln!("Skipping python3 imaplib/smtplib interop test (python3 not found)");
        return;
    }

    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    init_sqlite(&data_dir.join("workspace.sqlite")).await;

    let secret = "py-interop-secret";
    let secret_key = BASE64.encode([0x66u8; 32]);
    let gw_mbxs = Arc::new(Mutex::new(Vec::<AuthorizedMailbox>::new()));
    let (gw_url, gw_task) = start_mock_gateway(
        secret.to_string(),
        "pyinterop.test".to_string(),
        "py-pass-123".to_string(),
        Arc::clone(&gw_mbxs),
    )
    .await;
    let (sink_addr, sink_msgs, sink_task) = spawn_sink_mx().await;

    let http_port = free_port();
    let sub_port = free_port();
    let imaps_port = free_port();
    let endpoint = format!("http://127.0.0.1:{http_port}");

    let child = Command::new(env!("CARGO_BIN_EXE_open-workspace-mail"))
        .args(["--mode", "standalone", "--test"])
        .env("WORKSPACE_DATA", &data_dir)
        .env("WORKSPACE_DATABASE", "sqlite")
        .env("WORKSPACE_STORAGE", "local")
        .env("WORKSPACE_MAIL_ENDPOINT", &endpoint)
        .env("WORKSPACE_MAIL_INTERNAL_SECRET", secret)
        .env("WORKSPACE_MAIL_GATEWAY_URL", &gw_url)
        .env("WORKSPACE_SECRET_KEY", &secret_key)
        .env("WORKSPACE_MAIL_SMTP_BIND", "off")
        .env(
            "WORKSPACE_MAIL_SUBMISSION_BIND",
            format!("127.0.0.1:{sub_port}"),
        )
        .env(
            "WORKSPACE_MAIL_IMAP_BIND",
            format!("127.0.0.1:{imaps_port}"),
        )
        .env("WORKSPACE_MAIL_TEST_PEER_ADDR", sink_addr.to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let _guard = ChildGuard(Some(child));

    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap();
    wait_healthz(&http, &endpoint, secret).await;

    http.post(format!("{endpoint}/internal/v1/domains"))
        .bearer_auth(secret)
        .header("x-workspace-id", "ws-1")
        .json(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "pyinterop.test".to_string(),
            dkim_selector: Some("py1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .send()
        .await
        .unwrap();

    let mbx: serde_json::Value = http
        .post(format!("{endpoint}/internal/v1/mailboxes"))
        .bearer_auth(secret)
        .header("x-workspace-id", "ws-1")
        .json(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@pyinterop.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("Alice Py".to_string()),
            quota_bytes: None,
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    gw_mbxs.lock().unwrap().push(AuthorizedMailbox {
        mailbox_id: mbx["id"].as_str().unwrap().to_string(),
        address: "alice@pyinterop.test".to_string(),
        kind: MailboxKind::Personal,
        can_read: true,
        can_send_as: true,
    });

    // Execute independent Python 3 stdlib imaplib + smtplib + email black-box client!
    let py_script = r#"
import email
import email.policy
from email.message import EmailMessage
import imaplib
import smtplib
import ssl
import sys

imaps_port = int(sys.argv[1])
sub_port = int(sys.argv[2])

ctx = ssl.create_default_context()
ctx.check_hostname = False
ctx.verify_mode = ssl.CERT_NONE

# 1. Build a rich CJK + binary attachment RFC 5322 email using Python's email.message
msg = EmailMessage()
msg["From"] = "Alice <alice@pyinterop.test>"
msg["To"] = "partner@remote.test"
msg["Subject"] = "Python 交叉验证主题 🚀"
msg["Message-ID"] = "<py-interop-01@pyinterop.test>"
msg.set_content("Hello from Python smtplib & imaplib! 你好世界。")
att_data = b"PYTHON-ATTACHMENT-BYTES-2026"
msg.add_attachment(att_data, maintype="application", subtype="octet-stream", filename="report.bin")
raw_bytes = msg.as_bytes(policy=email.policy.SMTP)

# 2. Send via Python smtplib.SMTP + STARTTLS + AUTH LOGIN/PLAIN on Submission :587
with smtplib.SMTP("127.0.0.1", sub_port, timeout=10) as smtp:
    smtp.ehlo("pyclient.test")
    smtp.starttls(context=ctx)
    smtp.ehlo("pyclient.test")
    smtp.login("alice@pyinterop.test", "py-pass-123")
    smtp.sendmail("alice@pyinterop.test", ["partner@remote.test"], raw_bytes)

# 3. Full IMAP4rev1 lifecycle via Python imaplib.IMAP4_SSL on IMAPS :993
with imaplib.IMAP4_SSL("127.0.0.1", imaps_port, ssl_context=ctx) as imap:
    typ, _ = imap.login("alice@pyinterop.test", "py-pass-123")
    assert typ == "OK", f"login failed: {typ}"

    typ, _ = imap.create("PyInterop/Sub")
    assert typ == "OK", f"create failed: {typ}"

    typ, folders = imap.list()
    assert typ == "OK" and any(b"PyInterop/Sub" in f for f in folders), f"list missing folder: {folders}"

    typ, app_data = imap.append("INBOX", "(\\Flagged)", None, raw_bytes)
    assert typ == "OK", f"append failed: {typ} {app_data}"

    typ, sel = imap.select("INBOX")
    assert typ == "OK" and int(sel[0]) == 1, f"select failed: {typ} {sel}"

    typ, srch = imap.uid("SEARCH", None, "FLAGGED")
    assert typ == "OK" and srch[0].strip(), f"uid search failed: {typ} {srch}"
    uid = srch[0].split()[0].decode()

    typ, fetched = imap.uid("FETCH", uid, "(FLAGS BODYSTRUCTURE RFC822)")
    assert typ == "OK", f"uid fetch failed: {typ} {fetched}"
    fetched_raw = None
    for item in fetched:
        if isinstance(item, tuple) and len(item) == 2:
            fetched_raw = item[1]
            break
    assert fetched_raw is not None, f"missing RFC822 bytes in fetch: {fetched}"

    parsed = email.message_from_bytes(fetched_raw, policy=email.policy.default)
    assert parsed["Subject"] == "Python 交叉验证主题 🚀", f"subject mismatch: {parsed['Subject']!r}"
    attachments = list(parsed.iter_attachments())
    assert len(attachments) == 1, f"expected 1 attachment, got {len(attachments)}"
    assert attachments[0].get_payload(decode=True) == att_data, "attachment payload mismatch"

    typ, _ = imap.uid("COPY", uid, "PyInterop/Sub")
    assert typ == "OK", f"uid copy failed: {typ}"
    typ, _ = imap.uid("STORE", uid, "+FLAGS", "(\\Deleted)")
    assert typ == "OK", f"uid store failed: {typ}"
    typ, _ = imap.expunge()
    assert typ == "OK", f"expunge failed: {typ}"

    typ, sel_sub = imap.select("PyInterop/Sub")
    assert typ == "OK" and int(sel_sub[0]) == 1, f"copied message missing: {typ} {sel_sub}"

    typ, _ = imap.select("INBOX")
    assert typ == "OK" and int(sel[0]) == 1
    typ, _ = imap.delete("PyInterop/Sub")
    assert typ == "OK", f"delete folder failed: {typ}"

    imap.logout()

print("PY_INTEROP_OK")
"#;

    let output = tokio::task::spawn_blocking(move || {
        Command::new("python3")
            .arg("-c")
            .arg(py_script)
            .arg(imaps_port.to_string())
            .arg(sub_port.to_string())
            .output()
            .expect("failed to execute python3")
    })
    .await
    .unwrap();

    assert!(
        output.status.success(),
        "Python imaplib/smtplib interop failed!\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(String::from_utf8_lossy(&output.stdout).contains("PY_INTEROP_OK"));

    // Confirm the email sent via Python smtplib was also delivered by OutboxWorker to sink MX!
    let mut delivered = false;
    for _ in 0..80 {
        if !sink_msgs.lock().unwrap().is_empty() {
            delivered = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        delivered,
        "email submitted by Python smtplib must be delivered to outbound sink MX"
    );

    sink_task.abort();
    gw_task.abort();
}
