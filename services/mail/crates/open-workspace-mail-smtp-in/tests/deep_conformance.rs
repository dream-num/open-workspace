//! Deep OpenSPF (RFC 7208), ARC (RFC 8617), quota (`552 5.2.2`), and SMTP adversarial framing
//! conformance suite for `open-workspace-mail-smtp-in`.

use async_trait::async_trait;
use mail_auth::arc::ArcSealer;
use mail_auth::crypto::Ed25519Key;
use mail_auth::headers::HeaderWriter;
use mail_auth::AuthenticatedMessage;
use open_workspace_mail_model::api::{
    CreateMailboxRequest, DomainProvisionRequest, PatchMailboxRequest,
};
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
use open_workspace_mail_smtp_in::{DnsResolver, MockDnsResolver, SmtpInConfig, SmtpInServer};
use open_workspace_mail_store::blob::LocalBlobStore;
use open_workspace_mail_store::db::DbPool;
use open_workspace_mail_store::dkim::DkimKeySealer;
use open_workspace_mail_store::{generate_dkim_keypair, DkimAlg, MailStore};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::{Arc, Mutex};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio_rustls::TlsConnector;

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
                    spam_filter_enabled: false,
                    spam_threshold: None,
                    spam_action: None,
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

fn build_tls() -> (Arc<rustls::ServerConfig>, Arc<rustls::ClientConfig>) {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let cert = rcgen::generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
    let cert_der = CertificateDer::from(cert.cert.der().to_vec());
    let key_der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(cert.key_pair.serialize_der()));
    let srv = Arc::new(
        rustls::ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(vec![cert_der.clone()], key_der)
            .unwrap(),
    );
    let mut roots = rustls::RootCertStore::empty();
    roots.add(cert_der).unwrap();
    let cli = Arc::new(
        rustls::ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth(),
    );
    (srv, cli)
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
async fn openspf_rfc7208_ipv6_a_mx_redirect_softfail_neutral_and_10_lookup_permerror() {
    let dns = MockDnsResolver::new();
    let sample_msg =
        b"From: user@example.test\r\nTo: alice@local.test\r\nSubject: SPF\r\n\r\nhi\r\n";

    // 1) IPv6 CIDR match + miss
    dns.insert_spf("v6.test", "v=spf1 ip6:2001:db8:abcd::/48 -all")
        .unwrap();
    let v6_ok = dns
        .verify_message_auth(
            sample_msg,
            IpAddr::V6("2001:db8:abcd:1::42".parse::<Ipv6Addr>().unwrap()),
            "mx.v6.test",
            "mx.local.test",
            "u@v6.test",
        )
        .await;
    assert!(v6_ok.spf_pass, "expected IPv6 CIDR pass: {v6_ok:?}");
    let v6_fail = dns
        .verify_message_auth(
            sample_msg,
            IpAddr::V6("2001:db8:9999::1".parse::<Ipv6Addr>().unwrap()),
            "mx.v6.test",
            "mx.local.test",
            "u@v6.test",
        )
        .await;
    assert!(!v6_fail.spf_pass);
    assert!(v6_fail.auth_results_header.contains("spf=fail"));

    // 2) `a` mechanism and `mx` mechanism
    dns.insert_spf("amech.test", "v=spf1 a -all").unwrap();
    dns.insert_ipv4("amech.test", vec![Ipv4Addr::new(198, 51, 100, 10)]);
    let a_ok = dns
        .verify_message_auth(
            sample_msg,
            IpAddr::V4(Ipv4Addr::new(198, 51, 100, 10)),
            "amech.test",
            "mx.local.test",
            "u@amech.test",
        )
        .await;
    assert!(a_ok.spf_pass, "expected `a` mechanism pass: {a_ok:?}");

    dns.insert_spf("mxmech.test", "v=spf1 mx -all").unwrap();
    dns.insert_mx("mxmech.test", vec![(10, "mail.mxmech.test.".to_string())]);
    dns.insert_ipv4("mail.mxmech.test", vec![Ipv4Addr::new(203, 0, 113, 25)]);
    let mx_ok = dns
        .verify_message_auth(
            sample_msg,
            IpAddr::V4(Ipv4Addr::new(203, 0, 113, 25)),
            "mail.mxmech.test",
            "mx.local.test",
            "u@mxmech.test",
        )
        .await;
    assert!(mx_ok.spf_pass, "expected `mx` mechanism pass: {mx_ok:?}");

    // 3) `redirect=` modifier
    dns.insert_spf("redir.test", "v=spf1 redirect=target.test")
        .unwrap();
    dns.insert_spf("target.test", "v=spf1 ip4:203.0.113.50 -all")
        .unwrap();
    let redir_ok = dns
        .verify_message_auth(
            sample_msg,
            IpAddr::V4(Ipv4Addr::new(203, 0, 113, 50)),
            "redir.test",
            "mx.local.test",
            "u@redir.test",
        )
        .await;
    assert!(redir_ok.spf_pass, "expected redirect= pass: {redir_ok:?}");

    // 4) ~all softfail & ?all neutral
    dns.insert_spf("soft.test", "v=spf1 ip4:203.0.113.1 ~all")
        .unwrap();
    let soft = dns
        .verify_message_auth(
            sample_msg,
            IpAddr::V4(Ipv4Addr::new(198, 51, 100, 99)),
            "soft.test",
            "mx.local.test",
            "u@soft.test",
        )
        .await;
    assert!(!soft.spf_pass);
    assert!(
        soft.auth_results_header.contains("spf=softfail"),
        "expected spf=softfail: {}",
        soft.auth_results_header
    );

    dns.insert_spf("neut.test", "v=spf1 ip4:203.0.113.1 ?all")
        .unwrap();
    let neut = dns
        .verify_message_auth(
            sample_msg,
            IpAddr::V4(Ipv4Addr::new(198, 51, 100, 99)),
            "neut.test",
            "mx.local.test",
            "u@neut.test",
        )
        .await;
    assert!(!neut.spf_pass);
    assert!(
        neut.auth_results_header.contains("spf=neutral"),
        "expected spf=neutral: {}",
        neut.auth_results_header
    );

    // 5) RFC 7208 §4.6.4: >10 DNS lookups (11 nested includes) MUST return permerror (NOT pass!)
    for i in 1..=11 {
        let domain = format!("hop{i}.dos.test");
        let rec = if i < 11 {
            format!("v=spf1 include:hop{}.dos.test -all", i + 1)
        } else {
            "v=spf1 ip4:203.0.113.77 -all".to_string()
        };
        dns.insert_spf(&domain, &rec).unwrap();
    }
    dns.insert_spf("root.dos.test", "v=spf1 include:hop1.dos.test -all")
        .unwrap();
    let perm = dns
        .verify_message_auth(
            sample_msg,
            IpAddr::V4(Ipv4Addr::new(203, 0, 113, 77)),
            "root.dos.test",
            "mx.local.test",
            "u@root.dos.test",
        )
        .await;
    assert!(
        !perm.spf_pass && perm.auth_results_header.contains("spf=permerror"),
        "RFC 7208 >10 DNS lookups must yield spf=permerror: {perm:?}"
    );
}

#[tokio::test]
async fn rfc8617_arc_chain_verification_pass_and_tamper_fail() {
    let dns = MockDnsResolver::new();
    let arc_kp = generate_dkim_keypair("lists.example", "arc1", DkimAlg::Ed25519).unwrap();
    dns.insert_dkim("arc1", "lists.example", &arc_kp.dns_value)
        .unwrap();

    let (_, der) = pkcs8::SecretDocument::from_pem(&arc_kp.private_key_pem).unwrap();
    let ed_key = Ed25519Key::from_pkcs8_maybe_unchecked_der(der.as_bytes()).unwrap();

    // Message forwarded through a mailing list that sealed an ARC set (i=1)
    let raw_msg = concat!(
        "Authentication-Results: lists.example; dkim=pass header.d=orig.example; spf=pass\r\n",
        "From: author@orig.example\r\n",
        "To: alice@local.test\r\n",
        "Subject: [List] Quarterly Notes\r\n",
        "Date: Sat, 12 Dec 2026 11:00:00 +0000\r\n",
        "Message-ID: <arc-01@orig.example>\r\n",
        "\r\n",
        "Forwarded via mailing list.\r\n"
    );

    let parsed = AuthenticatedMessage::parse(raw_msg.as_bytes()).unwrap();
    let authenticator = mail_auth::MessageAuthenticator::new_system_conf().unwrap();
    let empty_arc = authenticator.verify_arc(&parsed).await;
    let auth_results = mail_auth::AuthenticationResults::new("lists.example");
    let arc_set = ArcSealer::from_key(ed_key)
        .domain("lists.example")
        .selector("arc1")
        .headers(["From", "To", "Subject", "Date", "Message-ID"])
        .seal(&parsed, &auth_results, &empty_arc)
        .expect("seal ARC");

    let mut sealed_bytes = Vec::new();
    arc_set.write_header(&mut sealed_bytes);
    sealed_bytes.extend_from_slice(raw_msg.as_bytes());

    let ok = dns
        .verify_message_auth(
            &sealed_bytes,
            IpAddr::V4(Ipv4Addr::new(198, 51, 100, 5)),
            "lists.example",
            "mx.local.test",
            "bounces@lists.example",
        )
        .await;
    assert!(
        ok.arc_pass && ok.auth_results_header.contains("arc=pass"),
        "expected RFC 8617 arc=pass: {ok:?}"
    );

    // Body tampering breaks ARC-Message-Signature body hash -> arc_pass=false
    let body_tampered = String::from_utf8_lossy(&sealed_bytes)
        .replace("Forwarded via mailing list.", "TAMPERED IN TRANSIT!")
        .into_bytes();
    let bad_body = dns
        .verify_message_auth(
            &body_tampered,
            IpAddr::V4(Ipv4Addr::new(198, 51, 100, 5)),
            "lists.example",
            "mx.local.test",
            "bounces@lists.example",
        )
        .await;
    assert!(
        !bad_body.arc_pass
            && (bad_body.auth_results_header.contains("arc=fail")
                || bad_body.auth_results_header.contains("arc=neutral")),
        "body-tampered ARC message must not pass ARC: {bad_body:?}"
    );

    // Tampering with ARC-Authentication-Results breaks ARC-Seal cryptographic signature -> arc=fail
    let seal_tampered = String::from_utf8_lossy(&sealed_bytes)
        .replace(
            "ARC-Authentication-Results: i=1; lists.example",
            "ARC-Authentication-Results: i=1; evil.example",
        )
        .into_bytes();
    let bad_seal = dns
        .verify_message_auth(
            &seal_tampered,
            IpAddr::V4(Ipv4Addr::new(198, 51, 100, 5)),
            "lists.example",
            "mx.local.test",
            "bounces@lists.example",
        )
        .await;
    assert!(
        !bad_seal.arc_pass && bad_seal.auth_results_header.contains("arc=fail"),
        "ARC-Seal header tampering must yield arc=fail: {bad_seal:?}"
    );
}

#[tokio::test]
async fn smtp_adversarial_starttls_injection_double_starttls_fragmentation_and_552_quota() {
    let dir = TempDir::new().unwrap();
    let db = DbPool::connect(":memory:").await.unwrap();
    if let DbPool::Sqlite(ref pool) = db {
        sqlx::raw_sql(TEST_SCHEMA_DDL).execute(pool).await.unwrap();
        sqlx::query(
            "INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('ws-1', 'WS', 'invitation', 1, 'u1')",
        )
        .execute(pool)
        .await
        .unwrap();
    }
    let blobs = Arc::new(LocalBlobStore::new(dir.path().join("blobs")).unwrap());
    let events = Arc::new(NoopEvents);
    let store = Arc::new(MailStore::new(
        db,
        blobs,
        Arc::new(DkimKeySealer::ephemeral_test()),
        events.clone(),
    ));
    let search = Arc::new(DbSearchBackend::new(Arc::clone(&store)));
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
            quota_bytes: Some(600),
        })
        .await
        .unwrap();

    let gw = Arc::new(MockGateway::new());
    gw.allow("alice@local.test", "ws-1", &alice.id);
    let (tls_srv, tls_cli) = build_tls();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let cfg = SmtpInConfig {
        bind: addr,
        ehlo_domain: "mx.local.test".to_string(),
        tls: Some(tls_srv),
        max_unauth_errors: 4,
        ..Default::default()
    };
    let srv = Arc::new(
        SmtpInServer::new(store.clone(), search, gw, events, cfg)
            .with_dns_resolver(Arc::new(MockDnsResolver::new())),
    );
    let (tx, rx) = watch::channel(false);
    let handle = tokio::spawn(async move {
        let _ = srv.serve(listener, rx).await;
    });

    // 1) CVE-2011-0411: pipelined plaintext injection after STARTTLS MUST be rejected (501 5.5.4)
    {
        let s = TcpStream::connect(addr).await.unwrap();
        let (r, mut w) = s.into_split();
        let mut reader = BufReader::new(r);
        assert!(read_reply(&mut reader).await[0].starts_with("220 "));
        w.write_all(b"EHLO evil.test\r\n").await.unwrap();
        assert!(read_reply(&mut reader)
            .await
            .last()
            .unwrap()
            .starts_with("250 "));
        w.write_all(b"STARTTLS\r\nMAIL FROM:<injected@evil.test>\r\n")
            .await
            .unwrap();
        let reply = read_reply(&mut reader).await[0].clone();
        assert!(
            reply.starts_with("501 5.5.4"),
            "pipelined command before STARTTLS must return 501 5.5.4: {reply}"
        );
    }

    // 2) Double STARTTLS after TLS upgrade MUST return 503 5.5.1
    {
        let mut tcp = TcpStream::connect(addr).await.unwrap();
        let mut reader = BufReader::new(&mut tcp);
        assert!(read_reply(&mut reader).await[0].starts_with("220 "));
        reader
            .get_mut()
            .write_all(b"EHLO good.test\r\n")
            .await
            .unwrap();
        assert!(read_reply(&mut reader)
            .await
            .last()
            .unwrap()
            .starts_with("250 "));
        reader.get_mut().write_all(b"STARTTLS\r\n").await.unwrap();
        assert!(read_reply(&mut reader).await[0].starts_with("220 "));
        drop(reader);

        let tls_stream = TlsConnector::from(tls_cli)
            .connect(ServerName::try_from("localhost").unwrap(), tcp)
            .await
            .unwrap();
        let (tr, mut tw) = tokio::io::split(tls_stream);
        let mut tr = BufReader::new(tr);
        tw.write_all(b"EHLO good.test\r\n").await.unwrap();
        let ehlo_tls = read_reply(&mut tr).await.join("");
        assert!(
            !ehlo_tls.contains("STARTTLS"),
            "STARTTLS must not be advertised once TLS is active"
        );
        tw.write_all(b"STARTTLS\r\n").await.unwrap();
        assert!(read_reply(&mut tr).await[0].starts_with("503 5.5.1"));
        tw.write_all(b"QUIT\r\n").await.unwrap();
        assert!(read_reply(&mut tr).await[0].starts_with("221 "));
    }

    // 3) Over-quota inbound message MUST return 552 5.2.2; raising quota lets byte-by-byte fragmented delivery succeed
    {
        let s = TcpStream::connect(addr).await.unwrap();
        let (r, mut w) = s.into_split();
        let mut reader = BufReader::new(r);
        assert!(read_reply(&mut reader).await[0].starts_with("220 "));
        // Send EHLO byte-by-byte to test TCP fragmentation
        for b in b"EHLO frag.test\r\n" {
            w.write_all(&[*b]).await.unwrap();
        }
        assert!(read_reply(&mut reader)
            .await
            .last()
            .unwrap()
            .starts_with("250 "));
        w.write_all(b"MAIL FROM:<sender@outside.test>\r\n")
            .await
            .unwrap();
        assert!(read_reply(&mut reader).await[0].starts_with("250 "));
        w.write_all(b"RCPT TO:<alice@local.test>\r\n")
            .await
            .unwrap();
        assert!(read_reply(&mut reader).await[0].starts_with("250 "));
        w.write_all(b"DATA\r\n").await.unwrap();
        assert!(read_reply(&mut reader).await[0].starts_with("354 "));
        let big_body = format!(
            "From: sender@outside.test\r\nTo: alice@local.test\r\nSubject: Too Big For Quota\r\n\r\n{}\r\n.\r\n",
            "Z".repeat(900)
        );
        w.write_all(big_body.as_bytes()).await.unwrap();
        let q_reply = read_reply(&mut reader).await[0].clone();
        assert!(
            q_reply.starts_with("552 5.2.2"),
            "over-quota inbound must return 552 5.2.2: {q_reply}"
        );

        // Increase quota -> retry on same connection succeeds
        store
            .patch_mailbox(
                "ws-1",
                &alice.id,
                &PatchMailboxRequest {
                    status: None,
                    display_name: None,
                    text_signature: None,
                    quota_bytes: Some(1024 * 1024),
                    version: None,
                },
            )
            .await
            .unwrap();
        w.write_all(b"MAIL FROM:<sender@outside.test>\r\nRCPT TO:<alice@local.test>\r\nDATA\r\n")
            .await
            .unwrap();
        assert!(read_reply(&mut reader).await[0].starts_with("250 "));
        assert!(read_reply(&mut reader).await[0].starts_with("250 "));
        assert!(read_reply(&mut reader).await[0].starts_with("354 "));
        w.write_all(big_body.as_bytes()).await.unwrap();
        assert!(read_reply(&mut reader).await[0].starts_with("250 "));
        w.write_all(b"QUIT\r\n").await.unwrap();
        assert!(read_reply(&mut reader).await[0].starts_with("221 "));
    }

    // 4) Binary/NUL garbage barrage hits max_unauth_errors and closes with 421 without panic
    {
        let s = TcpStream::connect(addr).await.unwrap();
        let (r, mut w) = s.into_split();
        let mut reader = BufReader::new(r);
        assert!(read_reply(&mut reader).await[0].starts_with("220 "));
        let mut saw_421 = false;
        for _ in 0..5 {
            if w.write_all(b"\xff\x00GARBAGE_CMD\r\n").await.is_err() {
                break;
            }
            let r1 = read_reply(&mut reader).await;
            if r1.iter().any(|l| l.starts_with("421 ")) {
                saw_421 = true;
                break;
            }
            // Check if a follow-up 421 line was immediately sent on the threshold error
            let mut extra = String::new();
            if let Ok(Ok(n)) = tokio::time::timeout(
                std::time::Duration::from_millis(100),
                reader.read_line(&mut extra),
            )
            .await
            {
                if n > 0 && extra.starts_with("421 ") {
                    saw_421 = true;
                    break;
                }
            }
        }
        assert!(
            saw_421,
            "garbage command barrage must trigger 421 disconnect"
        );
    }

    let _ = tx.send(true);
    let _ = handle.await;
}
