//! Clean-room RFC 5321 / 3461 / 3464 / 6376 / 8463 outbound MTA conformance suite
//! for `open-workspace-mail-smtp-out`.

use async_trait::async_trait;
use mail_auth::dkim::DomainKey;
use mail_auth::dns::cache::{DnsCache, ResolverCache};
use mail_auth::dns::TxtRecordParser;
use mail_auth::{
    AuthenticatedMessage, DkimResult, MessageAuthenticator, Mx, Negative, Parameters, RecordSet,
    TxtRecord,
};
use open_workspace_mail_mime::MimeLimits;
use open_workspace_mail_model::api::{
    CreateMailboxRequest, DeliverySearchQuery, DomainProvisionRequest,
};
use open_workspace_mail_model::bus::{ArrivedEvent, ModseqEvent, QueueWakeEvent};
use open_workspace_mail_model::events::{LocalMxRateLimiter, MailEventSink};
use open_workspace_mail_model::{DeliveryStatus, MailError, MailboxKind, SendRequest};
use open_workspace_mail_smtp_out::{encode_xtext, DkimSigner, OutboxWorker, OutboxWorkerConfig};
use open_workspace_mail_store::{
    generate_dkim_keypair, DbPool, DkimAlg, DkimKeySealer, EnqueueOutboundRequest, LocalBlobStore,
    MailStore,
};
use std::borrow::Borrow;
use std::collections::HashMap;
use std::hash::Hash;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tempfile::tempdir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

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
        let (value, expires) = map.get(name)?;
        (*expires > Instant::now()).then(|| value.clone())
    }

    fn remove<Q>(&self, name: &Q) -> Option<V>
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        self.0.lock().unwrap().remove(name).map(|(value, _)| value)
    }

    fn insert(&self, key: K, value: V, valid_until: Instant) {
        self.0.lock().unwrap().insert(key, (value, valid_until));
    }
}

type Answer<T> = Result<RecordSet<T>, Negative>;

struct TestDnsCaches {
    txt: MapCache<Box<str>, TxtRecord>,
    mx: MapCache<Box<str>, Answer<Mx>>,
    ipv4: MapCache<Box<str>, Answer<Ipv4Addr>>,
    ipv6: MapCache<Box<str>, Answer<Ipv6Addr>>,
    ptr: MapCache<IpAddr, Answer<Box<str>>>,
}

impl TestDnsCaches {
    fn new() -> Self {
        Self {
            txt: MapCache::new(),
            mx: MapCache::new(),
            ipv4: MapCache::new(),
            ipv6: MapCache::new(),
            ptr: MapCache::new(),
        }
    }

    fn add_dkim_txt(&self, dns_name: &str, dns_value: &str) {
        let fqdn = if dns_name.ends_with('.') {
            dns_name.to_ascii_lowercase()
        } else {
            format!("{}.", dns_name.to_ascii_lowercase())
        };
        let key = DomainKey::parse(dns_value.as_bytes()).unwrap();
        self.txt.insert(
            fqdn.into_boxed_str(),
            TxtRecord::from(key),
            Instant::now() + Duration::from_secs(3600),
        );
    }
}

impl DnsCache for TestDnsCaches {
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

#[derive(Debug, Clone)]
struct CapturedMail {
    mail_from_line: String,
    rcpt_to: String,
    data: Vec<u8>,
}

async fn spawn_peer_mx(
    rules: HashMap<String, (u16, String)>,
) -> (SocketAddr, Arc<Mutex<Vec<CapturedMail>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let captured: Arc<Mutex<Vec<CapturedMail>>> = Arc::new(Mutex::new(Vec::new()));
    let cap_clone = Arc::clone(&captured);
    let rules = Arc::new(rules);

    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let cap = Arc::clone(&cap_clone);
            let rules = Arc::clone(&rules);
            tokio::spawn(async move {
                let (r, mut w) = stream.into_split();
                let mut reader = BufReader::new(r);
                let _ = w.write_all(b"220 peer.remote.test ESMTP\r\n").await;
                let mut mail_from_line = String::new();
                let mut rcpt_to = String::new();
                let mut in_data = false;
                let mut raw = Vec::new();
                loop {
                    let mut line = String::new();
                    let Ok(n) = reader.read_line(&mut line).await else {
                        break;
                    };
                    if n == 0 {
                        break;
                    }
                    if in_data {
                        if line == ".\r\n" {
                            in_data = false;
                            cap.lock().unwrap().push(CapturedMail {
                                mail_from_line: mail_from_line.clone(),
                                rcpt_to: rcpt_to.clone(),
                                data: std::mem::take(&mut raw),
                            });
                            let _ = w.write_all(b"250 2.0.0 Ok\r\n").await;
                        } else if let Some(stripped) = line.strip_prefix("..") {
                            raw.push(b'.');
                            raw.extend_from_slice(stripped.as_bytes());
                        } else {
                            raw.extend_from_slice(line.as_bytes());
                        }
                        continue;
                    }
                    let upper = line.to_ascii_uppercase();
                    if upper.starts_with("EHLO ") {
                        let _ = w
                            .write_all(b"250-peer.remote.test\r\n250-8BITMIME\r\n250-SMTPUTF8\r\n250-ENHANCEDSTATUSCODES\r\n250 DSN\r\n")
                            .await;
                    } else if upper.starts_with("MAIL FROM:") {
                        mail_from_line = line.trim().to_string();
                        let _ = w.write_all(b"250 2.1.0 Ok\r\n").await;
                    } else if upper.starts_with("RCPT TO:") {
                        let target = line
                            .trim()
                            .split_once('<')
                            .and_then(|(_, rest)| rest.split_once('>'))
                            .map(|(a, _)| a.to_ascii_lowercase())
                            .unwrap_or_default();
                        rcpt_to = target.clone();
                        if let Some((code, msg)) = rules.get(&target) {
                            let _ = w.write_all(format!("{code} {msg}\r\n").as_bytes()).await;
                        } else {
                            let _ = w.write_all(b"250 2.1.5 Ok\r\n").await;
                        }
                    } else if upper.starts_with("DATA") {
                        in_data = true;
                        let _ = w
                            .write_all(b"354 End data with <CR><LF>.<CR><LF>\r\n")
                            .await;
                    } else if upper.starts_with("QUIT") {
                        let _ = w.write_all(b"221 2.0.0 Bye\r\n").await;
                        break;
                    } else {
                        let _ = w.write_all(b"250 Ok\r\n").await;
                    }
                }
            });
        }
    });
    (addr, captured)
}

#[test]
fn rfc3461_xtext_encoding_escapes_plus_equals_space_and_non_ascii() {
    assert_eq!(encode_xtext("send-123"), "send-123");
    assert_eq!(encode_xtext("a+b=c d"), "a+2Bb+3Dc+20d");
    assert_eq!(encode_xtext("\u{4e2d}"), "+E4+B8+AD");
}

#[tokio::test]
async fn outbound_dot_stuffing_8bitmime_envid_and_mixed_250_451_550_outcomes() {
    let dir = tempdir().unwrap();
    let db = DbPool::connect(":memory:").await.unwrap();
    if let DbPool::Sqlite(ref pool) = db {
        sqlx::raw_sql(DDL).execute(pool).await.unwrap();
        sqlx::query(
            "INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('ws-1', 'WS', 'invitation', 1, 'u1')",
        )
        .execute(pool)
        .await
        .unwrap();
    }

    let blobs = Arc::new(LocalBlobStore::new(dir.path().join("blobs")).unwrap());
    let sealer = Arc::new(DkimKeySealer::ephemeral_test());
    let events = Arc::new(NoopEvents);
    let store = Arc::new(MailStore::new(
        db,
        blobs,
        Arc::clone(&sealer),
        events.clone(),
    ));
    store
        .provision_domain(&DomainProvisionRequest {
            workspace_id: "ws-1".to_string(),
            domain: "sender.test".to_string(),
            dkim_selector: Some("s1".to_string()),
            dkim_alg: Some("ed25519".to_string()),
        })
        .await
        .unwrap();
    let alice = store
        .create_mailbox(&CreateMailboxRequest {
            workspace_id: "ws-1".to_string(),
            domain_id: None,
            address: "alice@sender.test".to_string(),
            kind: MailboxKind::Personal,
            display_name: Some("Alice".to_string()),
            quota_bytes: None,
        })
        .await
        .unwrap();

    let mut rules = HashMap::new();
    rules.insert(
        "defer@remote.test".to_string(),
        (451, "4.4.1 Mailbox busy".to_string()),
    );
    rules.insert(
        "nobody@remote.test".to_string(),
        (550, "5.1.1 User unknown".to_string()),
    );
    let (peer_addr, captured) = spawn_peer_mx(rules).await;

    let cfg = OutboxWorkerConfig {
        ehlo_domain: "mx.sender.test".to_string(),
        allow_loopback_in_test: true,
        test_peer_addr: Some(peer_addr),
        sealer: Some(Arc::clone(&sealer)),
        ..Default::default()
    };

    let worker = OutboxWorker::new(
        Arc::clone(&store),
        Arc::new(MimeLimits::default()),
        events,
        Arc::new(LocalMxRateLimiter::new()),
        cfg,
    );

    let req = SendRequest {
        visible_to: None,
        visible_cc: None,
        reply_to: Vec::new(),
        send: "mix+id=1".to_string(),
        from: "alice@sender.test".to_string(),
        to: vec![
            "ok@remote.test".to_string(),
            "defer@remote.test".to_string(),
            "nobody@remote.test".to_string(),
        ],
        cc: vec![],
        bcc: vec![],
        subject: "Mixed + Dot Stuffing \u{4e2d}\u{6587}".to_string(),
        text: "Line 1\r\n.\r\n..\r\n.dot-line\r\n\u{4e2d}\u{6587} line\r\n".to_string(),
        html: None,
        in_reply_to: None,
        references: vec![],
        attachments: vec![],
        headers: Default::default(),
        ai_generated: false,
        message_id: "mix-dot-1@sender.test".to_string(),
        retry: false,
    };

    let outcome = worker.submit_send("ws-1", &alice.id, &req).await.unwrap();
    assert_eq!(outcome.recipients.len(), 3);

    // Run worker once to deliver all 3 queued outbox entries
    let processed = worker.process_once().await.unwrap();
    assert_eq!(processed, 3);

    // 1) Verify ok@remote.test received exact dot-stuffed/unstuffed body & ENVID xtext
    let msgs = captured.lock().unwrap().clone();
    assert_eq!(msgs.len(), 1);
    assert_eq!(msgs[0].rcpt_to, "ok@remote.test");
    assert!(
        msgs[0].mail_from_line.contains("ENVID="),
        "expected RFC 3461 ENVID in MAIL FROM: {}",
        msgs[0].mail_from_line
    );
    let wire_str = String::from_utf8_lossy(&msgs[0].data);
    assert!(
        wire_str.contains("DKIM-Signature:"),
        "expected outbound DKIM-Signature"
    );
    let parsed_remote =
        open_workspace_mail_mime::parse_rfc5322(&msgs[0].data, &MimeLimits::default()).unwrap();
    assert!(
        parsed_remote.body_text.contains("\n.\n..\n.dot-line\n")
            || parsed_remote
                .body_text
                .contains("\r\n.\r\n..\r\n.dot-line\r\n"),
        "expected leading-dot lines preserved after SMTP dot-stuffing, got: {:?}",
        parsed_remote.body_text
    );

    // 2) Verify per-recipient delivery records: accepted + retrying + bounced
    let delivery = store
        .search_delivery(&DeliverySearchQuery {
            workspace_id: "ws-1".to_string(),
            sender: None,
            recipient: None,
            message_id: None,
            send_id: Some("mix+id=1".to_string()),
            after: None,
            before: None,
            limit: None,
            cursor: None,
        })
        .await
        .unwrap();
    let recips: Vec<_> = delivery
        .items
        .iter()
        .flat_map(|item| item.recipients.iter())
        .collect();
    let status_of = |addr: &str| {
        recips
            .iter()
            .rfind(|r| r.recipient == addr)
            .map(|r| r.status)
    };
    assert_eq!(status_of("ok@remote.test"), Some(DeliveryStatus::Accepted));
    assert_eq!(
        status_of("defer@remote.test"),
        Some(DeliveryStatus::Retrying)
    );
    assert_eq!(
        status_of("nobody@remote.test"),
        Some(DeliveryStatus::Bounced)
    );

    // 3) Verify Alice received an RFC 3464 DSN for nobody@remote.test
    let inbox = store
        .list_messages("ws-1", &alice.id, Some("inbox"), None, None, 10, 0)
        .await
        .unwrap();
    assert_eq!(
        inbox.total, 1,
        "expected exactly 1 DSN in sender inbox for the 550 bounce"
    );

    // 4) Null reverse-path ("") permanent 550 bounce MUST NOT emit a second DSN (loop prevention)
    let raw_blob = store
        .store_blob(
            "message/rfc822",
            b"From: <>\r\nSubject: Bounce\r\n\r\nerr\r\n",
        )
        .await
        .unwrap();
    store
        .enqueue_outbound(&EnqueueOutboundRequest {
            workspace_id: "ws-1".to_string(),
            send_id: Some("null-bounce-1".to_string()),
            mailbox_id: Some(alice.id.clone()),
            rfc_message_id: "null-bounce-1@sender.test".to_string(),
            env_id: "null-bounce-1".to_string(),
            mail_from: "".to_string(),
            recipients: vec!["nobody@remote.test".to_string()],
            raw_blob_key: raw_blob.blob_key,
            next_retry_at: 0,
            expires_at: i64::MAX / 2,
        })
        .await
        .unwrap();
    worker.process_once().await.unwrap();

    let inbox_after = store
        .list_messages("ws-1", &alice.id, Some("inbox"), None, None, 10, 0)
        .await
        .unwrap();
    assert_eq!(
        inbox_after.total, 1,
        "null reverse-path permanent failure MUST NOT generate a bounce loop DSN"
    );
    let null_del = store
        .search_delivery(&DeliverySearchQuery {
            workspace_id: "ws-1".to_string(),
            sender: None,
            recipient: None,
            message_id: None,
            send_id: Some("null-bounce-1".to_string()),
            after: None,
            before: None,
            limit: None,
            cursor: None,
        })
        .await
        .unwrap();
    assert_eq!(
        null_del.items[0].recipients[0].status,
        DeliveryStatus::Bounced
    );
}

#[tokio::test]
async fn dkim_rsa2048_and_ed25519_detect_body_and_header_tampering() {
    let authenticator = MessageAuthenticator::new_system_conf().unwrap();

    for (domain, alg) in [
        ("rsa.test", DkimAlg::Rsa2048),
        ("ed.test", DkimAlg::Ed25519),
    ] {
        let kp = generate_dkim_keypair(domain, "sel1", alg).unwrap();
        let signer = DkimSigner::from_pem(domain, "sel1", alg, &kp.private_key_pem).unwrap();
        let raw = format!(
            "From: alice@{domain}\r\nTo: bob@remote.test\r\nSubject: Integrity Check\r\nDate: Sat, 12 Dec 2026 10:00:00 +0000\r\nMessage-ID: <id@{domain}>\r\n\r\nOriginal body.\r\n"
        );
        let signed = signer.sign(raw.as_bytes()).expect("sign");

        let caches = TestDnsCaches::new();
        caches.add_dkim_txt(&format!("sel1._domainkey.{domain}"), &kp.dns_value);

        async fn verify_pass(
            authenticator: &MessageAuthenticator,
            caches: &TestDnsCaches,
            bytes: &[u8],
        ) -> bool {
            let msg = AuthenticatedMessage::parse(bytes).unwrap();
            authenticator
                .verify_dkim(Parameters::new(&msg).with_cache(caches))
                .await
                .iter()
                .any(|r| r.result() == &DkimResult::Pass)
        }

        // 1) Intact message passes
        assert!(
            verify_pass(&authenticator, &caches, &signed).await,
            "{alg:?} intact message must verify Pass"
        );

        // 2) Body tamper fails
        let body_tampered = String::from_utf8_lossy(&signed)
            .replace("Original body.", "Tampered body!")
            .into_bytes();
        assert!(
            !verify_pass(&authenticator, &caches, &body_tampered).await,
            "{alg:?} body tamper must fail DKIM"
        );

        // 3) Subject header tamper fails
        let hdr_tampered = String::from_utf8_lossy(&signed)
            .replace("Subject: Integrity Check", "Subject: Tampered Header")
            .into_bytes();
        assert!(
            !verify_pass(&authenticator, &caches, &hdr_tampered).await,
            "{alg:?} header tamper must fail DKIM"
        );
    }
}
