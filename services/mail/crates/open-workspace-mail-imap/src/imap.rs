use crate::auth::{
    auth_transport_allowed, parse_sasl_oauthbearer, parse_sasl_plain, AuthSession, MaybeTlsStream,
};
use crate::imap_mime::{
    build_body_structure, build_envelope, bytes_to_nstring, extract_body_section, str_to_istring,
};
use crate::{MailboxSignal, SHARED_NAMESPACE_PREFIX};
use chrono::{DateTime as ChronoDateTime, Datelike, FixedOffset, TimeZone, Utc};
use encodify::utf7;
use imap_codec::encode::Encoder;
use imap_codec::fragmentizer::{
    DecodeMessageError, FragmentInfo, Fragmentizer, LiteralAnnouncement,
};
use imap_codec::imap_types::auth::{AuthMechanism, AuthenticateData};
use imap_codec::imap_types::command::{CommandBody, FetchModifier, StoreModifier};
use imap_codec::imap_types::core::{LiteralMode, QuotedChar, Tag, Vec1};
use imap_codec::imap_types::datetime::DateTime as ImapDateTime;
use imap_codec::imap_types::extensions::binary::LiteralOrLiteral8;
use imap_codec::imap_types::extensions::enable::CapabilityEnable;
use imap_codec::imap_types::extensions::namespace::Namespace;
use imap_codec::imap_types::extensions::uidplus::{UidElement, UidSet};
use imap_codec::imap_types::fetch::{
    MacroOrMessageDataItemNames, MessageDataItem, MessageDataItemName,
};
use imap_codec::imap_types::flag::{
    Flag, FlagFetch, FlagNameAttribute, FlagPerm, StoreResponse, StoreType,
};
use imap_codec::imap_types::mailbox::Mailbox;
use imap_codec::imap_types::response::{
    Capability, Code, CodeOther, CommandContinuationRequest, Data, Greeting, Response, Status,
};
use imap_codec::imap_types::search::SearchKey;
use imap_codec::imap_types::sequence::{Sequence, SequenceSet};
use imap_codec::imap_types::status::{StatusDataItem, StatusDataItemName};
use imap_codec::imap_types::IntoStatic;
use imap_codec::{
    AuthenticateDataCodec, CommandCodec, GreetingCodec, IdleDoneCodec, ResponseCodec,
};
use mail_parser::MessageParser;
use open_workspace_mail_mime::{parse_rfc5322, MimeLimits};
use open_workspace_mail_model::api::{CreateFolderRequest, FolderRecord, RenameFolderRequest};
use open_workspace_mail_model::gateway::GatewayClient;
use open_workspace_mail_model::{
    AuthorizedMailbox, FolderRole, GatewayAuthRequest, MailboxKind, MailboxStatus,
};
use open_workspace_mail_store::{
    FlagOp, ImapFlagUpdate, ImapMessageMeta, IngestMessageInput, MailStore,
};
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::net::SocketAddr;
use std::num::{NonZeroU32, NonZeroU64};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, watch};
use tokio_rustls::TlsAcceptor;
use tracing::{debug, warn};

#[derive(Clone)]
pub struct ImapConfig {
    pub tls_bind: Option<SocketAddr>,
    pub starttls_bind: Option<SocketAddr>,
    pub tls: Arc<rustls::ServerConfig>,
    pub max_idle_connections_per_mailbox: usize,
    pub max_message_bytes: usize,
    pub idle_poll_interval: Duration,
    pub reauth_interval: Duration,
    pub allow_plain_over_loopback_in_test: bool,
}

impl fmt::Debug for ImapConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ImapConfig")
            .field("tls_bind", &self.tls_bind)
            .field("starttls_bind", &self.starttls_bind)
            .field(
                "max_idle_connections_per_mailbox",
                &self.max_idle_connections_per_mailbox,
            )
            .field("max_message_bytes", &self.max_message_bytes)
            .field("idle_poll_interval", &self.idle_poll_interval)
            .field("reauth_interval", &self.reauth_interval)
            .field(
                "allow_plain_over_loopback_in_test",
                &self.allow_plain_over_loopback_in_test,
            )
            .finish()
    }
}

type DeletedFlagsMap = Arc<Mutex<HashMap<(String, String), HashSet<i64>>>>;

pub struct ImapServer {
    config: ImapConfig,
    store: Arc<MailStore>,
    gateway: Arc<dyn GatewayClient>,
    signal_tx: broadcast::Sender<MailboxSignal>,
    idle_counts: Arc<Mutex<HashMap<String, usize>>>,
    deleted_flags: DeletedFlagsMap,
}

impl ImapServer {
    pub fn new(
        config: ImapConfig,
        store: Arc<MailStore>,
        gateway: Arc<dyn GatewayClient>,
        signal_tx: broadcast::Sender<MailboxSignal>,
    ) -> Self {
        Self {
            config,
            store,
            gateway,
            signal_tx,
            idle_counts: Arc::new(Mutex::new(HashMap::new())),
            deleted_flags: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub async fn serve(self, shutdown: watch::Receiver<bool>) -> std::io::Result<()> {
        let tls_listener = match self.config.tls_bind {
            Some(addr) => Some(TcpListener::bind(addr).await?),
            None => None,
        };
        let starttls_listener = match self.config.starttls_bind {
            Some(addr) => Some(TcpListener::bind(addr).await?),
            None => None,
        };
        self.serve_listeners(tls_listener, starttls_listener, shutdown)
            .await
    }

    pub async fn serve_listeners(
        self,
        tls_listener: Option<TcpListener>,
        starttls_listener: Option<TcpListener>,
        mut shutdown: watch::Receiver<bool>,
    ) -> std::io::Result<()> {
        let server = Arc::new(self);
        let tls_acceptor = TlsAcceptor::from(server.config.tls.clone());
        let mut tasks = Vec::new();

        if let Some(listener) = tls_listener {
            let srv = server.clone();
            let acc = tls_acceptor.clone();
            let mut sd = shutdown.clone();
            tasks.push(tokio::spawn(async move {
                loop {
                    tokio::select! {
                        res = listener.accept() => {
                            match res {
                                Ok((stream, peer)) => {
                                    let srv_c = srv.clone();
                                    let acc_c = acc.clone();
                                    let sd_c = sd.clone();
                                    tokio::spawn(async move {
                                        match acc_c.accept(stream).await {
                                            Ok(tls_stream) => {
                                                if let Err(err) = srv_c.handle_connection(MaybeTlsStream::Tls(Box::new(tls_stream)), peer, acc_c, sd_c).await {
                                                    debug!(%peer, error = %err, "IMAPS session ended");
                                                }
                                            }
                                            Err(err) => {
                                                debug!(%peer, error = %err, "IMAPS TLS handshake failed");
                                            }
                                        }
                                    });
                                }
                                Err(err) => {
                                    warn!(error = %err, "IMAPS accept failed");
                                }
                            }
                        }
                        _ = sd.changed() => {
                            if *sd.borrow() {
                                break;
                            }
                        }
                    }
                }
            }));
        }

        if let Some(listener) = starttls_listener {
            let srv = server.clone();
            let acc = tls_acceptor.clone();
            let mut sd = shutdown.clone();
            tasks.push(tokio::spawn(async move {
                loop {
                    tokio::select! {
                        res = listener.accept() => {
                            match res {
                                Ok((stream, peer)) => {
                                    let srv_c = srv.clone();
                                    let acc_c = acc.clone();
                                    let sd_c = sd.clone();
                                    tokio::spawn(async move {
                                        if let Err(err) = srv_c.handle_connection(MaybeTlsStream::Plain(stream), peer, acc_c, sd_c).await {
                                            debug!(%peer, error = %err, "IMAP STARTTLS session ended");
                                        }
                                    });
                                }
                                Err(err) => {
                                    warn!(error = %err, "IMAP STARTTLS accept failed");
                                }
                            }
                        }
                        _ = sd.changed() => {
                            if *sd.borrow() {
                                break;
                            }
                        }
                    }
                }
            }));
        }

        while !*shutdown.borrow() {
            if shutdown.changed().await.is_err() {
                break;
            }
        }
        for t in tasks {
            let _ = t.await;
        }
        Ok(())
    }

    async fn handle_connection(
        &self,
        mut stream: MaybeTlsStream,
        peer: SocketAddr,
        tls_acceptor: TlsAcceptor,
        mut shutdown: watch::Receiver<bool>,
    ) -> std::io::Result<()> {
        let peer_ip = peer.ip().to_string();
        let mut signal_rx = self.signal_tx.subscribe();
        let mut fragmentizer = Fragmentizer::new((self.config.max_message_bytes + 65_536) as u32);
        let mut read_buf = [0u8; 8192];

        let caps = build_capabilities(
            stream.is_tls(),
            self.config.allow_plain_over_loopback_in_test && peer.ip().is_loopback(),
        );
        let greeting = Greeting::ok(
            Some(Code::Capability(caps)),
            "Open Workspace IMAP4rev1 ready",
        )
        .unwrap();
        write_greeting(&mut stream, &greeting).await?;

        let mut session: Option<AuthSession> = None;
        let mut selected: Option<SelectedFolder> = None;
        let mut condstore_enabled = false;
        let mut subscriptions: HashSet<String> = HashSet::new();

        let mut reauth_tick = tokio::time::interval(self.config.reauth_interval);
        reauth_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        reauth_tick.tick().await;

        'conn: loop {
            if *shutdown.borrow() {
                let _ = write_response(
                    &mut stream,
                    &Response::Status(Status::bye(None, "Server shutting down").unwrap()),
                )
                .await;
                break 'conn;
            }

            let cmd = loop {
                if let Some(fragment_info) = fragmentizer.progress() {
                    if let FragmentInfo::Line {
                        announcement: Some(LiteralAnnouncement { mode, length }),
                        ..
                    } = fragment_info
                    {
                        match mode {
                            LiteralMode::Sync => {
                                if (length as usize) <= self.config.max_message_bytes {
                                    let cont = Response::CommandContinuationRequest(
                                        CommandContinuationRequest::basic(
                                            None,
                                            "Ready for literal data",
                                        )
                                        .unwrap(),
                                    );
                                    write_response(&mut stream, &cont).await?;
                                } else if let Some(tag) = fragmentizer.decode_tag() {
                                    let resp = Response::Status(
                                        Status::no(
                                            Some(tag.into_static()),
                                            Some(Code::TooBig),
                                            "Literal exceeds maximum message size",
                                        )
                                        .unwrap(),
                                    );
                                    write_response(&mut stream, &resp).await?;
                                    fragmentizer.skip_message();
                                    continue;
                                } else {
                                    fragmentizer.poison_message();
                                }
                            }
                            LiteralMode::NonSync => {
                                if (length as usize) > self.config.max_message_bytes {
                                    fragmentizer.poison_message();
                                }
                            }
                        }
                    }
                    if !fragmentizer.is_message_complete() {
                        continue;
                    }

                    match fragmentizer.decode_message(&CommandCodec::default()) {
                        Ok(cmd) => break cmd.into_static(),
                        Err(err) => {
                            let tag_opt = fragmentizer.decode_tag().map(|t| t.into_static());
                            let resp = match err {
                                DecodeMessageError::MessageTooLong { .. } => Response::Status(
                                    Status::no(
                                        tag_opt,
                                        Some(Code::TooBig),
                                        "Command literal exceeds maximum message size",
                                    )
                                    .unwrap(),
                                ),
                                _ => Response::Status(
                                    Status::bad(tag_opt, None, "Malformed IMAP command").unwrap(),
                                ),
                            };
                            write_response(&mut stream, &resp).await?;
                            continue;
                        }
                    }
                }

                tokio::select! {
                    n = stream.read(&mut read_buf) => {
                        let n = n?;
                        if n == 0 {
                            break 'conn;
                        }
                        fragmentizer.enqueue_bytes(&read_buf[..n]);
                    }
                    sig = signal_rx.recv() => {
                        if let Ok(sig) = sig {
                            if let Some(ref auth) = session {
                                if auth.matches_revoked(&sig) {
                                    let _ = write_response(
                                        &mut stream,
                                        &Response::Status(Status::bye(None, "Authorization revoked").unwrap()),
                                    ).await;
                                    break 'conn;
                                }
                            }
                        }
                    }
                    _ = reauth_tick.tick() => {
                        if let Some(ref mut auth) = session {
                            match auth.revalidate(self.gateway.as_ref(), "imap", &peer_ip).await {
                                Ok(true) => {}
                                Ok(false) | Err(_) => {
                                    let _ = write_response(
                                        &mut stream,
                                        &Response::Status(Status::bye(None, "Session authorization revoked").unwrap()),
                                    ).await;
                                    break 'conn;
                                }
                            }
                        }
                    }
                    _ = shutdown.changed() => {
                        if *shutdown.borrow() {
                            let _ = write_response(
                                &mut stream,
                                &Response::Status(Status::bye(None, "Server shutting down").unwrap()),
                            ).await;
                            break 'conn;
                        }
                    }
                }
            };

            let tag = cmd.tag;
            match cmd.body {
                CommandBody::Capability => {
                    let caps = build_capabilities(
                        stream.is_tls(),
                        self.config.allow_plain_over_loopback_in_test && peer.ip().is_loopback(),
                    );
                    write_response(&mut stream, &Response::Data(Data::Capability(caps))).await?;
                    write_ok(&mut stream, tag, None, "CAPABILITY completed").await?;
                }
                CommandBody::Noop => {
                    if let Some(ref mut sel) = selected {
                        self.sync_selected(&mut stream, sel, true).await?;
                    }
                    write_ok(&mut stream, tag, None, "NOOP completed").await?;
                }
                CommandBody::Logout => {
                    write_response(
                        &mut stream,
                        &Response::Status(
                            Status::bye(None, "Open Workspace IMAP4rev1 logging out").unwrap(),
                        ),
                    )
                    .await?;
                    write_ok(&mut stream, tag, None, "LOGOUT completed").await?;
                    break 'conn;
                }
                CommandBody::StartTLS => {
                    if stream.is_tls() {
                        write_bad(&mut stream, tag, None, "TLS already active").await?;
                        continue;
                    }
                    write_ok(&mut stream, tag, None, "Begin TLS negotiation now").await?;
                    let tcp = match stream.into_plain() {
                        Some(t) => t,
                        None => break 'conn,
                    };
                    let tls_stream = tls_acceptor
                        .accept(tcp)
                        .await
                        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
                    stream = MaybeTlsStream::Tls(Box::new(tls_stream));
                    // Discard any buffered pre-TLS bytes to prevent STARTTLS command injection.
                    fragmentizer =
                        Fragmentizer::new((self.config.max_message_bytes + 65_536) as u32);
                }
                CommandBody::Id { .. } => {
                    let params = vec![
                        (
                            str_to_istring("name"),
                            bytes_to_nstring(b"open-workspace-mail"),
                        ),
                        (str_to_istring("version"), bytes_to_nstring(b"0.1.0")),
                        (
                            str_to_istring("vendor"),
                            bytes_to_nstring(b"Open Workspace"),
                        ),
                    ];
                    write_response(
                        &mut stream,
                        &Response::Data(Data::Id {
                            parameters: Some(params),
                        }),
                    )
                    .await?;
                    write_ok(&mut stream, tag, None, "ID completed").await?;
                }
                CommandBody::Login { username, password } => {
                    if !auth_transport_allowed(
                        stream.is_tls(),
                        peer,
                        self.config.allow_plain_over_loopback_in_test,
                    ) {
                        write_no(
                            &mut stream,
                            tag,
                            Some(privacy_required_code()),
                            "TLS required before authentication",
                        )
                        .await?;
                        continue;
                    }
                    let user_str = String::from_utf8_lossy(username.as_ref()).into_owned();
                    let pass_str =
                        String::from_utf8_lossy(password.declassify().as_ref()).into_owned();
                    match self
                        .authenticate_user(user_str, "password", pass_str, &peer_ip)
                        .await
                    {
                        Ok(auth_sess) => {
                            let caps = build_capabilities(true, true);
                            session = Some(auth_sess);
                            selected = None;
                            write_ok(
                                &mut stream,
                                tag,
                                Some(Code::Capability(caps)),
                                "LOGIN completed",
                            )
                            .await?;
                        }
                        Err(reason) => {
                            write_no(&mut stream, tag, Some(auth_failed_code()), &reason).await?;
                        }
                    }
                }
                CommandBody::Authenticate {
                    mechanism,
                    initial_response,
                } => {
                    if !auth_transport_allowed(
                        stream.is_tls(),
                        peer,
                        self.config.allow_plain_over_loopback_in_test,
                    ) {
                        write_no(
                            &mut stream,
                            tag,
                            Some(privacy_required_code()),
                            "TLS required before authentication",
                        )
                        .await?;
                        continue;
                    }
                    let mech_kind = match mechanism {
                        AuthMechanism::Plain => "plain",
                        AuthMechanism::OAuthBearer => "oauthbearer",
                        _ => {
                            write_no(
                                &mut stream,
                                tag,
                                Some(auth_failed_code()),
                                "Unsupported SASL mechanism",
                            )
                            .await?;
                            continue;
                        }
                    };

                    let sasl_bytes = if let Some(ir) = initial_response {
                        ir.declassify().to_vec()
                    } else {
                        let cont = Response::CommandContinuationRequest(
                            CommandContinuationRequest::base64(b"".as_slice()),
                        );
                        write_response(&mut stream, &cont).await?;

                        let auth_data = loop {
                            if let Some(_frag) = fragmentizer.progress() {
                                if !fragmentizer.is_message_complete() {
                                    continue;
                                }
                                match fragmentizer.decode_message(&AuthenticateDataCodec::default())
                                {
                                    Ok(d) => break d.into_static(),
                                    Err(_) => {
                                        write_bad(
                                            &mut stream,
                                            tag.clone(),
                                            None,
                                            "Malformed SASL continuation",
                                        )
                                        .await?;
                                        continue 'conn;
                                    }
                                }
                            }
                            let n = stream.read(&mut read_buf).await?;
                            if n == 0 {
                                break 'conn;
                            }
                            fragmentizer.enqueue_bytes(&read_buf[..n]);
                        };

                        match auth_data {
                            AuthenticateData::Cancel => {
                                write_bad(&mut stream, tag, None, "Authentication cancelled")
                                    .await?;
                                continue;
                            }
                            AuthenticateData::Continue(secret_bytes) => {
                                secret_bytes.declassify().to_vec()
                            }
                        }
                    };

                    let parsed = if mech_kind == "plain" {
                        parse_sasl_plain(&sasl_bytes).map(|(u, p)| (u, "password", p))
                    } else {
                        parse_sasl_oauthbearer(&sasl_bytes).map(|(u, t)| (u, "oauthbearer", t))
                    };
                    let (username, cred_type, secret) = match parsed {
                        Ok(v) => v,
                        Err(msg) => {
                            write_no(&mut stream, tag, Some(auth_failed_code()), msg).await?;
                            continue;
                        }
                    };

                    match self
                        .authenticate_user(username, cred_type, secret, &peer_ip)
                        .await
                    {
                        Ok(auth_sess) => {
                            let caps = build_capabilities(true, true);
                            session = Some(auth_sess);
                            selected = None;
                            write_ok(
                                &mut stream,
                                tag,
                                Some(Code::Capability(caps)),
                                "AUTHENTICATE completed",
                            )
                            .await?;
                        }
                        Err(reason) => {
                            write_no(&mut stream, tag, Some(auth_failed_code()), &reason).await?;
                        }
                    }
                }
                CommandBody::Enable { capabilities } => {
                    if session.is_none() {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    }
                    let mut enabled = Vec::new();
                    for cap in capabilities.as_ref() {
                        if matches!(cap, CapabilityEnable::CondStore) {
                            condstore_enabled = true;
                            enabled.push(CapabilityEnable::CondStore);
                        }
                    }
                    write_response(
                        &mut stream,
                        &Response::Data(Data::Enabled {
                            capabilities: enabled,
                        }),
                    )
                    .await?;
                    write_ok(&mut stream, tag, None, "ENABLE completed").await?;
                }
                CommandBody::Namespace => {
                    if session.is_none() {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    }
                    let delim = Some(QuotedChar::try_from('/').unwrap());
                    let personal = vec![Namespace::new(str_to_istring(""), delim)];
                    let shared = vec![Namespace::new(
                        str_to_istring(SHARED_NAMESPACE_PREFIX),
                        delim,
                    )];
                    write_response(
                        &mut stream,
                        &Response::Data(Data::Namespace {
                            personal,
                            other: Vec::new(),
                            shared,
                        }),
                    )
                    .await?;
                    write_ok(&mut stream, tag, None, "NAMESPACE completed").await?;
                }
                CommandBody::List {
                    reference,
                    mailbox_wildcard,
                } => {
                    let Some(ref auth) = session else {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    };
                    let ref_str = mailbox_to_string(&reference);
                    let pat_str = decode_mailbox_name(match &mailbox_wildcard {
                        imap_codec::imap_types::mailbox::ListMailbox::Token(t) => t.as_ref(),
                        imap_codec::imap_types::mailbox::ListMailbox::String(s) => s.as_ref(),
                    });

                    let delim = Some(QuotedChar::try_from('/').unwrap());
                    if pat_str.is_empty() {
                        let root_name = ref_str.trim_end_matches('/').to_string();
                        write_response(
                            &mut stream,
                            &Response::Data(Data::List {
                                items: vec![FlagNameAttribute::Noselect],
                                delimiter: delim,
                                mailbox: wire_mailbox(&root_name),
                            }),
                        )
                        .await?;
                        write_ok(&mut stream, tag, None, "LIST completed").await?;
                        continue;
                    }

                    let full_pattern = combine_list_pattern(&ref_str, &pat_str);
                    let targets = self.resolve_accessible_folders(auth).await;
                    let mut emitted_shared_root = false;
                    let mut emitted_shared_addrs: HashSet<String> = HashSet::new();

                    for t in &targets {
                        if let Some(rest) = t.imap_name.strip_prefix(SHARED_NAMESPACE_PREFIX) {
                            if !emitted_shared_root && imap_wildcard_match(&full_pattern, "Shared")
                            {
                                emitted_shared_root = true;
                                write_response(
                                    &mut stream,
                                    &Response::Data(Data::List {
                                        items: vec![
                                            FlagNameAttribute::Noselect,
                                            FlagNameAttribute::from(
                                                imap_codec::imap_types::core::Atom::try_from(
                                                    "HasChildren",
                                                )
                                                .unwrap(),
                                            ),
                                        ],
                                        delimiter: delim,
                                        mailbox: Mailbox::try_from("Shared").unwrap(),
                                    }),
                                )
                                .await?;
                            }
                            if let Some((addr, _)) = rest.split_once('/') {
                                let container = format!("{SHARED_NAMESPACE_PREFIX}{addr}");
                                if !emitted_shared_addrs.contains(&container)
                                    && imap_wildcard_match(&full_pattern, &container)
                                {
                                    emitted_shared_addrs.insert(container.clone());
                                    write_response(
                                        &mut stream,
                                        &Response::Data(Data::List {
                                            items: vec![
                                                FlagNameAttribute::Noselect,
                                                FlagNameAttribute::from(
                                                    imap_codec::imap_types::core::Atom::try_from(
                                                        "HasChildren",
                                                    )
                                                    .unwrap(),
                                                ),
                                            ],
                                            delimiter: delim,
                                            mailbox: wire_mailbox(&container),
                                        }),
                                    )
                                    .await?;
                                }
                            }
                        }

                        if imap_wildcard_match(&full_pattern, &t.imap_name) {
                            let mut attrs = vec![FlagNameAttribute::from(
                                imap_codec::imap_types::core::Atom::try_from("HasNoChildren")
                                    .unwrap(),
                            )];
                            if let Some(su) = t.special_use {
                                attrs.push(FlagNameAttribute::from(
                                    imap_codec::imap_types::core::Atom::try_from(
                                        su.trim_start_matches('\\'),
                                    )
                                    .unwrap(),
                                ));
                            }
                            write_response(
                                &mut stream,
                                &Response::Data(Data::List {
                                    items: attrs,
                                    delimiter: delim,
                                    mailbox: wire_mailbox(&t.imap_name),
                                }),
                            )
                            .await?;
                        }
                    }
                    write_ok(&mut stream, tag, None, "LIST completed").await?;
                }
                CommandBody::Lsub {
                    reference,
                    mailbox_wildcard,
                } => {
                    let Some(ref auth) = session else {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    };
                    let ref_str = mailbox_to_string(&reference);
                    let pat_str = decode_mailbox_name(match &mailbox_wildcard {
                        imap_codec::imap_types::mailbox::ListMailbox::Token(t) => t.as_ref(),
                        imap_codec::imap_types::mailbox::ListMailbox::String(s) => s.as_ref(),
                    });
                    let full_pattern = combine_list_pattern(&ref_str, &pat_str);
                    let delim = Some(QuotedChar::try_from('/').unwrap());
                    let targets = self.resolve_accessible_folders(auth).await;
                    for t in &targets {
                        let is_sub = subscriptions.is_empty()
                            || subscriptions.contains(&t.imap_name.to_ascii_lowercase());
                        if is_sub && imap_wildcard_match(&full_pattern, &t.imap_name) {
                            let mut attrs = Vec::new();
                            if let Some(su) = t.special_use {
                                attrs.push(FlagNameAttribute::from(
                                    imap_codec::imap_types::core::Atom::try_from(
                                        su.trim_start_matches('\\'),
                                    )
                                    .unwrap(),
                                ));
                            }
                            write_response(
                                &mut stream,
                                &Response::Data(Data::Lsub {
                                    items: attrs,
                                    delimiter: delim,
                                    mailbox: wire_mailbox(&t.imap_name),
                                }),
                            )
                            .await?;
                        }
                    }
                    write_ok(&mut stream, tag, None, "LSUB completed").await?;
                }
                CommandBody::Subscribe { mailbox } => {
                    if session.is_none() {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    }
                    subscriptions.insert(mailbox_to_string(&mailbox).to_ascii_lowercase());
                    write_ok(&mut stream, tag, None, "SUBSCRIBE completed").await?;
                }
                CommandBody::Unsubscribe { mailbox } => {
                    if session.is_none() {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    }
                    subscriptions.remove(&mailbox_to_string(&mailbox).to_ascii_lowercase());
                    write_ok(&mut stream, tag, None, "UNSUBSCRIBE completed").await?;
                }
                CommandBody::Create { mailbox } => {
                    let Some(ref auth) = session else {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    };
                    let name = mailbox_to_string(&mailbox);
                    if name.eq_ignore_ascii_case("INBOX")
                        || name
                            .to_ascii_lowercase()
                            .starts_with(&SHARED_NAMESPACE_PREFIX.to_ascii_lowercase())
                    {
                        write_no(
                            &mut stream,
                            tag,
                            Some(noperm_code()),
                            "Cannot create system or shared mailbox",
                        )
                        .await?;
                        continue;
                    }
                    let Some(personal) = primary_personal_mailbox(auth) else {
                        write_no(
                            &mut stream,
                            tag,
                            Some(noperm_code()),
                            "No writable personal mailbox",
                        )
                        .await?;
                        continue;
                    };
                    if !self.can_write_mailbox(&auth.workspace_id, personal).await {
                        write_no(&mut stream, tag, Some(noperm_code()), "Read-only mailbox")
                            .await?;
                        continue;
                    }
                    match self
                        .store
                        .create_label_folder(
                            &auth.workspace_id,
                            &personal.mailbox_id,
                            &CreateFolderRequest {
                                name,
                                role: None,
                                parent_id: None,
                            },
                        )
                        .await
                    {
                        Ok(_) => write_ok(&mut stream, tag, None, "CREATE completed").await?,
                        Err(err) => write_no(&mut stream, tag, None, &err.message).await?,
                    }
                }
                CommandBody::Rename { from, to } => {
                    let Some(ref auth) = session else {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    };
                    let from_name = mailbox_to_string(&from);
                    let to_name = mailbox_to_string(&to);
                    let targets = self.resolve_accessible_folders(auth).await;
                    let Some(target) = find_target_folder(&targets, &from_name) else {
                        write_no(&mut stream, tag, None, "Mailbox not found").await?;
                        continue;
                    };
                    if !target.writable || target.folder.role.is_some() {
                        write_no(
                            &mut stream,
                            tag,
                            Some(noperm_code()),
                            "Cannot rename system or read-only folder",
                        )
                        .await?;
                        continue;
                    }
                    if to_name.eq_ignore_ascii_case("INBOX")
                        || to_name
                            .to_ascii_lowercase()
                            .starts_with(&SHARED_NAMESPACE_PREFIX.to_ascii_lowercase())
                    {
                        write_no(
                            &mut stream,
                            tag,
                            Some(noperm_code()),
                            "Cannot rename to system or shared mailbox",
                        )
                        .await?;
                        continue;
                    }
                    match self
                        .store
                        .rename_label_folder(
                            &auth.workspace_id,
                            &target.mailbox.mailbox_id,
                            &target.folder.id,
                            &RenameFolderRequest { name: to_name },
                        )
                        .await
                    {
                        Ok(_) => write_ok(&mut stream, tag, None, "RENAME completed").await?,
                        Err(err) => write_no(&mut stream, tag, None, &err.message).await?,
                    }
                }
                CommandBody::Delete { mailbox } => {
                    let Some(ref auth) = session else {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    };
                    let name = mailbox_to_string(&mailbox);
                    let targets = self.resolve_accessible_folders(auth).await;
                    let Some(target) = find_target_folder(&targets, &name) else {
                        write_no(&mut stream, tag, None, "Mailbox not found").await?;
                        continue;
                    };
                    if !target.writable || target.folder.role.is_some() {
                        write_no(
                            &mut stream,
                            tag,
                            Some(noperm_code()),
                            "Cannot delete system or read-only folder",
                        )
                        .await?;
                        continue;
                    }
                    match self
                        .store
                        .delete_label_folder(
                            &auth.workspace_id,
                            &target.mailbox.mailbox_id,
                            &target.folder.id,
                        )
                        .await
                    {
                        Ok(_) => write_ok(&mut stream, tag, None, "DELETE completed").await?,
                        Err(err) => write_no(&mut stream, tag, None, &err.message).await?,
                    }
                }
                CommandBody::Select {
                    mailbox,
                    parameters,
                } => {
                    let Some(ref auth) = session else {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    };
                    if parameters.iter().any(|p| {
                        matches!(
                            p,
                            imap_codec::imap_types::command::SelectParameter::CondStore
                        )
                    }) {
                        condstore_enabled = true;
                    }
                    if selected.take().is_some() {
                        write_response(
                            &mut stream,
                            &Response::Status(
                                Status::ok(None, Some(Code::Closed), "Previous mailbox closed")
                                    .unwrap(),
                            ),
                        )
                        .await?;
                    }
                    let name = mailbox_to_string(&mailbox);
                    let targets = self.resolve_accessible_folders(auth).await;
                    let Some(target) = find_target_folder(&targets, &name) else {
                        write_no(&mut stream, tag, None, "Mailbox does not exist").await?;
                        continue;
                    };
                    let sel = self
                        .enter_selected_folder(&mut stream, target, false)
                        .await?;
                    let code = if sel.writable {
                        Code::ReadWrite
                    } else {
                        Code::ReadOnly
                    };
                    selected = Some(sel);
                    write_ok(&mut stream, tag, Some(code), "SELECT completed").await?;
                }
                CommandBody::Examine {
                    mailbox,
                    parameters,
                } => {
                    let Some(ref auth) = session else {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    };
                    if parameters.iter().any(|p| {
                        matches!(
                            p,
                            imap_codec::imap_types::command::SelectParameter::CondStore
                        )
                    }) {
                        condstore_enabled = true;
                    }
                    if selected.take().is_some() {
                        write_response(
                            &mut stream,
                            &Response::Status(
                                Status::ok(None, Some(Code::Closed), "Previous mailbox closed")
                                    .unwrap(),
                            ),
                        )
                        .await?;
                    }
                    let name = mailbox_to_string(&mailbox);
                    let targets = self.resolve_accessible_folders(auth).await;
                    let Some(target) = find_target_folder(&targets, &name) else {
                        write_no(&mut stream, tag, None, "Mailbox does not exist").await?;
                        continue;
                    };
                    let sel = self
                        .enter_selected_folder(&mut stream, target, true)
                        .await?;
                    selected = Some(sel);
                    write_ok(&mut stream, tag, Some(Code::ReadOnly), "EXAMINE completed").await?;
                }
                CommandBody::Unselect => {
                    if session.is_none() {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    }
                    selected = None;
                    write_ok(&mut stream, tag, None, "UNSELECT completed").await?;
                }
                CommandBody::Check => {
                    if let Some(ref mut sel) = selected {
                        self.sync_selected(&mut stream, sel, true).await?;
                        write_ok(&mut stream, tag, None, "CHECK completed").await?;
                    } else {
                        write_no(&mut stream, tag, None, "No mailbox selected").await?;
                    }
                }
                CommandBody::Close => {
                    let Some(ref auth) = session else {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    };
                    let Some(sel) = selected.take() else {
                        write_no(&mut stream, tag, None, "No mailbox selected").await?;
                        continue;
                    };
                    if sel.writable {
                        let del_uids = self.take_deleted_uids(&sel.mailbox_id, &sel.folder_id);
                        if !del_uids.is_empty() {
                            let _ = self
                                .store
                                .imap_expunge_uids(
                                    &auth.workspace_id,
                                    &sel.mailbox_id,
                                    &sel.folder_id,
                                    &del_uids,
                                )
                                .await;
                        }
                    }
                    write_ok(&mut stream, tag, None, "CLOSE completed").await?;
                }
                CommandBody::Status {
                    mailbox,
                    item_names,
                } => {
                    let Some(ref auth) = session else {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    };
                    if item_names.as_ref().is_empty() {
                        write_bad(&mut stream, tag, None, "STATUS requires at least one item")
                            .await?;
                        continue;
                    }
                    let name = mailbox_to_string(&mailbox);
                    let targets = self.resolve_accessible_folders(auth).await;
                    let Some(target) = find_target_folder(&targets, &name) else {
                        write_no(&mut stream, tag, None, "Mailbox does not exist").await?;
                        continue;
                    };
                    let metas = self
                        .store
                        .imap_fetch_uids(&target.mailbox.mailbox_id, &target.folder.id, None)
                        .await
                        .unwrap_or_default();
                    let del_set =
                        self.get_deleted_set(&target.mailbox.mailbox_id, &target.folder.id);
                    let highest_modseq = target.highest_modseq(&metas) as u64;
                    let mut items = Vec::new();
                    for item in item_names.as_ref() {
                        match item {
                            StatusDataItemName::Messages => {
                                items.push(StatusDataItem::Messages(metas.len() as u32));
                            }
                            StatusDataItemName::Recent => items.push(StatusDataItem::Recent(0)),
                            StatusDataItemName::UidNext => {
                                let next = NonZeroU32::new((target.folder.next_uid.max(1)) as u32)
                                    .unwrap_or(NonZeroU32::MIN);
                                items.push(StatusDataItem::UidNext(next));
                            }
                            StatusDataItemName::UidValidity => {
                                let val =
                                    NonZeroU32::new((target.folder.uid_validity.max(1)) as u32)
                                        .unwrap_or(NonZeroU32::MIN);
                                items.push(StatusDataItem::UidValidity(val));
                            }
                            StatusDataItemName::Unseen => {
                                let unseen = metas.iter().filter(|m| !m.is_seen).count() as u32;
                                items.push(StatusDataItem::Unseen(unseen));
                            }
                            StatusDataItemName::Deleted => {
                                let del_cnt = metas
                                    .iter()
                                    .filter(|m| del_set.contains(&m.imap_uid))
                                    .count() as u32;
                                items.push(StatusDataItem::Deleted(del_cnt));
                            }
                            StatusDataItemName::DeletedStorage => {
                                let bytes: u64 = metas
                                    .iter()
                                    .filter(|m| del_set.contains(&m.imap_uid))
                                    .map(|m| m.raw_size.max(0) as u64)
                                    .sum();
                                items.push(StatusDataItem::DeletedStorage(bytes));
                            }
                            StatusDataItemName::HighestModSeq => {
                                items.push(StatusDataItem::HighestModSeq(highest_modseq));
                            }
                            #[allow(unreachable_patterns)]
                            _ => {}
                        }
                    }
                    write_response(
                        &mut stream,
                        &Response::Data(Data::Status {
                            mailbox: wire_mailbox(&target.imap_name),
                            items: items.into(),
                        }),
                    )
                    .await?;
                    write_ok(&mut stream, tag, None, "STATUS completed").await?;
                }
                CommandBody::Append {
                    mailbox,
                    flags,
                    date,
                    message,
                } => {
                    let Some(ref auth) = session else {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    };
                    let name = mailbox_to_string(&mailbox);
                    let targets = self.resolve_accessible_folders(auth).await;
                    let Some(target) = find_target_folder(&targets, &name) else {
                        write_no(
                            &mut stream,
                            tag,
                            Some(Code::TryCreate),
                            "Destination mailbox does not exist",
                        )
                        .await?;
                        continue;
                    };
                    if !target.writable {
                        write_no(
                            &mut stream,
                            tag,
                            Some(noperm_code()),
                            "Read-only shared mailbox",
                        )
                        .await?;
                        continue;
                    }
                    let raw_bytes = match message {
                        LiteralOrLiteral8::Literal(l) => l.into_inner().into_owned(),
                        LiteralOrLiteral8::Literal8(l8) => l8.data.into_owned(),
                    };
                    if raw_bytes.len() > self.config.max_message_bytes {
                        write_no(
                            &mut stream,
                            tag,
                            Some(Code::TooBig),
                            "Appended message exceeds size limit",
                        )
                        .await?;
                        continue;
                    }
                    let is_seen = flags.iter().any(|f| matches!(f, Flag::Seen));
                    let is_flagged = flags.iter().any(|f| matches!(f, Flag::Flagged));
                    let is_draft = flags.iter().any(|f| matches!(f, Flag::Draft));
                    let is_answered = flags.iter().any(|f| matches!(f, Flag::Answered));
                    let received_at = date
                        .map(|dt| dt.as_ref().timestamp_millis())
                        .unwrap_or_else(|| Utc::now().timestamp_millis());

                    let res = self
                        .store
                        .ingest_message(IngestMessageInput {
                            workspace_id: auth.workspace_id.clone(),
                            mailbox_id: target.mailbox.mailbox_id.clone(),
                            folder_role: target.folder.role,
                            folder_id: Some(target.folder.id.clone()),
                            raw_bytes,
                            idempotency_key: None,
                            received_at,
                            is_seen,
                            is_flagged,
                            is_draft,
                            is_answered,
                            ai_generated: false,
                            label_ids: Vec::new(),
                            limits: MimeLimits {
                                max_message_bytes: self.config.max_message_bytes,
                                ..MimeLimits::default()
                            },
                        })
                        .await;
                    match res {
                        Ok(ingested) => {
                            if let Some(ref mut sel) = selected {
                                if sel.folder_id == target.folder.id {
                                    self.sync_selected(&mut stream, sel, true).await?;
                                }
                            }
                            let uid_validity =
                                NonZeroU32::new(target.folder.uid_validity.max(1) as u32)
                                    .unwrap_or(NonZeroU32::MIN);
                            let uid = NonZeroU32::new(ingested.imap_uid.max(1) as u32)
                                .unwrap_or(NonZeroU32::MIN);
                            write_ok(
                                &mut stream,
                                tag,
                                Some(Code::AppendUid { uid_validity, uid }),
                                "APPEND completed",
                            )
                            .await?;
                        }
                        Err(err) => {
                            let code = if err.message.to_ascii_lowercase().contains("quota") {
                                Some(Code::OverQuota)
                            } else {
                                None
                            };
                            write_no(&mut stream, tag, code, &err.message).await?;
                        }
                    }
                }
                CommandBody::Expunge => {
                    let Some(ref auth) = session else {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    };
                    let Some(ref mut sel) = selected else {
                        write_no(&mut stream, tag, None, "No mailbox selected").await?;
                        continue;
                    };
                    if !sel.writable {
                        write_no(
                            &mut stream,
                            tag,
                            Some(noperm_code()),
                            "Read-only shared mailbox",
                        )
                        .await?;
                        continue;
                    }
                    self.perform_expunge(&mut stream, &auth.workspace_id, sel, None)
                        .await?;
                    write_ok(&mut stream, tag, None, "EXPUNGE completed").await?;
                }
                CommandBody::ExpungeUid { sequence_set } => {
                    let Some(ref auth) = session else {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    };
                    let Some(ref mut sel) = selected else {
                        write_no(&mut stream, tag, None, "No mailbox selected").await?;
                        continue;
                    };
                    if !sel.writable {
                        write_no(
                            &mut stream,
                            tag,
                            Some(noperm_code()),
                            "Read-only shared mailbox",
                        )
                        .await?;
                        continue;
                    }
                    let target_uids = resolve_matching_uids(&sel.messages, &sequence_set, true);
                    self.perform_expunge(&mut stream, &auth.workspace_id, sel, Some(&target_uids))
                        .await?;
                    write_ok(&mut stream, tag, None, "UID EXPUNGE completed").await?;
                }
                CommandBody::Search {
                    charset,
                    criteria,
                    uid,
                } => {
                    if session.is_none() {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    }
                    let Some(ref mut sel) = selected else {
                        write_no(&mut stream, tag, None, "No mailbox selected").await?;
                        continue;
                    };
                    self.refresh_selected_flags_in_place(sel, 0..sel.messages.len())
                        .await;
                    if let Some(ref cs) = charset {
                        let s = cs.as_ref().to_ascii_uppercase();
                        if s != "US-ASCII" && s != "UTF-8" {
                            write_no(
                                &mut stream,
                                tag,
                                Some(Code::BadCharset { allowed: vec![] }),
                                "Unsupported charset",
                            )
                            .await?;
                            continue;
                        }
                    }
                    let has_modseq_key = criteria_contains_modseq(criteria.as_ref());
                    let del_set = self.get_deleted_set(&sel.mailbox_id, &sel.folder_id);
                    let mut raw_cache: HashMap<String, Vec<u8>> = HashMap::new();
                    let mut results: Vec<NonZeroU32> = Vec::new();
                    let mut highest_matched_modseq: u64 = 0;

                    for (idx, meta) in sel.messages.iter().enumerate() {
                        let seq = (idx + 1) as u32;
                        let is_del = del_set.contains(&meta.imap_uid);
                        let matched = eval_search_keys(
                            self.store.as_ref(),
                            &sel.messages,
                            criteria.as_ref(),
                            seq,
                            meta,
                            is_del,
                            &mut raw_cache,
                        )
                        .await;
                        if matched {
                            let num = if uid {
                                NonZeroU32::new(meta.imap_uid.max(1) as u32)
                            } else {
                                NonZeroU32::new(seq)
                            };
                            if let Some(n) = num {
                                results.push(n);
                                highest_matched_modseq =
                                    highest_matched_modseq.max(meta.modseq.max(0) as u64);
                            }
                        }
                    }
                    if has_modseq_key {
                        condstore_enabled = true;
                    }
                    let modseq_out = if has_modseq_key && !results.is_empty() {
                        NonZeroU64::new(highest_matched_modseq)
                    } else {
                        None
                    };
                    write_response(
                        &mut stream,
                        &Response::Data(Data::Search(results, modseq_out)),
                    )
                    .await?;
                    write_ok(&mut stream, tag, None, "SEARCH completed").await?;
                }
                CommandBody::Fetch {
                    sequence_set,
                    macro_or_item_names,
                    uid,
                    modifiers,
                } => {
                    let Some(ref auth) = session else {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    };
                    let Some(ref mut sel) = selected else {
                        write_no(&mut stream, tag, None, "No mailbox selected").await?;
                        continue;
                    };
                    let changed_since = modifiers.iter().find_map(|m| match m {
                        FetchModifier::ChangedSince(v) => Some(v.get()),
                        FetchModifier::Vanished => None,
                    });
                    let requested_items = match macro_or_item_names {
                        MacroOrMessageDataItemNames::Macro(m) => m
                            .expand()
                            .into_iter()
                            .map(|x| x.into_static())
                            .collect::<Vec<_>>(),
                        MacroOrMessageDataItemNames::MessageDataItemNames(v) => v,
                    };
                    let del_set = self.get_deleted_set(&sel.mailbox_id, &sel.folder_id);
                    let target_indices =
                        resolve_matching_indices(&sel.messages, &sequence_set, uid);

                    // Resolve against this session's sequence numbers before looking up
                    // the current flags. A concurrent expunge can leave holes in this span.
                    if let (Some(&first), Some(&last)) =
                        (target_indices.first(), target_indices.last())
                    {
                        self.refresh_selected_flags_in_place(sel, first..last + 1)
                            .await;
                    }
                    let sets_seen = requested_items.iter().any(|it| {
                        matches!(
                            it,
                            MessageDataItemName::Rfc822
                                | MessageDataItemName::Rfc822Text
                                | MessageDataItemName::BodyExt { peek: false, .. }
                        )
                    });
                    let needs_raw = requested_items.iter().any(|it| {
                        matches!(
                            it,
                            MessageDataItemName::Body
                                | MessageDataItemName::BodyStructure
                                | MessageDataItemName::Envelope
                                | MessageDataItemName::Rfc822
                                | MessageDataItemName::Rfc822Header
                                | MessageDataItemName::Rfc822Text
                                | MessageDataItemName::BodyExt { .. }
                        )
                    });
                    // Coalesce a metadata sync into bounded TLS writes. Stream each
                    // body response before starting another storage read.
                    let codec = ResponseCodec::default();
                    let mut output = tokio::io::BufWriter::with_capacity(16 * 1024, &mut stream);
                    for idx in target_indices {
                        let seq_u32 = (idx + 1) as u32;
                        let meta = &mut sel.messages[idx];
                        if let Some(since) = changed_since {
                            if (meta.modseq.max(0) as u64) <= since {
                                continue;
                            }
                        }

                        let mut seen_just_set = false;
                        if sets_seen && sel.writable && !meta.is_seen {
                            if let Ok(new_modseq) = self
                                .store
                                .imap_store_flags(
                                    &auth.workspace_id,
                                    &sel.mailbox_id,
                                    &sel.folder_id,
                                    &[meta.imap_uid],
                                    FlagOp::Add,
                                    &["\\Seen".to_string()],
                                )
                                .await
                            {
                                meta.is_seen = true;
                                meta.modseq = new_modseq;
                                sel.highest_modseq = sel.highest_modseq.max(new_modseq);
                                seen_just_set = true;
                            }
                        }

                        let raw_bytes = if needs_raw {
                            self.store
                                .get_blob_raw(&meta.raw_blob_key)
                                .await
                                .map(|(b, _)| b)
                                .unwrap_or_default()
                        } else {
                            Default::default()
                        };

                        let mut out_items = Vec::new();
                        let mut has_uid = false;
                        let mut has_flags = false;
                        let mut has_modseq = false;

                        for item in &requested_items {
                            match item {
                                MessageDataItemName::Uid => {
                                    has_uid = true;
                                    if let Some(u) = NonZeroU32::new(meta.imap_uid.max(1) as u32) {
                                        out_items.push(MessageDataItem::Uid(u));
                                    }
                                }
                                MessageDataItemName::Flags => {
                                    has_flags = true;
                                    let is_del = del_set.contains(&meta.imap_uid);
                                    out_items
                                        .push(MessageDataItem::Flags(meta_to_flags(meta, is_del)));
                                }
                                MessageDataItemName::InternalDate => {
                                    out_items.push(MessageDataItem::InternalDate(
                                        ms_to_imap_datetime(meta.received_at),
                                    ));
                                }
                                MessageDataItemName::Rfc822Size => {
                                    out_items.push(MessageDataItem::Rfc822Size(
                                        meta.raw_size.max(0) as u32,
                                    ));
                                }
                                MessageDataItemName::ModSeq => {
                                    has_modseq = true;
                                    if let Some(ms) = NonZeroU64::new(meta.modseq.max(1) as u64) {
                                        out_items.push(MessageDataItem::ModSeq(ms));
                                    }
                                }
                                MessageDataItemName::Envelope => {
                                    out_items.push(MessageDataItem::Envelope(build_envelope(
                                        &raw_bytes,
                                    )));
                                }
                                MessageDataItemName::Body => {
                                    out_items.push(MessageDataItem::Body(build_body_structure(
                                        &raw_bytes, false,
                                    )));
                                }
                                MessageDataItemName::BodyStructure => {
                                    out_items.push(MessageDataItem::BodyStructure(
                                        build_body_structure(&raw_bytes, true),
                                    ));
                                }
                                MessageDataItemName::Rfc822 => {
                                    out_items.push(MessageDataItem::Rfc822(bytes_to_nstring(
                                        &raw_bytes,
                                    )));
                                }
                                MessageDataItemName::Rfc822Header => {
                                    let slice = extract_body_section(
                                        &raw_bytes,
                                        Some(&imap_codec::imap_types::fetch::Section::Header(None)),
                                        None,
                                    );
                                    out_items.push(MessageDataItem::Rfc822Header(
                                        bytes_to_nstring(&slice),
                                    ));
                                }
                                MessageDataItemName::Rfc822Text => {
                                    let slice = extract_body_section(
                                        &raw_bytes,
                                        Some(&imap_codec::imap_types::fetch::Section::Text(None)),
                                        None,
                                    );
                                    out_items.push(MessageDataItem::Rfc822Text(bytes_to_nstring(
                                        &slice,
                                    )));
                                }
                                MessageDataItemName::BodyExt {
                                    section, partial, ..
                                } => {
                                    let slice = extract_body_section(
                                        &raw_bytes,
                                        section.as_ref(),
                                        *partial,
                                    );
                                    out_items.push(MessageDataItem::BodyExt {
                                        section: section.clone(),
                                        origin: partial.map(|(off, _)| off),
                                        data: bytes_to_nstring(&slice),
                                    });
                                }
                                _ => {}
                            }
                        }

                        if uid && !has_uid {
                            if let Some(u) = NonZeroU32::new(meta.imap_uid.max(1) as u32) {
                                out_items.push(MessageDataItem::Uid(u));
                            }
                        }
                        if seen_just_set && !has_flags {
                            let is_del = del_set.contains(&meta.imap_uid);
                            out_items.push(MessageDataItem::Flags(meta_to_flags(meta, is_del)));
                        }
                        if (changed_since.is_some() || condstore_enabled) && !has_modseq {
                            if let Some(ms) = NonZeroU64::new(meta.modseq.max(1) as u64) {
                                out_items.push(MessageDataItem::ModSeq(ms));
                            }
                        }
                        if let Ok(items_v1) = Vec1::try_from(out_items) {
                            let seq_nz = NonZeroU32::new(seq_u32).unwrap_or(NonZeroU32::MIN);
                            let response = Response::Data(Data::Fetch {
                                seq: seq_nz,
                                items: items_v1,
                            });
                            output.write_all(&codec.encode(&response).dump()).await?;
                            if needs_raw {
                                output.flush().await?;
                            }
                        }
                    }
                    output.flush().await?;
                    write_ok(&mut stream, tag, None, "FETCH completed").await?;
                }
                CommandBody::Store {
                    sequence_set,
                    kind,
                    response,
                    flags,
                    uid,
                    modifiers,
                } => {
                    let Some(ref auth) = session else {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    };
                    let Some(ref mut sel) = selected else {
                        write_no(&mut stream, tag, None, "No mailbox selected").await?;
                        continue;
                    };
                    if !sel.writable {
                        write_no(
                            &mut stream,
                            tag,
                            Some(noperm_code()),
                            "Read-only shared mailbox",
                        )
                        .await?;
                        continue;
                    }
                    // RFC 3501 §2.3.2 & §9: `flag-extension` (`\...`) is reserved for future
                    // standards; reject undefined system flags with BAD rather than wiping flags.
                    if flags.iter().any(|f| matches!(f, Flag::Extension(_))) {
                        write_bad(&mut stream, tag, None, "Undefined system flag").await?;
                        continue;
                    }
                    let unchanged_since = modifiers
                        .iter()
                        .map(|m| match m {
                            StoreModifier::UnchangedSince(v) => *v,
                        })
                        .next();
                    if unchanged_since.is_some() {
                        condstore_enabled = true;
                    }

                    let target_indices =
                        resolve_matching_indices(&sel.messages, &sequence_set, uid);
                    let op = match kind {
                        StoreType::Replace => FlagOp::Set,
                        StoreType::Add => FlagOp::Add,
                        StoreType::Remove => FlagOp::Remove,
                    };
                    let has_deleted_flag = flags.iter().any(|f| matches!(f, Flag::Deleted));
                    let flag_strings: Vec<String> = flags
                        .iter()
                        .filter(|f| !matches!(f, Flag::Deleted))
                        .map(|f| f.to_string())
                        .collect();

                    let mut failed_unchanged = Vec::new();
                    if !target_indices.is_empty() {
                        let mut apply_uids: Vec<i64> = target_indices
                            .iter()
                            .map(|&i| sel.messages[i].imap_uid)
                            .collect();
                        let Ok((new_modseq, conflicts)) = self
                            .store
                            .imap_update_flags(
                                &auth.workspace_id,
                                &sel.mailbox_id,
                                &sel.folder_id,
                                &apply_uids,
                                ImapFlagUpdate {
                                    op,
                                    flags: &flag_strings,
                                    unchanged_since,
                                },
                            )
                            .await
                        else {
                            write_no(&mut stream, tag, None, "Could not store flags").await?;
                            continue;
                        };
                        sel.highest_modseq = sel.highest_modseq.max(new_modseq);
                        let mut apply_indices = Vec::new();
                        for idx in target_indices {
                            let id = sel.messages[idx].imap_uid;
                            if conflicts.contains(&id) {
                                let number = if uid { id as u32 } else { (idx + 1) as u32 };
                                if let Some(n) = NonZeroU32::new(number) {
                                    failed_unchanged.push(n);
                                }
                            } else {
                                apply_indices.push(idx);
                            }
                        }
                        apply_uids.retain(|id| !conflicts.contains(id));

                        self.update_deleted_uids(
                            &sel.mailbox_id,
                            &sel.folder_id,
                            &apply_uids,
                            op,
                            has_deleted_flag,
                        );

                        // Refresh updated messages from store to emit accurate FLAGS & MODSEQ.
                        if let Ok(fresh) = self
                            .store
                            .imap_fetch_uids(&sel.mailbox_id, &sel.folder_id, None)
                            .await
                        {
                            let by_uid: HashMap<i64, ImapMessageMeta> =
                                fresh.into_iter().map(|m| (m.imap_uid, m)).collect();
                            let del_set = self.get_deleted_set(&sel.mailbox_id, &sel.folder_id);
                            for idx in apply_indices {
                                if let Some(updated) = by_uid.get(&sel.messages[idx].imap_uid) {
                                    sel.messages[idx] = updated.clone();
                                }
                                if response == StoreResponse::Answer {
                                    let meta = &sel.messages[idx];
                                    let is_del = del_set.contains(&meta.imap_uid);
                                    let mut items =
                                        vec![MessageDataItem::Flags(meta_to_flags(meta, is_del))];
                                    if uid {
                                        if let Some(u) =
                                            NonZeroU32::new(meta.imap_uid.max(1) as u32)
                                        {
                                            items.push(MessageDataItem::Uid(u));
                                        }
                                    }
                                    if condstore_enabled {
                                        if let Some(ms) = NonZeroU64::new(meta.modseq.max(1) as u64)
                                        {
                                            items.push(MessageDataItem::ModSeq(ms));
                                        }
                                    }
                                    if let Ok(items_v1) = Vec1::try_from(items) {
                                        let seq_nz = NonZeroU32::new((idx + 1) as u32)
                                            .unwrap_or(NonZeroU32::MIN);
                                        write_response(
                                            &mut stream,
                                            &Response::Data(Data::Fetch {
                                                seq: seq_nz,
                                                items: items_v1,
                                            }),
                                        )
                                        .await?;
                                    }
                                }
                            }
                        }
                    }

                    let code = if !failed_unchanged.is_empty() {
                        SequenceSet::try_from(failed_unchanged)
                            .ok()
                            .map(Code::Modified)
                    } else {
                        None
                    };
                    write_ok(&mut stream, tag, code, "STORE completed").await?;
                }
                CommandBody::Copy {
                    sequence_set,
                    mailbox,
                    uid,
                } => {
                    let Some(ref auth) = session else {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    };
                    let Some(ref sel) = selected else {
                        write_no(&mut stream, tag, None, "No mailbox selected").await?;
                        continue;
                    };
                    let dst_name = mailbox_to_string(&mailbox);
                    let targets = self.resolve_accessible_folders(auth).await;
                    let Some(dst) = find_target_folder(&targets, &dst_name) else {
                        write_no(
                            &mut stream,
                            tag,
                            Some(Code::TryCreate),
                            "Destination mailbox does not exist",
                        )
                        .await?;
                        continue;
                    };
                    if !sel.writable || !dst.writable {
                        write_no(
                            &mut stream,
                            tag,
                            Some(noperm_code()),
                            "Read-only shared mailbox",
                        )
                        .await?;
                        continue;
                    }
                    if sel.mailbox_id != dst.mailbox.mailbox_id {
                        write_no(
                            &mut stream,
                            tag,
                            Some(noperm_code()),
                            "Cross-mailbox COPY not permitted",
                        )
                        .await?;
                        continue;
                    }
                    let src_uids = resolve_matching_uids(&sel.messages, &sequence_set, uid);
                    match self
                        .store
                        .imap_copy_uids(
                            &auth.workspace_id,
                            &sel.mailbox_id,
                            &sel.folder_id,
                            &dst.folder.id,
                            &src_uids,
                        )
                        .await
                    {
                        Ok(pairs) => {
                            let code = build_copyuid_code(dst.folder.uid_validity, &pairs);
                            write_ok(&mut stream, tag, code, "COPY completed").await?;
                        }
                        Err(err) => {
                            let code = if err.message.to_ascii_lowercase().contains("quota") {
                                Some(Code::OverQuota)
                            } else {
                                None
                            };
                            write_no(&mut stream, tag, code, &err.message).await?;
                        }
                    }
                }
                CommandBody::Move {
                    sequence_set,
                    mailbox,
                    uid,
                } => {
                    let Some(ref auth) = session else {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    };
                    let Some(ref mut sel) = selected else {
                        write_no(&mut stream, tag, None, "No mailbox selected").await?;
                        continue;
                    };
                    let dst_name = mailbox_to_string(&mailbox);
                    let targets = self.resolve_accessible_folders(auth).await;
                    let Some(dst) = find_target_folder(&targets, &dst_name) else {
                        write_no(
                            &mut stream,
                            tag,
                            Some(Code::TryCreate),
                            "Destination mailbox does not exist",
                        )
                        .await?;
                        continue;
                    };
                    if !sel.writable || !dst.writable {
                        write_no(
                            &mut stream,
                            tag,
                            Some(noperm_code()),
                            "Read-only shared mailbox",
                        )
                        .await?;
                        continue;
                    }
                    if sel.mailbox_id != dst.mailbox.mailbox_id {
                        write_no(
                            &mut stream,
                            tag,
                            Some(noperm_code()),
                            "Cross-mailbox MOVE not permitted",
                        )
                        .await?;
                        continue;
                    }
                    let src_indices = resolve_matching_indices(&sel.messages, &sequence_set, uid);
                    let src_uids: Vec<i64> = src_indices
                        .iter()
                        .map(|&i| sel.messages[i].imap_uid)
                        .collect();
                    match self
                        .store
                        .imap_move_uids(
                            &auth.workspace_id,
                            &sel.mailbox_id,
                            &sel.folder_id,
                            &dst.folder.id,
                            &src_uids,
                        )
                        .await
                    {
                        Ok(pairs) => {
                            if sel.folder_id != dst.folder.id && !pairs.is_empty() {
                                let moved_uids: HashSet<i64> =
                                    pairs.iter().map(|(old, _)| *old).collect();
                                let mut expunged_seqs = Vec::new();
                                for (idx, m) in sel.messages.iter().enumerate() {
                                    if moved_uids.contains(&m.imap_uid) {
                                        expunged_seqs.push((idx + 1) as u32);
                                    }
                                }
                                for seq in expunged_seqs.into_iter().rev() {
                                    let seq_nz = NonZeroU32::new(seq).unwrap_or(NonZeroU32::MIN);
                                    write_response(
                                        &mut stream,
                                        &Response::Data(Data::Expunge(seq_nz)),
                                    )
                                    .await?;
                                }
                                sel.messages.retain(|m| !moved_uids.contains(&m.imap_uid));
                                self.remove_deleted_uids(
                                    &sel.mailbox_id,
                                    &sel.folder_id,
                                    &moved_uids,
                                );
                            }
                            let code = build_copyuid_code(dst.folder.uid_validity, &pairs);
                            write_ok(&mut stream, tag, code, "MOVE completed").await?;
                        }
                        Err(err) => {
                            let code = if err.message.to_ascii_lowercase().contains("quota") {
                                Some(Code::OverQuota)
                            } else {
                                None
                            };
                            write_no(&mut stream, tag, code, &err.message).await?;
                        }
                    }
                }
                CommandBody::Idle => {
                    let Some(ref mut auth) = session else {
                        write_no(&mut stream, tag, None, "Authenticate first").await?;
                        continue;
                    };
                    let idle_guard = if let Some(ref sel) = selected {
                        match self.try_acquire_idle(&sel.mailbox_id) {
                            Some(g) => Some(g),
                            None => {
                                write_no(
                                    &mut stream,
                                    tag,
                                    None,
                                    "Too many concurrent IDLE connections on mailbox",
                                )
                                .await?;
                                continue;
                            }
                        }
                    } else {
                        None
                    };

                    let cont = Response::CommandContinuationRequest(
                        CommandContinuationRequest::basic(None, "idling").unwrap(),
                    );
                    write_response(&mut stream, &cont).await?;

                    let mut poll_tick = tokio::time::interval(self.config.idle_poll_interval);
                    poll_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                    poll_tick.tick().await;

                    let idle_done_ok: bool;
                    loop {
                        let mut got_done = false;
                        while let Some(_frag) = fragmentizer.progress() {
                            if !fragmentizer.is_message_complete() {
                                continue;
                            }
                            match fragmentizer.decode_message(&IdleDoneCodec::default()) {
                                Ok(_) => {
                                    got_done = true;
                                    break;
                                }
                                Err(_) => {
                                    write_bad(&mut stream, tag.clone(), None, "Expected DONE")
                                        .await?;
                                    got_done = true;
                                    break;
                                }
                            }
                        }
                        if got_done {
                            idle_done_ok = true;
                            break;
                        }

                        tokio::select! {
                            n = stream.read(&mut read_buf) => {
                                let n = n?;
                                if n == 0 {
                                    drop(idle_guard);
                                    break 'conn;
                                }
                                fragmentizer.enqueue_bytes(&read_buf[..n]);
                            }
                            sig = signal_rx.recv() => {
                                if let Ok(sig) = sig {
                                    if auth.matches_revoked(&sig) {
                                        let _ = write_response(
                                            &mut stream,
                                            &Response::Status(Status::bye(None, "Authorization revoked").unwrap()),
                                        ).await;
                                        drop(idle_guard);
                                        break 'conn;
                                    }
                                    if let Some(ref mut sel) = selected {
                                        let relevant = match &sig {
                                            MailboxSignal::Arrived { mailbox_id, .. } => {
                                                mailbox_id == &sel.mailbox_id
                                            }
                                            MailboxSignal::Modseq { mailbox_id, folder_ids, .. } => {
                                                mailbox_id == &sel.mailbox_id
                                                    && (folder_ids.is_empty()
                                                        || folder_ids.contains(&sel.folder_id))
                                            }
                                            MailboxSignal::AuthRevoked { .. } => false,
                                        };
                                        if relevant {
                                            self.sync_selected(&mut stream, sel, true).await?;
                                        }
                                    }
                                }
                            }
                            _ = poll_tick.tick() => {
                                if let Some(ref mut sel) = selected {
                                    self.sync_selected(&mut stream, sel, true).await?;
                                }
                            }
                            _ = reauth_tick.tick() => {
                                match auth.revalidate(self.gateway.as_ref(), "imap", &peer_ip).await {
                                    Ok(true) => {}
                                    Ok(false) | Err(_) => {
                                        let _ = write_response(
                                            &mut stream,
                                            &Response::Status(Status::bye(None, "Session authorization revoked").unwrap()),
                                        ).await;
                                        drop(idle_guard);
                                        break 'conn;
                                    }
                                }
                            }
                            _ = shutdown.changed() => {
                                if *shutdown.borrow() {
                                    let _ = write_response(
                                        &mut stream,
                                        &Response::Status(Status::bye(None, "Server shutting down").unwrap()),
                                    ).await;
                                    drop(idle_guard);
                                    break 'conn;
                                }
                            }
                        }
                    }

                    drop(idle_guard);
                    if idle_done_ok {
                        write_ok(&mut stream, tag, None, "IDLE terminated").await?;
                    }
                }
                _ => {
                    write_bad(&mut stream, tag, None, "Command not supported").await?;
                }
            }
        }

        Ok(())
    }

    async fn authenticate_user(
        &self,
        username: String,
        credential_type: &str,
        secret: String,
        client_ip: &str,
    ) -> Result<AuthSession, String> {
        let req = GatewayAuthRequest {
            protocol: "imap".to_string(),
            username: username.clone(),
            credential_type: credential_type.to_string(),
            secret: secret.clone(),
            client_ip: client_ip.to_string(),
        };
        let env = self
            .gateway
            .auth(&req)
            .await
            .map_err(|e| format!("Gateway auth failed: {}", e.message))?;
        AuthSession::from_envelope(username, credential_type.to_string(), secret, env)
    }

    async fn can_write_mailbox(&self, workspace_id: &str, mbx: &AuthorizedMailbox) -> bool {
        if !mbx.can_read || !mbx.can_send_as {
            return false;
        }
        let Ok(Some(db_mbx)) = self
            .store
            .get_mailbox_by_id(workspace_id, &mbx.mailbox_id)
            .await
        else {
            return false;
        };
        db_mbx.status == MailboxStatus::Active
    }

    async fn resolve_accessible_folders(&self, auth: &AuthSession) -> Vec<ImapFolderTarget> {
        let primary_id = primary_personal_mailbox(auth).map(|m| m.mailbox_id.clone());
        let mut out = Vec::new();
        for mbx in &auth.mailboxes {
            if !mbx.can_read {
                continue;
            }
            let Ok(Some(db_mbx)) = self
                .store
                .get_mailbox_by_id(&auth.workspace_id, &mbx.mailbox_id)
                .await
            else {
                continue;
            };
            if db_mbx.status == MailboxStatus::Disabled {
                continue;
            }
            let writable = mbx.can_send_as && db_mbx.status == MailboxStatus::Active;
            let is_primary = primary_id.as_deref() == Some(mbx.mailbox_id.as_str());
            let Ok(folders) = self
                .store
                .list_folders(&auth.workspace_id, &mbx.mailbox_id)
                .await
            else {
                continue;
            };

            for folder in folders {
                let (base_name, special_use) = match folder.role {
                    Some(FolderRole::Inbox) => ("INBOX".to_string(), None),
                    Some(FolderRole::Sent) => ("Sent".to_string(), Some("\\Sent")),
                    Some(FolderRole::Drafts) => ("Drafts".to_string(), Some("\\Drafts")),
                    Some(FolderRole::Archive) => ("Archive".to_string(), Some("\\Archive")),
                    Some(FolderRole::Spam) => ("Spam".to_string(), Some("\\Junk")),
                    Some(FolderRole::Trash) => ("Trash".to_string(), Some("\\Trash")),
                    None => (folder.name.clone(), None),
                };
                let imap_name = if is_primary {
                    base_name
                } else {
                    format!("{SHARED_NAMESPACE_PREFIX}{}/{base_name}", mbx.address)
                };
                out.push(ImapFolderTarget {
                    mailbox_modseq: db_mbx.modseq,
                    imap_name,
                    special_use,
                    mailbox: mbx.clone(),
                    folder,
                    writable,
                });
            }
        }
        out
    }

    async fn enter_selected_folder(
        &self,
        stream: &mut MaybeTlsStream,
        target: ImapFolderTarget,
        force_read_only: bool,
    ) -> std::io::Result<SelectedFolder> {
        let messages = self
            .store
            .imap_fetch_uids(&target.mailbox.mailbox_id, &target.folder.id, None)
            .await
            .unwrap_or_default();
        let writable = target.writable && !force_read_only;
        let highest_modseq = target.highest_modseq(&messages);

        let all_flags = vec![
            Flag::Answered,
            Flag::Flagged,
            Flag::Deleted,
            Flag::Seen,
            Flag::Draft,
        ];
        write_response(stream, &Response::Data(Data::Flags(all_flags.clone()))).await?;
        write_response(stream, &Response::Data(Data::Exists(messages.len() as u32))).await?;
        write_response(stream, &Response::Data(Data::Recent(0))).await?;

        let uid_validity =
            NonZeroU32::new(target.folder.uid_validity.max(1) as u32).unwrap_or(NonZeroU32::MIN);
        write_response(
            stream,
            &Response::Status(
                Status::ok(None, Some(Code::UidValidity(uid_validity)), "UIDs valid").unwrap(),
            ),
        )
        .await?;
        let uid_next =
            NonZeroU32::new(target.folder.next_uid.max(1) as u32).unwrap_or(NonZeroU32::MIN);
        write_response(
            stream,
            &Response::Status(
                Status::ok(None, Some(Code::UidNext(uid_next)), "Predicted next UID").unwrap(),
            ),
        )
        .await?;
        if let Some(first_unseen_idx) = messages.iter().position(|m| !m.is_seen) {
            if let Some(nz) = NonZeroU32::new((first_unseen_idx + 1) as u32) {
                write_response(
                    stream,
                    &Response::Status(
                        Status::ok(None, Some(Code::Unseen(nz)), "First unseen").unwrap(),
                    ),
                )
                .await?;
            }
        }
        let perm_flags: Vec<FlagPerm<'static>> = if writable {
            all_flags.into_iter().map(FlagPerm::from).collect()
        } else {
            Vec::new()
        };
        write_response(
            stream,
            &Response::Status(
                Status::ok(
                    None,
                    Some(Code::PermanentFlags(perm_flags)),
                    if writable {
                        "Permanent flags"
                    } else {
                        "No permanent flags permitted"
                    },
                )
                .unwrap(),
            ),
        )
        .await?;
        if let Some(hms) = NonZeroU64::new(highest_modseq as u64) {
            write_response(
                stream,
                &Response::Status(
                    Status::ok(None, Some(Code::HighestModSeq(hms)), "Highest").unwrap(),
                ),
            )
            .await?;
        }

        Ok(SelectedFolder {
            mailbox_id: target.mailbox.mailbox_id,
            folder_id: target.folder.id,
            writable,
            highest_modseq,
            synced_version: None,
            messages,
        })
    }

    /// Refreshes flags and modseq for UIDs already present in `sel.messages` without
    /// altering sequence numbers (RFC 3501 §5.2 / §7.4.1 prohibits shifting sequence
    /// numbers before untagged EXPUNGE is emitted on NOOP/CHECK/EXPUNGE/IDLE).
    async fn refresh_selected_flags_in_place(
        &self,
        sel: &mut SelectedFolder,
        range: std::ops::Range<usize>,
    ) {
        let messages = &mut sel.messages[range];
        let (Some(first), Some(last)) = (messages.first(), messages.last()) else {
            return;
        };
        let uids = (first.imap_uid, last.imap_uid);
        let Ok(fresh) = self
            .store
            .imap_fetch_uids(&sel.mailbox_id, &sel.folder_id, Some(uids))
            .await
        else {
            return;
        };
        let fresh_map: HashMap<i64, _> = fresh.into_iter().map(|m| (m.imap_uid, m)).collect();
        for meta in messages {
            if let Some(updated) = fresh_map.get(&meta.imap_uid) {
                meta.is_seen = updated.is_seen;
                meta.is_flagged = updated.is_flagged;
                meta.is_draft = updated.is_draft;
                meta.is_answered = updated.is_answered;
                meta.modseq = updated.modseq;
                sel.highest_modseq = sel.highest_modseq.max(updated.modseq);
            }
        }
    }

    async fn sync_selected(
        &self,
        stream: &mut MaybeTlsStream,
        sel: &mut SelectedFolder,
        emit_updates: bool,
    ) -> std::io::Result<()> {
        // Read the version before loading membership. A concurrent commit
        // then forces another refresh on the next poll. A partial FETCH or
        // STORE can advance highest_modseq without reconciling EXPUNGEs.
        let version = self
            .store
            .imap_folder_version(&sel.mailbox_id, &sel.folder_id)
            .await
            .ok()
            .flatten();
        if version.is_some() && version == sel.synced_version {
            return Ok(());
        }
        let Ok(fresh) = self
            .store
            .imap_fetch_uids(&sel.mailbox_id, &sel.folder_id, None)
            .await
        else {
            return Ok(());
        };
        let fresh_uids: HashSet<i64> = fresh.iter().map(|m| m.imap_uid).collect();
        let old_uids: HashSet<i64> = sel.messages.iter().map(|m| m.imap_uid).collect();

        if emit_updates {
            let mut expunged_seqs = Vec::new();
            for (idx, m) in sel.messages.iter().enumerate() {
                if !fresh_uids.contains(&m.imap_uid) {
                    expunged_seqs.push((idx + 1) as u32);
                }
            }
            for seq in expunged_seqs.into_iter().rev() {
                if let Some(nz) = NonZeroU32::new(seq) {
                    write_response(stream, &Response::Data(Data::Expunge(nz))).await?;
                }
            }

            let added_count = fresh
                .iter()
                .filter(|m| !old_uids.contains(&m.imap_uid))
                .count();
            if added_count > 0 || fresh.len() != sel.messages.len() {
                write_response(stream, &Response::Data(Data::Exists(fresh.len() as u32))).await?;
            }
        }

        sel.highest_modseq = fresh
            .iter()
            .map(|m| m.modseq)
            .fold(sel.highest_modseq, i64::max);
        sel.messages = fresh;
        sel.synced_version = version;
        Ok(())
    }

    async fn perform_expunge(
        &self,
        stream: &mut MaybeTlsStream,
        workspace_id: &str,
        sel: &mut SelectedFolder,
        uid_filter: Option<&Vec<i64>>,
    ) -> std::io::Result<()> {
        let del_set = self.get_deleted_set(&sel.mailbox_id, &sel.folder_id);
        let to_expunge: Vec<i64> = sel
            .messages
            .iter()
            .filter(|m| {
                del_set.contains(&m.imap_uid)
                    && uid_filter.is_none_or(|allowed| allowed.contains(&m.imap_uid))
            })
            .map(|m| m.imap_uid)
            .collect();
        if to_expunge.is_empty() {
            return Ok(());
        }
        let expunged = self
            .store
            .imap_expunge_uids(workspace_id, &sel.mailbox_id, &sel.folder_id, &to_expunge)
            .await
            .unwrap_or_default();
        let exp_set: HashSet<i64> = expunged.into_iter().collect();
        if exp_set.is_empty() {
            return Ok(());
        }

        let mut seqs = Vec::new();
        for (idx, m) in sel.messages.iter().enumerate() {
            if exp_set.contains(&m.imap_uid) {
                seqs.push((idx + 1) as u32);
            }
        }
        for seq in seqs.into_iter().rev() {
            if let Some(nz) = NonZeroU32::new(seq) {
                write_response(stream, &Response::Data(Data::Expunge(nz))).await?;
            }
        }
        sel.messages.retain(|m| !exp_set.contains(&m.imap_uid));
        self.remove_deleted_uids(&sel.mailbox_id, &sel.folder_id, &exp_set);
        Ok(())
    }

    fn try_acquire_idle(&self, mailbox_id: &str) -> Option<IdleGuard> {
        let mut guard = self.idle_counts.lock().ok()?;
        let count = guard.entry(mailbox_id.to_string()).or_insert(0);
        if *count >= self.config.max_idle_connections_per_mailbox {
            return None;
        }
        *count += 1;
        Some(IdleGuard {
            counts: self.idle_counts.clone(),
            mailbox_id: mailbox_id.to_string(),
        })
    }

    fn get_deleted_set(&self, mailbox_id: &str, folder_id: &str) -> HashSet<i64> {
        self.deleted_flags
            .lock()
            .ok()
            .and_then(|g| {
                g.get(&(mailbox_id.to_string(), folder_id.to_string()))
                    .cloned()
            })
            .unwrap_or_default()
    }

    fn update_deleted_uids(
        &self,
        mailbox_id: &str,
        folder_id: &str,
        uids: &[i64],
        op: FlagOp,
        has_deleted: bool,
    ) {
        let Ok(mut guard) = self.deleted_flags.lock() else {
            return;
        };
        let key = (mailbox_id.to_string(), folder_id.to_string());
        let set = guard.entry(key).or_default();
        for &uid in uids {
            match op {
                FlagOp::Set => {
                    if has_deleted {
                        set.insert(uid);
                    } else {
                        set.remove(&uid);
                    }
                }
                FlagOp::Add => {
                    if has_deleted {
                        set.insert(uid);
                    }
                }
                FlagOp::Remove => {
                    if has_deleted {
                        set.remove(&uid);
                    }
                }
            }
        }
    }

    fn remove_deleted_uids(&self, mailbox_id: &str, folder_id: &str, uids: &HashSet<i64>) {
        if let Ok(mut guard) = self.deleted_flags.lock() {
            if let Some(set) = guard.get_mut(&(mailbox_id.to_string(), folder_id.to_string())) {
                set.retain(|u| !uids.contains(u));
            }
        }
    }

    fn take_deleted_uids(&self, mailbox_id: &str, folder_id: &str) -> Vec<i64> {
        self.deleted_flags
            .lock()
            .ok()
            .and_then(|mut g| g.remove(&(mailbox_id.to_string(), folder_id.to_string())))
            .map(|s| s.into_iter().collect())
            .unwrap_or_default()
    }
}

struct IdleGuard {
    counts: Arc<Mutex<HashMap<String, usize>>>,
    mailbox_id: String,
}

impl Drop for IdleGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.counts.lock() {
            if let Some(c) = guard.get_mut(&self.mailbox_id) {
                *c = c.saturating_sub(1);
                if *c == 0 {
                    guard.remove(&self.mailbox_id);
                }
            }
        }
    }
}

#[derive(Clone)]
struct ImapFolderTarget {
    mailbox_modseq: i64,
    imap_name: String,
    special_use: Option<&'static str>,
    mailbox: AuthorizedMailbox,
    folder: FolderRecord,
    writable: bool,
}

struct SelectedFolder {
    mailbox_id: String,
    folder_id: String,
    writable: bool,
    highest_modseq: i64,
    synced_version: Option<(i64, i64)>,
    messages: Vec<ImapMessageMeta>,
}

fn primary_personal_mailbox(auth: &AuthSession) -> Option<&AuthorizedMailbox> {
    auth.mailboxes
        .iter()
        .find(|m| m.can_read && m.kind == MailboxKind::Personal)
}

fn find_target_folder(targets: &[ImapFolderTarget], raw_name: &str) -> Option<ImapFolderTarget> {
    let cleaned = raw_name.trim().trim_end_matches('/');
    targets
        .iter()
        .find(|t| t.imap_name.eq_ignore_ascii_case(cleaned))
        .cloned()
}

impl ImapFolderTarget {
    // An expunged message may have carried the largest visible MODSEQ.
    // The persisted clock survives expunges, including an empty folder.
    fn highest_modseq(&self, messages: &[ImapMessageMeta]) -> i64 {
        messages
            .iter()
            .map(|m| m.modseq)
            .fold(self.mailbox_modseq.max(1), i64::max)
    }
}

// IMAP4rev1 uses modified UTF-7 on the wire. Match, authorize and store the
// decoded names so the base64 alphabet is never compared case-insensitively.
fn decode_mailbox_name(bytes: &[u8]) -> String {
    utf7::IMAP
        .decode(bytes)
        .unwrap_or_else(|_| String::from_utf8_lossy(bytes).into_owned())
}

fn wire_mailbox(name: &str) -> Mailbox<'static> {
    Mailbox::try_from(utf7::IMAP.encode(name)).unwrap_or(Mailbox::Inbox)
}

fn mailbox_to_string(mb: &Mailbox<'_>) -> String {
    match mb {
        Mailbox::Inbox => "INBOX".to_string(),
        Mailbox::Other(other) => decode_mailbox_name(other.as_ref()),
    }
}

fn combine_list_pattern(reference: &str, pattern: &str) -> String {
    let r = reference.trim();
    if r.is_empty() {
        return pattern.to_string();
    }
    if r.ends_with('/') || pattern.starts_with('/') {
        format!("{r}{pattern}")
    } else {
        format!("{r}/{pattern}")
    }
}

pub fn imap_wildcard_match(pattern: &str, candidate: &str) -> bool {
    let p: Vec<char> = pattern.to_ascii_lowercase().chars().collect();
    let s: Vec<char> = candidate.to_ascii_lowercase().chars().collect();
    wildcard_dp(&p, &s)
}

fn wildcard_dp(p: &[char], s: &[char]) -> bool {
    let mut memo = vec![vec![None; s.len() + 1]; p.len() + 1];
    fn go(pi: usize, si: usize, p: &[char], s: &[char], memo: &mut [Vec<Option<bool>>]) -> bool {
        if let Some(cached) = memo[pi][si] {
            return cached;
        }
        let res = if pi == p.len() {
            si == s.len()
        } else {
            match p[pi] {
                '*' => go(pi + 1, si, p, s, memo) || (si < s.len() && go(pi, si + 1, p, s, memo)),
                '%' => {
                    go(pi + 1, si, p, s, memo)
                        || (si < s.len() && s[si] != '/' && go(pi, si + 1, p, s, memo))
                }
                ch => si < s.len() && s[si] == ch && go(pi + 1, si + 1, p, s, memo),
            }
        };
        memo[pi][si] = Some(res);
        res
    }
    go(0, 0, p, s, &mut memo)
}

fn build_capabilities(tls_active: bool, loopback_plain_allowed: bool) -> Vec1<Capability<'static>> {
    let mut caps = vec![Capability::Imap4Rev1];
    if !tls_active && !loopback_plain_allowed {
        caps.push(Capability::StartTls);
        caps.push(Capability::LoginDisabled);
    } else {
        caps.push(Capability::Auth(AuthMechanism::Plain));
        caps.push(Capability::Auth(AuthMechanism::OAuthBearer));
    }
    caps.push(Capability::LiteralPlus);
    caps.push(Capability::Idle);
    caps.push(Capability::Namespace);
    if let Ok(su) = Capability::try_from("SPECIAL-USE") {
        caps.push(su);
    }
    caps.push(Capability::Move);
    caps.push(Capability::CondStore);
    caps.push(Capability::UidPlus);
    caps.push(Capability::Id);
    caps.push(Capability::Enable);
    caps.push(Capability::Unselect);
    caps.push(Capability::SaslIr);
    Vec1::try_from(caps).unwrap()
}

fn privacy_required_code() -> Code<'static> {
    Code::Other(CodeOther::unvalidated(b"PRIVACYREQUIRED".as_slice()))
}

fn noperm_code() -> Code<'static> {
    Code::Other(CodeOther::unvalidated(b"NOPERM".as_slice()))
}

fn auth_failed_code() -> Code<'static> {
    Code::Other(CodeOther::unvalidated(b"AUTHENTICATIONFAILED".as_slice()))
}

fn meta_to_flags(meta: &ImapMessageMeta, is_deleted: bool) -> Vec<FlagFetch<'static>> {
    let mut out = Vec::new();
    if meta.is_seen {
        out.push(FlagFetch::Flag(Flag::Seen));
    }
    if meta.is_flagged {
        out.push(FlagFetch::Flag(Flag::Flagged));
    }
    if meta.is_draft {
        out.push(FlagFetch::Flag(Flag::Draft));
    }
    if meta.is_answered {
        out.push(FlagFetch::Flag(Flag::Answered));
    }
    if is_deleted {
        out.push(FlagFetch::Flag(Flag::Deleted));
    }
    out
}

fn ms_to_imap_datetime(ms: i64) -> ImapDateTime {
    let dt = ChronoDateTime::<Utc>::from_timestamp_millis(ms)
        .unwrap_or_else(Utc::now)
        .with_timezone(&FixedOffset::east_opt(0).unwrap());
    let clean = FixedOffset::east_opt(0)
        .unwrap()
        .with_ymd_and_hms(
            dt.year().clamp(1970, 9999),
            dt.month(),
            dt.day(),
            dt.hour(),
            dt.minute(),
            dt.second(),
        )
        .single()
        .unwrap_or_else(|| {
            FixedOffset::east_opt(0)
                .unwrap()
                .with_ymd_and_hms(2026, 1, 1, 0, 0, 0)
                .unwrap()
        });
    ImapDateTime::try_from(clean).unwrap_or_else(|_| {
        ImapDateTime::unvalidated(
            FixedOffset::east_opt(0)
                .unwrap()
                .with_ymd_and_hms(2026, 1, 1, 0, 0, 0)
                .unwrap(),
        )
    })
}

use chrono::Timelike;

/// $O(k)$ membership check against an IMAP `SequenceSet` without expanding huge ranges
/// such as `1:4294967295` (prevents 4-billion-iteration CPU DoS in `SEARCH`).
fn sequence_set_contains(set: &SequenceSet, largest: NonZeroU32, value: u32) -> bool {
    for seq in set.0.as_ref() {
        match seq {
            Sequence::Single(v) => {
                if v.expand(largest).get() == value {
                    return true;
                }
            }
            Sequence::Range(a, b) => {
                let x = a.expand(largest).get();
                let y = b.expand(largest).get();
                if value >= x.min(y) && value <= x.max(y) {
                    return true;
                }
            }
        }
    }
    false
}

fn resolve_matching_indices(
    messages: &[ImapMessageMeta],
    set: &SequenceSet,
    uid_mode: bool,
) -> Vec<usize> {
    if messages.is_empty() {
        return Vec::new();
    }
    let largest = if uid_mode {
        messages
            .iter()
            .map(|m| m.imap_uid.max(1) as u32)
            .max()
            .unwrap_or(1)
    } else {
        messages.len() as u32
    };
    let largest_nz = NonZeroU32::new(largest).unwrap_or(NonZeroU32::MIN);
    let mut ranges: Vec<(u32, u32)> = Vec::new();
    for seq in set.0.as_ref() {
        match seq {
            Sequence::Single(v) => {
                let n = v.expand(largest_nz).get();
                ranges.push((n, n));
            }
            Sequence::Range(a, b) => {
                let x = a.expand(largest_nz).get();
                let y = b.expand(largest_nz).get();
                ranges.push((x.min(y), x.max(y)));
            }
        }
    }
    let mut out = Vec::new();
    for (idx, m) in messages.iter().enumerate() {
        let num = if uid_mode {
            m.imap_uid.max(1) as u32
        } else {
            (idx + 1) as u32
        };
        if ranges.iter().any(|(lo, hi)| num >= *lo && num <= *hi) {
            out.push(idx);
        }
    }
    out
}

fn resolve_matching_uids(
    messages: &[ImapMessageMeta],
    set: &SequenceSet,
    uid_mode: bool,
) -> Vec<i64> {
    resolve_matching_indices(messages, set, uid_mode)
        .into_iter()
        .map(|i| messages[i].imap_uid)
        .collect()
}

fn build_copyuid_code(uid_validity: i64, pairs: &[(i64, i64)]) -> Option<Code<'static>> {
    if pairs.is_empty() {
        return None;
    }
    let uv = NonZeroU32::new(uid_validity.max(1) as u32)?;
    let src: Vec<UidElement> = pairs
        .iter()
        .filter_map(|(s, _)| NonZeroU32::new((*s).max(1) as u32).map(UidElement::Single))
        .collect();
    let dst: Vec<UidElement> = pairs
        .iter()
        .filter_map(|(_, d)| NonZeroU32::new((*d).max(1) as u32).map(UidElement::Single))
        .collect();
    let src_set = UidSet(Vec1::try_from(src).ok()?);
    let dst_set = UidSet(Vec1::try_from(dst).ok()?);
    Some(Code::CopyUid {
        uid_validity: uv,
        source: src_set,
        destination: dst_set,
    })
}

fn criteria_contains_modseq(keys: &[SearchKey<'_>]) -> bool {
    for k in keys {
        match k {
            SearchKey::ModSequence { .. } => return true,
            SearchKey::And(sub) if criteria_contains_modseq(sub.as_ref()) => return true,
            SearchKey::Not(sub) if criteria_contains_modseq(std::slice::from_ref(sub.as_ref())) => {
                return true;
            }
            SearchKey::Or(a, b)
                if criteria_contains_modseq(std::slice::from_ref(a.as_ref()))
                    || criteria_contains_modseq(std::slice::from_ref(b.as_ref())) =>
            {
                return true;
            }
            _ => {}
        }
    }
    false
}

#[allow(clippy::too_many_arguments)]
fn eval_search_keys<'a>(
    store: &'a MailStore,
    all_messages: &'a [ImapMessageMeta],
    keys: &'a [SearchKey<'a>],
    seq: u32,
    meta: &'a ImapMessageMeta,
    is_deleted: bool,
    raw_cache: &'a mut HashMap<String, Vec<u8>>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + 'a>> {
    Box::pin(async move {
        for key in keys {
            if !eval_single_search_key(store, all_messages, key, seq, meta, is_deleted, raw_cache)
                .await
            {
                return false;
            }
        }
        true
    })
}

async fn get_cached_raw<'a>(
    store: &MailStore,
    meta: &ImapMessageMeta,
    raw_cache: &'a mut HashMap<String, Vec<u8>>,
) -> &'a [u8] {
    if !raw_cache.contains_key(&meta.raw_blob_key) {
        let bytes = store
            .get_blob_raw(&meta.raw_blob_key)
            .await
            .map(|(b, _)| b.to_vec())
            .unwrap_or_default();
        raw_cache.insert(meta.raw_blob_key.clone(), bytes);
    }
    raw_cache
        .get(&meta.raw_blob_key)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

#[allow(clippy::too_many_arguments)]
fn eval_single_search_key<'a>(
    store: &'a MailStore,
    all_messages: &'a [ImapMessageMeta],
    key: &'a SearchKey<'a>,
    seq: u32,
    meta: &'a ImapMessageMeta,
    is_deleted: bool,
    raw_cache: &'a mut HashMap<String, Vec<u8>>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + 'a>> {
    Box::pin(async move {
        match key {
            SearchKey::All => true,
            SearchKey::And(sub) => {
                eval_search_keys(
                    store,
                    all_messages,
                    sub.as_ref(),
                    seq,
                    meta,
                    is_deleted,
                    raw_cache,
                )
                .await
            }
            SearchKey::Not(sub) => {
                !eval_single_search_key(store, all_messages, sub, seq, meta, is_deleted, raw_cache)
                    .await
            }
            SearchKey::Or(a, b) => {
                if eval_single_search_key(store, all_messages, a, seq, meta, is_deleted, raw_cache)
                    .await
                {
                    true
                } else {
                    eval_single_search_key(store, all_messages, b, seq, meta, is_deleted, raw_cache)
                        .await
                }
            }
            SearchKey::SequenceSet(set) => {
                let largest = NonZeroU32::new(all_messages.len().max(1) as u32).unwrap();
                sequence_set_contains(set, largest, seq)
            }
            SearchKey::Uid(set) => {
                let largest = NonZeroU32::new(
                    all_messages
                        .iter()
                        .map(|m| m.imap_uid.max(1) as u32)
                        .max()
                        .unwrap_or(1),
                )
                .unwrap();
                sequence_set_contains(set, largest, meta.imap_uid.max(1) as u32)
            }
            SearchKey::Seen => meta.is_seen,
            SearchKey::Unseen => !meta.is_seen,
            SearchKey::Flagged => meta.is_flagged,
            SearchKey::Unflagged => !meta.is_flagged,
            SearchKey::Draft => meta.is_draft,
            SearchKey::Undraft => !meta.is_draft,
            SearchKey::Answered => meta.is_answered,
            SearchKey::Unanswered => !meta.is_answered,
            SearchKey::Deleted => is_deleted,
            SearchKey::Undeleted => !is_deleted,
            SearchKey::Recent | SearchKey::New => false,
            SearchKey::Old => true,
            SearchKey::Larger(n) => (meta.raw_size.max(0) as u32) > *n,
            SearchKey::Smaller(n) => (meta.raw_size.max(0) as u32) < *n,
            SearchKey::Subject(s) => {
                let needle = String::from_utf8_lossy(s.as_ref()).to_ascii_lowercase();
                meta.subject.to_ascii_lowercase().contains(&needle)
            }
            SearchKey::From(s) => {
                let needle = String::from_utf8_lossy(s.as_ref()).to_ascii_lowercase();
                if meta.from_json.to_ascii_lowercase().contains(&needle) {
                    return true;
                }
                let raw = get_cached_raw(store, meta, raw_cache).await;
                MessageParser::new().parse(raw).is_some_and(|p| {
                    p.headers().iter().any(|h| {
                        h.name().as_str().eq_ignore_ascii_case("from")
                            && String::from_utf8_lossy(h.raw_value())
                                .to_ascii_lowercase()
                                .contains(&needle)
                    })
                })
            }
            SearchKey::To(s) => {
                let needle = String::from_utf8_lossy(s.as_ref()).to_ascii_lowercase();
                if meta.to_json.to_ascii_lowercase().contains(&needle) {
                    return true;
                }
                let raw = get_cached_raw(store, meta, raw_cache).await;
                MessageParser::new().parse(raw).is_some_and(|p| {
                    p.headers().iter().any(|h| {
                        h.name().as_str().eq_ignore_ascii_case("to")
                            && String::from_utf8_lossy(h.raw_value())
                                .to_ascii_lowercase()
                                .contains(&needle)
                    })
                })
            }
            SearchKey::Before(d) => {
                let recv = ChronoDateTime::<Utc>::from_timestamp_millis(meta.received_at)
                    .map(|dt| dt.date_naive());
                recv.is_some_and(|rd| rd < *d.as_ref())
            }
            SearchKey::On(d) => {
                let recv = ChronoDateTime::<Utc>::from_timestamp_millis(meta.received_at)
                    .map(|dt| dt.date_naive());
                recv.is_some_and(|rd| rd == *d.as_ref())
            }
            SearchKey::Since(d) => {
                let recv = ChronoDateTime::<Utc>::from_timestamp_millis(meta.received_at)
                    .map(|dt| dt.date_naive());
                recv.is_some_and(|rd| rd >= *d.as_ref())
            }
            SearchKey::ModSequence { modseq, .. } => (meta.modseq.max(0) as u64) >= *modseq,
            SearchKey::Body(s) => {
                let needle = String::from_utf8_lossy(s.as_ref()).to_ascii_lowercase();
                let raw = get_cached_raw(store, meta, raw_cache).await;
                if let Ok(parsed) = parse_rfc5322(raw, &MimeLimits::default()) {
                    parsed.body_text.to_ascii_lowercase().contains(&needle)
                        || parsed
                            .body_html
                            .as_deref()
                            .is_some_and(|h| h.to_ascii_lowercase().contains(&needle))
                } else {
                    String::from_utf8_lossy(raw)
                        .to_ascii_lowercase()
                        .contains(&needle)
                }
            }
            SearchKey::Text(s) => {
                let needle = String::from_utf8_lossy(s.as_ref()).to_ascii_lowercase();
                if meta.subject.to_ascii_lowercase().contains(&needle)
                    || meta.from_json.to_ascii_lowercase().contains(&needle)
                    || meta.to_json.to_ascii_lowercase().contains(&needle)
                {
                    return true;
                }
                let raw = get_cached_raw(store, meta, raw_cache).await;
                String::from_utf8_lossy(raw)
                    .to_ascii_lowercase()
                    .contains(&needle)
            }
            SearchKey::Cc(s) | SearchKey::Bcc(s) => {
                let needle = String::from_utf8_lossy(s.as_ref()).to_ascii_lowercase();
                let header_name = if matches!(key, SearchKey::Cc(_)) {
                    "cc"
                } else {
                    "bcc"
                };
                let raw = get_cached_raw(store, meta, raw_cache).await;
                if let Ok(parsed) = parse_rfc5322(raw, &MimeLimits::default()) {
                    let list = if header_name == "cc" {
                        &parsed.cc
                    } else {
                        &parsed.bcc
                    };
                    if list.iter().any(|a| {
                        a.email.to_ascii_lowercase().contains(&needle)
                            || a.name
                                .as_deref()
                                .is_some_and(|n| n.to_ascii_lowercase().contains(&needle))
                    }) {
                        return true;
                    }
                }
                MessageParser::new().parse(raw).is_some_and(|p| {
                    p.headers().iter().any(|h| {
                        h.name().as_str().eq_ignore_ascii_case(header_name)
                            && String::from_utf8_lossy(h.raw_value())
                                .to_ascii_lowercase()
                                .contains(&needle)
                    })
                })
            }
            SearchKey::Header(name, val) => {
                let want_name = String::from_utf8_lossy(name.as_ref()).to_ascii_lowercase();
                let want_val = String::from_utf8_lossy(val.as_ref()).to_ascii_lowercase();
                let raw = get_cached_raw(store, meta, raw_cache).await;
                let Some(parsed) = MessageParser::new().parse(raw) else {
                    return false;
                };
                parsed.headers().iter().any(|h| {
                    h.name().as_str().eq_ignore_ascii_case(&want_name)
                        && (want_val.is_empty()
                            || String::from_utf8_lossy(h.raw_value())
                                .to_ascii_lowercase()
                                .contains(&want_val))
                })
            }
            SearchKey::SentBefore(d) | SearchKey::SentOn(d) | SearchKey::SentSince(d) => {
                let raw = get_cached_raw(store, meta, raw_cache).await;
                let Some(parsed) = MessageParser::new().parse(raw) else {
                    return false;
                };
                // RFC 3501 §6.4.4: SENTBEFORE / SENTON / SENTSINCE compare the Date: header's
                // calendar date directly, disregarding time and timezone (do NOT shift to UTC).
                let Some(dt) = parsed.date().and_then(|dt| {
                    chrono::NaiveDate::from_ymd_opt(
                        i32::from(dt.year),
                        u32::from(dt.month),
                        u32::from(dt.day),
                    )
                }) else {
                    return false;
                };
                match key {
                    SearchKey::SentBefore(_) => dt < *d.as_ref(),
                    SearchKey::SentOn(_) => dt == *d.as_ref(),
                    SearchKey::SentSince(_) => dt >= *d.as_ref(),
                    _ => false,
                }
            }
            _ => false,
        }
    })
}

async fn write_greeting(
    stream: &mut MaybeTlsStream,
    greeting: &Greeting<'_>,
) -> std::io::Result<()> {
    let bytes = GreetingCodec::default().encode(greeting).dump();
    stream.write_all(&bytes).await?;
    stream.flush().await
}

async fn write_response(
    stream: &mut MaybeTlsStream,
    response: &Response<'_>,
) -> std::io::Result<()> {
    let bytes = ResponseCodec::default().encode(response).dump();
    stream.write_all(&bytes).await?;
    stream.flush().await
}

async fn write_ok(
    stream: &mut MaybeTlsStream,
    tag: Tag<'static>,
    code: Option<Code<'static>>,
    text: &str,
) -> std::io::Result<()> {
    let resp = Response::Status(Status::ok(Some(tag), code, text.to_string()).unwrap());
    write_response(stream, &resp).await
}

async fn write_no(
    stream: &mut MaybeTlsStream,
    tag: Tag<'static>,
    code: Option<Code<'static>>,
    text: &str,
) -> std::io::Result<()> {
    let safe = sanitize_imap_text(text);
    let resp = Response::Status(Status::no(Some(tag), code, safe).unwrap());
    write_response(stream, &resp).await
}

async fn write_bad(
    stream: &mut MaybeTlsStream,
    tag: Tag<'static>,
    code: Option<Code<'static>>,
    text: &str,
) -> std::io::Result<()> {
    let safe = sanitize_imap_text(text);
    let resp = Response::Status(Status::bad(Some(tag), code, safe).unwrap());
    write_response(stream, &resp).await
}

fn sanitize_imap_text(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| c.is_ascii() && !matches!(c, '\r' | '\n' | '\0'))
        .collect();
    if cleaned.is_empty() {
        "Error".to_string()
    } else {
        cleaned
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wildcard_matching_handles_asterisk_and_percent() {
        assert!(imap_wildcard_match("*", "INBOX"));
        assert!(imap_wildcard_match("*", "Shared/team@example.com/INBOX"));
        assert!(imap_wildcard_match("%", "INBOX"));
        assert!(!imap_wildcard_match("%", "Shared/team@example.com/INBOX"));
        assert!(imap_wildcard_match("Shared/%", "Shared/team@example.com"));
        assert!(imap_wildcard_match(
            "Shared/team@example.com/*",
            "Shared/team@example.com/Sent"
        ));
    }

    #[test]
    fn capabilities_preserve_required_tokens() {
        let caps = build_capabilities(true, false);
        let rendered: Vec<String> = caps.as_ref().iter().map(|c| c.to_string()).collect();
        for required in crate::IMAP_CAPABILITIES {
            assert!(
                rendered.iter().any(|r| r.eq_ignore_ascii_case(required)),
                "missing capability {required} in {rendered:?}"
            );
        }
        assert!(!rendered.iter().any(|r| r == "LOGINDISABLED"));

        let pre_tls = build_capabilities(false, false);
        let pre_rendered: Vec<String> = pre_tls.as_ref().iter().map(|c| c.to_string()).collect();
        assert!(pre_rendered.iter().any(|r| r == "STARTTLS"));
        assert!(pre_rendered.iter().any(|r| r == "LOGINDISABLED"));
        assert!(!pre_rendered.iter().any(|r| r.starts_with("AUTH=")));
    }
}
