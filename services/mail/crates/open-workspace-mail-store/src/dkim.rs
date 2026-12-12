//! DKIM keypair generation (`Ed25519` / `RSA-2048`) and AES-256-GCM key sealing
//! compatible with `platform/server-core/src/config/sealer.ts` (`iv[12] || tag[16] || ciphertext`).

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use ed25519_dalek::SigningKey;
use open_workspace_mail_model::{ErrorCode, MailError};
use pkcs8::{EncodePrivateKey, EncodePublicKey, LineEnding};
use rand::rngs::OsRng;
use rand::RngCore;
use rsa::RsaPrivateKey;
use std::fmt;
use std::fs;
use std::path::Path;

const SEALED_PREFIX: &str = "sealed:v1:";
const PLAIN_PREFIX: &str = "plain:v1:";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DkimAlg {
    Ed25519,
    Rsa2048,
}

impl DkimAlg {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ed25519 => "ed25519",
            Self::Rsa2048 => "rsa",
        }
    }

    pub fn parse(raw: Option<&str>) -> Result<Self, MailError> {
        match raw
            .map(|s| s.trim().to_ascii_lowercase())
            .as_deref()
            .unwrap_or("ed25519")
        {
            "ed25519" => Ok(Self::Ed25519),
            "rsa" | "rsa2048" | "rsa-2048" | "rsa-sha256" => Ok(Self::Rsa2048),
            other => Err(MailError::new(
                ErrorCode::InvalidInput,
                format!("Unsupported DKIM algorithm: {other}"),
            )),
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct DkimKeypair {
    pub alg: DkimAlg,
    pub selector: String,
    pub public_key_b64: String,
    pub private_key_pem: String,
    pub dns_name: String,
    pub dns_value: String,
}

impl fmt::Debug for DkimKeypair {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DkimKeypair")
            .field("alg", &self.alg)
            .field("selector", &self.selector)
            .field("public_key_b64", &self.public_key_b64)
            .field("private_key_pem", &"[REDACTED]")
            .field("dns_name", &self.dns_name)
            .field("dns_value", &self.dns_value)
            .finish()
    }
}

/// Generates an `Ed25519` or `RSA-2048` DKIM keypair and formats its DNS TXT record.
pub fn generate_dkim_keypair(
    domain: &str,
    selector: &str,
    alg: DkimAlg,
) -> Result<DkimKeypair, MailError> {
    let clean_domain = domain.trim().to_ascii_lowercase();
    let clean_selector = selector.trim();
    if clean_domain.is_empty() || clean_selector.is_empty() {
        return Err(MailError::new(
            ErrorCode::InvalidInput,
            "Domain and DKIM selector must be non-empty.",
        ));
    }

    let (public_key_b64, private_key_pem) = match alg {
        DkimAlg::Ed25519 => {
            let signing_key = SigningKey::generate(&mut OsRng);
            let pub_bytes = signing_key.verifying_key().to_bytes();
            let pub_b64 = BASE64_STANDARD.encode(pub_bytes);
            let pem = signing_key
                .to_pkcs8_pem(LineEnding::LF)
                .map_err(|e| {
                    MailError::new(
                        ErrorCode::Internal,
                        format!("Ed25519 PKCS#8 encode failed: {e}"),
                    )
                })?
                .to_string();
            (pub_b64, pem)
        }
        DkimAlg::Rsa2048 => {
            let priv_key = RsaPrivateKey::new(&mut OsRng, 2048).map_err(|e| {
                MailError::new(ErrorCode::Internal, format!("RSA-2048 keygen failed: {e}"))
            })?;
            let pub_der = priv_key.to_public_key().to_public_key_der().map_err(|e| {
                MailError::new(
                    ErrorCode::Internal,
                    format!("RSA public key encode failed: {e}"),
                )
            })?;
            let pub_b64 = BASE64_STANDARD.encode(pub_der.as_bytes());
            let pem = priv_key
                .to_pkcs8_pem(LineEnding::LF)
                .map_err(|e| {
                    MailError::new(
                        ErrorCode::Internal,
                        format!("RSA PKCS#8 encode failed: {e}"),
                    )
                })?
                .to_string();
            (pub_b64, pem)
        }
    };

    let dns_name = format!("{clean_selector}._domainkey.{clean_domain}");
    let dns_value = format!("v=DKIM1; k={}; p={public_key_b64}", alg.as_str());

    Ok(DkimKeypair {
        alg,
        selector: clean_selector.to_string(),
        public_key_b64,
        private_key_pem,
        dns_name,
        dns_value,
    })
}

/// Formats a DNS TXT DKIM record value from persisted columns.
pub fn format_dkim_dns_value(alg: &str, public_key_b64: &str) -> String {
    let k = match alg.trim().to_ascii_lowercase().as_str() {
        "rsa" | "rsa2048" | "rsa-2048" | "rsa-sha256" => "rsa",
        _ => "ed25519",
    };
    format!("v=DKIM1; k={k}; p={public_key_b64}")
}

/// AES-256-GCM sealer compatible with `platform/server-core/src/config/sealer.ts`.
#[derive(Clone)]
pub struct DkimKeySealer {
    key: [u8; 32],
    allow_plain_in_test: bool,
}

impl fmt::Debug for DkimKeySealer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DkimKeySealer")
            .field("key", &"[REDACTED]")
            .field("allow_plain_in_test", &self.allow_plain_in_test)
            .finish()
    }
}

impl DkimKeySealer {
    pub fn new(key: [u8; 32], allow_plain_in_test: bool) -> Self {
        Self {
            key,
            allow_plain_in_test,
        }
    }

    pub fn ephemeral_test() -> Self {
        let mut key = [0u8; 32];
        OsRng.fill_bytes(&mut key);
        Self {
            key,
            allow_plain_in_test: true,
        }
    }

    /// Loads `WORKSPACE_SECRET_KEY` (base64 32 bytes) or reads/creates `<data_dir>/secret.key`,
    /// falling back to an ephemeral process key strictly when `test_mode == true`.
    pub fn load(
        secret_b64: Option<&str>,
        key_file: Option<&Path>,
        test_mode: bool,
    ) -> Result<Self, MailError> {
        if let Some(raw) = secret_b64.map(str::trim).filter(|s| !s.is_empty()) {
            let decoded = BASE64_STANDARD.decode(raw).map_err(|e| {
                MailError::new(
                    ErrorCode::InvalidInput,
                    format!("WORKSPACE_SECRET_KEY is not valid base64: {e}"),
                )
            })?;
            let key: [u8; 32] = decoded.try_into().map_err(|_| {
                MailError::new(
                    ErrorCode::InvalidInput,
                    "WORKSPACE_SECRET_KEY must decode to exactly 32 bytes.",
                )
            })?;
            return Ok(Self::new(key, test_mode));
        }

        if let Some(path) = key_file {
            if path.exists() {
                let raw = fs::read_to_string(path).map_err(|e| {
                    MailError::new(
                        ErrorCode::Internal,
                        format!("Failed to read secret key file: {e}"),
                    )
                })?;
                let decoded = BASE64_STANDARD.decode(raw.trim()).map_err(|e| {
                    MailError::new(
                        ErrorCode::InvalidInput,
                        format!("Secret key file is not valid base64: {e}"),
                    )
                })?;
                let key: [u8; 32] = decoded.try_into().map_err(|_| {
                    MailError::new(
                        ErrorCode::InvalidInput,
                        "Secret key file must decode to exactly 32 bytes.",
                    )
                })?;
                return Ok(Self::new(key, test_mode));
            } else {
                if let Some(parent) = path.parent() {
                    fs::create_dir_all(parent).map_err(|e| {
                        MailError::new(
                            ErrorCode::Internal,
                            format!("Failed to create secret key directory: {e}"),
                        )
                    })?;
                }
                let mut key = [0u8; 32];
                OsRng.fill_bytes(&mut key);
                let encoded = BASE64_STANDARD.encode(key);
                #[cfg(unix)]
                {
                    use std::io::Write;
                    use std::os::unix::fs::OpenOptionsExt;
                    let mut file = fs::OpenOptions::new()
                        .write(true)
                        .create_new(true)
                        .mode(0o600)
                        .open(path)
                        .map_err(|e| {
                            MailError::new(
                                ErrorCode::Internal,
                                format!("Failed to create secret key file: {e}"),
                            )
                        })?;
                    file.write_all(encoded.as_bytes()).map_err(|e| {
                        MailError::new(
                            ErrorCode::Internal,
                            format!("Failed to write secret key file: {e}"),
                        )
                    })?;
                }
                #[cfg(not(unix))]
                {
                    fs::write(path, encoded.as_bytes()).map_err(|e| {
                        MailError::new(
                            ErrorCode::Internal,
                            format!("Failed to write secret key file: {e}"),
                        )
                    })?;
                }
                return Ok(Self::new(key, test_mode));
            }
        }

        if test_mode {
            return Ok(Self::ephemeral_test());
        }

        Err(MailError::new(
            ErrorCode::NotConfigured,
            "WORKSPACE_SECRET_KEY or secret.key path is required outside --test mode.",
        ))
    }

    /// Seals plaintext using AES-256-GCM (`iv[12] || tag[16] || ciphertext`) prefixed with `sealed:v1:`.
    pub fn seal(&self, plaintext: &[u8]) -> Result<String, MailError> {
        let cipher = Aes256Gcm::new_from_slice(&self.key).map_err(|e| {
            MailError::new(ErrorCode::Internal, format!("AES-GCM init failed: {e}"))
        })?;
        let mut iv = [0u8; 12];
        OsRng.fill_bytes(&mut iv);
        let nonce = Nonce::from_slice(&iv);
        let encrypted = cipher.encrypt(nonce, plaintext).map_err(|e| {
            MailError::new(ErrorCode::Internal, format!("AES-GCM seal failed: {e}"))
        })?;
        // `aes-gcm` appends the 16-byte tag to the ciphertext; `sealer.ts` puts tag before ciphertext.
        if encrypted.len() < 16 {
            return Err(MailError::new(
                ErrorCode::Internal,
                "AES-GCM output missing auth tag.",
            ));
        }
        let ct_len = encrypted.len() - 16;
        let (ct, tag) = encrypted.split_at(ct_len);
        let mut payload = Vec::with_capacity(12 + 16 + ct_len);
        payload.extend_from_slice(&iv);
        payload.extend_from_slice(tag);
        payload.extend_from_slice(ct);
        Ok(format!(
            "{SEALED_PREFIX}{}",
            BASE64_STANDARD.encode(payload)
        ))
    }

    /// Opens a `"sealed:v1:<base64>"` (or raw `sealer.ts` base64) secret.
    pub fn open(&self, sealed: &str) -> Result<Vec<u8>, MailError> {
        if let Some(rest) = sealed.strip_prefix(PLAIN_PREFIX) {
            if !self.allow_plain_in_test {
                return Err(MailError::new(
                    ErrorCode::Forbidden,
                    "Plaintext DKIM secrets are rejected outside --test mode.",
                ));
            }
            return BASE64_STANDARD.decode(rest.trim()).map_err(|e| {
                MailError::new(
                    ErrorCode::InvalidInput,
                    format!("Invalid plain secret: {e}"),
                )
            });
        }

        let b64 = sealed.strip_prefix(SEALED_PREFIX).unwrap_or(sealed).trim();
        let bytes = BASE64_STANDARD.decode(b64).map_err(|e| {
            MailError::new(
                ErrorCode::InvalidInput,
                format!("Invalid sealed secret: {e}"),
            )
        })?;
        if bytes.len() < 28 {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "Sealed secret payload too short.",
            ));
        }
        let iv = &bytes[..12];
        let tag = &bytes[12..28];
        let ct = &bytes[28..];
        let mut combined = Vec::with_capacity(ct.len() + 16);
        combined.extend_from_slice(ct);
        combined.extend_from_slice(tag);

        let cipher = Aes256Gcm::new_from_slice(&self.key).map_err(|e| {
            MailError::new(ErrorCode::Internal, format!("AES-GCM init failed: {e}"))
        })?;
        cipher
            .decrypt(Nonce::from_slice(iv), combined.as_slice())
            .map_err(|_| {
                MailError::new(
                    ErrorCode::PreconditionFailed,
                    "Failed to decrypt sealed DKIM key with configured secret key.",
                )
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seals_and_opens_with_sealer_ts_wire_layout() {
        let key = [0x42u8; 32];
        let sealer = DkimKeySealer::new(key, false);
        let sealed = sealer.seal(b"super-secret-dkim-pem").unwrap();
        assert!(sealed.starts_with("sealed:v1:"));
        let raw_b64 = sealed.strip_prefix("sealed:v1:").unwrap();
        let bytes = BASE64_STANDARD.decode(raw_b64).unwrap();
        assert_eq!(bytes.len(), 12 + 16 + b"super-secret-dkim-pem".len());
        let opened = sealer.open(&sealed).unwrap();
        assert_eq!(opened, b"super-secret-dkim-pem");

        // Wrong key must fail.
        let other = DkimKeySealer::new([0x99u8; 32], false);
        assert!(other.open(&sealed).is_err());

        // Plaintext secret is rejected when not in test mode.
        let plain = format!("plain:v1:{}", BASE64_STANDARD.encode(b"raw"));
        assert!(sealer.open(&plain).is_err());
        let test_sealer = DkimKeySealer::ephemeral_test();
        assert_eq!(test_sealer.open(&plain).unwrap(), b"raw");
    }

    #[test]
    fn generates_ed25519_and_rsa_2048_dkim_keypairs() {
        let ed = generate_dkim_keypair("Example.COM", "ow1", DkimAlg::Ed25519).unwrap();
        assert_eq!(ed.dns_name, "ow1._domainkey.example.com");
        assert!(ed.dns_value.starts_with("v=DKIM1; k=ed25519; p="));
        assert!(ed.private_key_pem.contains("BEGIN PRIVATE KEY"));

        let rsa = generate_dkim_keypair("example.com", "ow2", DkimAlg::Rsa2048).unwrap();
        assert_eq!(rsa.dns_name, "ow2._domainkey.example.com");
        assert!(rsa.dns_value.starts_with("v=DKIM1; k=rsa; p="));
        assert!(rsa.private_key_pem.contains("BEGIN PRIVATE KEY"));
    }
}
