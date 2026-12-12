use crate::MailboxSignal;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use open_workspace_mail_model::gateway::{
    GatewayAuthEnvelope, GatewayClient, GatewayRoutePolicy, OutboundRelayPolicy,
};
use open_workspace_mail_model::{AuthorizedMailbox, GatewayAuthRequest, MailError};
use std::fmt;
use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Instant;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio_rustls::server::TlsStream;

/// Stream wrapper supporting plain TCP (for STARTTLS upgrade) and active TLS.
pub enum MaybeTlsStream {
    Plain(TcpStream),
    Tls(Box<TlsStream<TcpStream>>),
}

impl MaybeTlsStream {
    pub fn is_tls(&self) -> bool {
        matches!(self, Self::Tls(_))
    }

    pub fn into_plain(self) -> Option<TcpStream> {
        match self {
            Self::Plain(s) => Some(s),
            Self::Tls(_) => None,
        }
    }
}

impl AsyncRead for MaybeTlsStream {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Plain(s) => Pin::new(s).poll_read(cx, buf),
            Self::Tls(s) => Pin::new(s.as_mut()).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for MaybeTlsStream {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        match self.get_mut() {
            Self::Plain(s) => Pin::new(s).poll_write(cx, buf),
            Self::Tls(s) => Pin::new(s.as_mut()).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Plain(s) => Pin::new(s).poll_flush(cx),
            Self::Tls(s) => Pin::new(s.as_mut()).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Plain(s) => Pin::new(s).poll_shutdown(cx),
            Self::Tls(s) => Pin::new(s.as_mut()).poll_shutdown(cx),
        }
    }
}

/// Authenticated session context populated from `GatewayClient::auth`.
#[derive(Clone)]
pub struct AuthSession {
    pub workspace_id: String,
    pub user_id: String,
    pub username: String,
    pub credential_type: String,
    pub secret: String,
    pub mailboxes: Vec<AuthorizedMailbox>,
    pub security_policy: Option<GatewayRoutePolicy>,
    pub outbound_policy: Option<OutboundRelayPolicy>,
    pub last_reauth: Instant,
}

impl fmt::Debug for AuthSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AuthSession")
            .field("workspace_id", &self.workspace_id)
            .field("user_id", &self.user_id)
            .field("username", &self.username)
            .field("credential_type", &self.credential_type)
            .field("secret", &"[REDACTED]")
            .field("mailboxes", &self.mailboxes)
            .field("last_reauth", &self.last_reauth)
            .finish()
    }
}

impl AuthSession {
    pub fn from_envelope(
        username: String,
        credential_type: String,
        secret: String,
        env: GatewayAuthEnvelope,
    ) -> Result<Self, String> {
        if !env.auth.ok {
            return Err(env
                .auth
                .reason
                .unwrap_or_else(|| "Authentication failed".to_string()));
        }
        let workspace_id = env
            .auth
            .workspace_id
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| "Missing workspaceId in gateway auth response".to_string())?;
        let user_id = env
            .auth
            .user_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| username.clone());
        Ok(Self {
            workspace_id,
            user_id,
            username,
            credential_type,
            secret,
            mailboxes: env.auth.mailboxes,
            security_policy: env.security_policy,
            outbound_policy: env.outbound_policy,
            last_reauth: Instant::now(),
        })
    }

    pub fn matches_revoked(&self, signal: &MailboxSignal) -> bool {
        let MailboxSignal::AuthRevoked {
            workspace_id,
            event,
        } = signal
        else {
            return false;
        };
        if let Some(ws) = workspace_id {
            if ws != &self.workspace_id {
                return false;
            }
        }
        if let Some(uid) = event.user_id.as_deref() {
            if uid == self.user_id {
                return true;
            }
        }
        if let Some(mid) = event.mailbox_id.as_deref() {
            if self.mailboxes.iter().any(|m| m.mailbox_id == mid) {
                return true;
            }
        }
        event.user_id.is_none()
            && event.mailbox_id.is_none()
            && workspace_id.as_deref() == Some(self.workspace_id.as_str())
    }

    pub async fn revalidate(
        &mut self,
        gateway: &dyn GatewayClient,
        protocol: &str,
        client_ip: &str,
    ) -> Result<bool, MailError> {
        let req = GatewayAuthRequest {
            protocol: protocol.to_string(),
            username: self.username.clone(),
            credential_type: self.credential_type.clone(),
            secret: self.secret.clone(),
            client_ip: client_ip.to_string(),
        };
        let env = gateway.auth(&req).await?;
        if !env.auth.ok {
            return Ok(false);
        }
        if env.auth.workspace_id.as_deref() != Some(self.workspace_id.as_str()) {
            return Ok(false);
        }
        self.mailboxes = env.auth.mailboxes;
        self.security_policy = env.security_policy;
        self.outbound_policy = env.outbound_policy;
        self.last_reauth = Instant::now();
        Ok(true)
    }
}

/// Returns true when the connection is encrypted or explicitly permitted over loopback in tests.
pub fn auth_transport_allowed(
    is_tls: bool,
    peer: SocketAddr,
    allow_plain_over_loopback_in_test: bool,
) -> bool {
    is_tls || (allow_plain_over_loopback_in_test && peer.ip().is_loopback())
}

/// Decodes base64 SASL payload (ignoring surrounding whitespace).
pub fn decode_sasl_b64(encoded: &str) -> Result<Vec<u8>, &'static str> {
    BASE64
        .decode(encoded.trim().as_bytes())
        .map_err(|_| "Invalid base64 SASL payload")
}

/// Parses RFC 4616 SASL PLAIN payload: `[authzid]\0authcid\0password`.
pub fn parse_sasl_plain(raw: &[u8]) -> Result<(String, String), &'static str> {
    let mut parts = raw.split(|&b| b == 0);
    let authzid_bytes = parts.next().ok_or("Malformed SASL PLAIN payload")?;
    let authcid_bytes = parts.next().ok_or("Malformed SASL PLAIN payload")?;
    let pass_bytes = parts.next().ok_or("Malformed SASL PLAIN payload")?;
    if parts.next().is_some() {
        return Err("Unexpected extra NUL byte in SASL PLAIN payload");
    }

    let authzid = std::str::from_utf8(authzid_bytes).map_err(|_| "Invalid UTF-8 authzid")?;
    let authcid = std::str::from_utf8(authcid_bytes).map_err(|_| "Invalid UTF-8 authcid")?;
    let password = std::str::from_utf8(pass_bytes).map_err(|_| "Invalid UTF-8 password")?;

    if authcid.trim().is_empty() || password.is_empty() {
        return Err("Empty username or password in SASL PLAIN");
    }
    if !authzid.trim().is_empty() && !authzid.trim().eq_ignore_ascii_case(authcid.trim()) {
        return Err("Authorization identity mismatch");
    }

    Ok((authcid.trim().to_string(), password.to_string()))
}

/// Parses RFC 7628 OAUTHBEARER payload:
/// `n,a=<user>,\x01host=<h>\x01port=<p>\x01auth=Bearer <token>\x01\x01`
pub fn parse_sasl_oauthbearer(raw: &[u8]) -> Result<(String, String), &'static str> {
    let text = std::str::from_utf8(raw).map_err(|_| "Invalid UTF-8 OAUTHBEARER payload")?;
    let mut segments = text.split('\x01');
    let gs2 = segments.next().ok_or("Missing GS2 header in OAUTHBEARER")?;

    let mut username = String::new();
    // GS2 header format: gs2-cb-flag "," [ "a=" saslname ] ","
    for part in gs2.split(',') {
        if let Some(val) = part.strip_prefix("a=") {
            username = val.trim().to_string();
        }
    }

    let mut token: Option<String> = None;
    for seg in segments {
        if seg.is_empty() {
            continue;
        }
        if let Some(auth_val) = seg.strip_prefix("auth=") {
            let trimmed = auth_val.trim();
            let bearer = if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("bearer ") {
                trimmed[7..].trim()
            } else {
                return Err("OAUTHBEARER auth parameter must use Bearer scheme");
            };
            if !bearer.is_empty() {
                token = Some(bearer.to_string());
            }
        } else if username.is_empty() {
            if let Some(u) = seg.strip_prefix("user=") {
                username = u.trim().to_string();
            }
        }
    }

    let token = token.ok_or("Missing Bearer token in OAUTHBEARER payload")?;
    Ok((username, token))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_sasl_plain_and_rejects_mismatched_authzid() {
        let (u, p) = parse_sasl_plain(b"\0alice@example.com\0app-pass-123").unwrap();
        assert_eq!(u, "alice@example.com");
        assert_eq!(p, "app-pass-123");

        let (u2, p2) = parse_sasl_plain(b"alice@example.com\0alice@example.com\0secret").unwrap();
        assert_eq!(u2, "alice@example.com");
        assert_eq!(p2, "secret");

        assert!(parse_sasl_plain(b"eve@example.com\0alice@example.com\0secret").is_err());
        assert!(parse_sasl_plain(b"\0\0secret").is_err());
    }

    #[test]
    fn parses_sasl_oauthbearer_rfc7628() {
        let payload = b"n,a=alice@example.com,\x01host=mail.example.com\x01port=993\x01auth=Bearer tok_abc123\x01\x01";
        let (u, t) = parse_sasl_oauthbearer(payload).unwrap();
        assert_eq!(u, "alice@example.com");
        assert_eq!(t, "tok_abc123");

        let payload_no_a = b"n,,\x01auth=bearer tok_xyz\x01\x01";
        let (u2, t2) = parse_sasl_oauthbearer(payload_no_a).unwrap();
        assert_eq!(u2, "");
        assert_eq!(t2, "tok_xyz");

        assert!(parse_sasl_oauthbearer(b"n,a=alice,\x01\x01").is_err());
    }
}
