//! Black-box multi-client concurrent IMAP state-machine stress harness & invariant verifier
//! (inspired by Dovecot `imaptest` black-box testing against live TLS IMAPS sessions).

use async_trait::async_trait;
use open_workspace_mail_imap::{ImapConfig, ImapServer, MailboxSignal};
use open_workspace_mail_model::api::{CreateMailboxRequest, DomainProvisionRequest};
use open_workspace_mail_model::events::NoopMailEventSink;
use open_workspace_mail_model::gateway::{
    EventsArrivedRequest, GatewayAuthEnvelope, GatewayClient, GatewayRouteEnvelope,
};
use open_workspace_mail_model::{
    AuthorizedMailbox, GatewayAuthRequest, GatewayAuthResponse, GatewayRouteRequest,
    GatewayRouteResponse, MailError, MailboxKind,
};
use open_workspace_mail_store::{DbPool, DkimKeySealer, LocalBlobStore, MailStore};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName};
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::tempdir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, watch};
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;

const DDL: &str = r#"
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
"#;

#[derive(Clone, Default)]
struct MultiTenantGateway {
    users: Arc<Mutex<HashMap<(String, String), GatewayAuthEnvelope>>>,
}

#[async_trait]
impl GatewayClient for MultiTenantGateway {
    async fn route(&self, _: &GatewayRouteRequest) -> Result<GatewayRouteEnvelope, MailError> {
        Ok(GatewayRouteEnvelope {
            route: GatewayRouteResponse {
                action: "accept".to_string(),
                smtp_code: Some(250),
                workspace_id: None,
                mailbox_id: None,
                kind: None,
            },
            policy: None,
        })
    }

    async fn auth(&self, req: &GatewayAuthRequest) -> Result<GatewayAuthEnvelope, MailError> {
        if let Some(env) = self
            .users
            .lock()
            .unwrap()
            .get(&(req.username.to_ascii_lowercase(), req.secret.clone()))
            .cloned()
        {
            return Ok(env);
        }
        Ok(GatewayAuthEnvelope {
            auth: GatewayAuthResponse {
                ok: false,
                workspace_id: None,
                user_id: None,
                mailboxes: vec![],
                reason: Some("Invalid credentials".to_string()),
            },
            outbound_policy: None,
            security_policy: None,
        })
    }

    async fn events_arrived(&self, _: &EventsArrivedRequest) -> Result<(), MailError> {
        Ok(())
    }
}

fn build_tls() -> (Arc<rustls::ServerConfig>, Arc<rustls::ClientConfig>) {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let cert = rcgen::generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
    let cert_der = CertificateDer::from(cert.cert.der().to_vec());
    let key_der = PrivateKeyDer::try_from(cert.key_pair.serialize_der()).unwrap();
    let server_cfg = Arc::new(
        rustls::ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(vec![cert_der.clone()], key_der)
            .unwrap(),
    );
    let mut roots = rustls::RootCertStore::empty();
    roots.add(cert_der).unwrap();
    let client_cfg = Arc::new(
        rustls::ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth(),
    );
    (server_cfg, client_cfg)
}

struct Client {
    reader: BufReader<tokio::io::ReadHalf<TlsStream<TcpStream>>>,
    writer: tokio::io::WriteHalf<TlsStream<TcpStream>>,
    seq: u64,
}

impl Client {
    async fn connect(addr: SocketAddr, tls: Arc<rustls::ClientConfig>) -> Self {
        let tcp = TcpStream::connect(addr).await.unwrap();
        let tls_stream = TlsConnector::from(tls)
            .connect(ServerName::try_from("localhost").unwrap(), tcp)
            .await
            .unwrap();
        let (r, w) = tokio::io::split(tls_stream);
        let mut c = Self {
            reader: BufReader::new(r),
            writer: w,
            seq: 1,
        };
        let g = c.read_line().await;
        assert!(g.starts_with("* OK"));
        c
    }

    async fn read_line(&mut self) -> String {
        let mut line = String::new();
        let n = tokio::time::timeout(Duration::from_secs(15), self.reader.read_line(&mut line))
            .await
            .expect("stress client read timeout")
            .unwrap();
        assert!(n > 0, "unexpected EOF in stress client");
        line
    }

    async fn cmd(&mut self, body: &str) -> (String, Vec<String>) {
        let tag = format!("S{:04}", self.seq);
        self.seq += 1;
        self.writer
            .write_all(format!("{tag} {body}\r\n").as_bytes())
            .await
            .unwrap();
        self.writer.flush().await.unwrap();
        let mut untagged = Vec::new();
        loop {
            let line = self.read_line().await;
            if line.starts_with(&format!("{tag} ")) {
                return (line, untagged);
            }
            untagged.push(line);
        }
    }

    async fn append(&mut self, folder: &str, raw: &[u8]) -> String {
        let tag = format!("S{:04}", self.seq);
        self.seq += 1;
        self.writer
            .write_all(format!("{tag} APPEND \"{folder}\" {{{}}}\r\n", raw.len()).as_bytes())
            .await
            .unwrap();
        self.writer.flush().await.unwrap();
        let cont = self.read_line().await;
        assert!(cont.starts_with("+ "), "APPEND continuation failed: {cont}");
        self.writer.write_all(raw).await.unwrap();
        self.writer.write_all(b"\r\n").await.unwrap();
        self.writer.flush().await.unwrap();
        loop {
            let line = self.read_line().await;
            if line.starts_with(&format!("{tag} ")) {
                return line;
            }
        }
    }
}

fn parse_uids_from_search(lines: &[String]) -> Vec<u32> {
    let mut out = Vec::new();
    for line in lines {
        if let Some(rest) = line.strip_prefix("* SEARCH") {
            for tok in rest.split_whitespace() {
                if let Ok(uid) = tok.parse::<u32>() {
                    out.push(uid);
                }
            }
        }
    }
    out
}

#[tokio::test]
async fn blackbox_multi_client_concurrent_imap_stress_and_tenant_isolation() {
    let dir = tempdir().unwrap();
    let db = DbPool::connect(dir.path().join("stress.db").to_str().unwrap())
        .await
        .unwrap();
    if let DbPool::Sqlite(ref pool) = db {
        sqlx::raw_sql(DDL).execute(pool).await.unwrap();
        for ws in ["ws-a", "ws-b"] {
            sqlx::query(
                "INSERT INTO workspaces (id, name, created_at, created_by) VALUES (?, ?, 1, 'admin')",
            )
            .bind(ws)
            .bind(ws)
            .execute(pool)
            .await
            .unwrap();
        }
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
            workspace_id: "ws-a".to_string(),
            domain: "alpha.test".to_string(),
            dkim_selector: None,
            dkim_alg: None,
        })
        .await
        .unwrap();
    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-b".to_string(),
            domain: "beta.test".to_string(),
            dkim_selector: None,
            dkim_alg: None,
        })
        .await
        .unwrap();

    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-a".to_string(),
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
            workspace_id: "ws-b".to_string(),
            domain_id: None,
            address: "bob@beta.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("Bob".to_string()),
            quota_bytes: None,
        })
        .await
        .unwrap();

    let gw = MultiTenantGateway::default();
    {
        let mut users = gw.users.lock().unwrap();
        users.insert(
            ("alice@alpha.test".to_string(), "pass-a".to_string()),
            GatewayAuthEnvelope {
                auth: GatewayAuthResponse {
                    ok: true,
                    workspace_id: Some("ws-a".to_string()),
                    user_id: Some("u-alice".to_string()),
                    mailboxes: vec![AuthorizedMailbox {
                        mailbox_id: alice.id.clone(),
                        address: "alice@alpha.test".to_string(),
                        kind: MailboxKind::Personal,
                        can_read: true,
                        can_send_as: true,
                    }],
                    reason: None,
                },
                outbound_policy: None,
                security_policy: None,
            },
        );
        users.insert(
            ("bob@beta.test".to_string(), "pass-b".to_string()),
            GatewayAuthEnvelope {
                auth: GatewayAuthResponse {
                    ok: true,
                    workspace_id: Some("ws-b".to_string()),
                    user_id: Some("u-bob".to_string()),
                    mailboxes: vec![AuthorizedMailbox {
                        mailbox_id: bob.id.clone(),
                        address: "bob@beta.test".to_string(),
                        kind: MailboxKind::Personal,
                        can_read: true,
                        can_send_as: true,
                    }],
                    reason: None,
                },
                outbound_policy: None,
                security_policy: None,
            },
        );
    }

    let (tls_server, tls_client) = build_tls();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (signal_tx, _) = broadcast::channel::<MailboxSignal>(256);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let srv = ImapServer::new(
        ImapConfig {
            tls_bind: Some(addr),
            starttls_bind: None,
            tls: tls_server,
            max_idle_connections_per_mailbox: 16,
            max_message_bytes: 10 * 1024 * 1024,
            idle_poll_interval: Duration::from_secs(2),
            reauth_interval: Duration::from_secs(300),
            allow_plain_over_loopback_in_test: false,
        },
        Arc::clone(&store),
        Arc::new(gw),
        signal_tx.clone(),
    );
    tokio::spawn(async move {
        let _ = srv.serve_listeners(Some(listener), None, shutdown_rx).await;
    });

    // Setup secondary folder for Alice to test concurrent UID MOVE
    {
        let mut setup_c = Client::connect(addr, tls_client.clone()).await;
        let (r, _) = setup_c.cmd("LOGIN \"alice@alpha.test\" \"pass-a\"").await;
        assert!(r.contains(" OK "));
        let (r, _) = setup_c.cmd("CREATE \"Moved\"").await;
        assert!(r.contains(" OK "));
        let _ = setup_c.cmd("LOGOUT").await;
    }

    // Spawn IDLE watcher on Alice's INBOX to verify real-time EXISTS wakeup under load
    let idle_tls = tls_client.clone();
    let idle_handle = tokio::spawn(async move {
        let mut c = Client::connect(addr, idle_tls).await;
        assert!(c
            .cmd("LOGIN \"alice@alpha.test\" \"pass-a\"")
            .await
            .0
            .contains(" OK "));
        assert!(c.cmd("SELECT INBOX").await.0.contains(" OK "));
        c.writer.write_all(b"I001 IDLE\r\n").await.unwrap();
        c.writer.flush().await.unwrap();
        let cont = c.read_line().await;
        assert!(cont.starts_with("+ "), "IDLE continuation failed: {cont}");

        let mut saw_exists = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while tokio::time::Instant::now() < deadline {
            let mut line = String::new();
            if let Ok(Ok(n)) =
                tokio::time::timeout(Duration::from_secs(3), c.reader.read_line(&mut line)).await
            {
                if n > 0 && line.contains(" EXISTS") {
                    saw_exists = true;
                    break;
                }
            }
        }
        c.writer.write_all(b"DONE\r\n").await.unwrap();
        c.writer.flush().await.unwrap();
        loop {
            let l = c.read_line().await;
            if l.starts_with("I001 ") {
                assert!(l.contains(" OK "), "IDLE DONE failed: {l}");
                break;
            }
        }
        let _ = c.cmd("LOGOUT").await;
        saw_exists
    });

    // Give IDLE watcher a brief moment to enter IDLE state
    tokio::time::sleep(Duration::from_millis(120)).await;

    // Launch 3 concurrent Alice writers + 1 Alice mover/flagger + 2 Bob (Tenant B) clients
    let mut tasks = Vec::new();
    let alice_msgs_per_writer = 12usize;
    let total_alice_appends = 3 * alice_msgs_per_writer;

    for w_idx in 0..3usize {
        let tls = tls_client.clone();
        let sig = signal_tx.clone();
        let alice_id = alice.id.clone();
        tasks.push(tokio::spawn(async move {
            let mut c = Client::connect(addr, tls).await;
            assert!(c.cmd("LOGIN \"alice@alpha.test\" \"pass-a\"").await.0.contains(" OK "));
            assert!(c.cmd("SELECT INBOX").await.0.contains(" OK "));
            for i in 0..alice_msgs_per_writer {
                let raw = format!(
                    "From: writer{w_idx}@alpha.test\r\nTo: alice@alpha.test\r\nSubject: Stress A-{w_idx}-{i}\r\nMessage-ID: <stress-a-{w_idx}-{i}@alpha.test>\r\n\r\nPayload {w_idx}-{i}.\r\n"
                );
                let resp = c.append("INBOX", raw.as_bytes()).await;
                assert!(resp.contains(" OK ") && resp.contains("APPENDUID"), "APPEND failed: {resp}");
                let _ = sig.send(MailboxSignal::Arrived {
                    mailbox_id: alice_id.clone(),
                    modseq: (w_idx * 100 + i + 1) as i64,
                });
                if i % 3 == 0 {
                    let (noop_r, _) = c.cmd("NOOP").await;
                    assert!(noop_r.contains(" OK "));
                }
            }
            let _ = c.cmd("LOGOUT").await;
        }));
    }

    // Concurrent Alice flagger & mover (moves first seen messages to "Moved" while appends are in flight)
    {
        let tls = tls_client.clone();
        tasks.push(tokio::spawn(async move {
            let mut c = Client::connect(addr, tls).await;
            assert!(c
                .cmd("LOGIN \"alice@alpha.test\" \"pass-a\"")
                .await
                .0
                .contains(" OK "));
            assert!(c.cmd("SELECT INBOX").await.0.contains(" OK "));
            for round in 0..10 {
                let (sr, lines) = c.cmd("UID SEARCH ALL").await;
                assert!(sr.contains(" OK "), "SEARCH failed: {sr}");
                let uids = parse_uids_from_search(&lines);
                if let Some(&uid) = uids.first() {
                    let (fr, _) = c
                        .cmd(&format!("UID STORE {uid} +FLAGS (\\Seen \\Flagged)"))
                        .await;
                    assert!(fr.contains(" OK "), "STORE failed: {fr}");
                    if round % 2 == 0 {
                        let (mr, _) = c.cmd(&format!("UID MOVE {uid} \"Moved\"")).await;
                        // May race cleanly with nothing else moving, must never return BAD
                        assert!(!mr.contains(" BAD "), "UID MOVE returned BAD: {mr}");
                    }
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            let _ = c.cmd("LOGOUT").await;
        }));
    }

    // Tenant B (Bob): appends 8 messages and verifies zero visibility of Tenant A data
    let bob_expected = 8usize;
    {
        let tls = tls_client.clone();
        tasks.push(tokio::spawn(async move {
            let mut c = Client::connect(addr, tls).await;
            assert!(c.cmd("LOGIN \"bob@beta.test\" \"pass-b\"").await.0.contains(" OK "));
            let (lr, list_lines) = c.cmd("LIST \"\" \"*\"").await;
            assert!(lr.contains(" OK "));
            assert!(
                list_lines.iter().all(|l| !l.contains("Moved")),
                "Tenant B must never see Tenant A's custom folder: {list_lines:?}"
            );
            for i in 0..bob_expected {
                let raw = format!(
                    "From: bob@beta.test\r\nTo: bob@beta.test\r\nSubject: TenantB-{i}\r\nMessage-ID: <b-{i}@beta.test>\r\n\r\nBob {i}\r\n"
                );
                let resp = c.append("INBOX", raw.as_bytes()).await;
                assert!(resp.contains(" OK "), "Bob APPEND failed: {resp}");
            }
            let _ = c.cmd("LOGOUT").await;
        }));
    }

    for t in tasks {
        t.await.expect("stress worker panicked");
    }
    let saw_idle_exists = idle_handle.await.expect("idle watcher panicked");
    assert!(
        saw_idle_exists,
        "IDLE client must receive EXISTS wakeup under concurrent load"
    );

    // Quiescence invariant verification for Alice:
    // Every appended message must exist in EITHER INBOX OR Moved — zero loss, zero duplicates, strictly ascending unique UIDs!
    {
        let mut verifier = Client::connect(addr, tls_client.clone()).await;
        assert!(verifier
            .cmd("LOGIN \"alice@alpha.test\" \"pass-a\"")
            .await
            .0
            .contains(" OK "));

        let mut total_conserved = 0usize;
        for folder in ["INBOX", "Moved"] {
            assert!(verifier
                .cmd(&format!("SELECT \"{folder}\""))
                .await
                .0
                .contains(" OK "));
            let (sr, lines) = verifier.cmd("UID SEARCH ALL").await;
            assert!(sr.contains(" OK "));
            let uids = parse_uids_from_search(&lines);
            // Strictly monotonic & unique UIDs
            for win in uids.windows(2) {
                assert!(
                    win[0] < win[1],
                    "UIDs not strictly ascending in {folder}: {uids:?}"
                );
            }
            let unique: HashSet<u32> = uids.iter().copied().collect();
            assert_eq!(unique.len(), uids.len(), "duplicate UIDs in {folder}");
            total_conserved += uids.len();
        }
        assert_eq!(
            total_conserved, total_alice_appends,
            "message conservation violated across INBOX + Moved (expected {total_alice_appends}, got {total_conserved})"
        );
        let _ = verifier.cmd("LOGOUT").await;
    }

    // Quiescence invariant verification for Bob: exactly bob_expected messages, zero Tenant A leakage
    {
        let mut verifier = Client::connect(addr, tls_client.clone()).await;
        assert!(verifier
            .cmd("LOGIN \"bob@beta.test\" \"pass-b\"")
            .await
            .0
            .contains(" OK "));
        assert!(verifier.cmd("SELECT INBOX").await.0.contains(" OK "));
        let (sr, lines) = verifier.cmd("UID SEARCH ALL").await;
        assert!(sr.contains(" OK "));
        let uids = parse_uids_from_search(&lines);
        assert_eq!(uids.len(), bob_expected);
        let (fr, fetch_lines) = verifier
            .cmd("FETCH 1:* (BODY.PEEK[HEADER.FIELDS (Subject)])")
            .await;
        assert!(fr.contains(" OK "));
        let joined = fetch_lines.join("");
        assert!(
            !joined.contains("Stress A-"),
            "Tenant A data leaked into Tenant B!"
        );
        let _ = verifier.cmd("LOGOUT").await;
    }

    let _ = shutdown_tx.send(true);
}
