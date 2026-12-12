//! PROXY Protocol v2 header parsing (`ppp` crate) with strict validation against spoofed or
//! malformed preambles.

use open_workspace_mail_model::{ErrorCode, MailError};
use ppp::v2::{Addresses, Command, Header, PROTOCOL_PREFIX};
use std::net::IpAddr;
use std::time::Duration;
use tokio::io::AsyncReadExt;

const PROXY_V2_FIXED_LEN: usize = 16;
const MAX_PROXY_V2_EXTRA_LEN: usize = 4096;

/// Reads and validates a binary PROXY Protocol v2 header from `stream`.
///
/// Any malformed signature, unsupported version/family, oversized length, or truncated read
/// returns an error so the caller drops the connection immediately before sending the SMTP banner.
pub async fn read_proxy_v2_peer<S>(
    stream: &mut S,
    socket_peer: IpAddr,
    timeout: Duration,
) -> Result<IpAddr, MailError>
where
    S: AsyncReadExt + Unpin,
{
    tokio::time::timeout(timeout, async {
        let mut header_prefix = [0u8; PROXY_V2_FIXED_LEN];
        stream.read_exact(&mut header_prefix).await.map_err(|e| {
            MailError::new(
                ErrorCode::InvalidInput,
                format!("Failed reading PROXY v2 header: {e}"),
            )
        })?;

        if &header_prefix[..PROTOCOL_PREFIX.len()] != PROTOCOL_PREFIX {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "Invalid PROXY v2 protocol signature.",
            ));
        }

        let extra_len = u16::from_be_bytes([header_prefix[14], header_prefix[15]]) as usize;
        if extra_len > MAX_PROXY_V2_EXTRA_LEN {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                format!("Oversized PROXY v2 payload length: {extra_len}"),
            ));
        }

        let mut buf = Vec::with_capacity(PROXY_V2_FIXED_LEN + extra_len);
        buf.extend_from_slice(&header_prefix);
        if extra_len > 0 {
            let mut extra = vec![0u8; extra_len];
            stream.read_exact(&mut extra).await.map_err(|e| {
                MailError::new(
                    ErrorCode::InvalidInput,
                    format!("Truncated PROXY v2 payload: {e}"),
                )
            })?;
            buf.extend_from_slice(&extra);
        }

        let parsed = Header::try_from(buf.as_slice()).map_err(|e| {
            MailError::new(
                ErrorCode::InvalidInput,
                format!("Malformed PROXY v2 header: {e:?}"),
            )
        })?;

        match parsed.command {
            Command::Local => Ok(socket_peer),
            Command::Proxy => match parsed.addresses {
                Addresses::IPv4(v4) => Ok(IpAddr::V4(v4.source_address)),
                Addresses::IPv6(v6) => Ok(IpAddr::V6(v6.source_address)),
                Addresses::Unspecified | Addresses::Unix(_) => Err(MailError::new(
                    ErrorCode::InvalidInput,
                    "Unsupported PROXY v2 address family for SMTP.",
                )),
            },
        }
    })
    .await
    .map_err(|_| MailError::new(ErrorCode::Unavailable, "Timed out reading PROXY v2 header."))?
}
