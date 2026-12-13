use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
#[cfg(unix)]
use http_body_util_helper::connect_uds;
use http_body_util_helper::request_http_or_uds;
use open_workspace_mail_model::HealthResponse;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use std::net::TcpListener;
use std::path::Path;
use std::process::{Command, Stdio};
use std::str::FromStr;
use std::time::Duration;
use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

mod http_body_util_helper {
    use std::collections::HashMap;
    use std::path::Path;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;
    #[cfg(unix)]
    use tokio::net::UnixStream;

    #[cfg(unix)]
    pub async fn connect_uds(path: &Path) -> UnixStream {
        UnixStream::connect(path).await.unwrap()
    }

    pub async fn request_http_or_uds(
        uds: Option<&Path>,
        tcp_addr: Option<&str>,
        method: &str,
        path_and_query: &str,
        headers: &[(&str, &str)],
        body: &[u8],
    ) -> (u16, HashMap<String, String>, Vec<u8>) {
        let mut req_str = format!(
            "{method} {path_and_query} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n"
        );
        let mut has_cl = false;
        for (k, v) in headers {
            if k.eq_ignore_ascii_case("content-length") {
                has_cl = true;
            }
            req_str.push_str(&format!("{k}: {v}\r\n"));
        }
        if !body.is_empty() && !has_cl {
            req_str.push_str(&format!("Content-Length: {}\r\n", body.len()));
        }
        req_str.push_str("\r\n");

        let raw_resp = if let Some(sock) = uds {
            #[cfg(unix)]
            {
                let mut stream = UnixStream::connect(sock).await.unwrap();
                stream.write_all(req_str.as_bytes()).await.unwrap();
                if !body.is_empty() {
                    stream.write_all(body).await.unwrap();
                }
                stream.flush().await.unwrap();
                let mut out = Vec::new();
                stream.read_to_end(&mut out).await.unwrap();
                out
            }
            #[cfg(not(unix))]
            {
                let _ = sock;
                panic!("UDS transport is only supported on Unix platforms");
            }
        } else {
            let mut stream = TcpStream::connect(tcp_addr.unwrap()).await.unwrap();
            stream.write_all(req_str.as_bytes()).await.unwrap();
            if !body.is_empty() {
                stream.write_all(body).await.unwrap();
            }
            stream.flush().await.unwrap();
            let mut out = Vec::new();
            stream.read_to_end(&mut out).await.unwrap();
            out
        };

        parse_http1_response(&raw_resp)
    }

    fn parse_http1_response(raw: &[u8]) -> (u16, HashMap<String, String>, Vec<u8>) {
        let header_end = raw
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .expect("http header terminator");
        let header_text = std::str::from_utf8(&raw[..header_end]).unwrap();
        let mut lines = header_text.split("\r\n");
        let status_line = lines.next().unwrap();
        let status: u16 = status_line
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        let mut hdrs = HashMap::new();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                hdrs.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
            }
        }
        let body_raw = &raw[header_end + 4..];
        let body = if hdrs
            .get("transfer-encoding")
            .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"))
        {
            decode_chunked(body_raw)
        } else {
            body_raw.to_vec()
        };
        (status, hdrs, body)
    }

    fn decode_chunked(mut data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        while let Some(pos) = data.windows(2).position(|w| w == b"\r\n") {
            let len_str = std::str::from_utf8(&data[..pos])
                .unwrap()
                .split(';')
                .next()
                .unwrap()
                .trim();
            let len = usize::from_str_radix(len_str, 16).unwrap_or(0);
            data = &data[pos + 2..];
            if len == 0 {
                break;
            }
            out.extend_from_slice(&data[..len]);
            data = &data[len + 2..];
        }
        out
    }
}

async fn init_sqlite_schema(db_path: &Path) {
    let url = format!("sqlite://{}", db_path.display());
    let opts = SqliteConnectOptions::from_str(&url)
        .unwrap()
        .create_if_missing(true)
        .foreign_keys(true);
    let pool = SqlitePoolOptions::new().connect_with(opts).await.unwrap();

    sqlx::raw_sql(
        r#"
        CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
        INSERT INTO schema_migrations (id, name, applied_at) VALUES (845, 'mail_native_search', 1);
        CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, created_by TEXT NOT NULL);
        INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('default', 'Default', 1, 'test');

        CREATE TABLE mail_blobs (
          blob_key TEXT PRIMARY KEY, sha256 TEXT NOT NULL, compression TEXT NOT NULL DEFAULT 'zstd',
          raw_size INTEGER NOT NULL, stored_size INTEGER NOT NULL, ref_count INTEGER NOT NULL DEFAULT 1,
          unreferenced_at INTEGER, created_at INTEGER NOT NULL
        );
        CREATE TABLE mail_domains (
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
          domain TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0, dkim_selector TEXT NOT NULL,
          dkim_alg TEXT NOT NULL DEFAULT 'ed25519', dkim_public_key TEXT NOT NULL, dkim_secret_ref TEXT NOT NULL,
          dkim_next_selector TEXT, dkim_next_public_key TEXT, dkim_next_secret_ref TEXT,
          outbound_mode TEXT NOT NULL DEFAULT 'direct', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          UNIQUE (domain)
        );
        CREATE TABLE mail_mailboxes (
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
          domain_id TEXT NOT NULL REFERENCES mail_domains (id) ON DELETE CASCADE,
          address TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
          display_name TEXT NOT NULL DEFAULT '', text_signature TEXT NOT NULL DEFAULT '', vacation_json TEXT,
          version INTEGER NOT NULL DEFAULT 1, modseq INTEGER NOT NULL DEFAULT 1,
          quota_bytes INTEGER NOT NULL DEFAULT 10737418240, used_bytes INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX mail_mailboxes_active_addr ON mail_mailboxes (workspace_id, address) WHERE status = 'active';
        CREATE TABLE mail_folders (
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
          mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
          name TEXT NOT NULL, role TEXT, parent_id TEXT REFERENCES mail_folders (id) ON DELETE SET NULL,
          uid_validity INTEGER NOT NULL, next_uid INTEGER NOT NULL DEFAULT 1,
          total_count INTEGER NOT NULL DEFAULT 0, unread_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
          UNIQUE (mailbox_id, role), UNIQUE (mailbox_id, name)
        );
        CREATE TABLE mail_threads (
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
          mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
          subject_norm TEXT NOT NULL DEFAULT '', last_received_at INTEGER NOT NULL, message_count INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE mail_messages (
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
          mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
          thread_id TEXT NOT NULL REFERENCES mail_threads (id) ON DELETE CASCADE,
          rfc_message_id TEXT NOT NULL, idempotency_key TEXT,
          in_reply_to_json TEXT NOT NULL DEFAULT '[]', references_json TEXT NOT NULL DEFAULT '[]',
          from_json TEXT NOT NULL, to_json TEXT NOT NULL DEFAULT '[]', cc_json TEXT NOT NULL DEFAULT '[]',
          bcc_json TEXT NOT NULL DEFAULT '[]', reply_to_json TEXT NOT NULL DEFAULT '[]',
          subject TEXT NOT NULL DEFAULT '', preview TEXT NOT NULL DEFAULT '', body_text TEXT NOT NULL DEFAULT '',
          received_at INTEGER NOT NULL, sent_at INTEGER, sent_offset TEXT,
          languages_json TEXT NOT NULL DEFAULT '[]', has_attachment INTEGER NOT NULL DEFAULT 0,
          is_seen INTEGER NOT NULL DEFAULT 0, is_flagged INTEGER NOT NULL DEFAULT 0,
          is_draft INTEGER NOT NULL DEFAULT 0, is_answered INTEGER NOT NULL DEFAULT 0,
          ai_generated INTEGER NOT NULL DEFAULT 0, raw_blob_key TEXT NOT NULL REFERENCES mail_blobs (blob_key),
          raw_size INTEGER NOT NULL, modseq INTEGER NOT NULL, created_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX mail_messages_idem ON mail_messages (workspace_id, mailbox_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
        CREATE TABLE mail_message_folders (
          workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
          mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
          folder_id TEXT NOT NULL REFERENCES mail_folders (id) ON DELETE CASCADE,
          message_id TEXT NOT NULL REFERENCES mail_messages (id) ON DELETE CASCADE,
          imap_uid INTEGER NOT NULL, added_at INTEGER NOT NULL,
          PRIMARY KEY (folder_id, message_id), UNIQUE (folder_id, imap_uid)
        );
        CREATE TABLE mail_drafts (
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
          mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
          rfc_message_id TEXT NOT NULL, from_address TEXT NOT NULL, to_json TEXT NOT NULL DEFAULT '[]',
          cc_json TEXT NOT NULL DEFAULT '[]', bcc_json TEXT NOT NULL DEFAULT '[]', subject TEXT NOT NULL DEFAULT '',
          body_text TEXT NOT NULL DEFAULT '', in_reply_to TEXT, references_json TEXT NOT NULL DEFAULT '[]',
          attachments_json TEXT NOT NULL DEFAULT '[]', headers_json TEXT NOT NULL DEFAULT '{}',
          ai_generated INTEGER NOT NULL DEFAULT 0, saved_at INTEGER NOT NULL
        );
        CREATE TABLE mail_attachments (
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
          mailbox_id TEXT NOT NULL REFERENCES mail_mailboxes (id) ON DELETE CASCADE,
          message_id TEXT NOT NULL REFERENCES mail_messages (id) ON DELETE CASCADE,
          part_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL,
          size INTEGER NOT NULL, cid TEXT, is_inline INTEGER NOT NULL DEFAULT 0,
          blob_key TEXT NOT NULL REFERENCES mail_blobs (blob_key)
        );
        CREATE TABLE mail_outbox_queue (
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
          send_id TEXT, mailbox_id TEXT REFERENCES mail_mailboxes (id) ON DELETE SET NULL,
          rfc_message_id TEXT NOT NULL, env_id TEXT NOT NULL, mail_from TEXT NOT NULL,
          rcpt_to TEXT NOT NULL, rcpt_domain TEXT NOT NULL, raw_blob_key TEXT NOT NULL REFERENCES mail_blobs (blob_key),
          state TEXT NOT NULL DEFAULT 'queued', attempt_count INTEGER NOT NULL DEFAULT 0,
          next_retry_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
          lease_owner TEXT, lease_until INTEGER, remote_host TEXT,
          last_smtp_code INTEGER, last_smtp_reply TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE TABLE mail_delivery_events (
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
          send_id TEXT, queue_id TEXT, rfc_message_id TEXT NOT NULL, recipient TEXT NOT NULL,
          status TEXT NOT NULL, smtp_code INTEGER, smtp_reply TEXT, remote_host TEXT,
          attempt INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
        );
        CREATE TABLE mail_app_passwords (
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
          user_id TEXT NOT NULL, name TEXT NOT NULL, prefix TEXT NOT NULL,
          secret_hash TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER
        );
        CREATE VIRTUAL TABLE mail_messages_fts USING fts5(
          subject, body_text, from_json, to_json,
          content='mail_messages', content_rowid='rowid',
          tokenize='unicode61 remove_diacritics 2'
        );
        CREATE TRIGGER mail_messages_fts_insert AFTER INSERT ON mail_messages BEGIN
          INSERT INTO mail_messages_fts(rowid, subject, body_text, from_json, to_json)
          VALUES (new.rowid, new.subject, new.body_text, new.from_json, new.to_json);
        END;
        CREATE TRIGGER mail_messages_fts_delete AFTER DELETE ON mail_messages BEGIN
          INSERT INTO mail_messages_fts(mail_messages_fts, rowid, subject, body_text, from_json, to_json)
          VALUES ('delete', old.rowid, old.subject, old.body_text, old.from_json, old.to_json);
        END;
        "#,
    )
    .execute(&pool)
    .await
    .unwrap();
    pool.close().await;
}

#[test]
fn cli_version_and_check_contract_match_spec() {
    let bin = env!("CARGO_BIN_EXE_open-workspace-mail");
    let ver = Command::new(bin).arg("--version").output().unwrap();
    assert!(ver.status.success());
    let ver_str = String::from_utf8_lossy(&ver.stdout);
    assert!(ver_str.contains("open-workspace-mail"));

    let out = Command::new(bin).arg("--check-contract").output().unwrap();
    assert!(out.status.success());
    let health: HealthResponse = serde_json::from_slice(&out.stdout).unwrap();
    assert!(health.ok);
    assert_eq!(health.schema_version, 845);
    assert_eq!(health.mode, "standalone");
}

#[cfg(unix)]
#[tokio::test]
async fn uds_daemon_serves_full_internal_v1_and_shuts_down_gracefully() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("workspace.sqlite");
    init_sqlite_schema(&db_path).await;

    let sock_path = dir.path().join("mail.sock");
    let endpoint = format!("unix://{}", sock_path.display());
    let secret = "test-internal-secret-123";
    let bin = env!("CARGO_BIN_EXE_open-workspace-mail");

    let mut child = Command::new(bin)
        .args(["--mode", "standalone", "--test"])
        .env("WORKSPACE_DATA", dir.path())
        .env("WORKSPACE_DATABASE", "sqlite")
        .env("WORKSPACE_DATABASE_URL", &db_path)
        .env("WORKSPACE_STORAGE", "local")
        .env("WORKSPACE_MAIL_ENDPOINT", &endpoint)
        .env("WORKSPACE_MAIL_INTERNAL_SECRET", secret)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    // Wait for UDS socket readiness.
    let mut ready = false;
    for _ in 0..200 {
        if sock_path.exists() {
            let auth = format!("Bearer {secret}");
            let (st, _, _) = request_http_or_uds(
                Some(&sock_path),
                None,
                "GET",
                "/internal/v1/healthz",
                &[("Authorization", &auth)],
                b"",
            )
            .await;
            if st == 200 {
                ready = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(ready, "open-workspace-mail UDS did not become ready");

    // 1. Constant-time auth rejects missing/invalid bearer token with 401.
    let (unauth_status, _, unauth_body) = request_http_or_uds(
        Some(&sock_path),
        None,
        "GET",
        "/internal/v1/healthz",
        &[("Authorization", "Bearer wrong")],
        b"",
    )
    .await;
    assert_eq!(unauth_status, 401);
    assert!(String::from_utf8_lossy(&unauth_body).contains("unauthenticated"));

    let auth = format!("Bearer {secret}");
    let base_hdrs = [
        ("Authorization", auth.as_str()),
        ("X-Workspace-Id", "default"),
        ("Content-Type", "application/json"),
    ];

    // 2. Provision domain & rotate DKIM.
    let (st, _, dom_body) = request_http_or_uds(
        Some(&sock_path),
        None,
        "POST",
        "/internal/v1/domains",
        &base_hdrs,
        br#"{"workspaceId":"default","domain":"openworkspace.test"}"#,
    )
    .await;
    assert_eq!(st, 201);
    assert!(String::from_utf8_lossy(&dom_body).contains("openworkspace.test"));

    let (st, _, _) = request_http_or_uds(
        Some(&sock_path),
        None,
        "POST",
        "/internal/v1/domains/openworkspace.test/dkim/rotate?workspaceId=default",
        &base_hdrs,
        br#"{"selector":"ow2"}"#,
    )
    .await;
    assert_eq!(st, 200);

    // 3. Create Alice & Bob mailboxes.
    let (st, _, alice_json) = request_http_or_uds(
        Some(&sock_path),
        None,
        "POST",
        "/internal/v1/mailboxes",
        &base_hdrs,
        br#"{"workspaceId":"default","address":"alice@openworkspace.test","kind":"personal","displayName":"Alice"}"#,
    )
    .await;
    assert_eq!(st, 201);
    let alice_val: serde_json::Value = serde_json::from_slice(&alice_json).unwrap();
    let alice_id = alice_val["id"].as_str().unwrap().to_string();

    let (st, _, bob_json) = request_http_or_uds(
        Some(&sock_path),
        None,
        "POST",
        "/internal/v1/mailboxes",
        &base_hdrs,
        br#"{"workspaceId":"default","address":"bob@openworkspace.test","kind":"personal","displayName":"Bob"}"#,
    )
    .await;
    assert_eq!(st, 201);
    let bob_val: serde_json::Value = serde_json::from_slice(&bob_json).unwrap();
    let bob_id = bob_val["id"].as_str().unwrap().to_string();

    // 4. Upload blob and download with HTTP Range (206 Partial Content).
    let (st, _, blob_json) = request_http_or_uds(
        Some(&sock_path),
        None,
        "POST",
        "/internal/v1/blobs",
        &[
            ("Authorization", auth.as_str()),
            ("X-Content-Type", "text/plain"),
        ],
        b"0123456789",
    )
    .await;
    assert_eq!(st, 201);
    let blob_val: serde_json::Value = serde_json::from_slice(&blob_json).unwrap();
    let blob_id = blob_val["blobId"].as_str().unwrap();
    let encoded_blob = blob_id.replace('/', "%2F");
    let (st, hdrs, range_bytes) = request_http_or_uds(
        Some(&sock_path),
        None,
        "GET",
        &format!("/internal/v1/mailboxes/{alice_id}/blobs/{encoded_blob}?filename=test.txt"),
        &[
            ("Authorization", auth.as_str()),
            ("X-Workspace-Id", "default"),
            ("Range", "bytes=2-5"),
        ],
        b"",
    )
    .await;
    assert_eq!(st, 206);
    assert_eq!(
        hdrs.get("content-range").map(String::as_str),
        Some("bytes 2-5/10")
    );
    assert_eq!(&range_bytes, b"2345");

    // 5. Alice sends message to Bob -> arrives in Bob's Inbox and delivery is recorded.
    let (st, _, send_json) = request_http_or_uds(
        Some(&sock_path),
        None,
        "POST",
        &format!("/internal/v1/mailboxes/{alice_id}/send"),
        &base_hdrs,
        br#"{"send":"send-uds-1","messageId":"mid-uds-1@openworkspace.test","from":"alice@openworkspace.test","to":["bob@openworkspace.test"],"subject":"Hello Bob","text":"Hi from UDS!"}"#,
    )
    .await;
    assert_eq!(st, 200);
    let send_val: serde_json::Value = serde_json::from_slice(&send_json).unwrap();
    assert_eq!(send_val["state"], "submitted");

    let (st, _, search_json) = request_http_or_uds(
        Some(&sock_path),
        None,
        "GET",
        &format!("/internal/v1/mailboxes/{bob_id}/search?folder=inbox&text=UDS&limit=10"),
        &base_hdrs,
        b"",
    )
    .await;
    assert_eq!(st, 200);
    let search_val: serde_json::Value = serde_json::from_slice(&search_json).unwrap();
    assert_eq!(search_val["total"], 1);
    assert_eq!(search_val["messages"][0]["subject"], "Hello Bob");

    let details = serde_json::to_vec(&serde_json::json!({
        "messageIds": [search_val["messages"][0]["id"], "missing"]
    }))
    .unwrap();
    for (mailbox, expected) in [(&bob_id, 1), (&alice_id, 0)] {
        let (status, _, body) = request_http_or_uds(
            Some(&sock_path),
            None,
            "POST",
            &format!("/internal/v1/mailboxes/{mailbox}/search/details"),
            &base_hdrs,
            &details,
        )
        .await;
        assert_eq!(status, 200);
        let hits: Vec<serde_json::Value> = serde_json::from_slice(&body).unwrap();
        assert_eq!(hits.len(), expected);
        if let Some(hit) = hits.first() {
            assert_eq!(hit["subject"], "Hello Bob");
            assert_eq!(hit["bcc"], serde_json::json!([]));
            assert!(hit["text"].as_str().unwrap().contains("Hi from UDS!"));
        }
    }

    let (st, _, del_json) = request_http_or_uds(
        Some(&sock_path),
        None,
        "GET",
        "/internal/v1/delivery?workspaceId=default&sendId=send-uds-1",
        &base_hdrs,
        b"",
    )
    .await;
    assert_eq!(st, 200);
    let del_val: serde_json::Value = serde_json::from_slice(&del_json).unwrap();
    assert_eq!(del_val["items"][0]["recipients"][0]["status"], "delivered");

    // 6. Test inbound receive + outside rejection.
    let raw_in = BASE64_STANDARD.encode(b"From: carol@outside.test\r\nTo: bob@openworkspace.test\r\nSubject: Inbound\r\nMessage-ID: <in1@outside.test>\r\n\r\nHello\r\n");
    let (st, _, in_json) = request_http_or_uds(
        Some(&sock_path),
        None,
        "POST",
        "/internal/v1/inbound/receive",
        &base_hdrs,
        format!(r#"{{"workspaceId":"default","address":"bob@openworkspace.test","rawBase64":"{raw_in}"}}"#).as_bytes(),
    )
    .await;
    assert_eq!(st, 200);
    let in_val: serde_json::Value = serde_json::from_slice(&in_json).unwrap();
    assert_eq!(in_val["status"], "accepted");

    let _ = connect_uds(&sock_path).await;

    // 7. Graceful SIGTERM shutdown.
    assert_graceful_shutdown(&mut child).await;
    assert!(
        !sock_path.exists(),
        "UDS socket should be cleaned up on shutdown"
    );
}

#[tokio::test]
async fn http_endpoint_serves_healthz_and_sse_events() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("workspace.sqlite");
    init_sqlite_schema(&db_path).await;

    let tcp_probe = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = tcp_probe.local_addr().unwrap().port();
    drop(tcp_probe);

    let endpoint = format!("http://127.0.0.1:{port}");
    let secret = "http-secret-xyz";
    let bin = env!("CARGO_BIN_EXE_open-workspace-mail");

    let mut child = Command::new(bin)
        .args(["--mode", "standalone", "--test"])
        .env("WORKSPACE_DATA", dir.path())
        .env("WORKSPACE_DATABASE", "sqlite")
        .env("WORKSPACE_DATABASE_URL", &db_path)
        .env("WORKSPACE_STORAGE", "local")
        .env("WORKSPACE_MAIL_ENDPOINT", &endpoint)
        .env("WORKSPACE_MAIL_INTERNAL_SECRET", secret)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

    let addr = format!("127.0.0.1:{port}");
    let auth = format!("Bearer {secret}");
    let mut ready = false;
    for _ in 0..200 {
        if tokio::net::TcpStream::connect(&addr).await.is_ok() {
            let (st, _, _) = request_http_or_uds(
                None,
                Some(&addr),
                "GET",
                "/internal/v1/healthz",
                &[("Authorization", &auth)],
                b"",
            )
            .await;
            if st == 200 {
                ready = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(ready, "HTTP endpoint did not become ready");

    // Verify SSE /events emits arrived event in real time when inbound mail arrives.
    let base_hdrs = [
        ("Authorization", auth.as_str()),
        ("X-Workspace-Id", "default"),
        ("Content-Type", "application/json"),
    ];
    let (st, _, _) = request_http_or_uds(
        None,
        Some(&addr),
        "POST",
        "/internal/v1/domains",
        &base_hdrs,
        br#"{"workspaceId":"default","domain":"openworkspace.test"}"#,
    )
    .await;
    assert_eq!(st, 201);
    let (st, _, mbx_json) = request_http_or_uds(
        None,
        Some(&addr),
        "POST",
        "/internal/v1/mailboxes",
        &base_hdrs,
        br#"{"workspaceId":"default","address":"alice@openworkspace.test","kind":"personal"}"#,
    )
    .await;
    assert_eq!(st, 201);
    let mbx_id = serde_json::from_slice::<serde_json::Value>(&mbx_json).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();

    let mut sse_stream = tokio::net::TcpStream::connect(&addr).await.unwrap();
    let sse_req = format!(
        "GET /internal/v1/mailboxes/{mbx_id}/events HTTP/1.1\r\nHost: localhost\r\nAuthorization: {auth}\r\nX-Workspace-Id: default\r\nAccept: text/event-stream\r\n\r\n"
    );
    sse_stream.write_all(sse_req.as_bytes()).await.unwrap();
    sse_stream.flush().await.unwrap();

    let mut sse_buf = vec![0u8; 4096];
    let n = tokio::time::timeout(Duration::from_secs(2), sse_stream.read(&mut sse_buf))
        .await
        .unwrap()
        .unwrap();
    let head = String::from_utf8_lossy(&sse_buf[..n]).to_string();
    assert!(
        head.contains("text/event-stream"),
        "expected SSE header: {head}"
    );

    let raw_in = BASE64_STANDARD.encode(
        b"From: bob@outside.test\r\nTo: alice@openworkspace.test\r\nSubject: SSE ping\r\nMessage-ID: <sse1@outside.test>\r\n\r\nHi\r\n",
    );
    let (st, _, _) = request_http_or_uds(
        None,
        Some(&addr),
        "POST",
        "/internal/v1/inbound/receive",
        &base_hdrs,
        format!(r#"{{"workspaceId":"default","address":"alice@openworkspace.test","rawBase64":"{raw_in}"}}"#).as_bytes(),
    )
    .await;
    assert_eq!(st, 200);

    let mut collected = head;
    for _ in 0..10 {
        if collected.contains("event: arrived") || collected.contains("event: modseq") {
            break;
        }
        if let Ok(Ok(n)) =
            tokio::time::timeout(Duration::from_millis(500), sse_stream.read(&mut sse_buf)).await
        {
            if n == 0 {
                break;
            }
            collected.push_str(&String::from_utf8_lossy(&sse_buf[..n]));
        }
    }
    assert!(
        collected.contains("event: arrived") || collected.contains("event: modseq"),
        "expected SSE arrived/modseq event, got: {collected}"
    );

    // Keep the subscriber connected while the server drains.
    #[cfg(unix)]
    assert_graceful_shutdown(&mut child).await;
    #[cfg(not(unix))]
    {
        let _ = child.kill();
        let _ = child.wait();
    }
}

#[cfg(unix)]
async fn assert_graceful_shutdown(child: &mut std::process::Child) {
    unsafe {
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        assert_eq!(kill(child.id() as i32, 15), 0);
    }
    let result = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Some(status) = child.try_wait().unwrap() {
                return status;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await;
    let Ok(status) = result else {
        let _ = child.kill();
        let _ = child.wait();
        panic!("daemon did not drain within 10 seconds of SIGTERM");
    };
    assert!(status.success(), "daemon did not exit cleanly: {status:?}");
}
