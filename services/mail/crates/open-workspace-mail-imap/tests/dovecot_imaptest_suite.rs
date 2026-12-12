//! Official Dovecot `imaptest` (MIT) scripted protocol conformance runner.
//!
//! Parses and executes authentic upstream test scripts and `.mbox` fixtures from
//! `dovecot/imaptest` `src/tests/` (see `tests/fixtures/dovecot_imaptest/COPYING.MIT`)
//! against our live TLS `ImapServer`.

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
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tempfile::tempdir;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, watch};
use tokio_rustls::TlsConnector;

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
"#;

struct StaticGw(String);
#[async_trait]
impl GatewayClient for StaticGw {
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
        if req.secret == "pass" {
            Ok(GatewayAuthEnvelope {
                auth: GatewayAuthResponse {
                    ok: true,
                    workspace_id: Some("ws-1".to_string()),
                    user_id: Some("u1".to_string()),
                    mailboxes: vec![AuthorizedMailbox {
                        mailbox_id: self.0.clone(),
                        address: "user@dovecot.test".to_string(),
                        kind: MailboxKind::Personal,
                        can_read: true,
                        can_send_as: true,
                    }],
                    reason: None,
                },
                outbound_policy: None,
                security_policy: None,
            })
        } else {
            Ok(GatewayAuthEnvelope {
                auth: GatewayAuthResponse {
                    ok: false,
                    workspace_id: None,
                    user_id: None,
                    mailboxes: vec![],
                    reason: Some("denied".to_string()),
                },
                outbound_policy: None,
                security_policy: None,
            })
        }
    }
    async fn events_arrived(&self, _: &EventsArrivedRequest) -> Result<(), MailError> {
        Ok(())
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

fn build_tls() -> (Arc<rustls::ServerConfig>, Arc<rustls::ClientConfig>) {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let ck = rcgen::generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
    let cert = CertificateDer::from(ck.cert.der().to_vec());
    let key = PrivateKeyDer::try_from(ck.key_pair.serialize_der()).unwrap();
    let srv = Arc::new(
        rustls::ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(vec![cert], key)
            .unwrap(),
    );
    let cli = Arc::new(
        rustls::ClientConfig::builder()
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(NoVerify))
            .with_no_client_auth(),
    );
    (srv, cli)
}

struct ImapClient {
    reader: BufReader<tokio::io::ReadHalf<tokio_rustls::client::TlsStream<TcpStream>>>,
    writer: tokio::io::WriteHalf<tokio_rustls::client::TlsStream<TcpStream>>,
    tag_seq: u32,
}

impl ImapClient {
    async fn connect(addr: SocketAddr, tls: Arc<rustls::ClientConfig>) -> Self {
        let tcp = TcpStream::connect(addr).await.unwrap();
        let stream = TlsConnector::from(tls)
            .connect(ServerName::try_from("localhost").unwrap(), tcp)
            .await
            .unwrap();
        let (r, w) = tokio::io::split(stream);
        let mut c = Self {
            reader: BufReader::new(r),
            writer: w,
            tag_seq: 1,
        };
        let mut greeting = String::new();
        c.reader.read_line(&mut greeting).await.unwrap();
        assert!(greeting.starts_with("* OK"));
        c
    }

    async fn read_line(&mut self) -> String {
        let mut line = String::new();
        let n = tokio::time::timeout(Duration::from_secs(5), self.reader.read_line(&mut line))
            .await
            .expect("IMAP read timeout")
            .unwrap();
        assert!(n > 0, "unexpected EOF");
        line
    }

    async fn read_until_tag(&mut self, tag: &str) -> (String, Vec<String>) {
        let mut untagged = Vec::new();
        loop {
            let mut line = self.read_line().await;
            while let Some(rest) = line.trim_end_matches(['\r', '\n']).strip_suffix('}') {
                if let Some(open) = rest.rfind('{') {
                    if let Ok(len) = rest[open + 1..].parse::<usize>() {
                        let mut lit = vec![0u8; len];
                        self.reader.read_exact(&mut lit).await.unwrap();
                        line.push_str(&String::from_utf8_lossy(&lit));
                        let tail = self.read_line().await;
                        line.push_str(&tail);
                        continue;
                    }
                }
                break;
            }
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

    async fn append(&mut self, folder: &str, date: Option<&str>, raw: &[u8]) -> String {
        let tag = format!("D{:04}", self.tag_seq);
        self.tag_seq += 1;
        let date_part = match date {
            Some(d) => format!(" \"{d}\""),
            None => String::new(),
        };
        self.writer
            .write_all(
                format!("{tag} APPEND \"{folder}\"{date_part} {{{}}}\r\n", raw.len()).as_bytes(),
            )
            .await
            .unwrap();
        self.writer.flush().await.unwrap();
        let cont = self.read_line().await;
        assert!(
            cont.starts_with('+'),
            "APPEND continuation expected: {cont}"
        );
        self.writer.write_all(raw).await.unwrap();
        self.writer.write_all(b"\r\n").await.unwrap();
        self.writer.flush().await.unwrap();
        self.read_until_tag(&tag).await.0
    }
}

/// Parses an mbox file into `(optional_imap_internal_date, raw_crlf_message_bytes)` entries.
fn parse_mbox(raw: &str) -> Vec<(Option<String>, Vec<u8>)> {
    let mut out = Vec::new();
    let mut cur_date: Option<String> = None;
    let mut cur_lines: Vec<&str> = Vec::new();
    let mut in_msg = false;

    for line in raw.lines() {
        if let Some(rest) = line.strip_prefix("From ") {
            if in_msg {
                let mut msg = cur_lines.join("\r\n");
                if !msg.ends_with("\r\n") {
                    msg.push_str("\r\n");
                }
                out.push((cur_date.take(), msg.into_bytes()));
                cur_lines.clear();
            }
            in_msg = true;
            // Example mbox separator: "From user@host Fri Feb 16 01:02:03 2007"
            // Convert into IMAP INTERNALDATE "16-Feb-2007 01:02:03 +0000" if present.
            let toks: Vec<&str> = rest.split_whitespace().collect();
            if toks.len() >= 6 {
                let mon = toks[2];
                let day = format!("{:0>2}", toks[3]);
                let hms = toks[4];
                let year = toks[5];
                if year.len() == 4 && hms.contains(':') {
                    cur_date = Some(format!("{day}-{mon}-{year} {hms} +0000"));
                }
            }
        } else if in_msg {
            cur_lines.push(line);
        }
    }
    if in_msg {
        // Trim one trailing blank mbox separator line if present.
        while cur_lines.last().is_some_and(|l| l.is_empty()) && cur_lines.len() > 2 {
            cur_lines.pop();
        }
        let mut msg = cur_lines.join("\r\n");
        if !msg.ends_with("\r\n") {
            msg.push_str("\r\n");
        }
        out.push((cur_date, msg.into_bytes()));
    }
    out
}

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/dovecot_imaptest")
}

#[derive(Debug)]
struct DovecotStep {
    conn: usize,
    expect_status: String, // "OK", "NO", "BAD"
    cmd: String,
    expected_untagged: Vec<String>,
}

struct DovecotScript {
    connections: usize,
    messages: Option<usize>, // None = all (unless state == "created")
    initial_state: String,   // "selected" (default) or "created"
    steps: Vec<DovecotStep>,
}

fn parse_dovecot_script(content: &str) -> DovecotScript {
    let mut connections = 1usize;
    let mut messages: Option<usize> = None;
    let mut initial_state = "selected".to_string();
    let mut steps: Vec<DovecotStep> = Vec::new();
    let mut in_heredoc = false;

    for raw_line in content.lines() {
        let line = raw_line.trim();
        if in_heredoc {
            if line == "}}}" || line == "}}})" {
                in_heredoc = false;
            }
            continue;
        }
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(rest) = line.strip_prefix("connections:") {
            connections = rest.trim().parse().unwrap_or(1);
            continue;
        }
        if let Some(rest) = line.strip_prefix("messages:") {
            let v = rest.trim();
            if v.eq_ignore_ascii_case("all") {
                messages = None;
            } else {
                messages = v.parse().ok();
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("state:") {
            initial_state = rest.trim().to_ascii_lowercase();
            continue;
        }
        if line.starts_with("capabilities:")
            || line.starts_with("user:")
            || line.starts_with("ban:")
        {
            continue;
        }
        if line.starts_with('*') || line.starts_with('!') {
            if line.ends_with("{{{") {
                in_heredoc = true;
            }
            if let Some(last) = steps.last_mut() {
                last.expected_untagged.push(line.to_string());
            }
            continue;
        }
        // Dovecot two-part command terminator: `ok [read-only]` / `ok [read-write]` / `ok`
        let lower = line.to_ascii_lowercase();
        if lower == "ok"
            || lower.starts_with("ok [")
            || lower == "no"
            || lower.starts_with("no [")
            || lower == "bad"
        {
            if let Some(last) = steps.last_mut() {
                last.expect_status = line.split_whitespace().next().unwrap().to_ascii_uppercase();
            }
            continue;
        }
        // Command line: `[<conn_num> ][ok|no|bad ]<command>`
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.is_empty() {
            continue;
        }
        let (conn, idx) = if let Ok(n) = parts[0].parse::<usize>() {
            (n, 1)
        } else {
            (1, 0)
        };
        if idx >= parts.len() {
            continue;
        }
        let token = parts[idx].to_ascii_uppercase();
        if token == "\"\"" && idx + 1 < parts.len() {
            // Dovecot `"" <cmd>` means "best-effort cleanup, ignore OK/NO"
            let cmd = parts[idx + 1..].join(" ");
            steps.push(DovecotStep {
                conn,
                expect_status: "ANY".to_string(),
                cmd,
                expected_untagged: Vec::new(),
            });
        } else if matches!(token.as_str(), "OK" | "NO" | "BAD") && idx + 1 < parts.len() {
            let cmd = parts[idx + 1..].join(" ");
            steps.push(DovecotStep {
                conn,
                expect_status: token,
                cmd,
                expected_untagged: Vec::new(),
            });
        } else {
            // Bare IMAP command whose tagged expectation (`ok [...]`) follows after untagged lines
            let cmd = parts[idx..].join(" ");
            steps.push(DovecotStep {
                conn,
                expect_status: "OK".to_string(),
                cmd,
                expected_untagged: Vec::new(),
            });
        }
    }

    DovecotScript {
        connections,
        messages,
        initial_state,
        steps,
    }
}

fn expand_vars(s: &str, vars: &HashMap<String, String>) -> String {
    let mut out = s.to_string();
    // Sort keys longest-first so `$mailbox2` expands before `$mailbox`
    let mut keys: Vec<&String> = vars.keys().collect();
    keys.sort_by_key(|a| std::cmp::Reverse(a.len()));
    for k in keys {
        let v = &vars[k];
        out = out.replace(&format!("${{{k}}}"), v);
        out = out.replace(&format!("${k}"), v);
    }
    out
}

fn parse_search_line(lines: &[String]) -> Vec<u32> {
    let mut out = Vec::new();
    for l in lines {
        if let Some(rest) = l.trim().strip_prefix("* SEARCH") {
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
}

fn capture_vars_from_untagged(
    pattern: &str,
    actual_lines: &[String],
    vars: &mut HashMap<String, String>,
) {
    let p_lower = pattern.to_ascii_lowercase();
    // 1. Positional `* search $uid1 $uid2 ...` capture
    if let Some(rest) = pattern
        .strip_prefix("* search ")
        .or_else(|| pattern.strip_prefix("* SEARCH "))
    {
        let pat_toks: Vec<&str> = rest.split_whitespace().collect();
        let got_nums = parse_search_line(actual_lines);
        if pat_toks.len() == got_nums.len() {
            for (pt, num) in pat_toks.iter().zip(got_nums.iter()) {
                if let Some(vn) = pt.strip_prefix('$') {
                    if !vn.is_empty() && !vars.contains_key(vn) {
                        vars.insert(vn.to_string(), num.to_string());
                    }
                }
            }
        }
        return;
    }
    // 2. `* status ... (uidnext $uidnext ...)` capture
    if p_lower.starts_with("* status ") {
        for key in ["uidnext", "uidvalidity", "messages", "unseen"] {
            let pat_needle = format!("{key} $");
            if let Some(pos) = p_lower.find(&pat_needle) {
                let vn: String = pattern[pos + pat_needle.len()..]
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                    .collect();
                if !vn.is_empty() && !vars.contains_key(&vn) {
                    let up_key = format!("{} ", key.to_ascii_uppercase());
                    for line in actual_lines {
                        let u = line.to_ascii_uppercase();
                        if u.starts_with("* STATUS ") {
                            if let Some(vp) = u.find(&up_key) {
                                let digits: String = u[vp + up_key.len()..]
                                    .chars()
                                    .take_while(|c| c.is_ascii_digit())
                                    .collect();
                                if !digits.is_empty() {
                                    vars.insert(vn, digits);
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        }
        return;
    }
    // 3. `* <seq> fetch (rfc822.size $size)` or `* <seq> fetch (uid $uid1)`
    if let Some(var_pos) = pattern.find('$') {
        let var_name: String = pattern[var_pos + 1..]
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
            .collect();
        if var_name.is_empty() || var_name.chars().all(|c| c.is_ascii_digit()) {
            return;
        }
        let p_toks: Vec<&str> = p_lower.split_whitespace().collect();
        if p_toks.len() >= 4 && p_toks[0] == "*" && p_toks[2] == "fetch" {
            let want_seq = p_toks[1];
            let field_key = if p_lower.contains("rfc822.size") {
                "RFC822.SIZE "
            } else if p_lower.contains("uid ") {
                "UID "
            } else {
                return;
            };
            for line in actual_lines {
                let u = line.to_ascii_uppercase();
                if u.starts_with(&format!("* {want_seq} FETCH")) {
                    if let Some(pos) = u.find(field_key) {
                        let digits: String = u[pos + field_key.len()..]
                            .chars()
                            .take_while(|c| c.is_ascii_digit())
                            .collect();
                        if !digits.is_empty() {
                            vars.insert(var_name, digits);
                            return;
                        }
                    }
                }
            }
        }
    }
}

async fn run_dovecot_script(script_name: &str) {
    let dir = tempdir().unwrap();
    let db = DbPool::connect(
        dir.path()
            .join(format!("{script_name}.db"))
            .to_str()
            .unwrap(),
    )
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
            domain: "dovecot.test".to_string(),
            dkim_selector: None,
            dkim_alg: None,
        })
        .await
        .unwrap();
    let mbx = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "user@dovecot.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("User".to_string()),
            quota_bytes: None,
        })
        .await
        .unwrap();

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
            max_message_bytes: 2 * 1024 * 1024,
            idle_poll_interval: Duration::from_secs(5),
            reauth_interval: Duration::from_secs(300),
            allow_plain_over_loopback_in_test: false,
        },
        store,
        Arc::new(StaticGw(mbx.id)),
        signal_tx,
    );
    tokio::spawn(async move {
        let _ = srv.serve_listeners(Some(listener), None, shutdown_rx).await;
    });

    let fdir = fixture_dir();
    let script_content = std::fs::read_to_string(fdir.join(script_name)).unwrap();
    let script = parse_dovecot_script(&script_content);

    // Load paired <script_name>.mbox if present, else default.mbox
    let mbox_path = if fdir.join(format!("{script_name}.mbox")).exists() {
        fdir.join(format!("{script_name}.mbox"))
    } else {
        fdir.join("default.mbox")
    };
    let mbox_msgs = parse_mbox(&std::fs::read_to_string(&mbox_path).unwrap());

    // Open requested number of IMAP connections and seed messages into INBOX
    let mut conns = Vec::new();
    for _ in 0..script.connections.max(1) {
        let mut c = ImapClient::connect(addr, tls_client.clone()).await;
        assert!(c
            .cmd("LOGIN \"user@dovecot.test\" \"pass\"")
            .await
            .0
            .contains(" OK "));
        conns.push(c);
    }

    let mut next_append_idx = 0usize;
    if script.initial_state != "created" {
        let seed_count = script.messages.unwrap_or(mbox_msgs.len());
        for i in 0..seed_count {
            let (date, raw) = &mbox_msgs[i % mbox_msgs.len()];
            let msg_bytes = if i >= mbox_msgs.len() {
                let mut v = format!("Message-ID: <repeat-{i}@dovecot.test>\r\n").into_bytes();
                v.extend_from_slice(raw);
                v
            } else {
                raw.clone()
            };
            let resp = conns[0].append("INBOX", date.as_deref(), &msg_bytes).await;
            assert!(
                resp.contains(" OK "),
                "[{script_name}] seed APPEND #{i} failed: {resp}"
            );
            next_append_idx += 1;
        }

        // Select INBOX on all connections (Dovecot imaptest default state is `selected`)
        for c in &mut conns {
            assert!(c.cmd("SELECT INBOX").await.0.contains(" OK "));
        }
    }

    let mut vars: HashMap<String, String> = HashMap::new();
    vars.insert("mailbox".to_string(), "INBOX".to_string());
    vars.insert("mailbox2".to_string(), "Archive".to_string());

    for (idx, step) in script.steps.iter().enumerate() {
        let cmd_expanded = expand_vars(&step.cmd, &vars);
        let c = &mut conns[step.conn - 1];
        let (tagged, untagged) = if cmd_expanded.eq_ignore_ascii_case("append")
            || (cmd_expanded.to_ascii_lowercase().starts_with("append ")
                && !cmd_expanded.contains('{'))
        {
            let target_folder = cmd_expanded
                .split_whitespace()
                .nth(1)
                .unwrap_or("INBOX")
                .trim_matches('"');
            let (date, raw) = &mbox_msgs[next_append_idx % mbox_msgs.len()];
            let mut msg_bytes =
                format!("Message-ID: <app-{next_append_idx}@dovecot.test>\r\n").into_bytes();
            msg_bytes.extend_from_slice(raw);
            next_append_idx += 1;
            let resp = c.append(target_folder, date.as_deref(), &msg_bytes).await;
            (resp, vec![])
        } else {
            c.cmd(&cmd_expanded).await
        };

        if step.expect_status != "ANY" {
            assert!(
                tagged.contains(&format!(" {} ", step.expect_status)),
                "[{script_name} step #{idx}] cmd=`{cmd_expanded}` expected {} got `{tagged}`",
                step.expect_status
            );
        }

        for exp in &step.expected_untagged {
            capture_vars_from_untagged(exp, &untagged, &mut vars);
            let exp_expanded = expand_vars(exp, &vars);
            let exp_lower = exp_expanded.to_ascii_lowercase();
            // Verify exact * SEARCH sequence list whenever script specifies `* search ...`
            if let Some(rest) = exp_lower.strip_prefix("* search") {
                let want: Vec<u32> = rest
                    .split_whitespace()
                    .filter_map(|t| t.parse::<u32>().ok())
                    .collect();
                let got = parse_search_line(&untagged);
                assert_eq!(
                    got, want,
                    "[{script_name} step #{idx}] cmd=`{cmd_expanded}` SEARCH mismatch (raw={untagged:?})"
                );
            }
        }
    }

    let _ = shutdown_tx.send(true);
}

#[tokio::test]
async fn dovecot_imaptest_search_suites() {
    for name in [
        "search-header",
        "search-size",
        "search-body",
        "search-sets",
        "search-addresses",
        "search-date",
    ] {
        run_dovecot_script(name).await;
    }
}

#[tokio::test]
async fn dovecot_imaptest_fetch_and_lifecycle_suites() {
    for name in [
        "select",
        "fetch",
        "fetch-bodystructure",
        "fetch-envelope",
        "fetch-body",
        "fetch-body-mime",
        "fetch-body-message-rfc822",
        "expunge",
        "copy",
        "move",
        "uidplus",
        "close",
        "logout",
    ] {
        run_dovecot_script(name).await;
    }
}
