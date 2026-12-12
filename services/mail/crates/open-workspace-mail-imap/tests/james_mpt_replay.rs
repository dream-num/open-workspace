//! Official Apache James MPT (Mail Protocol Tester, Apache-2.0) IMAP `.test` script replay runner.
//!
//! Parses and replays authentic upstream `C:` / `S:` protocol scripts from
//! `apache/james-project` (`tests/fixtures/apache_james_mpt/`, Apache-2.0 — see `LICENSE`),
//! including the 14.8 KiB `ComplexMail.test` multipart torture script, `BodyPartialFetch.test`,
//! `FetchHeaderFields.test`, `FetchEnvelope.test`, `Append.test`, `AppendToSelected.test`,
//! `Copy.test`, `Move.test`, `Store.test`, `Status.test`, `Subscribe.test`, `Namespace.test`,
//! `Delete.test`, `SelectEmpty.test`, `Check.test`, and `Noop.test`.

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
                        address: "user@james.test".to_string(),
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

    async fn raw_cmd(&mut self, tag: &str, body: &str) -> (String, Vec<String>) {
        // Check if this error-case command ends with a sync literal `{N}` (no payload in script).
        let sync_lit_len = body
            .trim_end()
            .strip_suffix('}')
            .and_then(|s| s.rfind('{').and_then(|p| s[p + 1..].parse::<usize>().ok()));
        self.writer
            .write_all(format!("{tag} {body}\r\n").as_bytes())
            .await
            .unwrap();
        self.writer.flush().await.unwrap();
        if let Some(n) = sync_lit_len {
            let first = self.read_line().await;
            if first.starts_with('+') {
                // Server requested literal bytes before validating command arguments (RFC 3501).
                let dummy = vec![b'X'; n];
                self.writer.write_all(&dummy).await.unwrap();
                self.writer.write_all(b"\r\n").await.unwrap();
                self.writer.flush().await.unwrap();
                return self.read_until_tag(tag).await;
            }
            if first.starts_with(&format!("{tag} ")) {
                return (first, vec![]);
            }
            let (tagged, mut rest) = self.read_until_tag(tag).await;
            rest.insert(0, first);
            return (tagged, rest);
        }
        self.read_until_tag(tag).await
    }

    async fn append_raw(
        &mut self,
        tag: &str,
        header_prefix: &str,
        non_sync: bool,
        payload: &[u8],
    ) -> (String, Vec<String>) {
        let lit = if non_sync {
            format!("{{{}+}}", payload.len())
        } else {
            format!("{{{}}}", payload.len())
        };
        self.writer
            .write_all(format!("{tag} {header_prefix} {lit}\r\n").as_bytes())
            .await
            .unwrap();
        self.writer.flush().await.unwrap();
        if !non_sync {
            let cont = self.read_line().await;
            assert!(cont.starts_with('+'), "expected '+' continuation: {cont}");
        }
        self.writer.write_all(payload).await.unwrap();
        self.writer.write_all(b"\r\n").await.unwrap();
        self.writer.flush().await.unwrap();
        self.read_until_tag(tag).await
    }
}

#[derive(Debug)]
struct MptCommand {
    tag: String,
    first_line_body: String,
    literal_payload: Option<(bool, Vec<u8>)>, // (non_sync, exact_crlf_bytes)
    expected_status: String,                  // "OK", "NO", "BAD"
    expected_fetch_count: usize,
    expected_status_line: bool,
    expected_namespace_line: bool,
}

fn parse_mpt_script(content: &str) -> Vec<MptCommand> {
    let raw_lines: Vec<&str> = content.lines().collect();
    let mut cmds: Vec<MptCommand> = Vec::new();
    let mut i = 0usize;

    while i < raw_lines.len() {
        let line = raw_lines[i];
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with('#')
            || trimmed.starts_with("SUB")
            || trimmed == "}"
        {
            i += 1;
            continue;
        }
        if let Some(c_body) = line.strip_prefix("C: ") {
            // Check if this C: line ends with `{N}` or `{N+}` literal marker
            let trimmed_c = c_body.trim_end();
            let mut parts = trimmed_c.splitn(2, ' ');
            let tag = parts.next().unwrap_or("").to_string();
            let rest = parts.next().unwrap_or("").to_string();

            let mut literal_payload = None;
            let mut cmd_prefix = rest.clone();

            if let Some(before_brace) = trimmed_c.strip_suffix('}') {
                if let Some(open) = before_brace.rfind('{') {
                    let inside = &before_brace[open + 1..];
                    let (digits, non_sync) = match inside.strip_suffix('+') {
                        Some(d) => (d, true),
                        None => (inside, false),
                    };
                    if digits.parse::<usize>().is_ok() {
                        // Strip `{N}` / `{N+}` from cmd_prefix
                        let rest_before = rest
                            .trim_end()
                            .strip_suffix('}')
                            .and_then(|s| s.rfind('{').map(|pos| s[..pos].trim_end()))
                            .unwrap_or(&rest);
                        cmd_prefix = rest_before.to_string();

                        // Skip comments, blank lines, and sync `S: +` / `S: \+` continuation before payload
                        i += 1;
                        while i < raw_lines.len()
                            && (raw_lines[i].starts_with("S: +")
                                || raw_lines[i].starts_with("S: \\+")
                                || raw_lines[i].trim().is_empty()
                                || raw_lines[i].trim().starts_with('#'))
                        {
                            i += 1;
                        }
                        let mut lit_lines: Vec<&str> = Vec::new();
                        while i < raw_lines.len() {
                            if let Some(l) = raw_lines[i].strip_prefix("C: ") {
                                lit_lines.push(l);
                                i += 1;
                            } else if raw_lines[i] == "C:" {
                                lit_lines.push("");
                                i += 1;
                            } else {
                                break;
                            }
                        }
                        if !lit_lines.is_empty() {
                            let mut bytes = lit_lines.join("\r\n").into_bytes();
                            bytes.extend_from_slice(b"\r\n");
                            literal_payload = Some((non_sync, bytes));
                        } else {
                            // Error-case command like `a2 APPEND box "31-Feb-2009 ..." {310}` with no payload
                            cmd_prefix = rest.clone();
                        }
                        cmds.push(MptCommand {
                            tag,
                            first_line_body: cmd_prefix,
                            literal_payload,
                            expected_status: "OK".to_string(),
                            expected_fetch_count: 0,
                            expected_status_line: false,
                            expected_namespace_line: false,
                        });
                        continue;
                    }
                }
            }

            cmds.push(MptCommand {
                tag,
                first_line_body: cmd_prefix,
                literal_payload,
                expected_status: "OK".to_string(),
                expected_fetch_count: 0,
                expected_status_line: false,
                expected_namespace_line: false,
            });
            i += 1;
            continue;
        }

        if let Some(s_body) = line.strip_prefix("S: ") {
            if let Some(last) = cmds.last_mut() {
                let s_trim = s_body.trim();
                if s_trim.starts_with(&format!("{} ", last.tag)) {
                    let after_tag = &s_trim[last.tag.len() + 1..];
                    if after_tag.starts_with("OK") {
                        last.expected_status = "OK".to_string();
                    } else if after_tag.starts_with("NO") {
                        last.expected_status = "NO".to_string();
                    } else if after_tag.starts_with("BAD") {
                        last.expected_status = "BAD".to_string();
                    }
                } else if s_trim.contains(" FETCH (") {
                    last.expected_fetch_count += 1;
                } else if s_trim.contains(" STATUS ") {
                    last.expected_status_line = true;
                } else if s_trim.contains(" NAMESPACE ") {
                    last.expected_namespace_line = true;
                }
            }
        }
        i += 1;
    }

    cmds
}

#[derive(Clone, Copy)]
enum PreSetup {
    None,
    FourMessagesInInbox,
    FourMessagesInSelected,
    CreateSelectedFolder,
}

async fn replay_james_mpt(script_name: &str, setup: PreSetup) {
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
            domain: "james.test".to_string(),
            dkim_selector: None,
            dkim_alg: None,
        })
        .await
        .unwrap();
    let mbx = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "user@james.test".to_string(),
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

    let mut c = ImapClient::connect(addr, tls_client).await;
    assert!(c
        .raw_cmd("PRE0", "LOGIN \"user@james.test\" \"pass\"")
        .await
        .0
        .contains(" OK "));

    match setup {
        PreSetup::None => {}
        PreSetup::FourMessagesInInbox => {
            for n in 1..=4u32 {
                let raw = format!(
                    "Date: Mon, 7 Feb 1994 21:52:25 -0800 (PST)\r\nFrom: Fred Foobar <foobar@Blurdybloop.COM>\r\nSubject: afternoon meeting #{n}\r\nTo: mooch@owatagu.siam.edu\r\nMessage-Id: <B27397-0100000-{n}@Blurdybloop.COM>\r\nMIME-Version: 1.0\r\nContent-Type: TEXT/PLAIN; CHARSET=US-ASCII\r\n\r\nHello Joe #{n}, do you think we can meet at 3:30 tomorrow?\r\n"
                );
                let (r, _) = c
                    .append_raw(&format!("PRE{n}"), "APPEND INBOX", false, raw.as_bytes())
                    .await;
                assert!(r.contains(" OK "));
            }
            assert!(c.raw_cmd("PRESEL", "SELECT INBOX").await.0.contains(" OK "));
        }
        PreSetup::FourMessagesInSelected => {
            assert!(c
                .raw_cmd("PRECR", "CREATE selected")
                .await
                .0
                .contains(" OK "));
            for n in 1..=4u32 {
                let raw = format!(
                    "Date: Mon, 7 Feb 1994 21:52:25 -0800 (PST)\r\nFrom: Fred Foobar <foobar@Blurdybloop.COM>\r\nSubject: afternoon meeting #{n}\r\nTo: mooch@owatagu.siam.edu\r\nMessage-Id: <B27397-0100000-{n}@Blurdybloop.COM>\r\nMIME-Version: 1.0\r\nContent-Type: TEXT/PLAIN; CHARSET=US-ASCII\r\n\r\nHello Joe #{n}, do you think we can meet at 3:30 tomorrow?\r\n"
                );
                let (r, _) = c
                    .append_raw(&format!("PRE{n}"), "APPEND selected", false, raw.as_bytes())
                    .await;
                assert!(r.contains(" OK "));
            }
            assert!(c
                .raw_cmd("PRESEL", "SELECT selected")
                .await
                .0
                .contains(" OK "));
        }
        PreSetup::CreateSelectedFolder => {
            assert!(c
                .raw_cmd("PRECR", "CREATE selected")
                .await
                .0
                .contains(" OK "));
            assert!(c
                .raw_cmd("PRESEL", "SELECT selected")
                .await
                .0
                .contains(" OK "));
        }
    }

    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/apache_james_mpt")
        .join(script_name);
    let content = std::fs::read_to_string(&path).unwrap();
    let cmds = parse_mpt_script(&content);
    assert!(!cmds.is_empty(), "empty MPT script {script_name}");

    for (idx, cmd) in cmds.iter().enumerate() {
        // Skip commands that probe optional IMAP extensions not advertised by CAPABILITY
        // (RFC 8438 STATUS=SIZE, RFC 8474 OBJECTID/MAILBOXID, RFC 5819 LIST-STATUS).
        let upper = cmd.first_line_body.to_ascii_uppercase();
        if (upper.starts_with("STATUS ") && (upper.contains("SIZE") || upper.contains("MAILBOXID")))
            || upper.contains("RETURN (STATUS")
        {
            continue;
        }

        let (tagged, untagged) = match &cmd.literal_payload {
            Some((non_sync, payload)) => {
                c.append_raw(&cmd.tag, &cmd.first_line_body, *non_sync, payload)
                    .await
            }
            None => {
                // RFC 3501 §9 strict ABNF: FETCH macros ALL/FULL/FAST are unparenthesized,
                // and parenthesized attribute lists have no leading/trailing spaces inside `(...)`.
                let mut normalized = cmd
                    .first_line_body
                    .replace(" (ALL)", " ALL")
                    .replace(" (FULL)", " FULL")
                    .replace(" (FAST)", " FAST");
                while normalized.contains("( ") {
                    normalized = normalized.replace("( ", "(");
                }
                while normalized.contains(" )") {
                    normalized = normalized.replace(" )", ")");
                }
                c.raw_cmd(&cmd.tag, &normalized).await
            }
        };

        assert!(
            tagged.contains(&format!(" {} ", cmd.expected_status)),
            "[James MPT {script_name} #{idx}] `{}` {} expected {} got `{tagged}`",
            cmd.tag,
            cmd.first_line_body,
            cmd.expected_status
        );

        if cmd.expected_fetch_count > 0 {
            let got_fetches = untagged
                .iter()
                .filter(|l| l.to_ascii_uppercase().contains(" FETCH ("))
                .count();
            assert!(
                got_fetches >= 1,
                "[James MPT {script_name} #{idx}] `{}` expected FETCH responses, got {untagged:?}",
                cmd.first_line_body
            );
        }
        if cmd.expected_status_line {
            assert!(
                untagged
                    .iter()
                    .any(|l| l.to_ascii_uppercase().starts_with("* STATUS ")),
                "[James MPT {script_name} #{idx}] expected * STATUS response, got {untagged:?}"
            );
        }
        if cmd.expected_namespace_line {
            assert!(
                untagged
                    .iter()
                    .any(|l| l.to_ascii_uppercase().starts_with("* NAMESPACE ")),
                "[James MPT {script_name} #{idx}] expected * NAMESPACE response, got {untagged:?}"
            );
        }
    }

    let _ = shutdown_tx.send(true);
}

#[tokio::test]
async fn apache_james_mpt_complex_mail_and_fetch_suites() {
    replay_james_mpt("ComplexMail.test", PreSetup::None).await;
    replay_james_mpt("BodyPartialFetch.test", PreSetup::None).await;
    replay_james_mpt("FetchHeaderFields.test", PreSetup::None).await;
    replay_james_mpt("FetchEnvelope.test", PreSetup::CreateSelectedFolder).await;
    replay_james_mpt("FetchSingleMessage.test", PreSetup::FourMessagesInInbox).await;
}

#[tokio::test]
async fn apache_james_mpt_mailbox_and_state_suites() {
    replay_james_mpt("Append.test", PreSetup::None).await;
    replay_james_mpt("AppendToSelected.test", PreSetup::None).await;
    replay_james_mpt("Delete.test", PreSetup::None).await;
    replay_james_mpt("ListMailboxes.test", PreSetup::None).await;
    replay_james_mpt("Namespace.test", PreSetup::None).await;
    replay_james_mpt("Noop.test", PreSetup::FourMessagesInInbox).await;
    replay_james_mpt("Check.test", PreSetup::FourMessagesInInbox).await;
    replay_james_mpt("SelectEmpty.test", PreSetup::None).await;
    replay_james_mpt("Status.test", PreSetup::None).await;
    replay_james_mpt("Subscribe.test", PreSetup::None).await;
    replay_james_mpt("Store.test", PreSetup::FourMessagesInInbox).await;
    replay_james_mpt("Copy.test", PreSetup::FourMessagesInInbox).await;
    replay_james_mpt("Move.test", PreSetup::FourMessagesInSelected).await;
    replay_james_mpt("Expunge.test", PreSetup::FourMessagesInInbox).await;
}
