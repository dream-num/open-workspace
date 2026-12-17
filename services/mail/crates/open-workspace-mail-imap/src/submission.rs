use crate::auth::{
    auth_transport_allowed, decode_sasl_b64, parse_sasl_oauthbearer, parse_sasl_plain, AuthSession,
    MaybeTlsStream,
};
use crate::{MailboxSignal, SubmissionSink};
use open_workspace_mail_mime::{
    build_rfc5322, parse_rfc5322, BuildAttachmentInput, BuildMessageInput, MimeLimits,
};
use open_workspace_mail_model::gateway::{GatewayClient, GatewayRoutePolicy};
use open_workspace_mail_model::{GatewayAuthRequest, MailError};
use std::collections::BTreeMap;
use std::fmt;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, watch};
use tokio_rustls::TlsAcceptor;
use tracing::{debug, warn};

/// Standard EICAR antivirus test signature (aligned with `modules/mail/contracts/policies.ts`).
pub const EICAR_TEST_SIGNATURE: &str =
    r"X5O!P%@AP[4\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";

const DANGEROUS_EXTENSIONS: &[&str] = &[
    ".exe", ".bat", ".cmd", ".scr", ".pif", ".com", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh",
    ".ps1", ".msi", ".dll", ".cpl", ".hta", ".jar",
];

const DANGEROUS_CONTENT_TYPES: &[&str] = &[
    "application/x-msdownload",
    "application/x-dosexec",
    "application/x-executable",
    "application/x-msdos-program",
    "application/vnd.microsoft.portable-executable",
    "application/x-bat",
    "application/x-sh",
];

const MAX_RECIPIENTS_PER_SUBMISSION: usize = 100;
const MAX_SMTP_COMMAND_LINE: usize = 2048;
const MAX_SMTP_DATA_LINE: usize = 64 * 1024;

#[derive(Clone)]
pub struct SubmissionConfig {
    pub starttls_bind: Option<SocketAddr>,
    pub tls_bind: Option<SocketAddr>,
    pub tls: Arc<rustls::ServerConfig>,
    pub ehlo_domain: String,
    pub max_message_bytes: usize,
    pub reauth_interval: Duration,
    pub allow_plain_over_loopback_in_test: bool,
}

impl fmt::Debug for SubmissionConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SubmissionConfig")
            .field("starttls_bind", &self.starttls_bind)
            .field("tls_bind", &self.tls_bind)
            .field("ehlo_domain", &self.ehlo_domain)
            .field("max_message_bytes", &self.max_message_bytes)
            .field("reauth_interval", &self.reauth_interval)
            .field(
                "allow_plain_over_loopback_in_test",
                &self.allow_plain_over_loopback_in_test,
            )
            .finish()
    }
}

pub struct SubmissionServer {
    config: SubmissionConfig,
    gateway: Arc<dyn GatewayClient>,
    sink: Arc<dyn SubmissionSink>,
    signal_tx: broadcast::Sender<MailboxSignal>,
}

impl SubmissionServer {
    pub fn new(
        config: SubmissionConfig,
        gateway: Arc<dyn GatewayClient>,
        sink: Arc<dyn SubmissionSink>,
        signal_tx: broadcast::Sender<MailboxSignal>,
    ) -> Self {
        Self {
            config,
            gateway,
            sink,
            signal_tx,
        }
    }

    pub async fn serve(self, shutdown: watch::Receiver<bool>) -> std::io::Result<()> {
        let starttls_listener = match self.config.starttls_bind {
            Some(addr) => Some(TcpListener::bind(addr).await?),
            None => None,
        };
        let tls_listener = match self.config.tls_bind {
            Some(addr) => Some(TcpListener::bind(addr).await?),
            None => None,
        };
        self.serve_listeners(starttls_listener, tls_listener, shutdown)
            .await
    }

    pub async fn serve_listeners(
        self,
        starttls_listener: Option<TcpListener>,
        tls_listener: Option<TcpListener>,
        mut shutdown: watch::Receiver<bool>,
    ) -> std::io::Result<()> {
        let server = Arc::new(self);
        let tls_acceptor = TlsAcceptor::from(server.config.tls.clone());

        let mut tasks = Vec::new();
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
                                            debug!(%peer, error = %err, "Submission STARTTLS session ended");
                                        }
                                    });
                                }
                                Err(err) => {
                                    warn!(error = %err, "Submission STARTTLS accept failed");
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
                                                    debug!(%peer, error = %err, "Submission TLS session ended");
                                                }
                                            }
                                            Err(err) => {
                                                debug!(%peer, error = %err, "Submission implicit TLS handshake failed");
                                            }
                                        }
                                    });
                                }
                                Err(err) => {
                                    warn!(error = %err, "Submission TLS accept failed");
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
        stream: MaybeTlsStream,
        peer: SocketAddr,
        tls_acceptor: TlsAcceptor,
        mut shutdown: watch::Receiver<bool>,
    ) -> std::io::Result<()> {
        let mut reader = BufReader::new(stream);
        let mut signal_rx = self.signal_tx.subscribe();
        let peer_ip = peer.ip().to_string();

        write_smtp(
            &mut reader,
            &format!(
                "220 {} ESMTP Open Workspace Submission ready\r\n",
                self.config.ehlo_domain
            ),
        )
        .await?;

        let mut session: Option<AuthSession> = None;
        let mut mail_from: Option<(String, String)> = None; // (mailbox_id, address)
        let mut rcpt_to: Vec<String> = Vec::new();
        let mut reauth_tick = tokio::time::interval(self.config.reauth_interval);
        reauth_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        reauth_tick.tick().await; // consume immediate first tick

        loop {
            if *shutdown.borrow() {
                let _ = write_smtp(&mut reader, "421 4.3.2 Service shutting down\r\n").await;
                break;
            }

            let line_opt = tokio::select! {
                res = read_crlf_line(&mut reader, MAX_SMTP_COMMAND_LINE) => res?,
                sig = signal_rx.recv() => {
                    if let Ok(sig) = sig {
                        if let Some(ref auth) = session {
                            if auth.matches_revoked(&sig) {
                                let _ = write_smtp(&mut reader, "421 4.7.0 Authorization revoked\r\n").await;
                                break;
                            }
                        }
                    }
                    continue;
                }
                _ = reauth_tick.tick() => {
                    if let Some(ref mut auth) = session {
                        match auth.revalidate(self.gateway.as_ref(), "smtp", &peer_ip).await {
                            Ok(true) => {}
                            Ok(false) | Err(_) => {
                                let _ = write_smtp(&mut reader, "421 4.7.0 Session authorization revoked\r\n").await;
                                break;
                            }
                        }
                    }
                    continue;
                }
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        let _ = write_smtp(&mut reader, "421 4.3.2 Service shutting down\r\n").await;
                        break;
                    }
                    continue;
                }
            };

            let Some(raw_line) = line_opt else {
                break;
            };
            let line = match std::str::from_utf8(&raw_line) {
                Ok(s) => s.trim_end_matches("\r\n"),
                Err(_) => {
                    write_smtp(&mut reader, "500 5.5.2 Invalid UTF-8 command line\r\n").await?;
                    continue;
                }
            };

            let (verb, rest) = split_smtp_verb(line);
            match verb.as_str() {
                "EHLO" => {
                    let arg = rest.trim();
                    if arg.is_empty() {
                        write_smtp(&mut reader, "501 5.5.4 Syntax: EHLO hostname\r\n").await?;
                        continue;
                    }
                    let mut lines = vec![
                        format!(
                            "250-{} Hello {}\r\n",
                            self.config.ehlo_domain,
                            sanitize_smtp_text(arg)
                        ),
                        format!("250-SIZE {}\r\n", self.config.max_message_bytes),
                        "250-8BITMIME\r\n".to_string(),
                        "250-SMTPUTF8\r\n".to_string(),
                    ];
                    if !reader.get_ref().is_tls() {
                        lines.push("250-STARTTLS\r\n".to_string());
                    }
                    if auth_transport_allowed(
                        reader.get_ref().is_tls(),
                        peer,
                        self.config.allow_plain_over_loopback_in_test,
                    ) {
                        lines.push("250-AUTH PLAIN OAUTHBEARER\r\n".to_string());
                    }
                    lines.push("250 ENHANCEDSTATUSCODES\r\n".to_string());
                    write_smtp(&mut reader, &lines.concat()).await?;
                }
                "HELO" => {
                    let arg = rest.trim();
                    if arg.is_empty() {
                        write_smtp(&mut reader, "501 5.5.4 Syntax: HELO hostname\r\n").await?;
                        continue;
                    }
                    write_smtp(
                        &mut reader,
                        &format!(
                            "250 {} Hello {}\r\n",
                            self.config.ehlo_domain,
                            sanitize_smtp_text(arg)
                        ),
                    )
                    .await?;
                }
                "STARTTLS" => {
                    if !rest.trim().is_empty() {
                        write_smtp(&mut reader, "501 5.5.4 Syntax: STARTTLS\r\n").await?;
                        continue;
                    }
                    if reader.get_ref().is_tls() {
                        write_smtp(&mut reader, "503 5.5.1 TLS already active\r\n").await?;
                        continue;
                    }
                    write_smtp(&mut reader, "220 2.0.0 Ready to start TLS\r\n").await?;
                    let old_stream = reader.into_inner();
                    let tcp = match old_stream.into_plain() {
                        Some(t) => t,
                        None => return Ok(()),
                    };
                    let tls_stream = tls_acceptor
                        .accept(tcp)
                        .await
                        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
                    reader = BufReader::new(MaybeTlsStream::Tls(Box::new(tls_stream)));
                    mail_from = None;
                    rcpt_to.clear();
                }
                "AUTH" => {
                    if !auth_transport_allowed(
                        reader.get_ref().is_tls(),
                        peer,
                        self.config.allow_plain_over_loopback_in_test,
                    ) {
                        write_smtp(
                            &mut reader,
                            "530 5.7.0 Must issue a STARTTLS command first\r\n",
                        )
                        .await?;
                        continue;
                    }
                    if session.is_some() {
                        write_smtp(&mut reader, "503 5.5.1 Already authenticated\r\n").await?;
                        continue;
                    }
                    let mut parts = rest.trim().splitn(2, char::is_whitespace);
                    let mech = parts.next().unwrap_or("").trim().to_ascii_uppercase();
                    let initial_opt = parts.next().map(str::trim).filter(|s| !s.is_empty());

                    let (cred_type, payload_bytes) = match mech.as_str() {
                        "PLAIN" => ("password", initial_opt),
                        "OAUTHBEARER" => ("oauthbearer", initial_opt),
                        _ => {
                            write_smtp(
                                &mut reader,
                                "504 5.5.4 Unrecognized authentication mechanism\r\n",
                            )
                            .await?;
                            continue;
                        }
                    };

                    let b64_line = if let Some(init) = payload_bytes {
                        if init == "=" {
                            String::new()
                        } else {
                            init.to_string()
                        }
                    } else {
                        write_smtp(&mut reader, "334 \r\n").await?;
                        let Some(cont_bytes) =
                            read_crlf_line(&mut reader, MAX_SMTP_COMMAND_LINE).await?
                        else {
                            break;
                        };
                        let cont_str = match std::str::from_utf8(&cont_bytes) {
                            Ok(s) => s.trim_end_matches("\r\n").trim().to_string(),
                            Err(_) => {
                                write_smtp(&mut reader, "501 5.5.2 Invalid UTF-8\r\n").await?;
                                continue;
                            }
                        };
                        if cont_str == "*" {
                            write_smtp(&mut reader, "501 5.7.0 Authentication canceled\r\n")
                                .await?;
                            continue;
                        }
                        cont_str
                    };

                    let decoded = match decode_sasl_b64(&b64_line) {
                        Ok(d) => d,
                        Err(_) => {
                            write_smtp(&mut reader, "501 5.5.2 Invalid base64 SASL data\r\n")
                                .await?;
                            continue;
                        }
                    };

                    let (username, secret) = if mech == "PLAIN" {
                        match parse_sasl_plain(&decoded) {
                            Ok(pair) => pair,
                            Err(_) => {
                                write_smtp(
                                    &mut reader,
                                    "535 5.7.8 Authentication credentials invalid\r\n",
                                )
                                .await?;
                                continue;
                            }
                        }
                    } else {
                        match parse_sasl_oauthbearer(&decoded) {
                            Ok(pair) => pair,
                            Err(_) => {
                                write_smtp(
                                    &mut reader,
                                    "535 5.7.8 Authentication credentials invalid\r\n",
                                )
                                .await?;
                                continue;
                            }
                        }
                    };

                    let auth_req = GatewayAuthRequest {
                        protocol: "smtp".to_string(),
                        username: username.clone(),
                        credential_type: cred_type.to_string(),
                        secret: secret.clone(),
                        client_ip: peer_ip.clone(),
                    };
                    match self.gateway.auth(&auth_req).await {
                        Ok(env) => match AuthSession::from_envelope(
                            username,
                            cred_type.to_string(),
                            secret,
                            env,
                        ) {
                            Ok(s) => {
                                session = Some(s);
                                write_smtp(&mut reader, "235 2.7.0 Authentication successful\r\n")
                                    .await?;
                            }
                            Err(_) => {
                                write_smtp(
                                    &mut reader,
                                    "535 5.7.8 Authentication credentials invalid\r\n",
                                )
                                .await?;
                            }
                        },
                        Err(_) => {
                            write_smtp(
                                &mut reader,
                                "454 4.7.0 Temporary authentication failure\r\n",
                            )
                            .await?;
                        }
                    }
                }
                "MAIL" => {
                    let Some(ref mut auth) = session else {
                        write_smtp(&mut reader, "530 5.7.0 Authentication required\r\n").await?;
                        continue;
                    };
                    if auth.last_reauth.elapsed() >= self.config.reauth_interval {
                        match auth
                            .revalidate(self.gateway.as_ref(), "smtp", &peer_ip)
                            .await
                        {
                            Ok(true) => {}
                            Ok(false) | Err(_) => {
                                write_smtp(
                                    &mut reader,
                                    "421 4.7.0 Session authorization revoked\r\n",
                                )
                                .await?;
                                break;
                            }
                        }
                    }
                    if mail_from.is_some() {
                        write_smtp(&mut reader, "503 5.5.1 Sender already specified\r\n").await?;
                        continue;
                    }
                    let (addr, params) = match parse_envelope_command(rest, "FROM:") {
                        Ok(v) => v,
                        Err(msg) => {
                            write_smtp(&mut reader, &format!("501 5.5.4 {msg}\r\n")).await?;
                            continue;
                        }
                    };
                    if let Some(size_val) = params.iter().find_map(|p| {
                        p.strip_prefix("SIZE=")
                            .or_else(|| p.strip_prefix("size="))
                            .and_then(|s| s.parse::<usize>().ok())
                    }) {
                        if size_val > self.config.max_message_bytes {
                            write_smtp(
                                &mut reader,
                                "552 5.3.4 Message size exceeds fixed maximum message size\r\n",
                            )
                            .await?;
                            continue;
                        }
                    }
                    if addr.is_empty() || !addr.contains('@') {
                        write_smtp(
                            &mut reader,
                            "553 5.7.1 Sender address rejected: valid owned address required\r\n",
                        )
                        .await?;
                        continue;
                    }
                    let authorized = auth
                        .mailboxes
                        .iter()
                        .find(|m| m.address.eq_ignore_ascii_case(&addr));
                    match authorized {
                        Some(mbx) if mbx.can_send_as => {
                            mail_from = Some((mbx.mailbox_id.clone(), mbx.address.clone()));
                            write_smtp(&mut reader, "250 2.1.0 Ok\r\n").await?;
                        }
                        _ => {
                            write_smtp(
                                &mut reader,
                                &format!(
                                    "553 5.7.1 Sender address <{addr}> rejected: not authorized to send as this address\r\n"
                                ),
                            )
                            .await?;
                        }
                    }
                }
                "RCPT" => {
                    if session.is_none() {
                        write_smtp(&mut reader, "530 5.7.0 Authentication required\r\n").await?;
                        continue;
                    }
                    if mail_from.is_none() {
                        write_smtp(&mut reader, "503 5.5.1 Need MAIL command\r\n").await?;
                        continue;
                    }
                    if rcpt_to.len() >= MAX_RECIPIENTS_PER_SUBMISSION {
                        write_smtp(&mut reader, "452 4.5.3 Too many recipients\r\n").await?;
                        continue;
                    }
                    let (addr, _) = match parse_envelope_command(rest, "TO:") {
                        Ok(v) => v,
                        Err(msg) => {
                            write_smtp(&mut reader, &format!("501 5.1.3 {msg}\r\n")).await?;
                            continue;
                        }
                    };
                    if addr.is_empty()
                        || !addr.contains('@')
                        || addr.chars().any(char::is_whitespace)
                    {
                        write_smtp(&mut reader, "501 5.1.3 Invalid recipient address\r\n").await?;
                        continue;
                    }
                    rcpt_to.push(addr.to_ascii_lowercase());
                    write_smtp(&mut reader, "250 2.1.5 Ok\r\n").await?;
                }
                "DATA" => {
                    let Some(ref auth) = session else {
                        write_smtp(&mut reader, "530 5.7.0 Authentication required\r\n").await?;
                        continue;
                    };
                    let Some((ref mailbox_id, ref from_addr)) = mail_from else {
                        write_smtp(&mut reader, "503 5.5.1 Need MAIL command\r\n").await?;
                        continue;
                    };
                    if rcpt_to.is_empty() {
                        write_smtp(&mut reader, "503 5.5.1 Need RCPT command\r\n").await?;
                        continue;
                    }
                    if !rest.trim().is_empty() {
                        write_smtp(&mut reader, "501 5.5.4 Syntax: DATA\r\n").await?;
                        continue;
                    }
                    write_smtp(&mut reader, "354 End data with <CR><LF>.<CR><LF>\r\n").await?;
                    let data_res =
                        read_smtp_data(&mut reader, self.config.max_message_bytes).await?;
                    let raw = match data_res {
                        Ok(bytes) => bytes,
                        Err(DataReadError::TooLarge) => {
                            mail_from = None;
                            rcpt_to.clear();
                            write_smtp(
                                &mut reader,
                                "552 5.3.4 Message size exceeds fixed maximum message size\r\n",
                            )
                            .await?;
                            continue;
                        }
                        Err(DataReadError::Eof) => break,
                        Err(DataReadError::LineTooLong) => {
                            write_smtp(
                                &mut reader,
                                "500 5.5.2 SMTP DATA line exceeds maximum length\r\n",
                            )
                            .await?;
                            break;
                        }
                        Err(DataReadError::Smuggling) => {
                            mail_from = None;
                            rcpt_to.clear();
                            write_smtp(
                                &mut reader,
                                "554 5.5.0 Bare LF / SMTP smuggling sequence rejected\r\n",
                            )
                            .await?;
                            continue;
                        }
                    };

                    let mut final_raw = match apply_outbound_policy(
                        &raw,
                        from_addr,
                        &rcpt_to,
                        auth.security_policy.as_ref(),
                        self.config.max_message_bytes,
                    ) {
                        Ok(bytes) => bytes,
                        Err(PolicyReject::Size(msg)) => {
                            mail_from = None;
                            rcpt_to.clear();
                            write_smtp(&mut reader, &format!("552 5.3.4 {msg}\r\n")).await?;
                            continue;
                        }
                        Err(PolicyReject::Content(msg)) => {
                            mail_from = None;
                            rcpt_to.clear();
                            write_smtp(&mut reader, &format!("554 5.7.1 {msg}\r\n")).await?;
                            continue;
                        }
                    };

                    let limits = MimeLimits {
                        max_message_bytes: self.config.max_message_bytes,
                        ..MimeLimits::default()
                    };
                    let parsed = match parse_rfc5322(&final_raw, &limits) {
                        Ok(parsed) if parsed.from.len() == 1 => parsed,
                        _ => {
                            mail_from = None;
                            rcpt_to.clear();
                            write_smtp(&mut reader, "554 5.7.1 A single author is required\r\n")
                                .await?;
                            continue;
                        }
                    };
                    let mut check = open_workspace_mail_model::gateway::MessageCheck {
                        message_id: parsed.message_id,
                        in_reply_to: parsed.in_reply_to,
                        author: parsed.from[0].email.clone(),
                        visible: parsed
                            .to
                            .iter()
                            .chain(parsed.cc.iter())
                            .map(|a| a.email.to_ascii_lowercase())
                            .collect(),
                        subject: parsed.subject,
                        text: parsed.body_text.chars().take(20000).collect(),
                        workspace: auth.workspace_id.clone(),
                        address: from_addr.to_string(),
                        submitting_user: Some(auth.user_id.clone()),
                        recipients: rcpt_to.clone(),
                        ..Default::default()
                    };
                    match self.gateway.check_message(&check).await {
                        Ok(result) if result.allowed => {
                            if let Some(address) = result.reply_to {
                                // Grant replies only to original envelope recipients accepted by the sink.
                                check.list_reply_to = Some(address.clone());
                                check.discussion = result.discussion;
                                check.direct_recipients = rcpt_to.clone();
                                if !address.contains(['\r', '\n']) {
                                    let mut edited =
                                        format!("Reply-To: {address}\r\n").into_bytes();
                                    edited.extend(strip_header(&final_raw, b"reply-to:"));
                                    final_raw = edited;
                                }
                            }
                            if let Some(members) = result.members {
                                rcpt_to = members;
                                if rcpt_to.is_empty() {
                                    mail_from = None;
                                    write_smtp(&mut reader, "250 2.0.0 Accepted by group\r\n")
                                        .await?;
                                    continue;
                                }
                            }
                        }
                        decision => {
                            mail_from = None;
                            rcpt_to.clear();
                            let status = if decision.is_err() {
                                "451 4.3.0 Mail policy unavailable\r\n"
                            } else {
                                "550 5.7.1 Outbound mail policy refused this message\r\n"
                            };
                            write_smtp(&mut reader, status).await?;
                            continue;
                        }
                    }
                    let submit_res = self
                        .sink
                        .submit_raw_submission(
                            &auth.workspace_id,
                            mailbox_id,
                            from_addr,
                            &rcpt_to,
                            &final_raw,
                            auth.outbound_policy.clone(),
                        )
                        .await;
                    mail_from = None;
                    rcpt_to.clear();

                    match submit_res {
                        Ok(outcome) => {
                            // A refused submission must never enable replies.
                            check.submitted = true;
                            check.message_id = outcome.message_id.clone();
                            check.recipients = outcome
                                .recipients
                                .iter()
                                .filter(|recipient| recipient.state == "accepted")
                                .map(|recipient| recipient.address.clone())
                                .collect();
                            if self.gateway.check_message(&check).await.is_err() {
                                tracing::warn!("Could not record SMTP reply recipients");
                            }
                            write_smtp(
                                &mut reader,
                                &format!("250 2.0.0 Ok: queued as {}\r\n", outcome.send),
                            )
                            .await?;
                        }
                        Err(MailError {
                            retryable: Some(true),
                            message,
                            ..
                        }) => {
                            write_smtp(
                                &mut reader,
                                &format!(
                                    "451 4.3.0 Temporary error: {}\r\n",
                                    sanitize_smtp_text(&message)
                                ),
                            )
                            .await?;
                        }
                        Err(err) => {
                            write_smtp(
                                &mut reader,
                                &format!(
                                    "550 5.7.1 Submission failed: {}\r\n",
                                    sanitize_smtp_text(&err.message)
                                ),
                            )
                            .await?;
                        }
                    }
                }
                "RSET" => {
                    mail_from = None;
                    rcpt_to.clear();
                    write_smtp(&mut reader, "250 2.0.0 Ok\r\n").await?;
                }
                "NOOP" => {
                    write_smtp(&mut reader, "250 2.0.0 Ok\r\n").await?;
                }
                "QUIT" => {
                    write_smtp(&mut reader, "221 2.0.0 Bye\r\n").await?;
                    break;
                }
                _ => {
                    write_smtp(&mut reader, "502 5.5.2 Command not implemented\r\n").await?;
                }
            }
        }

        Ok(())
    }
}

#[derive(Debug)]
enum PolicyReject {
    Size(String),
    Content(String),
}

fn is_dangerous_filename(raw_name: &str) -> bool {
    let before_nul = raw_name.split('\0').next().unwrap_or("");
    for part in [raw_name, before_nul] {
        let cleaned = part
            .chars()
            .filter(|c| !c.is_control())
            .collect::<String>()
            .trim()
            .trim_end_matches(['.', ' '])
            .to_ascii_lowercase();
        if !cleaned.is_empty()
            && DANGEROUS_EXTENSIONS
                .iter()
                .any(|ext| cleaned.ends_with(ext))
        {
            return true;
        }
    }
    false
}

fn contains_eicar_bytes(data: &[u8]) -> bool {
    let needle = EICAR_TEST_SIGNATURE.as_bytes();
    data.windows(needle.len()).any(|w| w == needle)
}

fn eval_outbound_org_rules(
    rules: &[serde_json::Value],
    mail_from: &str,
    rcpt_to: &[String],
    subject: &str,
    attachment_names: &[&str],
) -> Option<String> {
    let from_lower = mail_from.trim().to_ascii_lowercase();
    let from_domain = from_lower.split('@').nth(1).unwrap_or("");
    let subject_lower = subject.to_ascii_lowercase();

    for rule in rules {
        let enabled = rule
            .get("enabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        if !enabled {
            continue;
        }
        let dir = rule
            .get("direction")
            .and_then(|v| v.as_str())
            .unwrap_or("inbound");
        if dir != "outbound" && dir != "both" {
            continue;
        }
        let Some(cond) = rule.get("conditions") else {
            continue;
        };
        if let Some(s) = cond.get("sender").and_then(|v| v.as_str()) {
            if from_lower != s.trim().to_ascii_lowercase() {
                continue;
            }
        }
        if let Some(sd) = cond.get("senderDomain").and_then(|v| v.as_str()) {
            let want = sd.trim().trim_start_matches('@').to_ascii_lowercase();
            if from_domain != want && !from_domain.ends_with(&format!(".{want}")) {
                continue;
            }
        }
        if let Some(r) = cond.get("recipient").and_then(|v| v.as_str()) {
            let want = r.trim().to_ascii_lowercase();
            let suffix = format!("@{}", want.trim_start_matches('@'));
            if !rcpt_to
                .iter()
                .any(|rcpt| rcpt == &want || rcpt.ends_with(&suffix))
            {
                continue;
            }
        }
        if let Some(sc) = cond.get("subjectContains").and_then(|v| v.as_str()) {
            if !subject_lower.contains(&sc.trim().to_ascii_lowercase()) {
                continue;
            }
        }
        if let Some(has_att) = cond.get("hasAttachment").and_then(|v| v.as_bool()) {
            if (!attachment_names.is_empty()) != has_att {
                continue;
            }
        }
        if let Some(anc) = cond.get("attachmentNameContains").and_then(|v| v.as_str()) {
            let needle = anc.trim().to_ascii_lowercase();
            if !attachment_names
                .iter()
                .any(|n| n.to_ascii_lowercase().contains(&needle))
            {
                continue;
            }
        }

        let action_type = rule
            .get("action")
            .and_then(|a| a.get("type"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if action_type == "reject" || action_type == "quarantine" {
            let reason = rule
                .get("action")
                .and_then(|a| a.get("reason"))
                .and_then(|v| v.as_str())
                .unwrap_or("Blocked by organization outbound mail rule");
            return Some(reason.to_string());
        }
    }
    None
}

fn apply_outbound_policy(
    raw: &[u8],
    mail_from: &str,
    rcpt_to: &[String],
    policy: Option<&GatewayRoutePolicy>,
    max_message_bytes: usize,
) -> Result<Vec<u8>, PolicyReject> {
    let limits = MimeLimits {
        max_message_bytes,
        ..MimeLimits::default()
    };
    let parsed = parse_rfc5322(raw, &limits).map_err(|e| PolicyReject::Content(e.message))?;

    let Some(policy) = policy else {
        return Ok(strip_bcc_header(raw));
    };

    if let Some(limit) = policy.max_outbound_attachment_bytes {
        let total_att: u64 = parsed.attachments.iter().map(|a| a.size as u64).sum();
        if total_att > limit {
            return Err(PolicyReject::Size(format!(
                "Outbound attachments ({total_att} bytes) exceed limit of {limit} bytes"
            )));
        }
    }

    if policy.block_executable_attachments {
        for att in &parsed.attachments {
            let ct = att.content_type.trim().to_ascii_lowercase();
            if is_dangerous_filename(&att.filename)
                || DANGEROUS_CONTENT_TYPES.iter().any(|d| ct == *d)
            {
                return Err(PolicyReject::Content(format!(
                    "Executable attachment '{}' blocked by security policy",
                    sanitize_smtp_text(&att.filename)
                )));
            }
        }
    }

    if policy.virus_scan_enabled
        && (contains_eicar_bytes(raw)
            || parsed.body_text.contains(EICAR_TEST_SIGNATURE)
            || parsed
                .body_html
                .as_deref()
                .is_some_and(|h| h.contains(EICAR_TEST_SIGNATURE))
            || parsed
                .attachments
                .iter()
                .any(|a| contains_eicar_bytes(&a.bytes)))
    {
        return Err(PolicyReject::Content(
            "Malware signature detected (EICAR)".to_string(),
        ));
    }

    if !policy.org_rules.is_empty() {
        let att_names: Vec<&str> = parsed
            .attachments
            .iter()
            .map(|a| a.filename.as_str())
            .collect();
        if let Some(reason) = eval_outbound_org_rules(
            &policy.org_rules,
            mail_from,
            rcpt_to,
            &parsed.subject,
            &att_names,
        ) {
            return Err(PolicyReject::Content(sanitize_smtp_text(&reason)));
        }
    }

    if let Some(ref sig) = policy.legal_signature {
        let trimmed = sig.trim();
        if !trimmed.is_empty() {
            let new_text = append_legal_signature_text(&parsed.body_text, trimmed);
            let new_html = parsed
                .body_html
                .as_deref()
                .map(|h| append_legal_signature_html(h, trimmed));
            let from = parsed.from.first().cloned().unwrap_or_else(|| {
                open_workspace_mail_model::EmailAddress {
                    email: mail_from.to_string(),
                    name: None,
                }
            });
            let attachments = parsed
                .attachments
                .iter()
                .map(|a| BuildAttachmentInput {
                    filename: a.filename.clone(),
                    content_type: a.content_type.clone(),
                    bytes: a.bytes.clone(),
                    cid: a.cid.clone(),
                    is_inline: a.is_inline,
                })
                .collect();
            let input = BuildMessageInput {
                message_id: parsed.message_id,
                from,
                to: parsed.to,
                cc: parsed.cc,
                bcc: Vec::new(),
                reply_to: parsed.reply_to,
                subject: parsed.subject,
                text: new_text,
                html: new_html,
                in_reply_to: parsed.in_reply_to.first().cloned(),
                references: parsed.references,
                language: parsed.languages.first().cloned(),
                auto_submitted: parsed.auto_submitted,
                calendar: None,
                attachments,
                headers: BTreeMap::new(),
                ai_generated: parsed.ai_generated,
                redact_bcc: true,
                sent_at_secs: parsed.sent_at.map(|ms| ms / 1000),
            };
            return build_rfc5322(&input).map_err(|e| PolicyReject::Content(e.message));
        }
    }

    Ok(strip_bcc_header(raw))
}

fn append_legal_signature_text(text: &str, signature: &str) -> String {
    let footer = signature.trim();
    if footer.is_empty() {
        return text.to_string();
    }
    let normalized = text.replace("\r\n", "\n");
    let normalized = normalized.trim_end();
    if normalized.ends_with(footer) {
        return text.to_string();
    }
    if normalized.is_empty() {
        format!("--\n{footer}")
    } else {
        format!("{normalized}\n\n--\n{footer}")
    }
}

fn append_legal_signature_html(html: &str, signature: &str) -> String {
    let footer = signature.trim();
    if footer.is_empty() {
        return html.to_string();
    }
    let escaped = footer
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
        .replace("\r\n", "<br>")
        .replace('\n', "<br>");
    let block = format!(
        "<hr><div data-ow-legal-signature=\"1\" style=\"color:#5e5e5e;font-size:12px;margin-top:12px\">{escaped}</div>"
    );
    let lower = html.to_ascii_lowercase();
    if let Some(idx) = lower.rfind("</body>") {
        let before = html[..idx].trim_end();
        if before.ends_with(&block) {
            return html.to_string();
        }
        format!("{}{}{}", &html[..idx], block, &html[idx..])
    } else if html.trim_end().ends_with(&block) {
        html.to_string()
    } else {
        format!("{html}{block}")
    }
}

/// Strips top-level `Bcc:` header (including folded continuation lines) from raw RFC 5322 bytes.
fn strip_bcc_header(raw: &[u8]) -> Vec<u8> {
    strip_header(raw, b"bcc:")
}

fn strip_header(raw: &[u8], name: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len());
    let mut pos = 0usize;
    let mut in_headers = true;
    let mut skipping = false;

    while pos < raw.len() {
        let line_end = raw[pos..]
            .iter()
            .position(|&b| b == b'\n')
            .map(|rel| pos + rel + 1)
            .unwrap_or(raw.len());
        let line = &raw[pos..line_end];

        if in_headers {
            let trimmed = line
                .strip_suffix(b"\r\n")
                .or_else(|| line.strip_suffix(b"\n"))
                .unwrap_or(line);
            if trimmed.is_empty() {
                in_headers = false;
                skipping = false;
                out.extend_from_slice(line);
            } else if line.starts_with(b" ") || line.starts_with(b"\t") {
                if !skipping {
                    out.extend_from_slice(line);
                }
            } else if trimmed.len() >= name.len()
                && trimmed[..name.len()].eq_ignore_ascii_case(name)
            {
                skipping = true;
            } else {
                skipping = false;
                out.extend_from_slice(line);
            }
        } else {
            out.extend_from_slice(&raw[pos..]);
            break;
        }
        pos = line_end;
    }
    out
}

fn split_smtp_verb(line: &str) -> (String, &str) {
    match line.find(char::is_whitespace) {
        Some(idx) => (line[..idx].to_ascii_uppercase(), &line[idx..]),
        None => (line.to_ascii_uppercase(), ""),
    }
}

fn parse_envelope_command<'a>(
    rest: &'a str,
    prefix: &str,
) -> Result<(String, Vec<&'a str>), &'static str> {
    let trimmed = rest.trim();
    if trimmed.len() < prefix.len() || !trimmed[..prefix.len()].eq_ignore_ascii_case(prefix) {
        return Err("Invalid envelope syntax");
    }
    let after = trimmed[prefix.len()..].trim_start();
    if let Some(after_open) = after.strip_prefix('<') {
        let close = after_open
            .find('>')
            .ok_or("Unclosed angle bracket in address")?;
        let addr = after_open[..close].trim().to_ascii_lowercase();
        let params = after_open[close + 1..]
            .split_whitespace()
            .collect::<Vec<_>>();
        Ok((addr, params))
    } else {
        let mut parts = after.split_whitespace();
        let addr = parts.next().unwrap_or("").trim().to_ascii_lowercase();
        let params = parts.collect();
        Ok((addr, params))
    }
}

fn sanitize_smtp_text(raw: &str) -> String {
    raw.chars()
        .filter(|c| !matches!(c, '\r' | '\n' | '\0'))
        .collect()
}

async fn write_smtp(reader: &mut BufReader<MaybeTlsStream>, msg: &str) -> std::io::Result<()> {
    reader.get_mut().write_all(msg.as_bytes()).await?;
    reader.get_mut().flush().await
}

enum BoundedLine {
    Eof,
    Line(Vec<u8>),
    TooLong,
}

async fn read_bounded_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max_len: usize,
) -> std::io::Result<BoundedLine> {
    let mut buf = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(BoundedLine::Eof);
            }
            return Ok(BoundedLine::Line(buf));
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if buf.len().saturating_add(take) > max_len {
                reader.consume(take);
                return Ok(BoundedLine::TooLong);
            }
            buf.extend_from_slice(&available[..take]);
            reader.consume(take);
            return Ok(BoundedLine::Line(buf));
        }
        let len = available.len();
        if buf.len().saturating_add(len) > max_len {
            reader.consume(len);
            return Ok(BoundedLine::TooLong);
        }
        buf.extend_from_slice(available);
        reader.consume(len);
    }
}

async fn read_crlf_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max_len: usize,
) -> std::io::Result<Option<Vec<u8>>> {
    match read_bounded_line(reader, max_len).await? {
        BoundedLine::Eof => Ok(None),
        BoundedLine::Line(buf) => Ok(Some(buf)),
        BoundedLine::TooLong => Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "SMTP command line too long",
        )),
    }
}

#[derive(Debug, PartialEq, Eq)]
enum DataReadError {
    TooLarge,
    LineTooLong,
    Eof,
    Smuggling,
}

async fn read_smtp_data<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> std::io::Result<Result<Vec<u8>, DataReadError>> {
    read_smtp_data_with_line_limit(reader, max_bytes, MAX_SMTP_DATA_LINE).await
}

async fn read_smtp_data_with_line_limit<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
    max_line_bytes: usize,
) -> std::io::Result<Result<Vec<u8>, DataReadError>> {
    let mut out = Vec::new();
    let mut too_large = false;
    let mut smuggling = false;

    loop {
        let line = match read_bounded_line(reader, max_line_bytes).await? {
            BoundedLine::Eof => return Ok(Err(DataReadError::Eof)),
            BoundedLine::TooLong => return Ok(Err(DataReadError::LineTooLong)),
            BoundedLine::Line(line) => line,
        };
        if !line.ends_with(b"\r\n") {
            smuggling = true;
        }
        if line == b".\r\n" || line == b".\n" {
            break;
        }
        let unstuffed = if line.starts_with(b"..") {
            &line[1..]
        } else {
            &line[..]
        };
        if !too_large && out.len().saturating_add(unstuffed.len()) > max_bytes {
            too_large = true;
        } else if !too_large {
            out.extend_from_slice(unstuffed);
        }
    }

    if smuggling {
        return Ok(Err(DataReadError::Smuggling));
    }
    if too_large {
        return Ok(Err(DataReadError::TooLarge));
    }
    Ok(Ok(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn appends_legal_signature_and_blocks_dangerous_attachments() {
        let raw = concat!(
            "From: alice@example.com\r\n",
            "To: bob@example.com\r\n",
            "Bcc: secret@example.com\r\n",
            "Subject: Hello\r\n",
            "Message-ID: <m1@example.com>\r\n\r\n",
            "Body text here\r\n"
        );
        let policy = GatewayRoutePolicy {
            spam_filter_enabled: false,
            spam_threshold: None,
            spam_action: None,
            virus_scan_enabled: true,
            block_executable_attachments: true,
            max_inbound_bytes: None,
            max_outbound_attachment_bytes: Some(1024),
            legal_signature: Some("CONFIDENTIAL CORP".to_string()),
            blocked_senders: vec![],
            org_rules: vec![],
        };
        let signed = apply_outbound_policy(
            raw.as_bytes(),
            "alice@example.com",
            &["bob@example.com".to_string()],
            Some(&policy),
            1024 * 1024,
        )
        .unwrap();
        let text = String::from_utf8_lossy(&signed);
        assert!(text.contains("CONFIDENTIAL CORP"));
        assert!(!text.contains("secret@example.com"));

        let eicar_raw = format!(
            "From: alice@example.com\r\nTo: bob@example.com\r\nSubject: Bad\r\n\r\n{}\r\n",
            EICAR_TEST_SIGNATURE
        );
        let err = apply_outbound_policy(
            eicar_raw.as_bytes(),
            "alice@example.com",
            &["bob@example.com".to_string()],
            Some(&policy),
            1024 * 1024,
        )
        .unwrap_err();
        assert!(matches!(err, PolicyReject::Content(_)));
    }

    #[tokio::test]
    async fn read_smtp_data_bounds_line_length_and_dot_unstuffs() {
        let valid = b"Subject: Hi\r\n\r\n..leading dot\r\n.\r\n";
        let mut reader = BufReader::new(&valid[..]);
        let parsed = read_smtp_data(&mut reader, 1024).await.unwrap().unwrap();
        assert_eq!(parsed, b"Subject: Hi\r\n\r\n.leading dot\r\n");

        // Line exceeding MAX_SMTP_DATA_LINE without a newline must reject immediately.
        let mut oversized = vec![b'a'; MAX_SMTP_DATA_LINE + 128];
        oversized.extend_from_slice(b"\r\n.\r\n");
        let mut reader_over = BufReader::new(&oversized[..]);
        let err = read_smtp_data(&mut reader_over, 1024 * 1024)
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(err, DataReadError::LineTooLong);
    }
}
