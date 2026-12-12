//! Content-addressed blob storage backends: `LocalBlobStore` (atomic temp+fsync+rename)
//! and `S3BlobStore` (clean-room AWS SigV4 over `reqwest` + `rustls`).

use async_trait::async_trait;
use bytes::Bytes;
use chrono::Utc;
use hmac::{Hmac, Mac};
use open_workspace_mail_model::{ErrorCode, MailError};
use rand::Rng;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, AUTHORIZATION, HOST, RANGE};
use reqwest::{Client, Method, StatusCode};
use sha2::{Digest, Sha256};
use std::fmt;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;
use uuid::Uuid;

type HmacSha256 = Hmac<Sha256>;

#[async_trait]
pub trait BlobStore: Send + Sync {
    async fn put_if_absent(&self, blob_key: &str, bytes: Bytes) -> Result<(), MailError>;
    async fn get(&self, blob_key: &str) -> Result<Bytes, MailError>;
    async fn get_range(
        &self,
        blob_key: &str,
        start: u64,
        end_inclusive: Option<u64>,
    ) -> Result<Bytes, MailError>;
    async fn exists(&self, blob_key: &str) -> Result<bool, MailError>;
    async fn delete(&self, blob_key: &str) -> Result<(), MailError>;
    async fn ping(&self) -> Result<(), MailError>;
}

/// Validates and joins a `blob_key` under `root`, blocking path traversal and invalid characters.
fn resolve_safe_path(root: &Path, blob_key: &str) -> Result<PathBuf, MailError> {
    let trimmed = blob_key.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
    {
        return Err(MailError::new(
            ErrorCode::InvalidInput,
            format!("Invalid blob key: {blob_key}"),
        ));
    }
    let rel = Path::new(trimmed);
    let mut safe = PathBuf::from(root);
    let mut component_count = 0usize;
    for comp in rel.components() {
        match comp {
            Component::Normal(seg) => {
                if seg.is_empty() {
                    return Err(MailError::new(
                        ErrorCode::InvalidInput,
                        format!("Invalid empty segment in blob key: {blob_key}"),
                    ));
                }
                safe.push(seg);
                component_count += 1;
            }
            _ => {
                return Err(MailError::new(
                    ErrorCode::InvalidInput,
                    format!("Path traversal rejected in blob key: {blob_key}"),
                ));
            }
        }
    }
    if component_count == 0 || !safe.starts_with(root) {
        return Err(MailError::new(
            ErrorCode::InvalidInput,
            format!("Invalid blob key path: {blob_key}"),
        ));
    }
    Ok(safe)
}

#[derive(Debug, Clone)]
pub struct LocalBlobStore {
    root: PathBuf,
}

impl LocalBlobStore {
    pub fn new(root: PathBuf) -> Result<Self, MailError> {
        std::fs::create_dir_all(&root).map_err(|e| {
            MailError::new(
                ErrorCode::Internal,
                format!("Failed to initialize LocalBlobStore root: {e}"),
            )
        })?;
        Ok(Self { root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }
}

#[async_trait]
impl BlobStore for LocalBlobStore {
    async fn put_if_absent(&self, blob_key: &str, bytes: Bytes) -> Result<(), MailError> {
        let dest = resolve_safe_path(&self.root, blob_key)?;
        tokio::task::spawn_blocking(move || -> Result<(), MailError> {
            if dest.exists() {
                return Ok(());
            }
            let parent = dest.parent().ok_or_else(|| {
                MailError::new(
                    ErrorCode::InvalidInput,
                    "Blob destination missing parent dir.",
                )
            })?;
            std::fs::create_dir_all(parent).map_err(|e| {
                MailError::new(
                    ErrorCode::Internal,
                    format!("Failed to create blob dir: {e}"),
                )
            })?;
            let tmp = parent.join(format!(".tmp-{}", Uuid::new_v4()));
            {
                let mut file = std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&tmp)
                    .map_err(|e| {
                        MailError::new(
                            ErrorCode::Internal,
                            format!("Failed to create temp blob file: {e}"),
                        )
                    })?;
                if let Err(e) = file.write_all(&bytes).and_then(|_| file.sync_all()) {
                    let _ = std::fs::remove_file(&tmp);
                    return Err(MailError::new(
                        ErrorCode::Internal,
                        format!("Failed to write/fsync temp blob: {e}"),
                    ));
                }
            }
            if dest.exists() {
                let _ = std::fs::remove_file(&tmp);
                return Ok(());
            }
            match std::fs::rename(&tmp, &dest) {
                Ok(()) => Ok(()),
                Err(e) if dest.exists() => {
                    let _ = std::fs::remove_file(&tmp);
                    let _ = e;
                    Ok(())
                }
                Err(e) => {
                    let _ = std::fs::remove_file(&tmp);
                    Err(MailError::new(
                        ErrorCode::Internal,
                        format!("Failed to atomically commit blob: {e}"),
                    ))
                }
            }
        })
        .await
        .map_err(|e| MailError::new(ErrorCode::Internal, format!("Blob task panicked: {e}")))?
    }

    async fn get(&self, blob_key: &str) -> Result<Bytes, MailError> {
        let path = resolve_safe_path(&self.root, blob_key)?;
        tokio::task::spawn_blocking(move || match std::fs::read(&path) {
            Ok(data) => Ok(Bytes::from(data)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                Err(MailError::new(ErrorCode::NotFound, "Blob not found."))
            }
            Err(e) => Err(MailError::new(
                ErrorCode::Internal,
                format!("Failed to read blob: {e}"),
            )),
        })
        .await
        .map_err(|e| MailError::new(ErrorCode::Internal, format!("Blob task panicked: {e}")))?
    }

    async fn get_range(
        &self,
        blob_key: &str,
        start: u64,
        end_inclusive: Option<u64>,
    ) -> Result<Bytes, MailError> {
        if let Some(end) = end_inclusive {
            if end < start {
                return Err(MailError::new(
                    ErrorCode::InvalidInput,
                    "Invalid byte range: end < start.",
                ));
            }
        }
        let path = resolve_safe_path(&self.root, blob_key)?;
        tokio::task::spawn_blocking(move || {
            let mut file = match std::fs::File::open(&path) {
                Ok(f) => f,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    return Err(MailError::new(ErrorCode::NotFound, "Blob not found."));
                }
                Err(e) => {
                    return Err(MailError::new(
                        ErrorCode::Internal,
                        format!("Failed to open blob: {e}"),
                    ));
                }
            };
            let len = file
                .metadata()
                .map_err(|e| MailError::new(ErrorCode::Internal, format!("Stat failed: {e}")))?
                .len();
            if len == 0 && start == 0 {
                return Ok(Bytes::new());
            }
            if start >= len {
                return Err(MailError::new(
                    ErrorCode::InvalidInput,
                    "Requested byte range exceeds blob length.",
                ));
            }
            file.seek(SeekFrom::Start(start))
                .map_err(|e| MailError::new(ErrorCode::Internal, format!("Seek failed: {e}")))?;
            let max_to_read = match end_inclusive {
                Some(end) => (end.min(len - 1) - start + 1) as usize,
                None => (len - start) as usize,
            };
            let mut buf = vec![0u8; max_to_read];
            file.read_exact(&mut buf).map_err(|e| {
                MailError::new(ErrorCode::Internal, format!("Range read failed: {e}"))
            })?;
            Ok(Bytes::from(buf))
        })
        .await
        .map_err(|e| MailError::new(ErrorCode::Internal, format!("Blob task panicked: {e}")))?
    }

    async fn exists(&self, blob_key: &str) -> Result<bool, MailError> {
        let path = resolve_safe_path(&self.root, blob_key)?;
        tokio::task::spawn_blocking(move || Ok(path.exists()))
            .await
            .map_err(|e| MailError::new(ErrorCode::Internal, format!("Blob task panicked: {e}")))?
    }

    async fn delete(&self, blob_key: &str) -> Result<(), MailError> {
        let path = resolve_safe_path(&self.root, blob_key)?;
        tokio::task::spawn_blocking(move || match std::fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(MailError::new(
                ErrorCode::Internal,
                format!("Failed to delete blob: {e}"),
            )),
        })
        .await
        .map_err(|e| MailError::new(ErrorCode::Internal, format!("Blob task panicked: {e}")))?
    }

    async fn ping(&self) -> Result<(), MailError> {
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            if !root.is_dir() {
                return Err(MailError::new(
                    ErrorCode::Unavailable,
                    "LocalBlobStore root directory unavailable.",
                ));
            }
            Ok(())
        })
        .await
        .map_err(|e| MailError::new(ErrorCode::Internal, format!("Blob task panicked: {e}")))?
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct S3Config {
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
    pub prefix: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub session_token: Option<String>,
    pub force_path_style: bool,
}

impl fmt::Debug for S3Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("S3Config")
            .field("endpoint", &self.endpoint)
            .field("region", &self.region)
            .field("bucket", &self.bucket)
            .field("prefix", &self.prefix)
            .field("access_key_id", &"[REDACTED]")
            .field("secret_access_key", &"[REDACTED]")
            .field(
                "session_token",
                &self.session_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("force_path_style", &self.force_path_style)
            .finish()
    }
}

#[derive(Debug, Clone)]
pub struct S3BlobStore {
    config: S3Config,
    client: Client,
}

impl S3BlobStore {
    pub fn new(config: S3Config) -> Result<Self, MailError> {
        if config.endpoint.trim().is_empty()
            || config.bucket.trim().is_empty()
            || config.region.trim().is_empty()
        {
            return Err(MailError::new(
                ErrorCode::NotConfigured,
                "S3Config requires endpoint, region, and bucket.",
            ));
        }
        let client = Client::builder()
            .use_rustls_tls()
            .timeout(Duration::from_secs(60))
            .build()
            .map_err(|e| {
                MailError::new(
                    ErrorCode::Internal,
                    format!("Failed to build S3 HTTP client: {e}"),
                )
            })?;
        Ok(Self { config, client })
    }

    pub fn full_object_key(&self, blob_key: &str) -> Result<String, MailError> {
        // Validate blob_key with the same traversal rules before building S3 key.
        let _ = resolve_safe_path(Path::new("/"), blob_key)?;
        let clean_key = blob_key.trim().trim_start_matches('/');
        let prefix = self.config.prefix.trim().trim_matches('/');
        if prefix.is_empty() {
            Ok(clean_key.to_string())
        } else {
            Ok(format!("{prefix}/{clean_key}"))
        }
    }

    fn target_url_and_host(
        &self,
        object_key: Option<&str>,
    ) -> Result<(String, String, String), MailError> {
        let base = self.config.endpoint.trim().trim_end_matches('/');
        let parsed = reqwest::Url::parse(base).map_err(|e| {
            MailError::new(
                ErrorCode::InvalidInput,
                format!("Invalid S3 endpoint URL: {e}"),
            )
        })?;
        let scheme = parsed.scheme();
        let host = parsed
            .host_str()
            .ok_or_else(|| MailError::new(ErrorCode::InvalidInput, "S3 endpoint missing host."))?;
        let port_suffix = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
        let base_path = parsed.path().trim_end_matches('/');

        let (host_header, raw_path) = if self.config.force_path_style {
            let p = match object_key {
                Some(k) => format!("{base_path}/{}/{}", self.config.bucket, k),
                None => format!("{base_path}/{}", self.config.bucket),
            };
            (format!("{host}{port_suffix}"), p)
        } else {
            let p = match object_key {
                Some(k) => format!("{base_path}/{k}"),
                None => {
                    if base_path.is_empty() {
                        "/".to_string()
                    } else {
                        base_path.to_string()
                    }
                }
            };
            (format!("{}.{host}{port_suffix}", self.config.bucket), p)
        };

        let encoded_path = encode_s3_uri_path(&raw_path);
        let url = format!("{scheme}://{host_header}{encoded_path}");
        Ok((url, host_header, encoded_path))
    }

    fn sign_request(
        &self,
        method: &Method,
        host_header: &str,
        canonical_uri: &str,
        canonical_query: &str,
        extra_headers: &[(String, String)],
        payload: &[u8],
    ) -> Result<HeaderMap, MailError> {
        let now = Utc::now();
        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let date_stamp = now.format("%Y%m%d").to_string();
        let payload_hash = hex::encode(Sha256::digest(payload));

        let mut headers_to_sign: Vec<(String, String)> = vec![
            ("host".to_string(), host_header.to_string()),
            ("x-amz-content-sha256".to_string(), payload_hash.clone()),
            ("x-amz-date".to_string(), amz_date.clone()),
        ];
        if let Some(ref token) = self.config.session_token {
            if !token.trim().is_empty() {
                headers_to_sign
                    .push(("x-amz-security-token".to_string(), token.trim().to_string()));
            }
        }
        for (k, v) in extra_headers {
            headers_to_sign.push((k.to_ascii_lowercase(), v.trim().to_string()));
        }
        headers_to_sign.sort_by(|a, b| a.0.cmp(&b.0));

        let canonical_headers = headers_to_sign
            .iter()
            .map(|(k, v)| format!("{k}:{v}\n"))
            .collect::<String>();
        let signed_headers = headers_to_sign
            .iter()
            .map(|(k, _)| k.as_str())
            .collect::<Vec<_>>()
            .join(";");

        let canonical_request = format!(
            "{}\n{}\n{}\n{}\n{}\n{}",
            method.as_str(),
            canonical_uri,
            canonical_query,
            canonical_headers,
            signed_headers,
            payload_hash
        );
        let canonical_hash = hex::encode(Sha256::digest(canonical_request.as_bytes()));
        let scope = format!("{date_stamp}/{}/s3/aws4_request", self.config.region);
        let string_to_sign = format!("AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{canonical_hash}");

        let k_date = hmac_sha256(
            format!("AWS4{}", self.config.secret_access_key).as_bytes(),
            date_stamp.as_bytes(),
        )?;
        let k_region = hmac_sha256(&k_date, self.config.region.as_bytes())?;
        let k_service = hmac_sha256(&k_region, b"s3")?;
        let k_signing = hmac_sha256(&k_service, b"aws4_request")?;
        let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes())?);

        let auth_value = format!(
            "AWS4-HMAC-SHA256 Credential={}/{}, SignedHeaders={}, Signature={}",
            self.config.access_key_id, scope, signed_headers, signature
        );

        let mut out = HeaderMap::new();
        out.insert(
            HOST,
            HeaderValue::from_str(host_header).map_err(|e| {
                MailError::new(ErrorCode::InvalidInput, format!("Invalid host: {e}"))
            })?,
        );
        out.insert(
            HeaderName::from_static("x-amz-date"),
            HeaderValue::from_str(&amz_date).unwrap(),
        );
        out.insert(
            HeaderName::from_static("x-amz-content-sha256"),
            HeaderValue::from_str(&payload_hash).unwrap(),
        );
        if let Some(ref token) = self.config.session_token {
            if !token.trim().is_empty() {
                out.insert(
                    HeaderName::from_static("x-amz-security-token"),
                    HeaderValue::from_str(token.trim()).map_err(|e| {
                        MailError::new(ErrorCode::InvalidInput, format!("Invalid token: {e}"))
                    })?,
                );
            }
        }
        for (k, v) in extra_headers {
            let hn = HeaderName::from_bytes(k.as_bytes()).map_err(|e| {
                MailError::new(ErrorCode::InvalidInput, format!("Invalid header {k}: {e}"))
            })?;
            let hv = HeaderValue::from_str(v).map_err(|e| {
                MailError::new(
                    ErrorCode::InvalidInput,
                    format!("Invalid header value: {e}"),
                )
            })?;
            if hn == RANGE {
                out.insert(RANGE, hv);
            } else {
                out.insert(hn, hv);
            }
        }
        out.insert(
            AUTHORIZATION,
            HeaderValue::from_str(&auth_value).map_err(|e| {
                MailError::new(ErrorCode::Internal, format!("Invalid auth header: {e}"))
            })?,
        );
        Ok(out)
    }

    async fn send_with_retry(
        &self,
        method: Method,
        object_key: Option<&str>,
        query: &str,
        extra_headers: &[(String, String)],
        payload: Bytes,
    ) -> Result<(StatusCode, Bytes), MailError> {
        let (base_url, host_header, canonical_uri) = self.target_url_and_host(object_key)?;
        let full_url = if query.is_empty() {
            base_url
        } else {
            format!("{base_url}?{query}")
        };

        let mut last_err: Option<MailError> = None;
        for attempt in 0..4u32 {
            let headers = self.sign_request(
                &method,
                &host_header,
                &canonical_uri,
                query,
                extra_headers,
                &payload,
            )?;
            let resp = self
                .client
                .request(method.clone(), &full_url)
                .headers(headers)
                .body(payload.clone())
                .send()
                .await;

            match resp {
                Ok(r) => {
                    let status = r.status();
                    let body = r.bytes().await.unwrap_or_default();
                    if status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
                        last_err = Some(MailError::new(
                            ErrorCode::Unavailable,
                            format!("S3 transient status {status}"),
                        ));
                    } else {
                        return Ok((status, body));
                    }
                }
                Err(e) => {
                    last_err = Some(MailError::new(
                        ErrorCode::Unavailable,
                        format!("S3 request failed: {e}"),
                    ));
                }
            }

            if attempt < 3 {
                let jitter: u64 = rand::thread_rng().gen_range(20..120);
                let backoff = 100u64 * (1u64 << attempt) + jitter;
                tokio::time::sleep(Duration::from_millis(backoff)).await;
            }
        }
        Err(last_err.unwrap_or_else(|| MailError::new(ErrorCode::Unavailable, "S3 failed.")))
    }
}

#[async_trait]
impl BlobStore for S3BlobStore {
    async fn put_if_absent(&self, blob_key: &str, bytes: Bytes) -> Result<(), MailError> {
        let key = self.full_object_key(blob_key)?;
        if self.exists(blob_key).await? {
            return Ok(());
        }
        let (status, body) = self
            .send_with_retry(Method::PUT, Some(&key), "", &[], bytes)
            .await?;
        if status.is_success() {
            Ok(())
        } else {
            Err(MailError::new(
                ErrorCode::Unavailable,
                format!(
                    "S3 PUT failed ({status}): {}",
                    String::from_utf8_lossy(&body)
                ),
            ))
        }
    }

    async fn get(&self, blob_key: &str) -> Result<Bytes, MailError> {
        let key = self.full_object_key(blob_key)?;
        let (status, body) = self
            .send_with_retry(Method::GET, Some(&key), "", &[], Bytes::new())
            .await?;
        if status == StatusCode::NOT_FOUND
            || String::from_utf8_lossy(&body).contains("<Code>NoSuchKey</Code>")
        {
            return Err(MailError::new(ErrorCode::NotFound, "S3 blob not found."));
        }
        if !status.is_success() {
            return Err(MailError::new(
                ErrorCode::Unavailable,
                format!("S3 GET failed ({status})"),
            ));
        }
        Ok(body)
    }

    async fn get_range(
        &self,
        blob_key: &str,
        start: u64,
        end_inclusive: Option<u64>,
    ) -> Result<Bytes, MailError> {
        if let Some(end) = end_inclusive {
            if end < start {
                return Err(MailError::new(
                    ErrorCode::InvalidInput,
                    "Invalid byte range: end < start.",
                ));
            }
        }
        let key = self.full_object_key(blob_key)?;
        let range_val = match end_inclusive {
            Some(end) => format!("bytes={start}-{end}"),
            None => format!("bytes={start}-"),
        };
        let (status, body) = self
            .send_with_retry(
                Method::GET,
                Some(&key),
                "",
                &[("range".to_string(), range_val)],
                Bytes::new(),
            )
            .await?;
        if status == StatusCode::NOT_FOUND {
            return Err(MailError::new(ErrorCode::NotFound, "S3 blob not found."));
        }
        if status == StatusCode::RANGE_NOT_SATISFIABLE {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "Requested byte range exceeds S3 blob length.",
            ));
        }
        if status == StatusCode::PARTIAL_CONTENT {
            return Ok(body);
        }
        if status.is_success() {
            let start_idx = start as usize;
            if start_idx >= body.len() && !(body.is_empty() && start_idx == 0) {
                return Err(MailError::new(
                    ErrorCode::InvalidInput,
                    "Requested byte range exceeds S3 blob length.",
                ));
            }
            let end_idx = match end_inclusive {
                Some(end) => (end as usize + 1).min(body.len()),
                None => body.len(),
            };
            return Ok(body.slice(start_idx..end_idx));
        }
        Err(MailError::new(
            ErrorCode::Unavailable,
            format!("S3 range GET failed ({status})"),
        ))
    }

    async fn exists(&self, blob_key: &str) -> Result<bool, MailError> {
        let key = self.full_object_key(blob_key)?;
        let (status, _) = self
            .send_with_retry(Method::HEAD, Some(&key), "", &[], Bytes::new())
            .await?;
        match status {
            StatusCode::OK => Ok(true),
            StatusCode::NOT_FOUND => Ok(false),
            _ => Err(MailError::new(
                ErrorCode::Unavailable,
                format!("S3 HEAD failed ({status})"),
            )),
        }
    }

    async fn delete(&self, blob_key: &str) -> Result<(), MailError> {
        let key = self.full_object_key(blob_key)?;
        let (status, _) = self
            .send_with_retry(Method::DELETE, Some(&key), "", &[], Bytes::new())
            .await?;
        if status.is_success() || status == StatusCode::NOT_FOUND {
            Ok(())
        } else {
            Err(MailError::new(
                ErrorCode::Unavailable,
                format!("S3 DELETE failed ({status})"),
            ))
        }
    }

    async fn ping(&self) -> Result<(), MailError> {
        let (status, _) = self
            .send_with_retry(
                Method::GET,
                None,
                "list-type=2&max-keys=1",
                &[],
                Bytes::new(),
            )
            .await?;
        if status.is_success() {
            Ok(())
        } else {
            Err(MailError::new(
                ErrorCode::Unavailable,
                format!("S3 ping failed ({status})"),
            ))
        }
    }
}

fn hmac_sha256(key: &[u8], msg: &[u8]) -> Result<Vec<u8>, MailError> {
    let mut mac = HmacSha256::new_from_slice(key)
        .map_err(|e| MailError::new(ErrorCode::Internal, format!("HMAC init failed: {e}")))?;
    mac.update(msg);
    Ok(mac.finalize().into_bytes().to_vec())
}

fn encode_s3_uri_path(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(byte as char);
            }
            _ => {
                out.push_str(&format!("%{:02X}", byte));
            }
        }
    }
    if out.is_empty() {
        "/".to_string()
    } else {
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[tokio::test]
    async fn local_blob_store_blocks_traversal_and_supports_atomic_put_and_range() {
        let dir = tempdir().unwrap();
        let store = LocalBlobStore::new(dir.path().to_path_buf()).unwrap();

        assert!(store.get("../etc/passwd").await.is_err());
        assert!(store
            .put_if_absent("/abs/path", Bytes::from_static(b"x"))
            .await
            .is_err());
        assert!(store
            .put_if_absent("a/../../b", Bytes::from_static(b"x"))
            .await
            .is_err());

        let key = "mail/v1/sha256/ab/cd/abcdef.raw";
        store
            .put_if_absent(key, Bytes::from_static(b"0123456789"))
            .await
            .unwrap();
        assert!(store.exists(key).await.unwrap());
        assert_eq!(
            store.get(key).await.unwrap(),
            Bytes::from_static(b"0123456789")
        );
        assert_eq!(
            store.get_range(key, 2, Some(5)).await.unwrap(),
            Bytes::from_static(b"2345")
        );
        assert_eq!(
            store.get_range(key, 6, None).await.unwrap(),
            Bytes::from_static(b"6789")
        );
        store.delete(key).await.unwrap();
        assert!(!store.exists(key).await.unwrap());
    }

    #[test]
    fn s3_config_debug_redacts_all_secrets() {
        let cfg = S3Config {
            endpoint: "https://s3.us-east-1.amazonaws.com".to_string(),
            region: "us-east-1".to_string(),
            bucket: "mail-test-bucket".to_string(),
            prefix: "ci-mail-native/run-1".to_string(),
            access_key_id: "AKIA_FAKE_KEY_ID".to_string(),
            secret_access_key: "SUPER_SECRET_VALUE".to_string(),
            session_token: Some("TOKEN_SECRET".to_string()),
            force_path_style: true,
        };
        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains("AKIA_FAKE_KEY_ID"));
        assert!(!dbg.contains("SUPER_SECRET_VALUE"));
        assert!(!dbg.contains("TOKEN_SECRET"));
        assert!(dbg.contains("[REDACTED]"));

        let s3 = S3BlobStore::new(cfg).unwrap();
        assert_eq!(
            s3.full_object_key("mail/v1/sha256/ab/cd/123.zst").unwrap(),
            "ci-mail-native/run-1/mail/v1/sha256/ab/cd/123.zst"
        );
    }
}
