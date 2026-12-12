//! Valkey cluster bus (`MailEventSink`, `MxRateLimiter`, and pub/sub subscriber loop).

use crate::resp::{
    build_client_tls_from_paths, cluster_hash_slot, encode_resp_command, parse_cluster_redirect,
    read_resp_frame, BusEndpoint, RespConn, RespValue,
};
use async_trait::async_trait;
use open_workspace_mail_model::bus::{
    arrived_channel, auth_revoked_channel, modseq_channel, mx_rate_key, queue_wake_channel,
    ArrivedEvent, AuthRevokedEvent, ModseqEvent, QueueWakeEvent,
};
use open_workspace_mail_model::events::{LocalMxRateLimiter, MailEventSink, MxRateLimiter};
use open_workspace_mail_model::{ErrorCode, MailError};
use rand::Rng;
use rustls::ClientConfig;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::AsyncWriteExt;
use tokio::sync::{broadcast, mpsc, watch, Mutex, RwLock};
use tracing::{debug, warn};

const RATE_KEY_TTL_SECS: &str = "120";

#[derive(Clone)]
pub struct ClusterBusConfig {
    pub urls: String,
    pub namespace: String,
    pub connect_timeout: Duration,
    pub command_timeout: Duration,
    pub ca_cert_path: Option<PathBuf>,
    pub client_cert_path: Option<PathBuf>,
    pub client_key_path: Option<PathBuf>,
    pub tls_override: Option<Arc<ClientConfig>>,
}

impl fmt::Debug for ClusterBusConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ClusterBusConfig")
            .field("urls", &"[REDACTED]")
            .field("namespace", &self.namespace)
            .field("connect_timeout", &self.connect_timeout)
            .field("command_timeout", &self.command_timeout)
            .field("ca_cert_path", &self.ca_cert_path)
            .field("client_cert_path", &self.client_cert_path)
            .field("client_key_path", &self.client_key_path)
            .finish()
    }
}

impl ClusterBusConfig {
    pub fn from_urls(urls: impl Into<String>) -> Self {
        Self {
            urls: urls.into(),
            namespace: String::new(),
            connect_timeout: Duration::from_secs(5),
            command_timeout: Duration::from_secs(5),
            ca_cert_path: None,
            client_cert_path: None,
            client_key_path: None,
            tls_override: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClusterBusEvent {
    Arrived {
        workspace_id: String,
        event: ArrivedEvent,
    },
    Modseq {
        mailbox_id: String,
        event: ModseqEvent,
    },
    QueueWake(QueueWakeEvent),
    AuthRevoked {
        workspace_id: Option<String>,
        event: AuthRevokedEvent,
    },
}

#[derive(Debug)]
enum SubControl {
    Subscribe(String),
    Unsubscribe(String),
}

struct BusInner {
    seeds: Vec<BusEndpoint>,
    template: BusEndpoint,
    namespace: String,
    is_cluster: bool,
    tls_config: Option<Arc<ClientConfig>>,
    connect_timeout: Duration,
    command_timeout: Duration,
    conns: Mutex<HashMap<String, Arc<Mutex<Option<RespConn>>>>>,
    slots: RwLock<HashMap<u16, String>>,
    desired_channels: StdMutex<HashSet<String>>,
    sub_tx: mpsc::UnboundedSender<SubControl>,
    events_tx: broadcast::Sender<ClusterBusEvent>,
    wake_tx: StdMutex<Option<mpsc::Sender<()>>>,
    cmd_up: AtomicBool,
    sub_up: AtomicBool,
    fallback_limiter: LocalMxRateLimiter,
    shutdown_tx: watch::Sender<bool>,
}

#[derive(Clone)]
pub struct ClusterBus {
    inner: Arc<BusInner>,
}

impl ClusterBus {
    /// Connects to the Valkey standalone or cluster endpoint(s) specified in `config`,
    /// probes `INFO cluster`, starts the background pub/sub loop, and returns the bus handle.
    pub async fn connect(config: ClusterBusConfig) -> Result<Self, MailError> {
        let seeds = BusEndpoint::parse_list(&config.urls)?;
        let tls_config = match config.tls_override {
            Some(cfg) => Some(cfg),
            None => build_client_tls_from_paths(
                config.ca_cert_path.as_deref(),
                config.client_cert_path.as_deref(),
                config.client_key_path.as_deref(),
            )?,
        };

        let mut probe_err: Option<MailError> = None;
        let mut selected: Option<(BusEndpoint, bool)> = None;

        for seed in &seeds {
            match RespConn::connect(seed, tls_config.clone(), config.connect_timeout, false).await {
                Ok(mut conn) => {
                    match conn
                        .command(&["INFO", "cluster"], config.command_timeout)
                        .await
                    {
                        Ok(RespValue::BulkString(Some(bytes))) => {
                            let text = String::from_utf8_lossy(&bytes);
                            let cluster_enabled =
                                text.lines().any(|l| l.trim() == "cluster_enabled:1");
                            selected = Some((seed.clone(), cluster_enabled));
                            break;
                        }
                        Ok(RespValue::SimpleString(s)) => {
                            let cluster_enabled =
                                s.lines().any(|l| l.trim() == "cluster_enabled:1");
                            selected = Some((seed.clone(), cluster_enabled));
                            break;
                        }
                        Ok(RespValue::Error(msg)) => {
                            probe_err = Some(MailError::new(
                                ErrorCode::Unavailable,
                                format!("Bus INFO cluster error: {msg}"),
                            ));
                        }
                        Ok(_) => {
                            selected = Some((seed.clone(), false));
                            break;
                        }
                        Err(e) => probe_err = Some(e),
                    }
                }
                Err(e) => probe_err = Some(e),
            }
        }

        let (template, is_cluster) = selected.ok_or_else(|| {
            probe_err.unwrap_or_else(|| {
                MailError::new(ErrorCode::Unavailable, "No Valkey bus seed answered.")
            })
        })?;

        let (events_tx, _) = broadcast::channel(2048);
        let (sub_tx, sub_rx) = mpsc::unbounded_channel();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let initial_channel = queue_wake_channel(&config.namespace);
        let mut desired = HashSet::new();
        desired.insert(initial_channel);

        let inner = Arc::new(BusInner {
            seeds,
            template,
            namespace: config.namespace,
            is_cluster,
            tls_config,
            connect_timeout: config.connect_timeout,
            command_timeout: config.command_timeout,
            conns: Mutex::new(HashMap::new()),
            slots: RwLock::new(HashMap::new()),
            desired_channels: StdMutex::new(desired),
            sub_tx,
            events_tx,
            wake_tx: StdMutex::new(None),
            cmd_up: AtomicBool::new(true),
            sub_up: AtomicBool::new(false),
            fallback_limiter: LocalMxRateLimiter::new(),
            shutdown_tx,
        });

        let loop_inner = Arc::clone(&inner);
        tokio::spawn(async move {
            run_subscriber_manager(loop_inner, sub_rx, shutdown_rx).await;
        });

        Ok(Self { inner })
    }

    pub fn is_cluster(&self) -> bool {
        self.inner.is_cluster
    }

    pub fn namespace(&self) -> &str {
        &self.inner.namespace
    }

    pub fn is_up(&self) -> bool {
        self.inner.cmd_up.load(Ordering::Relaxed) && self.inner.sub_up.load(Ordering::Relaxed)
    }

    pub fn state_label(&self) -> &'static str {
        if !self.inner.cmd_up.load(Ordering::Relaxed) {
            "down"
        } else if self.inner.is_cluster {
            "valkey-cluster"
        } else {
            "valkey"
        }
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<ClusterBusEvent> {
        self.inner.events_tx.subscribe()
    }

    pub fn attach_queue_wake(&self, wake_tx: mpsc::Sender<()>) {
        if let Ok(mut guard) = self.inner.wake_tx.lock() {
            *guard = Some(wake_tx);
        }
    }

    pub fn ensure_channel(&self, channel: impl Into<String>) {
        let ch = channel.into();
        let inserted = {
            let mut guard = self
                .inner
                .desired_channels
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            guard.insert(ch.clone())
        };
        if inserted {
            let _ = self.inner.sub_tx.send(SubControl::Subscribe(ch));
        }
    }

    pub fn remove_channel(&self, channel: &str) {
        let removed = {
            let mut guard = self
                .inner
                .desired_channels
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            guard.remove(channel)
        };
        if removed {
            let _ = self
                .inner
                .sub_tx
                .send(SubControl::Unsubscribe(channel.to_string()));
        }
    }

    pub fn subscribe_mailbox(&self, mailbox_id: &str) {
        self.ensure_channel(modseq_channel(&self.inner.namespace, mailbox_id));
    }

    pub fn subscribe_workspace(&self, workspace_id: &str) {
        self.ensure_channel(arrived_channel(&self.inner.namespace, workspace_id));
        self.ensure_channel(auth_revoked_channel(&self.inner.namespace, workspace_id));
    }

    pub async fn ping(&self) -> Result<(), MailError> {
        let reply = self.exec_command(None, &["PING"]).await?;
        match reply {
            RespValue::SimpleString(_) | RespValue::BulkString(Some(_)) => Ok(()),
            RespValue::Error(msg) => Err(MailError::new(
                ErrorCode::Unavailable,
                format!("Valkey PING error: {msg}"),
            )),
            _ => Ok(()),
        }
    }

    pub async fn publish_auth_revoked(
        &self,
        workspace_id: &str,
        event: &AuthRevokedEvent,
    ) -> Result<(), MailError> {
        let channel = auth_revoked_channel(&self.inner.namespace, workspace_id);
        let payload = serde_json::to_string(event).map_err(|e| {
            MailError::new(ErrorCode::Internal, format!("JSON serialize failed: {e}"))
        })?;
        self.publish_raw(&channel, &payload).await
    }

    async fn publish_raw(&self, channel: &str, payload: &str) -> Result<(), MailError> {
        let verb = if self.inner.is_cluster {
            "SPUBLISH"
        } else {
            "PUBLISH"
        };
        match self
            .exec_command(Some(channel), &[verb, channel, payload])
            .await
        {
            Ok(RespValue::Error(msg)) => Err(MailError::new(
                ErrorCode::Unavailable,
                format!("{verb} failed: {msg}"),
            )),
            Ok(_) => Ok(()),
            Err(e) => Err(e),
        }
    }

    async fn exec_command(
        &self,
        key_hint: Option<&str>,
        args: &[&str],
    ) -> Result<RespValue, MailError> {
        let mut target_addr = self.pick_addr_for_key(key_hint).await;
        let mut ask_next = false;

        for attempt in 0..4 {
            let conn_holder = self.conn_holder(&target_addr).await;
            let mut guard = conn_holder.lock().await;
            if guard.is_none() {
                let endpoint = self.endpoint_for_addr(&target_addr);
                match RespConn::connect(
                    &endpoint,
                    self.inner.tls_config.clone(),
                    self.inner.connect_timeout,
                    self.inner.is_cluster,
                )
                .await
                {
                    Ok(c) => *guard = Some(c),
                    Err(e) => {
                        self.inner.cmd_up.store(false, Ordering::Relaxed);
                        if attempt == 3 {
                            return Err(e);
                        }
                        target_addr = self.fallback_seed_addr(&target_addr);
                        continue;
                    }
                }
            }

            let conn = guard.as_mut().expect("connected");
            if ask_next {
                ask_next = false;
                if let Err(e) = conn.command(&["ASKING"], self.inner.command_timeout).await {
                    *guard = None;
                    if attempt == 3 {
                        self.inner.cmd_up.store(false, Ordering::Relaxed);
                        return Err(e);
                    }
                    continue;
                }
            }

            match conn.command(args, self.inner.command_timeout).await {
                Ok(RespValue::Error(ref msg)) if self.inner.is_cluster => {
                    if let Some((is_moved, slot, host, port)) = parse_cluster_redirect(msg) {
                        let new_addr = if host.contains(':') && !host.starts_with('[') {
                            format!("[{host}]:{port}")
                        } else {
                            format!("{host}:{port}")
                        };
                        if is_moved {
                            self.inner
                                .slots
                                .write()
                                .await
                                .insert(slot, new_addr.clone());
                        } else {
                            ask_next = true;
                        }
                        target_addr = new_addr;
                        continue;
                    }
                    self.inner.cmd_up.store(true, Ordering::Relaxed);
                    return Ok(RespValue::Error(msg.clone()));
                }
                Ok(val) => {
                    self.inner.cmd_up.store(true, Ordering::Relaxed);
                    return Ok(val);
                }
                Err(e) => {
                    *guard = None;
                    self.inner.cmd_up.store(false, Ordering::Relaxed);
                    if attempt == 3 {
                        return Err(e);
                    }
                    target_addr = self.fallback_seed_addr(&target_addr);
                }
            }
        }

        Err(MailError::new(
            ErrorCode::Unavailable,
            "Valkey bus command retries exhausted.",
        ))
    }

    async fn pick_addr_for_key(&self, key_hint: Option<&str>) -> String {
        if self.inner.is_cluster {
            if let Some(key) = key_hint {
                let slot = cluster_hash_slot(key);
                if let Some(addr) = self.inner.slots.read().await.get(&slot).cloned() {
                    return addr;
                }
            }
        }
        self.inner.template.addr()
    }

    fn fallback_seed_addr(&self, current: &str) -> String {
        for seed in &self.inner.seeds {
            let a = seed.addr();
            if a != current {
                return a;
            }
        }
        self.inner.template.addr()
    }

    fn endpoint_for_addr(&self, addr: &str) -> BusEndpoint {
        for seed in &self.inner.seeds {
            if seed.addr() == addr {
                return seed.clone();
            }
        }
        if let Some((h, p)) = addr.rsplit_once(':') {
            let clean_h = h.trim_start_matches('[').trim_end_matches(']').to_string();
            if let Ok(port) = p.parse::<u16>() {
                return self.inner.template.with_host_port(clean_h, port);
            }
        }
        self.inner.template.clone()
    }

    async fn conn_holder(&self, addr: &str) -> Arc<Mutex<Option<RespConn>>> {
        let mut map = self.inner.conns.lock().await;
        map.entry(addr.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(None)))
            .clone()
    }

    pub fn shutdown(&self) {
        let _ = self.inner.shutdown_tx.send(true);
    }
}

#[async_trait]
impl MailEventSink for ClusterBus {
    async fn publish_arrived(
        &self,
        workspace_id: &str,
        event: &ArrivedEvent,
    ) -> Result<(), MailError> {
        let channel = arrived_channel(&self.inner.namespace, workspace_id);
        let payload = serde_json::to_string(event).map_err(|e| {
            MailError::new(ErrorCode::Internal, format!("JSON serialize failed: {e}"))
        })?;
        self.publish_raw(&channel, &payload).await
    }

    async fn publish_modseq(&self, mailbox_id: &str, event: &ModseqEvent) -> Result<(), MailError> {
        let channel = modseq_channel(&self.inner.namespace, mailbox_id);
        let payload = serde_json::to_string(event).map_err(|e| {
            MailError::new(ErrorCode::Internal, format!("JSON serialize failed: {e}"))
        })?;
        self.publish_raw(&channel, &payload).await
    }

    async fn publish_queue_wake(&self, event: &QueueWakeEvent) -> Result<(), MailError> {
        let channel = queue_wake_channel(&self.inner.namespace);
        let payload = serde_json::to_string(event).map_err(|e| {
            MailError::new(ErrorCode::Internal, format!("JSON serialize failed: {e}"))
        })?;
        self.publish_raw(&channel, &payload).await
    }
}

#[async_trait]
impl MxRateLimiter for ClusterBus {
    async fn acquire_domain_slot(&self, domain: &str, max_per_min: u32) -> Result<bool, MailError> {
        if max_per_min == 0 {
            return Ok(false);
        }
        let clean = domain.trim().to_ascii_lowercase();
        let minute_bucket = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs()
            / 60;
        let key = format!(
            "{}:{minute_bucket}",
            mx_rate_key(&self.inner.namespace, &clean)
        );

        match self.exec_command(Some(&key), &["INCR", &key]).await {
            Ok(RespValue::Integer(count)) => {
                if count <= 1 {
                    let _ = self
                        .exec_command(Some(&key), &["EXPIRE", &key, RATE_KEY_TTL_SECS])
                        .await;
                }
                Ok(count <= max_per_min as i64)
            }
            Ok(RespValue::Error(msg)) => {
                warn!(domain = %clean, error = %msg, "Valkey INCR error; degrading to LocalMxRateLimiter");
                self.inner
                    .fallback_limiter
                    .acquire_domain_slot(&clean, max_per_min)
                    .await
            }
            Ok(_) => {
                self.inner
                    .fallback_limiter
                    .acquire_domain_slot(&clean, max_per_min)
                    .await
            }
            Err(err) => {
                warn!(domain = %clean, error = %err, "Valkey unavailable for MX rate limit; degrading to LocalMxRateLimiter");
                self.inner
                    .fallback_limiter
                    .acquire_domain_slot(&clean, max_per_min)
                    .await
            }
        }
    }
}

async fn run_subscriber_manager(
    inner: Arc<BusInner>,
    mut sub_rx: mpsc::UnboundedReceiver<SubControl>,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut retries = 0u32;
    let sub_verb = if inner.is_cluster {
        "SSUBSCRIBE"
    } else {
        "SUBSCRIBE"
    };
    let unsub_verb = if inner.is_cluster {
        "SUNSUBSCRIBE"
    } else {
        "UNSUBSCRIBE"
    };

    // Track per-shard subscriber connections in cluster mode (and primary in standalone).
    loop {
        if *shutdown.borrow() {
            break;
        }

        let conn_res = RespConn::connect(
            &inner.template,
            inner.tls_config.clone(),
            inner.connect_timeout,
            inner.is_cluster,
        )
        .await;

        let conn = match conn_res {
            Ok(c) => {
                retries = 0;
                c
            }
            Err(e) => {
                inner.sub_up.store(false, Ordering::Relaxed);
                debug!(error = %e, "Valkey subscriber connect failed; retrying");
                let delay = reconnect_delay(retries);
                retries = retries.saturating_add(1);
                tokio::select! {
                    _ = tokio::time::sleep(delay) => {}
                    _ = shutdown.changed() => { if *shutdown.borrow() { break; } }
                }
                continue;
            }
        };

        let (mut reader, mut writer) = conn.into_split();
        let channels: Vec<String> = {
            let guard = inner
                .desired_channels
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            guard.iter().cloned().collect()
        };

        // Drain any stale queued control messages before issuing initial subscribe.
        while sub_rx.try_recv().is_ok() {}

        let (redirect_tx, mut redirect_rx) = mpsc::unbounded_channel::<(bool, u16, String, u16)>();
        let mut shard_tasks: HashMap<String, mpsc::UnboundedSender<SubControl>> = HashMap::new();
        let primary_addr = inner.template.addr();
        let mut init_ok = true;
        if !channels.is_empty() {
            if inner.is_cluster {
                let slots_snapshot = inner.slots.read().await.clone();
                let mut primary_by_slot: BTreeMap<u16, Vec<String>> = BTreeMap::new();
                let mut routed: Vec<(String, String)> = Vec::new();
                for ch in &channels {
                    let slot = cluster_hash_slot(ch);
                    if let Some(addr) = slots_snapshot.get(&slot) {
                        if addr != &primary_addr {
                            routed.push((addr.clone(), ch.clone()));
                            continue;
                        }
                    }
                    primary_by_slot.entry(slot).or_default().push(ch.clone());
                }
                for (addr, ch) in routed {
                    if let Some((host, port)) = parse_host_port(&addr) {
                        let tx = get_or_spawn_shard(
                            &mut shard_tasks,
                            &inner,
                            &shutdown,
                            &redirect_tx,
                            addr,
                            host,
                            port,
                        );
                        let _ = tx.send(SubControl::Subscribe(ch));
                    }
                }
                for (_slot, slot_channels) in primary_by_slot {
                    let mut refs: Vec<&str> = Vec::with_capacity(slot_channels.len() + 1);
                    refs.push(sub_verb);
                    for ch in &slot_channels {
                        refs.push(ch.as_str());
                    }
                    let encoded = encode_resp_command(&refs);
                    if writer.write_all(&encoded).await.is_err() {
                        init_ok = false;
                        break;
                    }
                }
                if init_ok && writer.flush().await.is_err() {
                    init_ok = false;
                }
            } else {
                let mut refs: Vec<&str> = Vec::with_capacity(channels.len() + 1);
                refs.push(sub_verb);
                for ch in &channels {
                    refs.push(ch.as_str());
                }
                let encoded = encode_resp_command(&refs);
                if writer.write_all(&encoded).await.is_err() || writer.flush().await.is_err() {
                    init_ok = false;
                }
            }
        }

        if !init_ok {
            inner.sub_up.store(false, Ordering::Relaxed);
            continue;
        }

        inner.sub_up.store(true, Ordering::Relaxed);
        let mut keepalive = tokio::time::interval(Duration::from_secs(20));
        keepalive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        keepalive.tick().await;

        loop {
            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        inner.sub_up.store(false, Ordering::Relaxed);
                        return;
                    }
                }
                ctrl = sub_rx.recv() => {
                    match ctrl {
                        Some(SubControl::Subscribe(ch)) => {
                            let routed_addr = if inner.is_cluster {
                                let slot = cluster_hash_slot(&ch);
                                inner.slots.read().await.get(&slot).cloned().filter(|a| a != &primary_addr)
                            } else {
                                None
                            };
                            if let Some(addr) = routed_addr {
                                if let Some((host, port)) = parse_host_port(&addr) {
                                    let tx = get_or_spawn_shard(
                                        &mut shard_tasks,
                                        &inner,
                                        &shutdown,
                                        &redirect_tx,
                                        addr,
                                        host,
                                        port,
                                    );
                                    let _ = tx.send(SubControl::Subscribe(ch));
                                    continue;
                                }
                            }
                            let encoded = encode_resp_command(&[sub_verb, &ch]);
                            if writer.write_all(&encoded).await.is_err() || writer.flush().await.is_err() {
                                break;
                            }
                        }
                        Some(SubControl::Unsubscribe(ch)) => {
                            let encoded = encode_resp_command(&[unsub_verb, &ch]);
                            let _ = writer.write_all(&encoded).await;
                            let _ = writer.flush().await;
                            for tx in shard_tasks.values() {
                                let _ = tx.send(SubControl::Unsubscribe(ch.clone()));
                            }
                        }
                        None => return,
                    }
                }
                Some((is_ask, slot, host, port)) = redirect_rx.recv() => {
                    if inner.is_cluster
                        && !handle_cluster_sub_redirect(
                            &inner,
                            &shutdown,
                            &redirect_tx,
                            &mut shard_tasks,
                            &primary_addr,
                            &mut writer,
                            is_ask,
                            slot,
                            host,
                            port,
                        )
                        .await
                    {
                        break;
                    }
                }
                _ = keepalive.tick() => {
                    let encoded = encode_resp_command(&["PING"]);
                    if writer.write_all(&encoded).await.is_err() || writer.flush().await.is_err() {
                        break;
                    }
                }
                frame_res = read_resp_frame(&mut reader) => {
                    match frame_res {
                        Ok(Some(RespValue::Error(msg))) if inner.is_cluster => {
                            if let Some((is_ask, slot, host, port)) = parse_cluster_redirect(&msg) {
                                if !handle_cluster_sub_redirect(
                                    &inner,
                                    &shutdown,
                                    &redirect_tx,
                                    &mut shard_tasks,
                                    &primary_addr,
                                    &mut writer,
                                    is_ask,
                                    slot,
                                    host,
                                    port,
                                ).await {
                                    break;
                                }
                            } else {
                                warn!(error = %msg, "Valkey cluster subscriber error");
                            }
                        }
                        Ok(Some(frame)) => {
                            dispatch_pubsub_frame(&inner, frame);
                        }
                        Ok(None) | Err(_) => {
                            break;
                        }
                    }
                }
            }
        }

        inner.sub_up.store(false, Ordering::Relaxed);
        let delay = reconnect_delay(retries);
        retries = retries.saturating_add(1);
        tokio::select! {
            _ = tokio::time::sleep(delay) => {}
            _ = shutdown.changed() => { if *shutdown.borrow() { break; } }
        }
    }
}

fn format_host_port(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn parse_host_port(addr: &str) -> Option<(String, u16)> {
    let (host_part, port_part) = addr.rsplit_once(':')?;
    let port: u16 = port_part.parse().ok()?;
    let host = host_part
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host_part);
    Some((host.to_string(), port))
}

fn get_or_spawn_shard(
    shard_tasks: &mut HashMap<String, mpsc::UnboundedSender<SubControl>>,
    inner: &Arc<BusInner>,
    shutdown: &watch::Receiver<bool>,
    redirect_tx: &mpsc::UnboundedSender<(bool, u16, String, u16)>,
    addr: String,
    host: String,
    port: u16,
) -> mpsc::UnboundedSender<SubControl> {
    shard_tasks
        .entry(addr)
        .or_insert_with(|| {
            let (tx, rx) = mpsc::unbounded_channel();
            let shard_inner = Arc::clone(inner);
            let shard_ep = inner.template.with_host_port(host, port);
            let shard_sd = shutdown.clone();
            let shard_redir = redirect_tx.clone();
            tokio::spawn(async move {
                run_shard_subscriber(shard_inner, shard_ep, rx, shard_sd, shard_redir).await;
            });
            tx
        })
        .clone()
}

#[allow(clippy::too_many_arguments)]
async fn handle_cluster_sub_redirect<W: tokio::io::AsyncWrite + Unpin>(
    inner: &Arc<BusInner>,
    shutdown: &watch::Receiver<bool>,
    redirect_tx: &mpsc::UnboundedSender<(bool, u16, String, u16)>,
    shard_tasks: &mut HashMap<String, mpsc::UnboundedSender<SubControl>>,
    primary_addr: &str,
    primary_writer: &mut W,
    is_ask: bool,
    slot: u16,
    host: String,
    port: u16,
) -> bool {
    let addr = format_host_port(&host, port);
    if !is_ask {
        inner.slots.write().await.insert(slot, addr.clone());
    }
    let slot_channels: Vec<String> = {
        let guard = inner
            .desired_channels
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        guard
            .iter()
            .filter(|ch| cluster_hash_slot(ch) == slot)
            .cloned()
            .collect()
    };
    if slot_channels.is_empty() {
        return true;
    }
    if addr == primary_addr {
        let mut refs: Vec<&str> = Vec::with_capacity(slot_channels.len() + 1);
        refs.push("SSUBSCRIBE");
        for ch in &slot_channels {
            refs.push(ch.as_str());
        }
        let encoded = encode_resp_command(&refs);
        return primary_writer.write_all(&encoded).await.is_ok()
            && primary_writer.flush().await.is_ok();
    }
    let tx = get_or_spawn_shard(shard_tasks, inner, shutdown, redirect_tx, addr, host, port);
    for ch in slot_channels {
        let _ = tx.send(SubControl::Subscribe(ch));
    }
    true
}

async fn run_shard_subscriber(
    inner: Arc<BusInner>,
    endpoint: BusEndpoint,
    mut rx: mpsc::UnboundedReceiver<SubControl>,
    mut shutdown: watch::Receiver<bool>,
    redirect_tx: mpsc::UnboundedSender<(bool, u16, String, u16)>,
) {
    let mut active_channels: HashSet<String> = HashSet::new();
    let mut retries = 0u32;

    loop {
        if *shutdown.borrow() {
            break;
        }
        let Ok(conn) = RespConn::connect(
            &endpoint,
            inner.tls_config.clone(),
            inner.connect_timeout,
            true,
        )
        .await
        else {
            let delay = reconnect_delay(retries);
            retries = retries.saturating_add(1);
            tokio::select! {
                _ = tokio::time::sleep(delay) => {}
                _ = shutdown.changed() => { if *shutdown.borrow() { break; } }
            }
            continue;
        };
        retries = 0;
        let (mut reader, mut writer) = conn.into_split();

        let mut by_slot: BTreeMap<u16, Vec<String>> = BTreeMap::new();
        for ch in &active_channels {
            by_slot
                .entry(cluster_hash_slot(ch))
                .or_default()
                .push(ch.clone());
        }
        let mut init_ok = true;
        for (_slot, slot_channels) in by_slot {
            let mut refs: Vec<&str> = Vec::with_capacity(slot_channels.len() + 1);
            refs.push("SSUBSCRIBE");
            for ch in &slot_channels {
                refs.push(ch.as_str());
            }
            let encoded = encode_resp_command(&refs);
            if writer.write_all(&encoded).await.is_err() {
                init_ok = false;
                break;
            }
        }
        if !init_ok || writer.flush().await.is_err() {
            let delay = reconnect_delay(retries);
            retries = retries.saturating_add(1);
            tokio::select! {
                _ = tokio::time::sleep(delay) => {}
                _ = shutdown.changed() => { if *shutdown.borrow() { break; } }
            }
            continue;
        }

        loop {
            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() { return; }
                }
                ctrl = rx.recv() => {
                    match ctrl {
                        Some(SubControl::Subscribe(ch)) => {
                            if active_channels.insert(ch.clone()) {
                                let encoded = encode_resp_command(&["SSUBSCRIBE", &ch]);
                                if writer.write_all(&encoded).await.is_err() || writer.flush().await.is_err() {
                                    break;
                                }
                            }
                        }
                        Some(SubControl::Unsubscribe(ch)) => {
                            if active_channels.remove(&ch) {
                                let encoded = encode_resp_command(&["SUNSUBSCRIBE", &ch]);
                                let _ = writer.write_all(&encoded).await;
                                let _ = writer.flush().await;
                            }
                        }
                        None => return,
                    }
                }
                frame_res = read_resp_frame(&mut reader) => {
                    match frame_res {
                        Ok(Some(RespValue::Error(msg))) => {
                            if let Some((is_ask, slot, host, port)) = parse_cluster_redirect(&msg) {
                                active_channels.retain(|ch| cluster_hash_slot(ch) != slot);
                                let _ = redirect_tx.send((is_ask, slot, host, port));
                            } else {
                                warn!(endpoint = %endpoint.addr(), error = %msg, "Valkey shard subscriber error");
                            }
                        }
                        Ok(Some(frame)) => dispatch_pubsub_frame(&inner, frame),
                        Ok(None) | Err(_) => break,
                    }
                }
            }
        }
    }
}

fn dispatch_pubsub_frame(inner: &BusInner, frame: RespValue) {
    let RespValue::Array(Some(items)) = frame else {
        return;
    };
    if items.len() < 3 {
        return;
    }
    let Some(kind) = items[0].as_str() else {
        return;
    };
    if !matches!(kind, "message" | "smessage") {
        return;
    }
    let Some(raw_channel) = items[1].as_str() else {
        return;
    };
    let Some(payload) = items[2].as_str() else {
        return;
    };

    let channel = raw_channel
        .strip_prefix(&inner.namespace)
        .unwrap_or(raw_channel);

    if channel == "workspace.mail.queue:wake" {
        if let Ok(ev) = serde_json::from_str::<QueueWakeEvent>(payload) {
            if let Ok(guard) = inner.wake_tx.lock() {
                if let Some(ref tx) = *guard {
                    let _ = tx.try_send(());
                }
            }
            let _ = inner.events_tx.send(ClusterBusEvent::QueueWake(ev));
        }
        return;
    }

    if let Some(ws) = extract_tag_after(channel, "workspace.mail.arrived:") {
        if let Ok(ev) = serde_json::from_str::<ArrivedEvent>(payload) {
            let _ = inner.events_tx.send(ClusterBusEvent::Arrived {
                workspace_id: ws.to_string(),
                event: ev,
            });
        }
        return;
    }

    if let Some(mbx) = extract_tag_after(channel, "workspace.mail.modseq:") {
        if let Ok(ev) = serde_json::from_str::<ModseqEvent>(payload) {
            let _ = inner.events_tx.send(ClusterBusEvent::Modseq {
                mailbox_id: mbx.to_string(),
                event: ev,
            });
        }
        return;
    }

    if let Some(ws) = extract_tag_after(channel, "workspace.mail.auth.revoked:") {
        if let Ok(ev) = serde_json::from_str::<AuthRevokedEvent>(payload) {
            let _ = inner.events_tx.send(ClusterBusEvent::AuthRevoked {
                workspace_id: Some(ws.to_string()),
                event: ev,
            });
        }
    }
}

fn extract_tag_after<'a>(channel: &'a str, prefix: &str) -> Option<&'a str> {
    let rest = channel.strip_prefix(prefix)?;
    rest.strip_prefix('{')?.strip_suffix('}')
}

fn reconnect_delay(retries: u32) -> Duration {
    let exp = 50u64.saturating_mul(1u64 << retries.min(6)).min(2_000);
    let jitter = rand::thread_rng().gen_range(0..200);
    Duration::from_millis(exp + jitter)
}
