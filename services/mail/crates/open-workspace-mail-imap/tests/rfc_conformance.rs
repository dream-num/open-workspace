//! Clean-room IMAP4rev1/rev2 + RFC 3501 / 3691 / 4315 / 6851 / 7162 / 2177 conformance suite
//! for `open-workspace-mail-imap`.

use async_trait::async_trait;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use open_workspace_mail_imap::{
    ImapConfig, ImapServer, MailboxSignal, SubmissionConfig, SubmissionServer, SubmissionSink,
};
use open_workspace_mail_model::api::{CreateMailboxRequest, DomainProvisionRequest};
use open_workspace_mail_model::events::NoopMailEventSink;
use open_workspace_mail_model::gateway::{
    EventsArrivedRequest, GatewayAuthEnvelope, GatewayClient, GatewayRouteEnvelope,
    OutboundRelayPolicy,
};
use open_workspace_mail_model::{
    AuthorizedMailbox, GatewayAuthRequest, GatewayAuthResponse, GatewayRouteRequest,
    GatewayRouteResponse, MailError, MailboxKind, SendOutcome,
};
use open_workspace_mail_store::{DbPool, DkimKeySealer, LocalBlobStore, MailStore};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName};
use std::collections::HashMap;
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
struct MockGateway {
    users: Arc<Mutex<HashMap<(String, String), GatewayAuthEnvelope>>>,
}

#[async_trait]
impl GatewayClient for MockGateway {
    async fn route(&self, _: &GatewayRouteRequest) -> Result<GatewayRouteEnvelope, MailError> {
        Ok(GatewayRouteEnvelope {
            route: GatewayRouteResponse {
                action: "accept".to_string(),
                smtp_code: Some(250),
                workspace_id: Some("ws-1".to_string()),
                mailbox_id: None,
                kind: None,
            },
            policy: None,
        })
    }

    async fn auth(&self, req: &GatewayAuthRequest) -> Result<GatewayAuthEnvelope, MailError> {
        let guard = self.users.lock().unwrap();
        if let Some(env) = guard.get(&(req.username.to_ascii_lowercase(), req.secret.clone())) {
            return Ok(env.clone());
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

struct ImapClient {
    reader: BufReader<tokio::io::ReadHalf<TlsStream<TcpStream>>>,
    writer: tokio::io::WriteHalf<TlsStream<TcpStream>>,
    next_tag: u64,
}

impl ImapClient {
    async fn connect(addr: SocketAddr, tls: Arc<rustls::ClientConfig>) -> Self {
        let tcp = TcpStream::connect(addr).await.unwrap();
        let connector = TlsConnector::from(tls);
        let server_name = ServerName::try_from("localhost").unwrap();
        let tls_stream = connector.connect(server_name, tcp).await.unwrap();
        let (r, w) = tokio::io::split(tls_stream);
        let mut client = Self {
            reader: BufReader::new(r),
            writer: w,
            next_tag: 1,
        };
        let greeting = client.read_line().await;
        assert!(greeting.starts_with("* OK"), "bad greeting: {greeting}");
        client
    }

    async fn read_line(&mut self) -> String {
        let mut line = String::new();
        let n = tokio::time::timeout(Duration::from_secs(10), self.reader.read_line(&mut line))
            .await
            .expect("imap read timeout")
            .unwrap();
        assert!(n > 0, "unexpected IMAP EOF");
        line
    }

    async fn cmd(&mut self, command: &str) -> (String, Vec<String>) {
        let tag = format!("A{:04}", self.next_tag);
        self.next_tag += 1;
        let wire = format!("{tag} {command}\r\n");
        self.writer.write_all(wire.as_bytes()).await.unwrap();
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

    async fn cmd_with_literal(&mut self, prefix: &str, literal: &[u8]) -> (String, Vec<String>) {
        let tag = format!("A{:04}", self.next_tag);
        self.next_tag += 1;
        let head = format!("{tag} {prefix} {{{}}}\r\n", literal.len());
        self.writer.write_all(head.as_bytes()).await.unwrap();
        self.writer.flush().await.unwrap();
        let cont = self.read_line().await;
        assert!(
            cont.starts_with("+ "),
            "expected continuation for literal command, got: {cont}"
        );
        self.writer.write_all(literal).await.unwrap();
        self.writer.write_all(b"\r\n").await.unwrap();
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

    async fn append(&mut self, mailbox: &str, flags: &str, raw: &[u8]) -> (String, Vec<String>) {
        let tag = format!("A{:04}", self.next_tag);
        self.next_tag += 1;
        let head = if flags.is_empty() {
            format!("{tag} APPEND \"{mailbox}\" {{{}}}\r\n", raw.len())
        } else {
            format!("{tag} APPEND \"{mailbox}\" ({flags}) {{{}}}\r\n", raw.len())
        };
        self.writer.write_all(head.as_bytes()).await.unwrap();
        self.writer.flush().await.unwrap();
        let cont = self.read_line().await;
        assert!(
            cont.starts_with("+ "),
            "expected continuation for APPEND, got: {cont}"
        );
        self.writer.write_all(raw).await.unwrap();
        self.writer.write_all(b"\r\n").await.unwrap();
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
}

struct Env {
    _dir: tempfile::TempDir,
    addr: SocketAddr,
    tls_client: Arc<rustls::ClientConfig>,
    shutdown_tx: watch::Sender<bool>,
}

impl Env {
    async fn start() -> Self {
        let dir = tempdir().unwrap();
        let db = DbPool::connect(dir.path().join("imap-rfc.db").to_str().unwrap())
            .await
            .unwrap();
        if let DbPool::Sqlite(ref pool) = db {
            sqlx::raw_sql(DDL).execute(pool).await.unwrap();
            sqlx::query(
                "INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('ws-1', 'Default', 1, 'admin')",
            )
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

        let gateway = MockGateway::default();
        gateway.users.lock().unwrap().insert(
            ("alice@example.test".to_string(), "app-pass".to_string()),
            GatewayAuthEnvelope {
                auth: GatewayAuthResponse {
                    ok: true,
                    workspace_id: Some("ws-1".to_string()),
                    user_id: Some("user-alice".to_string()),
                    mailboxes: vec![AuthorizedMailbox {
                        mailbox_id: alice.id,
                        address: "alice@example.test".to_string(),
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

        let (tls_server, tls_client) = build_tls();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (signal_tx, _) = broadcast::channel::<MailboxSignal>(128);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let srv = ImapServer::new(
            ImapConfig {
                tls_bind: Some(addr),
                starttls_bind: None,
                tls: tls_server,
                max_idle_connections_per_mailbox: 16,
                max_message_bytes: 10 * 1024 * 1024,
                idle_poll_interval: Duration::from_secs(5),
                reauth_interval: Duration::from_secs(300),
                allow_plain_over_loopback_in_test: false,
            },
            store,
            Arc::new(gateway),
            signal_tx,
        );
        tokio::spawn(async move {
            let _ = srv.serve_listeners(Some(listener), None, shutdown_rx).await;
        });

        Self {
            _dir: dir,
            addr,
            tls_client,
            shutdown_tx,
        }
    }
}

impl Drop for Env {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
    }
}

fn extract_uid(tag_line: &str) -> u32 {
    // e.g. `A0005 OK [APPENDUID 1 42] APPEND completed`
    let after = tag_line.split("APPENDUID ").nth(1).expect("APPENDUID code");
    let parts: Vec<&str> = after
        .split(|c: char| !c.is_ascii_digit())
        .filter(|s| !s.is_empty())
        .collect();
    parts[1].parse().unwrap()
}

#[tokio::test]
async fn rfc3501_preauth_examine_unselect_close_and_folder_lifecycle() {
    let env = Env::start().await;
    let mut c = ImapClient::connect(env.addr, env.tls_client.clone()).await;

    // 1) Pre-auth state: SELECT / LIST / CREATE must be refused, CAPABILITY & NOOP allowed
    let (res, _) = c.cmd("SELECT INBOX").await;
    assert!(
        res.contains(" BAD ") || res.contains(" NO "),
        "pre-auth SELECT must fail: {res}"
    );
    let (res, _) = c.cmd("LIST \"\" \"*\"").await;
    assert!(
        res.contains(" BAD ") || res.contains(" NO "),
        "pre-auth LIST must fail: {res}"
    );
    let (res, _) = c.cmd("NOOP").await;
    assert!(res.contains(" OK "), "pre-auth NOOP must succeed: {res}");

    // 2) Login
    let (res, _) = c.cmd("LOGIN \"alice@example.test\" \"app-pass\"").await;
    assert!(res.contains(" OK "), "LOGIN failed: {res}");

    // 3) Hierarchy delimiter query LIST "" "" (RFC 3501 §6.3.8)
    let (res, untagged) = c.cmd("LIST \"\" \"\"").await;
    assert!(res.contains(" OK "), "LIST delimiter query failed: {res}");
    assert!(
        untagged
            .iter()
            .any(|l| l.starts_with("* LIST ") && l.contains("\\Noselect")),
        "expected * LIST (\\Noselect) delimiter response, got: {untagged:?}"
    );

    // 4) Folder CREATE / RENAME / DELETE + refuse deleting INBOX
    let (res, _) = c.cmd("CREATE \"Work/Alpha\"").await;
    assert!(res.contains(" OK "), "CREATE failed: {res}");
    let (res, _) = c.cmd("RENAME \"Work/Alpha\" \"Work/Beta\"").await;
    assert!(res.contains(" OK "), "RENAME failed: {res}");
    let (res, _) = c.cmd("DELETE INBOX").await;
    assert!(res.contains(" NO "), "DELETE INBOX must be refused: {res}");
    let (res, _) = c.cmd("DELETE \"Work/Beta\"").await;
    assert!(res.contains(" OK "), "DELETE custom folder failed: {res}");

    // 5) APPEND two messages to INBOX
    let msg1 = b"From: a@example.test\r\nTo: alice@example.test\r\nSubject: Msg One\r\nMessage-ID: <m1@example.test>\r\n\r\nFirst body.\r\n";
    let msg2 = b"From: b@example.test\r\nTo: alice@example.test\r\nSubject: Msg Two\r\nMessage-ID: <m2@example.test>\r\n\r\nSecond body.\r\n";
    let (r1, _) = c.append("INBOX", "", msg1).await;
    assert!(r1.contains("APPENDUID"), "expected UIDPLUS APPENDUID: {r1}");
    let (r2, _) = c.append("INBOX", "", msg2).await;
    assert!(r2.contains("APPENDUID"), "expected UIDPLUS APPENDUID: {r2}");

    // 6) EXAMINE opens read-only: STORE/EXPUNGE must NOT mutate or must be refused
    let (res, _) = c.cmd("EXAMINE INBOX").await;
    assert!(
        res.contains(" OK ") && res.contains("READ-ONLY"),
        "EXAMINE must return [READ-ONLY]: {res}"
    );
    let (res, _) = c.cmd("STORE 1 +FLAGS (\\Deleted)").await;
    assert!(
        res.contains(" NO ") || res.contains(" BAD "),
        "STORE on EXAMINE read-only folder must fail: {res}"
    );

    // 7) SELECT, mark #1 \Deleted, then UNSELECT (RFC 3691) -> #1 MUST NOT be expunged!
    let (res, _) = c.cmd("SELECT INBOX").await;
    assert!(res.contains(" OK ") && res.contains("READ-WRITE"), "{res}");
    let (res, _) = c.cmd("STORE 1 +FLAGS (\\Deleted)").await;
    assert!(res.contains(" OK "), "STORE failed: {res}");
    let (res, _) = c.cmd("UNSELECT").await;
    assert!(res.contains(" OK "), "UNSELECT failed: {res}");

    let (res, status_lines) = c
        .cmd("STATUS INBOX (MESSAGES UNSEEN UIDNEXT UIDVALIDITY HIGHESTMODSEQ)")
        .await;
    assert!(res.contains(" OK "), "STATUS failed: {res}");
    let status_joined = status_lines.join("");
    assert!(
        status_joined.contains("MESSAGES 2"),
        "UNSELECT must NOT expunge \\Deleted messages: {status_joined}"
    );

    // 8) SELECT again and CLOSE (RFC 3501 §6.4.2) -> silently expunges #1 without untagged EXPUNGE
    let (res, _) = c.cmd("SELECT INBOX").await;
    assert!(res.contains(" OK "), "{res}");
    let (res, close_untagged) = c.cmd("CLOSE").await;
    assert!(res.contains(" OK "), "CLOSE failed: {res}");
    assert!(
        close_untagged.iter().all(|l| !l.contains(" EXPUNGE")),
        "CLOSE must NOT emit untagged EXPUNGE responses: {close_untagged:?}"
    );

    let (res, status_after) = c.cmd("STATUS INBOX (MESSAGES)").await;
    assert!(res.contains(" OK "), "{res}");
    assert!(
        status_after.join("").contains("MESSAGES 1"),
        "CLOSE must have expunged the \\Deleted message: {status_after:?}"
    );

    // 9) LOGOUT emits * BYE + tagged OK
    let (res, bye_lines) = c.cmd("LOGOUT").await;
    assert!(res.contains(" OK "), "LOGOUT failed: {res}");
    assert!(
        bye_lines.iter().any(|l| l.starts_with("* BYE")),
        "LOGOUT must emit * BYE: {bye_lines:?}"
    );
}

#[tokio::test]
async fn rfc3501_4315_6851_7162_fetch_peek_ranges_condstore_uid_move_expunge_and_cjk_search() {
    let env = Env::start().await;
    let mut c = ImapClient::connect(env.addr, env.tls_client.clone()).await;
    let (res, _) = c.cmd("LOGIN \"alice@example.test\" \"app-pass\"").await;
    assert!(res.contains(" OK "));

    let (res, _) = c.cmd("CREATE \"DestFolder\"").await;
    assert!(res.contains(" OK "));

    // Append 3 distinct messages (including UTF-8 Chinese subject/body)
    let m1 = b"From: alpha@example.test\r\nTo: alice@example.test\r\nSubject: First Alpha\r\nMessage-ID: <f1@example.test>\r\n\r\n0123456789ABCDEFGH\r\n";
    let m2 = "From: beta@example.test\r\nTo: alice@example.test\r\nSubject: \u{5b63}\u{5ea6}\u{8d22}\u{62a5} Q4\r\nMessage-ID: <f2@example.test>\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n\u{6536}\u{5165}\u{589e}\u{957f} 42%.\r\n".as_bytes();
    let m3 = b"From: gamma@example.test\r\nTo: alice@example.test\r\nSubject: Third Gamma\r\nMessage-ID: <f3@example.test>\r\n\r\nGamma payload text.\r\n";

    let (r1, _) = c.append("INBOX", "", m1).await;
    let uid1 = extract_uid(&r1);
    let (r2, _) = c.append("INBOX", "\\Flagged", m2).await;
    let uid2 = extract_uid(&r2);
    let (r3, _) = c.append("INBOX", "", m3).await;
    let uid3 = extract_uid(&r3);
    assert!(
        uid1 < uid2 && uid2 < uid3,
        "UIDs must be strictly ascending"
    );

    let (res, _) = c.cmd("SELECT INBOX (CONDSTORE)").await;
    assert!(res.contains(" OK "), "SELECT CONDSTORE failed: {res}");

    // 1) Reversed sequence range `3:1` (RFC 3501 §9) returns all 3 messages
    let (res, lines) = c.cmd("FETCH 3:1 (UID FLAGS RFC822.SIZE)").await;
    assert!(res.contains(" OK "), "FETCH 3:1 failed: {res}");
    assert_eq!(
        lines.iter().filter(|l| l.contains(" FETCH ")).count(),
        3,
        "FETCH 3:1 must return 3 messages: {lines:?}"
    );

    // 2) UID FETCH for nonexistent UID returns OK with 0 rows (NEVER NO/BAD per RFC 3501)
    let (res, lines) = c.cmd("UID FETCH 999999 (FLAGS)").await;
    assert!(
        res.contains(" OK "),
        "UID FETCH missing UID must return OK: {res}"
    );
    assert_eq!(lines.iter().filter(|l| l.contains(" FETCH ")).count(), 0);

    // 3) BODY.PEEK[TEXT]<0.10> MUST NOT set \Seen, whereas BODY[TEXT] MUST set \Seen!
    let (res, peek_lines) = c
        .cmd(&format!("UID FETCH {uid1} (BODY.PEEK[TEXT]<0.10>)"))
        .await;
    assert!(res.contains(" OK "), "BODY.PEEK failed: {res}");
    assert!(
        peek_lines.join("").contains("0123456789"),
        "expected partial slice 0123456789: {peek_lines:?}"
    );
    let (res, flags_after_peek) = c.cmd(&format!("UID FETCH {uid1} (FLAGS)")).await;
    assert!(res.contains(" OK "));
    assert!(
        !flags_after_peek.join("").contains("\\Seen"),
        "BODY.PEEK MUST NOT set \\Seen: {flags_after_peek:?}"
    );

    let (res, _) = c.cmd(&format!("UID FETCH {uid1} (BODY[TEXT])")).await;
    assert!(res.contains(" OK "));
    let (res, flags_after_body) = c.cmd(&format!("UID FETCH {uid1} (FLAGS)")).await;
    assert!(res.contains(" OK "));
    assert!(
        flags_after_body.join("").contains("\\Seen"),
        "BODY[TEXT] MUST implicitly set \\Seen: {flags_after_body:?}"
    );

    // 4) RFC 7162 CONDSTORE UNCHANGEDSINCE: stale modseq (0) MUST report [MODIFIED uid]
    let (res, _) = c
        .cmd(&format!(
            "UID STORE {uid1} (UNCHANGEDSINCE 0) +FLAGS (\\Answered)"
        ))
        .await;
    assert!(
        res.contains(" OK ") && res.contains("MODIFIED"),
        "stale UNCHANGEDSINCE 0 must return [MODIFIED]: {res}"
    );

    // 5) SEARCH matrix: SEEN, UNSEEN, FLAGGED, FROM, NOT, OR, CHARSET UTF-8 Chinese
    let (res, s_seen) = c.cmd("UID SEARCH SEEN").await;
    assert!(res.contains(" OK "));
    assert!(s_seen.join("").contains(&uid1.to_string()));

    let (res, s_flagged) = c.cmd("UID SEARCH FLAGGED").await;
    assert!(res.contains(" OK "));
    assert!(s_flagged.join("").contains(&uid2.to_string()));

    let (res, s_or) = c
        .cmd("UID SEARCH OR FROM \"alpha@example.test\" FROM \"gamma@example.test\"")
        .await;
    assert!(res.contains(" OK "));
    let s_or_txt = s_or.join("");
    assert!(s_or_txt.contains(&uid1.to_string()) && s_or_txt.contains(&uid3.to_string()));
    assert!(!s_or_txt.contains(&uid2.to_string()));

    let cjk_query = "\u{5b63}\u{5ea6}\u{8d22}\u{62a5}".as_bytes();
    let (res, s_cjk) = c
        .cmd_with_literal("UID SEARCH CHARSET UTF-8 TEXT", cjk_query)
        .await;
    assert!(res.contains(" OK "), "UTF-8 CJK SEARCH failed: {res}");
    assert!(
        s_cjk.join("").contains(&uid2.to_string()),
        "expected CJK SEARCH to match uid2 ({uid2}): {s_cjk:?}"
    );

    // 6) RFC 6851 UID MOVE moves uid3 to DestFolder with COPYUID and removes from INBOX
    let (res, mv_untagged) = c.cmd(&format!("UID MOVE {uid3} \"DestFolder\"")).await;
    assert!(res.contains(" OK "), "UID MOVE failed: {res}");
    assert!(
        res.contains("COPYUID") || mv_untagged.join("").contains("COPYUID"),
        "UID MOVE should report COPYUID: {res} / {mv_untagged:?}"
    );

    // 7) RFC 4315 UID EXPUNGE expunges ONLY uid1 while preserving uid2 even though BOTH are \Deleted!
    let (res, _) = c
        .cmd(&format!("UID STORE {uid1},{uid2} +FLAGS (\\Deleted)"))
        .await;
    assert!(res.contains(" OK "));
    let (res, _) = c.cmd(&format!("UID EXPUNGE {uid1}")).await;
    assert!(res.contains(" OK "), "UID EXPUNGE failed: {res}");

    let (res, rem) = c.cmd("UID SEARCH ALL").await;
    assert!(res.contains(" OK "));
    let rem_txt = rem.join("");
    assert!(
        !rem_txt.contains(&uid1.to_string()),
        "uid1 must be expunged"
    );
    assert!(
        rem_txt.contains(&uid2.to_string()),
        "uid2 must remain intact after UID EXPUNGE {uid1}: {rem_txt}"
    );

    // Confirm DestFolder holds exactly 1 message (the moved uid3)
    let (res, dest_status) = c.cmd("STATUS \"DestFolder\" (MESSAGES)").await;
    assert!(res.contains(" OK "));
    assert!(dest_status.join("").contains("MESSAGES 1"));
}

type SubmittedRecord = (String, Vec<String>, Vec<u8>);

#[derive(Default, Clone)]
struct RecordingSink {
    submitted: Arc<Mutex<Vec<SubmittedRecord>>>,
}

#[async_trait]
impl SubmissionSink for RecordingSink {
    async fn submit_raw_submission(
        &self,
        _workspace_id: &str,
        _mailbox_id: &str,
        mail_from: &str,
        rcpt_to: &[String],
        raw: &[u8],
        _relay_override: Option<OutboundRelayPolicy>,
    ) -> Result<SendOutcome, MailError> {
        self.submitted.lock().unwrap().push((
            mail_from.to_string(),
            rcpt_to.to_vec(),
            raw.to_vec(),
        ));
        Ok(SendOutcome {
            send: "sub-rfc-1".to_string(),
            message_id: "<sub-rfc-1@example.test>".to_string(),
            submission: Some("queued".to_string()),
            state: "queued".to_string(),
            recipients: vec![],
            found: Some(false),
            env_id: Some("env-sub-1".to_string()),
        })
    }
}

async fn read_smtp_reply<R: tokio::io::AsyncBufRead + Unpin>(r: &mut R) -> Vec<String> {
    let mut lines = Vec::new();
    loop {
        let mut line = String::new();
        let n = r.read_line(&mut line).await.unwrap();
        assert!(n > 0, "unexpected SMTP submission EOF");
        let cont = line.len() >= 4 && line.as_bytes()[3] == b'-';
        lines.push(line);
        if !cont {
            break;
        }
    }
    lines
}

#[tokio::test]
async fn rfc6409_4954_submission_enforces_starttls_auth_and_anti_spoofing() {
    let (tls_server, tls_client) = build_tls();
    let gw = MockGateway::default();
    gw.users.lock().unwrap().insert(
        ("alice@example.test".to_string(), "app-pass".to_string()),
        GatewayAuthEnvelope {
            auth: GatewayAuthResponse {
                ok: true,
                workspace_id: Some("ws-1".to_string()),
                user_id: Some("user-alice".to_string()),
                mailboxes: vec![AuthorizedMailbox {
                    mailbox_id: "mbx-alice".to_string(),
                    address: "alice@example.test".to_string(),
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
    let sink = RecordingSink::default();
    let (signal_tx, _) = broadcast::channel::<MailboxSignal>(16);
    let (sd_tx, sd_rx) = watch::channel(false);

    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    let sub = SubmissionServer::new(
        SubmissionConfig {
            starttls_bind: Some(addr),
            tls_bind: None,
            tls: tls_server,
            ehlo_domain: "mail.example.test".to_string(),
            max_message_bytes: 1024 * 1024,
            reauth_interval: Duration::from_secs(300),
            allow_plain_over_loopback_in_test: false,
        },
        Arc::new(gw),
        Arc::new(sink.clone()),
        signal_tx,
    );
    tokio::spawn(async move {
        let _ = sub.serve_listeners(Some(l), None, sd_rx).await;
    });

    // 1) Pre-STARTTLS: cleartext AUTH and unauthenticated MAIL FROM MUST be rejected
    let mut tcp = TcpStream::connect(addr).await.unwrap();
    let mut r = BufReader::new(&mut tcp);
    assert!(read_smtp_reply(&mut r).await[0].starts_with("220 "));
    r.get_mut()
        .write_all(b"EHLO client.example.test\r\n")
        .await
        .unwrap();
    let ehlo_plain = read_smtp_reply(&mut r).await.join("");
    assert!(ehlo_plain.contains("STARTTLS"));
    assert!(
        !ehlo_plain.contains("AUTH "),
        "AUTH must not be advertised before STARTTLS: {ehlo_plain}"
    );

    r.get_mut()
        .write_all(b"AUTH PLAIN AGFsaWNlQGV4YW1wbGUudGVzdABhcHAtcGFzcw==\r\n")
        .await
        .unwrap();
    let pre_auth = read_smtp_reply(&mut r).await[0].clone();
    assert!(
        pre_auth.starts_with("538 ") || pre_auth.starts_with("530 "),
        "cleartext AUTH before STARTTLS must be rejected: {pre_auth}"
    );

    r.get_mut()
        .write_all(b"MAIL FROM:<alice@example.test>\r\n")
        .await
        .unwrap();
    let pre_mail = read_smtp_reply(&mut r).await[0].clone();
    assert!(
        pre_mail.starts_with("530 "),
        "unauthenticated MAIL FROM must return 530: {pre_mail}"
    );

    // 2) Upgrade via STARTTLS, reject bad password (535), then succeed with 2-step AUTH PLAIN
    r.get_mut().write_all(b"STARTTLS\r\n").await.unwrap();
    assert!(read_smtp_reply(&mut r).await[0].starts_with("220 "));
    drop(r);

    let tls_stream = TlsConnector::from(tls_client)
        .connect(ServerName::try_from("localhost").unwrap(), tcp)
        .await
        .unwrap();
    let (tr, mut tw) = tokio::io::split(tls_stream);
    let mut tr = BufReader::new(tr);

    tw.write_all(b"EHLO client.example.test\r\n").await.unwrap();
    let ehlo_tls = read_smtp_reply(&mut tr).await.join("");
    assert!(ehlo_tls.contains("AUTH PLAIN"));

    // Wrong password -> 535
    let bad_sasl = BASE64.encode(b"\0alice@example.test\0wrong-pass");
    tw.write_all(format!("AUTH PLAIN {bad_sasl}\r\n").as_bytes())
        .await
        .unwrap();
    assert!(read_smtp_reply(&mut tr).await[0].starts_with("535 "));

    // 2-step AUTH PLAIN challenge (334 -> credentials -> 235)
    tw.write_all(b"AUTH PLAIN\r\n").await.unwrap();
    assert!(read_smtp_reply(&mut tr).await[0].starts_with("334 "));
    let ok_sasl = BASE64.encode(b"\0alice@example.test\0app-pass");
    tw.write_all(format!("{ok_sasl}\r\n").as_bytes())
        .await
        .unwrap();
    assert!(read_smtp_reply(&mut tr).await[0].starts_with("235 "));

    // Sender spoofing: authenticated as alice@example.test, trying MAIL FROM:<bob@example.test> -> 553/550
    tw.write_all(b"MAIL FROM:<bob@example.test>\r\n")
        .await
        .unwrap();
    let spoof = read_smtp_reply(&mut tr).await[0].clone();
    assert!(
        spoof.starts_with("553 ") || spoof.starts_with("550 "),
        "sender spoofing must be rejected: {spoof}"
    );

    // Valid authenticated submission succeeds
    tw.write_all(b"MAIL FROM:<alice@example.test>\r\n")
        .await
        .unwrap();
    assert!(read_smtp_reply(&mut tr).await[0].starts_with("250 "));
    tw.write_all(b"RCPT TO:<carol@outside.test>\r\n")
        .await
        .unwrap();
    assert!(read_smtp_reply(&mut tr).await[0].starts_with("250 "));
    tw.write_all(b"DATA\r\n").await.unwrap();
    assert!(read_smtp_reply(&mut tr).await[0].starts_with("354 "));
    tw.write_all(
        b"From: alice@example.test\r\nTo: carol@outside.test\r\nSubject: RFC6409 OK\r\n\r\nHello.\r\n.\r\n",
    )
    .await
    .unwrap();
    assert!(read_smtp_reply(&mut tr).await[0].starts_with("250 "));
    tw.write_all(b"QUIT\r\n").await.unwrap();
    assert!(read_smtp_reply(&mut tr).await[0].starts_with("221 "));

    assert_eq!(sink.submitted.lock().unwrap().len(), 1);
    let _ = sd_tx.send(true);
}
