//! Deep IMAP4rev1 / RFC 3501 / 2342 / 2971 / 5530 / 6154 / 7162 / 7888 conformance &
//! adversarial framing suite:
//! - Multi-session sequence number drift across concurrent EXPUNGE + cross-session CONDSTORE CHANGEDSINCE
//! - Deep nested BODYSTRUCTURE and part-path extraction (BODY[1.1], BODY[1.2], BODY[2], BODY[2.HEADER], BODY[2.MIME])
//! - SPECIAL-USE, NAMESPACE, ID, LITERAL+ ({N+}), OVERQUOTA on APPEND
//! - SEARCH date (BEFORE/ON/SINCE/SENTBEFORE/SENTON/SENTSINCE), LARGER/SMALLER, HEADER, MODSEQ
//! - Adversarial parser & framing fuzzing: oversized literal {999999999} [TOOBIG], byte-by-byte TCP fragments, malformed inputs

use async_trait::async_trait;
use open_workspace_mail_imap::{ImapConfig, ImapServer, MailboxSignal};
use open_workspace_mail_model::api::{
    CreateMailboxRequest, DomainProvisionRequest, PatchMailboxRequest,
};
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

struct ImapClient {
    reader: BufReader<tokio::io::ReadHalf<TlsStream<TcpStream>>>,
    writer: tokio::io::WriteHalf<TlsStream<TcpStream>>,
    tag_seq: u64,
}

impl ImapClient {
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
            tag_seq: 1,
        };
        let g = c.read_line().await;
        assert!(g.starts_with("* OK"), "bad greeting: {g}");
        c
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

    async fn read_until_tag(&mut self, tag: &str) -> (String, Vec<String>) {
        let mut untagged = Vec::new();
        loop {
            let line = self.read_line().await;
            if line.starts_with(&format!("{tag} ")) {
                return (line, untagged);
            }
            untagged.push(line);
        }
    }

    async fn cmd(&mut self, body: &str) -> (String, Vec<String>) {
        let tag = format!("D{:04}", self.tag_seq);
        self.tag_seq += 1;
        self.writer
            .write_all(format!("{tag} {body}\r\n").as_bytes())
            .await
            .unwrap();
        self.writer.flush().await.unwrap();
        self.read_until_tag(&tag).await
    }

    async fn append(
        &mut self,
        folder: &str,
        flags: &str,
        date: Option<&str>,
        raw: &[u8],
    ) -> String {
        let tag = format!("D{:04}", self.tag_seq);
        self.tag_seq += 1;
        let mut cmd = format!("{tag} APPEND \"{folder}\"");
        if !flags.is_empty() {
            cmd.push_str(&format!(" ({flags})"));
        }
        if let Some(d) = date {
            cmd.push_str(&format!(" \"{d}\""));
        }
        cmd.push_str(&format!(" {{{}}}\r\n", raw.len()));
        self.writer.write_all(cmd.as_bytes()).await.unwrap();
        self.writer.flush().await.unwrap();
        let cont = self.read_line().await;
        assert!(cont.starts_with("+ "), "expected continuation, got: {cont}");
        self.writer.write_all(raw).await.unwrap();
        self.writer.write_all(b"\r\n").await.unwrap();
        self.writer.flush().await.unwrap();
        self.read_until_tag(&tag).await.0
    }
}

struct Env {
    _dir: tempfile::TempDir,
    store: Arc<MailStore>,
    alice_id: String,
    addr: SocketAddr,
    tls_client: Arc<rustls::ClientConfig>,
    shutdown_tx: watch::Sender<bool>,
}

impl Env {
    async fn start(max_message_bytes: usize) -> Self {
        let dir = tempdir().unwrap();
        let db = DbPool::connect(dir.path().join("imap-deep.db").to_str().unwrap())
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
        let store = Arc::new(MailStore::new(
            db,
            blobs,
            Arc::new(DkimKeySealer::ephemeral_test()),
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

        let gw = MockGateway::default();
        gw.users.lock().unwrap().insert(
            ("alice@example.test".to_string(), "pass".to_string()),
            GatewayAuthEnvelope {
                auth: GatewayAuthResponse {
                    ok: true,
                    workspace_id: Some("ws-1".to_string()),
                    user_id: Some("u-alice".to_string()),
                    mailboxes: vec![AuthorizedMailbox {
                        mailbox_id: alice.id.clone(),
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
                max_message_bytes,
                idle_poll_interval: Duration::from_secs(5),
                reauth_interval: Duration::from_secs(300),
                allow_plain_over_loopback_in_test: false,
            },
            Arc::clone(&store),
            Arc::new(gw),
            signal_tx,
        );
        tokio::spawn(async move {
            let _ = srv.serve_listeners(Some(listener), None, shutdown_rx).await;
        });

        Self {
            _dir: dir,
            store,
            alice_id: alice.id,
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

fn extract_append_uid(resp: &str) -> u32 {
    let after = resp.split("APPENDUID ").nth(1).expect("APPENDUID");
    let nums: Vec<&str> = after
        .split(|c: char| !c.is_ascii_digit())
        .filter(|s| !s.is_empty())
        .collect();
    nums[1].parse().unwrap()
}

fn extract_highest_modseq(lines: &[String]) -> u64 {
    for l in lines {
        if let Some(pos) = l.find("HIGHESTMODSEQ ") {
            let rest = &l[pos + "HIGHESTMODSEQ ".len()..];
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(v) = digits.parse::<u64>() {
                return v;
            }
        }
    }
    0
}

#[tokio::test]
async fn multi_session_sequence_number_drift_and_cross_session_changedsince() {
    let env = Env::start(1024 * 1024).await;
    let mut a = ImapClient::connect(env.addr, env.tls_client.clone()).await;
    let mut b = ImapClient::connect(env.addr, env.tls_client.clone()).await;
    assert!(a
        .cmd("LOGIN \"alice@example.test\" \"pass\"")
        .await
        .0
        .contains(" OK "));
    assert!(b
        .cmd("LOGIN \"alice@example.test\" \"pass\"")
        .await
        .0
        .contains(" OK "));

    // Append 4 messages: seq 1..4 -> uids[0..4]
    let mut uids = Vec::new();
    for i in 1..=4 {
        let raw = format!(
            "From: s{i}@example.test\r\nTo: alice@example.test\r\nSubject: Drift {i}\r\nMessage-ID: <drift-{i}@example.test>\r\n\r\nBody {i}.\r\n"
        );
        let r = a.append("INBOX", "", None, raw.as_bytes()).await;
        assert!(r.contains(" OK "));
        uids.push(extract_append_uid(&r));
    }

    // Both Client A and Client B select INBOX with CONDSTORE
    let (ra, a_sel) = a.cmd("SELECT INBOX (CONDSTORE)").await;
    assert!(ra.contains(" OK "));
    let modseq_before = extract_highest_modseq(&a_sel);
    assert!(modseq_before >= 1);

    let (rb, _) = b.cmd("SELECT INBOX (CONDSTORE)").await;
    assert!(rb.contains(" OK "));

    // Client B flags #3 (\Flagged) and expunges #2!
    assert!(b.cmd("STORE 3 +FLAGS (\\Flagged)").await.0.contains(" OK "));
    assert!(b.cmd("STORE 2 +FLAGS (\\Deleted)").await.0.contains(" OK "));
    assert!(b.cmd("EXPUNGE").await.0.contains(" OK "));

    // RFC 3501 §5.2 / §7.4.1: BEFORE Client A calls NOOP, Client A's sequence numbers MUST NOT shift!
    // So `FETCH 3 (UID FLAGS MODSEQ)` on Client A MUST STILL refer to uids[2] (NOT uids[3]),
    // AND must see the fresh \Flagged set by Client B, AND must emit ZERO untagged EXPUNGE!
    let (rf, f_lines) = a.cmd("FETCH 3 (UID FLAGS MODSEQ)").await;
    assert!(rf.contains(" OK "), "FETCH 3 failed: {rf}");
    assert!(
        f_lines.iter().all(|l| !l.contains(" EXPUNGE")),
        "FETCH must never emit untagged EXPUNGE: {f_lines:?}"
    );
    let f_joined = f_lines.join("");
    assert!(
        f_joined.contains(&format!("UID {}", uids[2])),
        "seq 3 before NOOP must still map to uids[2] ({}), NOT shifted to uids[3] ({}): {f_joined}",
        uids[2],
        uids[3]
    );
    assert!(
        f_joined.contains("\\Flagged"),
        "cross-session flag update from Client B must be visible to Client A: {f_joined}"
    );

    // Cross-session CONDSTORE CHANGEDSINCE: Client A queries changes since `modseq_before`
    let (rc, c_lines) = a
        .cmd(&format!(
            "FETCH 1:* (UID FLAGS MODSEQ) (CHANGEDSINCE {modseq_before})"
        ))
        .await;
    assert!(rc.contains(" OK "), "CHANGEDSINCE failed: {rc}");
    let c_joined = c_lines.join("");
    assert!(
        c_joined.contains(&format!("UID {}", uids[2])),
        "CHANGEDSINCE must return uids[2] modified by Client B: {c_joined}"
    );
    assert!(
        !c_joined.contains(&format!("UID {}", uids[0])),
        "CHANGEDSINCE must omit unmodified uids[0]: {c_joined}"
    );

    // Now Client A runs NOOP -> MUST emit `* 2 EXPUNGE` and update sequence table!
    let (rn, noop_lines) = a.cmd("NOOP").await;
    assert!(rn.contains(" OK "));
    assert!(
        noop_lines.iter().any(|l| l.trim() == "* 2 EXPUNGE"),
        "NOOP must emit `* 2 EXPUNGE`: {noop_lines:?}"
    );

    // After NOOP, seq 2 on Client A MUST now map to uids[2]!
    let (rf2, f2_lines) = a.cmd("FETCH 2 (UID)").await;
    assert!(rf2.contains(" OK "));
    assert!(
        f2_lines.join("").contains(&format!("UID {}", uids[2])),
        "seq 2 after NOOP must map to uids[2] ({}): {f2_lines:?}",
        uids[2]
    );
}

#[tokio::test]
async fn nested_bodystructure_part_paths_special_use_namespace_id_and_literal_plus() {
    let env = Env::start(1024 * 1024).await;
    let mut c = ImapClient::connect(env.addr, env.tls_client.clone()).await;
    assert!(c
        .cmd("LOGIN \"alice@example.test\" \"pass\"")
        .await
        .0
        .contains(" OK "));

    // RFC 2971 ID
    let (rid, id_lines) = c
        .cmd("ID (\"name\" \"Thunderbird\" \"version\" \"128.0\")")
        .await;
    assert!(rid.contains(" OK "), "ID failed: {rid}");
    assert!(
        id_lines.iter().any(|l| l.starts_with("* ID ")),
        "expected * ID response: {id_lines:?}"
    );

    // RFC 2342 NAMESPACE
    let (rns, ns_lines) = c.cmd("NAMESPACE").await;
    assert!(rns.contains(" OK "), "NAMESPACE failed: {rns}");
    assert!(
        ns_lines
            .iter()
            .any(|l| l.starts_with("* NAMESPACE ") && l.contains("Shared/")),
        "expected NAMESPACE with Shared/: {ns_lines:?}"
    );

    // RFC 6154 SPECIAL-USE folders advertised in LIST
    let (rlist, list_lines) = c.cmd("LIST \"\" \"*\"").await;
    assert!(rlist.contains(" OK "));
    let list_joined = list_lines.join("");
    for attr in ["\\Sent", "\\Drafts", "\\Trash", "\\Junk", "\\Archive"] {
        assert!(
            list_joined.contains(attr),
            "LIST missing SPECIAL-USE attribute {attr}: {list_joined}"
        );
    }

    // RFC 7888 LITERAL+ ({N+} non-synchronizing literal without waiting for `+ `)
    let nested_raw = concat!(
        "From: sender@example.test\r\n",
        "To: alice@example.test\r\n",
        "Subject: Deep Nested MIME\r\n",
        "Date: Fri, 11 Dec 2026 12:00:00 +0000\r\n",
        "X-Custom-Tag: sprint-42\r\n",
        "Message-ID: <deep-mime@example.test>\r\n",
        "MIME-Version: 1.0\r\n",
        "Content-Type: multipart/mixed; boundary=\"mix1\"\r\n",
        "\r\n",
        "--mix1\r\n",
        "Content-Type: multipart/alternative; boundary=\"alt1\"\r\n",
        "\r\n",
        "--alt1\r\n",
        "Content-Type: text/plain; charset=UTF-8\r\n",
        "\r\n",
        "PLAIN-PART-1-1\r\n",
        "--alt1\r\n",
        "Content-Type: text/html; charset=UTF-8\r\n",
        "\r\n",
        "<p>HTML-PART-1-2</p>\r\n",
        "--alt1--\r\n",
        "--mix1\r\n",
        "Content-Type: text/csv; name=\"metrics.csv\"\r\n",
        "Content-Disposition: attachment; filename=\"metrics.csv\"\r\n",
        "\r\n",
        "col1,col2\r\n1,2\r\n",
        "--mix1--\r\n"
    );
    let tag = "LP01";
    let mut wire = format!("{tag} APPEND \"INBOX\" {{{}+}}\r\n", nested_raw.len()).into_bytes();
    wire.extend_from_slice(nested_raw.as_bytes());
    wire.extend_from_slice(b"\r\n");
    c.writer.write_all(&wire).await.unwrap();
    c.writer.flush().await.unwrap();
    let (rlp, _) = c.read_until_tag(tag).await;
    assert!(
        rlp.contains(" OK ") && rlp.contains("APPENDUID"),
        "LITERAL+ APPEND failed: {rlp}"
    );

    assert!(c.cmd("SELECT INBOX").await.0.contains(" OK "));

    // Deep BODYSTRUCTURE + nested section fetches: BODY[1.1], BODY[1.2], BODY[2], BODY[2.MIME]
    let (rbs, bs_lines) = c.cmd("FETCH 1 (BODYSTRUCTURE)").await;
    assert!(rbs.contains(" OK "), "BODYSTRUCTURE failed: {rbs}");
    let bs_txt = bs_lines.join("");
    assert!(
        bs_txt.contains("ALTERNATIVE")
            && bs_txt.contains("MIXED")
            && bs_txt.contains("metrics.csv"),
        "BODYSTRUCTURE missing nested multipart/attachment details: {bs_txt}"
    );

    let (r11, l11) = c.cmd("FETCH 1 (BODY.PEEK[1.1])").await;
    assert!(r11.contains(" OK "));
    assert!(
        l11.join("").contains("PLAIN-PART-1-1"),
        "BODY[1.1] mismatch: {l11:?}"
    );

    let (r12, l12) = c.cmd("FETCH 1 (BODY.PEEK[1.2])").await;
    assert!(r12.contains(" OK "));
    assert!(
        l12.join("").contains("HTML-PART-1-2"),
        "BODY[1.2] mismatch: {l12:?}"
    );

    let (r2, l2) = c.cmd("FETCH 1 (BODY.PEEK[2])").await;
    assert!(r2.contains(" OK "));
    assert!(
        l2.join("").contains("col1,col2"),
        "BODY[2] mismatch: {l2:?}"
    );

    let (r2m, l2m) = c.cmd("FETCH 1 (BODY.PEEK[2.MIME])").await;
    assert!(r2m.contains(" OK "));
    assert!(
        l2m.join("").contains("metrics.csv"),
        "BODY[2.MIME] mismatch: {l2m:?}"
    );
}

#[tokio::test]
async fn search_date_size_header_modseq_and_overquota_enforcement() {
    let env = Env::start(1024 * 1024).await;
    let mut c = ImapClient::connect(env.addr, env.tls_client.clone()).await;
    assert!(c
        .cmd("LOGIN \"alice@example.test\" \"pass\"")
        .await
        .0
        .contains(" OK "));

    let small_old = concat!(
        "From: old@example.test\r\n",
        "To: alice@example.test\r\n",
        "Subject: Old Small\r\n",
        "Date: Tue, 10 Nov 2026 10:00:00 +0000\r\n",
        "X-Release-Tag: alpha-1\r\n",
        "Message-ID: <old-small@example.test>\r\n",
        "\r\n",
        "short\r\n"
    );
    let large_new = format!(
        "From: new@example.test\r\nTo: alice@example.test\r\nSubject: New Large\r\nDate: Fri, 11 Dec 2026 10:00:00 +0000\r\nX-Release-Tag: beta-2\r\nMessage-ID: <new-large@example.test>\r\n\r\n{}\r\n",
        "X".repeat(2048)
    );

    let r1 = c
        .append(
            "INBOX",
            "",
            Some("10-Nov-2026 10:00:00 +0000"),
            small_old.as_bytes(),
        )
        .await;
    let uid1 = extract_append_uid(&r1);
    let r2 = c
        .append(
            "INBOX",
            "",
            Some("11-Dec-2026 10:00:00 +0000"),
            large_new.as_bytes(),
        )
        .await;
    let uid2 = extract_append_uid(&r2);

    assert!(c.cmd("SELECT INBOX (CONDSTORE)").await.0.contains(" OK "));

    let parse_search_nums = |lines: &[String]| -> Vec<u32> {
        let mut out = Vec::new();
        for line in lines {
            if let Some(rest) = line.strip_prefix("* SEARCH") {
                for tok in rest.split_whitespace() {
                    if tok.starts_with('(') {
                        break;
                    }
                    if let Ok(n) = tok.parse::<u32>() {
                        out.push(n);
                    }
                }
            }
        }
        out
    };

    // Size filters: LARGER / SMALLER (also verify RFC 7162 §3.1.5: no MODSEQ suffix unless requested)
    let (_, lg) = c.cmd("UID SEARCH LARGER 1000").await;
    assert_eq!(parse_search_nums(&lg), vec![uid2], "LARGER 1000: {lg:?}");
    assert!(
        !lg.join("").contains("MODSEQ"),
        "RFC 7162 §3.1.5: non-MODSEQ SEARCH must not emit MODSEQ suffix: {lg:?}"
    );
    let (_, sm) = c.cmd("UID SEARCH SMALLER 1000").await;
    assert_eq!(parse_search_nums(&sm), vec![uid1], "SMALLER 1000: {sm:?}");

    // Date filters: BEFORE / SINCE / ON / SENTBEFORE / SENTSINCE
    let (_, bef) = c.cmd("UID SEARCH BEFORE 01-Dec-2026").await;
    assert_eq!(parse_search_nums(&bef), vec![uid1], "BEFORE: {bef:?}");
    let (_, snc) = c.cmd("UID SEARCH SINCE 01-Dec-2026").await;
    assert_eq!(parse_search_nums(&snc), vec![uid2], "SINCE: {snc:?}");
    let (_, on) = c.cmd("UID SEARCH ON 10-Nov-2026").await;
    assert_eq!(parse_search_nums(&on), vec![uid1], "ON: {on:?}");
    let (_, sbef) = c.cmd("UID SEARCH SENTBEFORE 01-Dec-2026").await;
    assert_eq!(parse_search_nums(&sbef), vec![uid1], "SENTBEFORE: {sbef:?}");
    let (_, ssnc) = c.cmd("UID SEARCH SENTSINCE 01-Dec-2026").await;
    assert_eq!(parse_search_nums(&ssnc), vec![uid2], "SENTSINCE: {ssnc:?}");

    // Custom HEADER filter
    let (_, hdr) = c.cmd("UID SEARCH HEADER X-Release-Tag \"beta-2\"").await;
    assert_eq!(parse_search_nums(&hdr), vec![uid2], "HEADER: {hdr:?}");

    // MODSEQ filter
    let (rm, m_lines) = c.cmd("UID SEARCH MODSEQ 1").await;
    assert!(rm.contains(" OK "));
    assert_eq!(
        parse_search_nums(&m_lines),
        vec![uid1, uid2],
        "MODSEQ: {m_lines:?}"
    );
    assert!(
        m_lines.join("").contains("MODSEQ"),
        "SEARCH with MODSEQ must return highest matched MODSEQ: {m_lines:?}"
    );

    // RFC 5530 OVERQUOTA on APPEND: tighten quota to 3000 bytes (used is already ~2400)
    env.store
        .patch_mailbox(
            "ws-1",
            &env.alice_id,
            &PatchMailboxRequest {
                status: None,
                display_name: None,
                text_signature: None,
                quota_bytes: Some(3000),
                version: None,
            },
        )
        .await
        .unwrap();

    let over_msg = format!(
        "From: q@example.test\r\nTo: alice@example.test\r\nSubject: OverQuota\r\nMessage-ID: <oq@example.test>\r\n\r\n{}\r\n",
        "Q".repeat(1500)
    );
    let roq = c.append("INBOX", "", None, over_msg.as_bytes()).await;
    assert!(
        roq.contains(" NO ") && roq.contains("OVERQUOTA"),
        "over-quota APPEND must return NO [OVERQUOTA]: {roq}"
    );

    // Expunge large_new -> frees used_bytes -> APPEND now succeeds!
    assert!(c
        .cmd(&format!("UID STORE {uid2} +FLAGS (\\Deleted)"))
        .await
        .0
        .contains(" OK "));
    assert!(c
        .cmd(&format!("UID EXPUNGE {uid2}"))
        .await
        .0
        .contains(" OK "));
    let rok = c.append("INBOX", "", None, over_msg.as_bytes()).await;
    assert!(
        rok.contains(" OK "),
        "APPEND after freeing quota must succeed: {rok}"
    );
}

#[tokio::test]
async fn adversarial_imap_framing_toobig_literal_byte_fragmentation_and_malformed_corpus() {
    let env = Env::start(8192).await;
    let mut c = ImapClient::connect(env.addr, env.tls_client.clone()).await;

    // 1) Byte-by-byte fragmented TCP delivery for LOGIN + NOOP
    for b in b"F001 LOGIN \"alice@example.test\" \"pass\"\r\n" {
        c.writer.write_all(&[*b]).await.unwrap();
        c.writer.flush().await.unwrap();
    }
    let (r_frag, _) = c.read_until_tag("F001").await;
    assert!(r_frag.contains(" OK "), "fragmented LOGIN failed: {r_frag}");

    // 2) Oversized literal {999999999} MUST be rejected immediately with [TOOBIG] without OOM!
    c.writer
        .write_all(b"F002 APPEND \"INBOX\" {999999999}\r\n")
        .await
        .unwrap();
    c.writer.flush().await.unwrap();
    let (r_big, _) = c.read_until_tag("F002").await;
    assert!(
        r_big.contains(" NO ") && r_big.contains("TOOBIG"),
        "oversized literal must be rejected with NO [TOOBIG]: {r_big}"
    );

    // 3) Malformed command corpus: server must reply BAD (never panic or hang) and remain usable
    let bad_lines: &[&[u8]] = &[
        b"F003 BOGUSCOMMAND arg1 arg2\r\n",
        b"F004 FETCH 0 (FLAGS)\r\n",
        b"F005 SELECT\r\n",
        b"F006 STORE 1 +FLAGS (\\Invalid\0Flag)\r\n",
        b"F007 \xff\xfe\xfd\r\n",
    ];
    for (idx, payload) in bad_lines.iter().enumerate() {
        c.writer.write_all(payload).await.unwrap();
        c.writer.flush().await.unwrap();
        let line = c.read_line().await;
        assert!(
            line.contains(" BAD ") || line.contains(" NO "),
            "malformed case {idx} expected BAD/NO, got: {line}"
        );
    }

    // 4) Session is still alive and healthy after adversarial barrage!
    let (r_ok, _) = c.cmd("NOOP").await;
    assert!(
        r_ok.contains(" OK "),
        "session must recover cleanly after malformed commands: {r_ok}"
    );
    let (r_bye, _) = c.cmd("LOGOUT").await;
    assert!(r_bye.contains(" OK "));
}
