use open_workspace_mail_cluster::resp::{
    cluster_hash_slot, encode_resp_command, read_resp_frame, RespValue,
};
use open_workspace_mail_cluster::{
    load_client_tls_config, load_server_tls_config, ClusterBus, ClusterBusConfig, ClusterBusEvent,
};
use open_workspace_mail_model::bus::{
    ArrivedEvent, AuthRevokedEvent, ModseqEvent, QueueWakeEvent, CLIENT_NAME,
};
use open_workspace_mail_model::events::{MailEventSink, MxRateLimiter};
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::tempdir;
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, mpsc};
use tokio_rustls::TlsAcceptor;

type SlotRouter = Arc<dyn Fn(u16) -> Option<String> + Send + Sync>;

struct MockValkeyState {
    cluster_enabled: bool,
    moved_target: Option<String>,
    slot_router: Option<SlotRouter>,
    seen_commands: Mutex<Vec<Vec<String>>>,
    counters: Mutex<HashMap<String, i64>>,
    expiries: Mutex<HashMap<String, String>>,
    tx_plain: broadcast::Sender<(String, String)>,
    tx_sharded: broadcast::Sender<(String, String)>,
}

async fn start_mock_valkey(
    cluster_enabled: bool,
    moved_target: Option<String>,
    tls: Option<Arc<rustls::ServerConfig>>,
) -> (
    SocketAddr,
    Arc<MockValkeyState>,
    tokio::task::JoinHandle<()>,
) {
    start_mock_valkey_with_router(cluster_enabled, moved_target, None, tls).await
}

async fn start_mock_valkey_with_router(
    cluster_enabled: bool,
    moved_target: Option<String>,
    slot_router: Option<SlotRouter>,
    tls: Option<Arc<rustls::ServerConfig>>,
) -> (
    SocketAddr,
    Arc<MockValkeyState>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx_plain, _) = broadcast::channel(256);
    let (tx_sharded, _) = broadcast::channel(256);
    let state = Arc::new(MockValkeyState {
        cluster_enabled,
        moved_target,
        slot_router,
        seen_commands: Mutex::new(Vec::new()),
        counters: Mutex::new(HashMap::new()),
        expiries: Mutex::new(HashMap::new()),
        tx_plain,
        tx_sharded,
    });

    let state_c = Arc::clone(&state);
    let handle = tokio::spawn(async move {
        let acceptor = tls.map(TlsAcceptor::from);
        loop {
            let Ok((tcp, _)) = listener.accept().await else {
                break;
            };
            let st = Arc::clone(&state_c);
            let acc = acceptor.clone();
            tokio::spawn(async move {
                if let Some(a) = acc {
                    if let Ok(tls_stream) = a.accept(tcp).await {
                        serve_mock_conn(tls_stream, st).await;
                    }
                } else {
                    serve_mock_conn(tcp, st).await;
                }
            });
        }
    });
    (addr, state, handle)
}

async fn serve_mock_conn<S>(stream: S, state: Arc<MockValkeyState>)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let (r, mut w) = tokio::io::split(stream);
    let mut reader = BufReader::new(r);
    let mut plain_subs: HashSet<String> = HashSet::new();
    let mut sharded_subs: HashSet<String> = HashSet::new();
    let mut rx_plain = state.tx_plain.subscribe();
    let mut rx_sharded = state.tx_sharded.subscribe();

    loop {
        tokio::select! {
            frame = read_resp_frame(&mut reader) => {
                let Ok(Some(RespValue::Array(Some(items)))) = frame else {
                    break;
                };
                let args: Vec<String> = items
                    .iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect();
                if args.is_empty() {
                    continue;
                }
                state.seen_commands.lock().unwrap().push(args.clone());
                let cmd = args[0].to_ascii_uppercase();
                match cmd.as_str() {
                    "PING" => {
                        let _ = w.write_all(b"+PONG\r\n").await;
                    }
                    "CLIENT" => {
                        let _ = w.write_all(b"+OK\r\n").await;
                    }
                    "INFO" => {
                        let body = format!(
                            "# Cluster\r\ncluster_enabled:{}\r\n",
                            if state.cluster_enabled { 1 } else { 0 }
                        );
                        let msg = format!("${}\r\n{body}\r\n", body.len());
                        let _ = w.write_all(msg.as_bytes()).await;
                    }
                    "PUBLISH" if args.len() >= 3 => {
                        let _ = state.tx_plain.send((args[1].clone(), args[2].clone()));
                        let _ = w.write_all(b":1\r\n").await;
                    }
                    "SPUBLISH" if args.len() >= 3 => {
                        let slot = cluster_hash_slot(&args[1]);
                        let redirect = state
                            .slot_router
                            .as_ref()
                            .and_then(|r| r(slot))
                            .or_else(|| state.moved_target.clone());
                        if let Some(target) = redirect {
                            let err = format!("-MOVED {slot} {target}\r\n");
                            let _ = w.write_all(err.as_bytes()).await;
                        } else {
                            let _ = state.tx_sharded.send((args[1].clone(), args[2].clone()));
                            let _ = w.write_all(b":1\r\n").await;
                        }
                    }
                    "SUBSCRIBE" => {
                        for ch in args.iter().skip(1) {
                            plain_subs.insert(ch.clone());
                            let ack = encode_resp_command(&["subscribe", ch, "1"]);
                            let _ = w.write_all(&ack).await;
                        }
                    }
                    "SSUBSCRIBE" if args.len() >= 2 => {
                        let first_slot = cluster_hash_slot(&args[1]);
                        let cross_slot = args
                            .iter()
                            .skip(2)
                            .any(|ch| cluster_hash_slot(ch) != first_slot);
                        if cross_slot {
                            let _ = w
                                .write_all(
                                    b"-CROSSSLOT Keys in request don't hash to the same slot\r\n",
                                )
                                .await;
                        } else {
                            let redirect = state
                                .slot_router
                                .as_ref()
                                .and_then(|r| r(first_slot))
                                .or_else(|| state.moved_target.clone());
                            if let Some(target) = redirect {
                                let err = format!("-MOVED {first_slot} {target}\r\n");
                                let _ = w.write_all(err.as_bytes()).await;
                            } else {
                                for ch in args.iter().skip(1) {
                                    sharded_subs.insert(ch.clone());
                                    let ack = encode_resp_command(&["ssubscribe", ch, "1"]);
                                    let _ = w.write_all(&ack).await;
                                }
                            }
                        }
                    }
                    "INCR" if args.len() >= 2 => {
                        let val = {
                            let mut c = state.counters.lock().unwrap();
                            let v = c.entry(args[1].clone()).or_insert(0);
                            *v += 1;
                            *v
                        };
                        let reply = format!(":{val}\r\n");
                        let _ = w.write_all(reply.as_bytes()).await;
                    }
                    "EXPIRE" if args.len() >= 3 => {
                        state.expiries.lock().unwrap().insert(args[1].clone(), args[2].clone());
                        let _ = w.write_all(b":1\r\n").await;
                    }
                    _ => {
                        let _ = w.write_all(b"-ERR unknown command\r\n").await;
                    }
                }
                let _ = w.flush().await;
            }
            msg = rx_plain.recv() => {
                if let Ok((ch, payload)) = msg {
                    if plain_subs.contains(&ch) {
                        let frame = encode_resp_command(&["message", &ch, &payload]);
                        if w.write_all(&frame).await.is_err() || w.flush().await.is_err() {
                            break;
                        }
                    }
                }
            }
            msg = rx_sharded.recv() => {
                if let Ok((ch, payload)) = msg {
                    if sharded_subs.contains(&ch) {
                        let frame = encode_resp_command(&["smessage", &ch, &payload]);
                        if w.write_all(&frame).await.is_err() || w.flush().await.is_err() {
                            break;
                        }
                    }
                }
            }
        }
    }
}

#[tokio::test]
async fn standalone_bus_publishes_subscribes_rate_limits_and_degrades_on_outage() {
    let (addr, state, handle) = start_mock_valkey(false, None, None).await;
    let mut cfg = ClusterBusConfig::from_urls(format!("redis://{addr}"));
    cfg.namespace = "t1:".to_string();

    let bus = ClusterBus::connect(cfg).await.unwrap();
    assert!(!bus.is_cluster());

    let (wake_tx, mut wake_rx) = mpsc::channel(8);
    bus.attach_queue_wake(wake_tx);
    let mut events_rx = bus.subscribe_events();

    bus.subscribe_mailbox("mbx-1");
    bus.subscribe_workspace("ws-1");
    tokio::time::sleep(Duration::from_millis(80)).await;

    bus.publish_queue_wake(&QueueWakeEvent {
        workspace_id: "ws-1".to_string(),
        queue_id: "q-1".to_string(),
        rcpt_domain: "example.com".to_string(),
    })
    .await
    .unwrap();

    bus.publish_modseq(
        "mbx-1",
        &ModseqEvent {
            folder_ids: vec!["f-inbox".to_string()],
            modseq: 12,
        },
    )
    .await
    .unwrap();

    bus.publish_arrived(
        "ws-1",
        &ArrivedEvent {
            mailbox_id: "mbx-1".to_string(),
            address: "alice@example.com".to_string(),
            message_id: "msg-1".to_string(),
            received_at: 1000,
            modseq: 13,
        },
    )
    .await
    .unwrap();

    bus.publish_auth_revoked(
        "ws-1",
        &AuthRevokedEvent {
            user_id: Some("u-1".to_string()),
            mailbox_id: None,
            reason: "revoked".to_string(),
        },
    )
    .await
    .unwrap();

    // Verify queue wake fired on mpsc channel.
    tokio::time::timeout(Duration::from_secs(2), wake_rx.recv())
        .await
        .expect("wake_rx timed out")
        .expect("wake_rx closed");

    let mut seen_modseq = false;
    let mut seen_arrived = false;
    let mut seen_revoked = false;
    for _ in 0..8 {
        if seen_modseq && seen_arrived && seen_revoked {
            break;
        }
        match tokio::time::timeout(Duration::from_secs(2), events_rx.recv()).await {
            Ok(Ok(ClusterBusEvent::Modseq { mailbox_id, event })) => {
                assert_eq!(mailbox_id, "mbx-1");
                assert_eq!(event.modseq, 12);
                seen_modseq = true;
            }
            Ok(Ok(ClusterBusEvent::Arrived {
                workspace_id,
                event,
            })) => {
                assert_eq!(workspace_id, "ws-1");
                assert_eq!(event.message_id, "msg-1");
                seen_arrived = true;
            }
            Ok(Ok(ClusterBusEvent::AuthRevoked {
                workspace_id,
                event,
            })) => {
                assert_eq!(workspace_id.as_deref(), Some("ws-1"));
                assert_eq!(event.reason, "revoked");
                seen_revoked = true;
            }
            Ok(Ok(ClusterBusEvent::QueueWake(_))) => {}
            other => panic!("unexpected event: {other:?}"),
        }
    }
    assert!(seen_modseq && seen_arrived && seen_revoked);

    // Verify CLIENT SETNAME open-workspace-mail was sent.
    {
        let cmds = state.seen_commands.lock().unwrap();
        assert!(cmds.iter().any(|c| {
            c.len() >= 3
                && c[0].eq_ignore_ascii_case("CLIENT")
                && c[1].eq_ignore_ascii_case("SETNAME")
                && c[2] == CLIENT_NAME
        }));
    }

    // Verify INCR + EXPIRE 120s rate limiting.
    assert!(bus.acquire_domain_slot("gmail.com", 2).await.unwrap());
    assert!(bus.acquire_domain_slot("gmail.com", 2).await.unwrap());
    assert!(!bus.acquire_domain_slot("gmail.com", 2).await.unwrap());
    {
        let exp = state.expiries.lock().unwrap();
        assert!(exp.values().any(|ttl| ttl == "120"));
    }

    // Simulate Valkey outage: MxRateLimiter must gracefully degrade to LocalMxRateLimiter.
    handle.abort();
    assert!(bus.acquire_domain_slot("fallback.test", 1).await.unwrap());
    assert!(!bus.acquire_domain_slot("fallback.test", 1).await.unwrap());

    bus.shutdown();
}

#[tokio::test]
async fn cluster_bus_uses_spublish_ssubscribe_and_follows_moved_redirects() {
    // Shard node (target of MOVED)
    let (shard_addr, shard_state, shard_handle) = start_mock_valkey(true, None, None).await;
    // Coordinator node that redirects SPUBLISH / SSUBSCRIBE to shard_addr
    let (coord_addr, _coord_state, coord_handle) =
        start_mock_valkey(true, Some(shard_addr.to_string()), None).await;

    let bus = ClusterBus::connect(ClusterBusConfig::from_urls(format!("redis://{coord_addr}")))
        .await
        .unwrap();
    assert!(bus.is_cluster());

    let mut events_rx = bus.subscribe_events();
    bus.subscribe_mailbox("mbx-cluster");
    tokio::time::sleep(Duration::from_millis(120)).await;

    bus.publish_modseq(
        "mbx-cluster",
        &ModseqEvent {
            folder_ids: vec!["f-1".to_string()],
            modseq: 99,
        },
    )
    .await
    .unwrap();

    let ev = tokio::time::timeout(Duration::from_secs(2), events_rx.recv())
        .await
        .expect("timeout waiting for cluster modseq")
        .unwrap();
    match ev {
        ClusterBusEvent::Modseq { mailbox_id, event } => {
            assert_eq!(mailbox_id, "mbx-cluster");
            assert_eq!(event.modseq, 99);
        }
        other => panic!("expected Modseq, got {other:?}"),
    }

    let shard_cmds = shard_state.seen_commands.lock().unwrap();
    assert!(shard_cmds
        .iter()
        .any(|c| c[0].eq_ignore_ascii_case("SPUBLISH")));
    assert!(shard_cmds
        .iter()
        .any(|c| c[0].eq_ignore_ascii_case("SSUBSCRIBE")));

    bus.shutdown();
    shard_handle.abort();
    coord_handle.abort();
}

#[tokio::test]
async fn cluster_mtls_loaders_work_over_rediss() {
    let dir = tempdir().unwrap();

    // Generate cluster CA + server + client certificates using rcgen.
    let mut ca_params = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
    ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    let ca_key = rcgen::KeyPair::generate().unwrap();
    let ca_cert = ca_params.self_signed(&ca_key).unwrap();

    let srv_params = rcgen::CertificateParams::new(vec!["localhost".to_string()]).unwrap();
    let srv_key = rcgen::KeyPair::generate().unwrap();
    let srv_cert = srv_params.signed_by(&srv_key, &ca_cert, &ca_key).unwrap();

    let cli_params = rcgen::CertificateParams::new(vec!["mail-node-1".to_string()]).unwrap();
    let cli_key = rcgen::KeyPair::generate().unwrap();
    let cli_cert = cli_params.signed_by(&cli_key, &ca_cert, &ca_key).unwrap();

    let ca_path = dir.path().join("ca.pem");
    let srv_cert_path = dir.path().join("server.pem");
    let srv_key_path = dir.path().join("server.key");
    let cli_cert_path = dir.path().join("client.pem");
    let cli_key_path = dir.path().join("client.key");

    std::fs::write(&ca_path, ca_cert.pem()).unwrap();
    std::fs::write(&srv_cert_path, srv_cert.pem()).unwrap();
    std::fs::write(&srv_key_path, srv_key.serialize_pem()).unwrap();
    std::fs::write(&cli_cert_path, cli_cert.pem()).unwrap();
    std::fs::write(&cli_key_path, cli_key.serialize_pem()).unwrap();

    let server_tls = load_server_tls_config(&srv_cert_path, &srv_key_path, Some(&ca_path)).unwrap();
    let client_tls =
        load_client_tls_config(Some(&ca_path), Some(&cli_cert_path), Some(&cli_key_path)).unwrap();

    let (addr, _state, handle) = start_mock_valkey(false, None, Some(server_tls)).await;
    let mut cfg = ClusterBusConfig::from_urls(format!("rediss://localhost:{}", addr.port()));
    cfg.tls_override = Some(client_tls);

    let bus = ClusterBus::connect(cfg).await.unwrap();
    bus.ping().await.unwrap();
    bus.shutdown();
    handle.abort();
}

#[tokio::test]
async fn cluster_bus_multi_shard_ssubscribe_avoids_crossslot_and_routes_moved_per_slot() {
    use open_workspace_mail_model::bus::modseq_channel;

    // Pick three mailbox IDs: one in <8192 (shard A) and two in >=8192 (shard B).
    let mut mbx_low = None;
    let mut mbx_high = None;
    let mut mbx_high_reroute = None;
    for i in 0..400 {
        let id = format!("mbx-shard-{i}");
        let ch = modseq_channel("", &id);
        let slot = cluster_hash_slot(&ch);
        if slot < 8192 && mbx_low.is_none() {
            mbx_low = Some((id, ch, slot));
        } else if slot >= 8192 && mbx_high.is_none() {
            mbx_high = Some((id, ch, slot));
        } else if slot >= 8192
            && mbx_high.as_ref().is_some_and(|(_, _, s)| *s != slot)
            && mbx_high_reroute.is_none()
        {
            mbx_high_reroute = Some((id, ch, slot));
        }
        if mbx_low.is_some() && mbx_high.is_some() && mbx_high_reroute.is_some() {
            break;
        }
    }
    let (id_low, ch_low, slot_low) = mbx_low.expect("mbx_low");
    let (id_high, ch_high, slot_high) = mbx_high.expect("mbx_high");
    let (id_high2, ch_high2, slot_high2) = mbx_high_reroute.expect("mbx_high_reroute");
    assert_ne!(slot_low, slot_high);
    assert_ne!(slot_high, slot_high2);

    // Shard A owns <8192 and redirects >=8192 to Shard B; Shard B owns >=8192.
    let shard_b_addr_cell: Arc<std::sync::OnceLock<String>> = Arc::new(std::sync::OnceLock::new());
    let shard_a_addr_cell: Arc<std::sync::OnceLock<String>> = Arc::new(std::sync::OnceLock::new());

    let b_cell_for_a = Arc::clone(&shard_b_addr_cell);
    let shard_a_router: SlotRouter = Arc::new(move |slot| {
        if slot < 8192 {
            None
        } else {
            b_cell_for_a.get().cloned()
        }
    });
    let a_cell_for_b = Arc::clone(&shard_a_addr_cell);
    let shard_b_router: SlotRouter = Arc::new(move |slot| {
        if slot >= 8192 {
            None
        } else {
            a_cell_for_b.get().cloned()
        }
    });

    let (shard_a_addr, shard_a_state, shard_a_handle) =
        start_mock_valkey_with_router(true, None, Some(shard_a_router), None).await;
    let (shard_b_addr, shard_b_state, shard_b_handle) =
        start_mock_valkey_with_router(true, None, Some(shard_b_router), None).await;
    let _ = shard_a_addr_cell.set(shard_a_addr.to_string());
    let _ = shard_b_addr_cell.set(shard_b_addr.to_string());

    // Coordinator routes slot_high -> shard B, and slot_low / slot_high2 -> shard A
    // (so slot_high2 tests a secondary shard-to-shard MOVED redirect from shard A -> shard B).
    let coord_a = shard_a_addr.to_string();
    let coord_b = shard_b_addr.to_string();
    let coord_router: SlotRouter = Arc::new(move |slot| {
        if slot < 8192 || slot == slot_high2 {
            Some(coord_a.clone())
        } else {
            Some(coord_b.clone())
        }
    });
    let (coord_addr, coord_state, coord_handle) =
        start_mock_valkey_with_router(true, None, Some(coord_router), None).await;

    let bus = ClusterBus::connect(ClusterBusConfig::from_urls(format!("redis://{coord_addr}")))
        .await
        .unwrap();
    assert!(bus.is_cluster());

    let mut events_rx = bus.subscribe_events();
    bus.subscribe_mailbox(&id_low);
    bus.subscribe_mailbox(&id_high);
    bus.subscribe_mailbox(&id_high2);
    tokio::time::sleep(Duration::from_millis(200)).await;

    // Publish to all three mailboxes across shards and verify all arrive.
    bus.publish_modseq(
        &id_low,
        &ModseqEvent {
            folder_ids: vec!["f-low".to_string()],
            modseq: 101,
        },
    )
    .await
    .unwrap();
    bus.publish_modseq(
        &id_high,
        &ModseqEvent {
            folder_ids: vec!["f-high".to_string()],
            modseq: 202,
        },
    )
    .await
    .unwrap();
    bus.publish_modseq(
        &id_high2,
        &ModseqEvent {
            folder_ids: vec!["f-high2".to_string()],
            modseq: 303,
        },
    )
    .await
    .unwrap();

    let mut got_low = false;
    let mut got_high = false;
    let mut got_high2 = false;
    for _ in 0..6 {
        if got_low && got_high && got_high2 {
            break;
        }
        let ev = tokio::time::timeout(Duration::from_secs(2), events_rx.recv())
            .await
            .expect("timeout waiting for cross-shard modseq")
            .unwrap();
        match ev {
            ClusterBusEvent::Modseq { mailbox_id, event } if mailbox_id == id_low => {
                assert_eq!(event.modseq, 101);
                got_low = true;
            }
            ClusterBusEvent::Modseq { mailbox_id, event } if mailbox_id == id_high => {
                assert_eq!(event.modseq, 202);
                got_high = true;
            }
            ClusterBusEvent::Modseq { mailbox_id, event } if mailbox_id == id_high2 => {
                assert_eq!(event.modseq, 303);
                got_high2 = true;
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }
    assert!(got_low && got_high && got_high2);

    coord_handle.abort();
    // Verify no SSUBSCRIBE command anywhere mixed different hash slots.
    for state in [&coord_state, &shard_a_state, &shard_b_state] {
        let cmds = state.seen_commands.lock().unwrap();
        for cmd in cmds.iter() {
            if cmd[0].eq_ignore_ascii_case("SSUBSCRIBE") && cmd.len() > 2 {
                let s0 = cluster_hash_slot(&cmd[1]);
                for ch in cmd.iter().skip(2) {
                    assert_eq!(
                        cluster_hash_slot(ch),
                        s0,
                        "SSUBSCRIBE mixed different hash slots: {cmd:?}"
                    );
                }
            }
        }
    }
    {
        let a_cmds = shard_a_state.seen_commands.lock().unwrap();
        assert!(a_cmds
            .iter()
            .any(|c| c[0].eq_ignore_ascii_case("SSUBSCRIBE") && c.contains(&ch_low)));
        assert!(!a_cmds
            .iter()
            .any(|c| c[0].eq_ignore_ascii_case("SSUBSCRIBE") && c.contains(&ch_high)));
    }
    {
        let b_cmds = shard_b_state.seen_commands.lock().unwrap();
        assert!(b_cmds
            .iter()
            .any(|c| c[0].eq_ignore_ascii_case("SSUBSCRIBE") && c.contains(&ch_high)));
        assert!(b_cmds
            .iter()
            .any(|c| c[0].eq_ignore_ascii_case("SSUBSCRIBE") && c.contains(&ch_high2)));
        assert!(!b_cmds
            .iter()
            .any(|c| c[0].eq_ignore_ascii_case("SSUBSCRIBE") && c.contains(&ch_low)));
    }

    bus.shutdown();
    shard_a_handle.abort();
    shard_b_handle.abort();
}
