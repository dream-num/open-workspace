//! Clean-room RESP2 wire codec, URL parser (`redis://` / `rediss://`), CRC16 hash-slot
//! calculation, and async TCP/TLS connection wrapper.

use crate::tls::{ensure_rustls_provider, load_client_tls_config};
use open_workspace_mail_model::bus::CLIENT_NAME;
use open_workspace_mail_model::{ErrorCode, MailError};
use rustls::pki_types::ServerName;
use rustls::ClientConfig;
use std::fmt;
use std::net::IpAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;

const MAX_RESP_BULK_BYTES: usize = 16 * 1024 * 1024;
const MAX_RESP_ARRAY_LEN: usize = 65_536;

#[derive(Clone, PartialEq, Eq)]
pub struct BusEndpoint {
    pub tls: bool,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub password: Option<String>,
    pub db: u8,
}

impl fmt::Debug for BusEndpoint {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BusEndpoint")
            .field("tls", &self.tls)
            .field("host", &self.host)
            .field("port", &self.port)
            .field("username", &self.username)
            .field("password", &self.password.as_ref().map(|_| "[REDACTED]"))
            .field("db", &self.db)
            .finish()
    }
}

impl BusEndpoint {
    pub fn addr(&self) -> String {
        if self.host.contains(':') && !self.host.starts_with('[') {
            format!("[{}]:{}", self.host, self.port)
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }

    pub fn redacted_url(&self) -> String {
        let scheme = if self.tls { "rediss" } else { "redis" };
        format!("{scheme}://{}", self.addr())
    }

    pub fn with_host_port(&self, host: String, port: u16) -> Self {
        Self {
            tls: self.tls,
            host,
            port,
            username: self.username.clone(),
            password: self.password.clone(),
            db: self.db,
        }
    }

    pub fn parse(raw: &str) -> Result<Self, MailError> {
        let trimmed = raw.trim();
        let (tls, rest) = if let Some(r) = trimmed.strip_prefix("rediss://") {
            (true, r)
        } else if let Some(r) = trimmed.strip_prefix("redis://") {
            (false, r)
        } else {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "WORKSPACE_BUS URL must start with redis:// or rediss://.",
            ));
        };

        let (authority, path_part) = match rest.find(['/', '?', '#']) {
            Some(idx) => (&rest[..idx], &rest[idx..]),
            None => (rest, ""),
        };
        let (userinfo_opt, hostport) = match authority.rfind('@') {
            Some(idx) => (Some(&authority[..idx]), &authority[idx + 1..]),
            None => (None, authority),
        };

        let (username, password) = if let Some(ui) = userinfo_opt {
            match ui.split_once(':') {
                Some((u, p)) => (
                    if u.is_empty() {
                        None
                    } else {
                        Some(percent_decode(u))
                    },
                    if p.is_empty() {
                        None
                    } else {
                        Some(percent_decode(p))
                    },
                ),
                None => (None, Some(percent_decode(ui))),
            }
        } else {
            (None, None)
        };

        let (host, port) = parse_host_port(hostport)?;
        let db = if let Some(stripped) = path_part.strip_prefix('/') {
            let db_str = stripped.split(['?', '#']).next().unwrap_or("").trim();
            if db_str.is_empty() {
                0
            } else {
                db_str.parse::<u8>().map_err(|_| {
                    MailError::new(ErrorCode::InvalidInput, "Invalid Redis DB index in URL.")
                })?
            }
        } else {
            0
        };

        Ok(Self {
            tls,
            host,
            port,
            username,
            password,
            db,
        })
    }

    pub fn parse_list(raw: &str) -> Result<Vec<Self>, MailError> {
        let parts: Vec<&str> = raw
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if parts.is_empty() {
            return Err(MailError::new(
                ErrorCode::NotConfigured,
                "WORKSPACE_BUS is empty.",
            ));
        }
        parts.into_iter().map(Self::parse).collect()
    }
}

fn parse_host_port(raw: &str) -> Result<(String, u16), MailError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(MailError::new(
            ErrorCode::InvalidInput,
            "WORKSPACE_BUS URL missing host.",
        ));
    }
    if let Some(after_bracket) = trimmed.strip_prefix('[') {
        let end = after_bracket.find(']').ok_or_else(|| {
            MailError::new(ErrorCode::InvalidInput, "Malformed IPv6 host in URL.")
        })?;
        let host = after_bracket[..end].trim().to_string();
        let tail = after_bracket[end + 1..].trim();
        let port = if let Some(p) = tail.strip_prefix(':') {
            p.parse::<u16>().map_err(|_| {
                MailError::new(
                    ErrorCode::InvalidInput,
                    "Invalid port in WORKSPACE_BUS URL.",
                )
            })?
        } else if tail.is_empty() {
            6379
        } else {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "Malformed host:port in WORKSPACE_BUS URL.",
            ));
        };
        if host.is_empty() {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "WORKSPACE_BUS URL missing IPv6 host.",
            ));
        }
        return Ok((host, port));
    }

    match trimmed.rsplit_once(':') {
        Some((h, p)) if !h.contains(':') => {
            let host = h.trim().to_string();
            let port = p.parse::<u16>().map_err(|_| {
                MailError::new(
                    ErrorCode::InvalidInput,
                    "Invalid port in WORKSPACE_BUS URL.",
                )
            })?;
            if host.is_empty() {
                return Err(MailError::new(
                    ErrorCode::InvalidInput,
                    "WORKSPACE_BUS URL missing host.",
                ));
            }
            Ok((host, port))
        }
        _ => Ok((trimmed.to_string(), 6379)),
    }
}

fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Computes the Redis/Valkey Cluster hash slot (`0..16384`) respecting `{hash-tag}` braces.
pub fn cluster_hash_slot(key: &str) -> u16 {
    let bytes = key.as_bytes();
    let slice = if let Some(open) = bytes.iter().position(|&b| b == b'{') {
        if let Some(close_rel) = bytes[open + 1..].iter().position(|&b| b == b'}') {
            if close_rel > 0 {
                &bytes[open + 1..open + 1 + close_rel]
            } else {
                bytes
            }
        } else {
            bytes
        }
    } else {
        bytes
    };
    crc16_xmodem(slice) % 16_384
}

fn crc16_xmodem(data: &[u8]) -> u16 {
    let mut crc: u16 = 0;
    for &b in data {
        crc ^= (b as u16) << 8;
        for _ in 0..8 {
            if (crc & 0x8000) != 0 {
                crc = (crc << 1) ^ 0x1021;
            } else {
                crc <<= 1;
            }
        }
    }
    crc
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RespValue {
    SimpleString(String),
    Error(String),
    Integer(i64),
    BulkString(Option<Vec<u8>>),
    Array(Option<Vec<RespValue>>),
}

impl RespValue {
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::SimpleString(s) => Some(s.as_str()),
            Self::BulkString(Some(b)) => std::str::from_utf8(b).ok(),
            _ => None,
        }
    }

    pub fn as_integer(&self) -> Option<i64> {
        match self {
            Self::Integer(n) => Some(*n),
            _ => None,
        }
    }
}

pub fn encode_resp_command(args: &[&str]) -> Vec<u8> {
    let mut out = Vec::with_capacity(64);
    out.extend_from_slice(format!("*{}\r\n", args.len()).as_bytes());
    for arg in args {
        let bytes = arg.as_bytes();
        out.extend_from_slice(format!("${}\r\n", bytes.len()).as_bytes());
        out.extend_from_slice(bytes);
        out.extend_from_slice(b"\r\n");
    }
    out
}

pub async fn read_resp_frame<R: AsyncBufReadExt + AsyncReadExt + Unpin>(
    reader: &mut R,
) -> Result<Option<RespValue>, MailError> {
    let mut line = Vec::new();
    let n = reader
        .read_until(b'\n', &mut line)
        .await
        .map_err(|e| MailError::new(ErrorCode::Unavailable, format!("RESP read failed: {e}")))?;
    if n == 0 {
        return Ok(None);
    }
    if !line.ends_with(b"\r\n") {
        return Err(MailError::new(
            ErrorCode::Unavailable,
            "Truncated RESP line without CRLF.",
        ));
    }
    let body = &line[..line.len() - 2];
    if body.is_empty() {
        return Err(MailError::new(
            ErrorCode::Unavailable,
            "Empty RESP frame header.",
        ));
    }
    let prefix = body[0];
    let payload = std::str::from_utf8(&body[1..])
        .map_err(|_| MailError::new(ErrorCode::Unavailable, "Non-UTF8 RESP header line."))?;

    match prefix {
        b'+' => Ok(Some(RespValue::SimpleString(payload.to_string()))),
        b'-' => Ok(Some(RespValue::Error(payload.to_string()))),
        b':' => {
            let num = payload
                .trim()
                .parse::<i64>()
                .map_err(|_| MailError::new(ErrorCode::Unavailable, "Malformed RESP integer."))?;
            Ok(Some(RespValue::Integer(num)))
        }
        b'$' => {
            let len = payload.trim().parse::<isize>().map_err(|_| {
                MailError::new(ErrorCode::Unavailable, "Malformed RESP bulk length.")
            })?;
            if len < 0 {
                return Ok(Some(RespValue::BulkString(None)));
            }
            let len = len as usize;
            if len > MAX_RESP_BULK_BYTES {
                return Err(MailError::new(
                    ErrorCode::Unavailable,
                    "RESP bulk string exceeds maximum allowed size.",
                ));
            }
            let mut buf = vec![0u8; len + 2];
            reader.read_exact(&mut buf).await.map_err(|e| {
                MailError::new(
                    ErrorCode::Unavailable,
                    format!("RESP bulk read failed: {e}"),
                )
            })?;
            if &buf[len..] != b"\r\n" {
                return Err(MailError::new(
                    ErrorCode::Unavailable,
                    "Malformed RESP bulk string terminator.",
                ));
            }
            buf.truncate(len);
            Ok(Some(RespValue::BulkString(Some(buf))))
        }
        b'*' => {
            let count = payload.trim().parse::<isize>().map_err(|_| {
                MailError::new(ErrorCode::Unavailable, "Malformed RESP array length.")
            })?;
            if count < 0 {
                return Ok(Some(RespValue::Array(None)));
            }
            let count = count as usize;
            if count > MAX_RESP_ARRAY_LEN {
                return Err(MailError::new(
                    ErrorCode::Unavailable,
                    "RESP array exceeds maximum allowed length.",
                ));
            }
            let mut items = Vec::with_capacity(count);
            for _ in 0..count {
                let item = Box::pin(read_resp_frame(reader)).await?.ok_or_else(|| {
                    MailError::new(ErrorCode::Unavailable, "Unexpected EOF inside RESP array.")
                })?;
                items.push(item);
            }
            Ok(Some(RespValue::Array(Some(items))))
        }
        other => Err(MailError::new(
            ErrorCode::Unavailable,
            format!("Unsupported RESP type prefix 0x{other:02x}."),
        )),
    }
}

pub enum RespStream {
    Plain(TcpStream),
    Tls(Box<TlsStream<TcpStream>>),
}

impl AsyncRead for RespStream {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Plain(s) => std::pin::Pin::new(s).poll_read(cx, buf),
            Self::Tls(s) => std::pin::Pin::new(s).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for RespStream {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        match self.get_mut() {
            Self::Plain(s) => std::pin::Pin::new(s).poll_write(cx, buf),
            Self::Tls(s) => std::pin::Pin::new(s).poll_write(cx, buf),
        }
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Plain(s) => std::pin::Pin::new(s).poll_flush(cx),
            Self::Tls(s) => std::pin::Pin::new(s).poll_flush(cx),
        }
    }

    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Plain(s) => std::pin::Pin::new(s).poll_shutdown(cx),
            Self::Tls(s) => std::pin::Pin::new(s).poll_shutdown(cx),
        }
    }
}

pub struct RespConn {
    reader: BufReader<tokio::io::ReadHalf<RespStream>>,
    writer: tokio::io::WriteHalf<RespStream>,
}

impl RespConn {
    pub async fn connect(
        endpoint: &BusEndpoint,
        tls_config: Option<Arc<ClientConfig>>,
        timeout: Duration,
        is_cluster: bool,
    ) -> Result<Self, MailError> {
        let addr = endpoint.addr();
        let tcp = tokio::time::timeout(timeout, TcpStream::connect(&addr))
            .await
            .map_err(|_| {
                MailError::new(
                    ErrorCode::Unavailable,
                    format!("Timed out connecting to bus {}.", endpoint.redacted_url()),
                )
            })?
            .map_err(|e| {
                MailError::new(
                    ErrorCode::Unavailable,
                    format!("Failed connecting to bus {}: {e}", endpoint.redacted_url()),
                )
            })?;
        let _ = tcp.set_nodelay(true);

        let stream = if endpoint.tls {
            ensure_rustls_provider();
            let cfg = match tls_config {
                Some(c) => c,
                None => load_client_tls_config(None, None, None)?,
            };
            let connector = TlsConnector::from(cfg);
            let server_name = if let Ok(ip) = endpoint.host.parse::<IpAddr>() {
                ServerName::from(ip)
            } else {
                ServerName::try_from(endpoint.host.clone()).map_err(|_| {
                    MailError::new(
                        ErrorCode::InvalidInput,
                        format!("Invalid TLS hostname in bus URL: {}", endpoint.host),
                    )
                })?
            };
            let tls = tokio::time::timeout(timeout, connector.connect(server_name, tcp))
                .await
                .map_err(|_| {
                    MailError::new(
                        ErrorCode::Unavailable,
                        format!(
                            "TLS handshake timed out with bus {}.",
                            endpoint.redacted_url()
                        ),
                    )
                })?
                .map_err(|e| {
                    MailError::new(
                        ErrorCode::Unavailable,
                        format!(
                            "TLS handshake failed with bus {}: {e}",
                            endpoint.redacted_url()
                        ),
                    )
                })?;
            RespStream::Tls(Box::new(tls))
        } else {
            RespStream::Plain(tcp)
        };

        let (r, w) = tokio::io::split(stream);
        let mut conn = Self {
            reader: BufReader::new(r),
            writer: w,
        };

        if let Some(ref pass) = endpoint.password {
            let reply = if let Some(ref user) = endpoint.username {
                conn.command(&["AUTH", user, pass], timeout).await?
            } else {
                conn.command(&["AUTH", pass], timeout).await?
            };
            if let RespValue::Error(msg) = reply {
                return Err(MailError::new(
                    ErrorCode::Unauthenticated,
                    format!("Bus authentication failed: {msg}"),
                ));
            }
        }

        if endpoint.db != 0 && !is_cluster {
            let db_str = endpoint.db.to_string();
            if let RespValue::Error(msg) = conn.command(&["SELECT", &db_str], timeout).await? {
                return Err(MailError::new(
                    ErrorCode::Unavailable,
                    format!("Bus SELECT failed: {msg}"),
                ));
            }
        }

        // Identify ourselves per `open_workspace_mail_model::bus::CLIENT_NAME`.
        let _ = conn
            .command(&["CLIENT", "SETNAME", CLIENT_NAME], timeout)
            .await;

        Ok(conn)
    }

    pub async fn send_raw(&mut self, args: &[&str]) -> Result<(), MailError> {
        let encoded = encode_resp_command(args);
        self.writer.write_all(&encoded).await.map_err(|e| {
            MailError::new(ErrorCode::Unavailable, format!("RESP write failed: {e}"))
        })?;
        self.writer.flush().await.map_err(|e| {
            MailError::new(ErrorCode::Unavailable, format!("RESP flush failed: {e}"))
        })?;
        Ok(())
    }

    pub async fn read_frame(&mut self, timeout: Duration) -> Result<Option<RespValue>, MailError> {
        tokio::time::timeout(timeout, read_resp_frame(&mut self.reader))
            .await
            .map_err(|_| MailError::new(ErrorCode::Unavailable, "RESP command timed out."))?
    }

    pub async fn command(
        &mut self,
        args: &[&str],
        timeout: Duration,
    ) -> Result<RespValue, MailError> {
        self.send_raw(args).await?;
        self.read_frame(timeout).await?.ok_or_else(|| {
            MailError::new(
                ErrorCode::Unavailable,
                "Bus server closed connection unexpectedly.",
            )
        })
    }

    pub fn into_split(
        self,
    ) -> (
        BufReader<tokio::io::ReadHalf<RespStream>>,
        tokio::io::WriteHalf<RespStream>,
    ) {
        (self.reader, self.writer)
    }
}

pub fn build_client_tls_from_paths(
    ca_path: Option<&Path>,
    cert_path: Option<&Path>,
    key_path: Option<&Path>,
) -> Result<Option<Arc<ClientConfig>>, MailError> {
    if ca_path.is_none() && cert_path.is_none() && key_path.is_none() {
        return Ok(None);
    }
    Ok(Some(load_client_tls_config(ca_path, cert_path, key_path)?))
}

/// Parses `-MOVED <slot> <host>:<port>` or `-ASK <slot> <host>:<port>`.
pub fn parse_cluster_redirect(err_msg: &str) -> Option<(bool, u16, String, u16)> {
    let mut parts = err_msg.split_whitespace();
    let kind = parts.next()?;
    let is_moved = match kind {
        "MOVED" => true,
        "ASK" => false,
        _ => return None,
    };
    let slot = parts.next()?.parse::<u16>().ok()?;
    let hostport = parts.next()?;
    let (host, port) = parse_host_port(hostport).ok()?;
    Some((is_moved, slot, host, port))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_bus_urls_and_redacts_secrets() {
        let ep = BusEndpoint::parse("rediss://user1:s3cr3t@valkey.internal:6380/2").unwrap();
        assert!(ep.tls);
        assert_eq!(ep.host, "valkey.internal");
        assert_eq!(ep.port, 6380);
        assert_eq!(ep.username.as_deref(), Some("user1"));
        assert_eq!(ep.password.as_deref(), Some("s3cr3t"));
        assert_eq!(ep.db, 2);
        let dbg = format!("{ep:?}");
        assert!(!dbg.contains("s3cr3t"));
        assert!(dbg.contains("[REDACTED]"));
        assert_eq!(ep.redacted_url(), "rediss://valkey.internal:6380");

        let ipv6 = BusEndpoint::parse("redis://:pass@[::1]:6379").unwrap();
        assert!(!ipv6.tls);
        assert_eq!(ipv6.host, "::1");
        assert_eq!(ipv6.port, 6379);
        assert_eq!(ipv6.addr(), "[::1]:6379");
    }

    #[test]
    fn cluster_hash_slot_respects_hash_tags() {
        assert_eq!(
            cluster_hash_slot("workspace.mail.arrived:{org-1}"),
            cluster_hash_slot("other:{org-1}:key")
        );
        // Verified CRC16-XMODEM for "123456789" == 0x31C3 (< 16384)
        assert_eq!(cluster_hash_slot("123456789"), 0x31C3);
    }
}
