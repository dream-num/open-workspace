use mail_auth::crypto::{Algorithm, Ed25519Key, RsaKey, Sha256, SigningKey};
use mail_auth::dkim::DkimSigner as AuthDkimSigner;
use mail_auth::headers::{HeaderWriter, Writable};
use open_workspace_mail_model::{ErrorCode, MailError};
use open_workspace_mail_store::{DbPool, DkimAlg, DkimKeySealer, DkimSigningMaterial, MailStore};
use pkcs8::SecretDocument;
use rustls::pki_types::{PrivateKeyDer, PrivatePkcs1KeyDer, PrivatePkcs8KeyDer};
use std::fmt;
use std::sync::Arc;

#[derive(Clone)]
enum SharedKey {
    Ed25519(Arc<Ed25519Key>),
    Rsa(Arc<RsaKey<Sha256>>),
}

impl SigningKey for SharedKey {
    type Hasher = Sha256;

    fn sign(&self, input: impl Writable) -> mail_auth::Result<Vec<u8>> {
        match self {
            Self::Ed25519(k) => k.sign(input),
            Self::Rsa(k) => k.sign(input),
        }
    }

    fn algorithm(&self) -> Algorithm {
        match self {
            Self::Ed25519(k) => k.algorithm(),
            Self::Rsa(k) => k.algorithm(),
        }
    }

    fn heap_size(&self) -> usize {
        match self {
            Self::Ed25519(k) => k.heap_size(),
            Self::Rsa(k) => k.heap_size(),
        }
    }
}

/// DKIM1 message signer backed by `mail-auth` (`Ed25519-SHA256` and `RSA-SHA256`).
#[derive(Clone)]
pub struct DkimSigner {
    domain: String,
    selector: String,
    alg: DkimAlg,
    key: SharedKey,
}

impl fmt::Debug for DkimSigner {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DkimSigner")
            .field("domain", &self.domain)
            .field("selector", &self.selector)
            .field("alg", &self.alg)
            .field("key", &"[REDACTED]")
            .finish()
    }
}

impl DkimSigner {
    /// Builds a signer from a plaintext PEM private key (`PKCS#8` or `PKCS#1` for RSA).
    pub fn from_pem(
        domain: impl Into<String>,
        selector: impl Into<String>,
        alg: DkimAlg,
        private_key_pem: &str,
    ) -> Result<Self, MailError> {
        let domain = domain.into().trim().to_ascii_lowercase();
        let selector = selector.into().trim().to_string();
        if domain.is_empty() || selector.is_empty() {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "DKIM domain and selector must be non-empty.",
            ));
        }

        let (label, doc) = SecretDocument::from_pem(private_key_pem.trim()).map_err(|e| {
            MailError::new(
                ErrorCode::InvalidInput,
                format!("Invalid DKIM PEM key: {e}"),
            )
        })?;
        let der = doc.as_bytes().to_vec();

        let key = match alg {
            DkimAlg::Ed25519 => {
                let ed = Ed25519Key::from_pkcs8_maybe_unchecked_der(&der).map_err(|e| {
                    MailError::new(
                        ErrorCode::InvalidInput,
                        format!("Invalid Ed25519 DKIM private key: {e}"),
                    )
                })?;
                SharedKey::Ed25519(Arc::new(ed))
            }
            DkimAlg::Rsa2048 => {
                let key_der = if label.eq_ignore_ascii_case("RSA PRIVATE KEY") {
                    PrivateKeyDer::Pkcs1(PrivatePkcs1KeyDer::from(der))
                } else {
                    PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(der))
                };
                let rsa = RsaKey::<Sha256>::from_key_der(key_der).map_err(|e| {
                    MailError::new(
                        ErrorCode::InvalidInput,
                        format!("Invalid RSA DKIM private key: {e}"),
                    )
                })?;
                SharedKey::Rsa(Arc::new(rsa))
            }
        };

        Ok(Self {
            domain,
            selector,
            alg,
            key,
        })
    }

    /// Builds a signer from [`DkimSigningMaterial`].
    pub fn from_material(material: &DkimSigningMaterial) -> Result<Self, MailError> {
        Self::from_pem(
            &material.domain,
            &material.selector,
            material.alg,
            &material.private_key_pem,
        )
    }

    /// Unseals `sealed_secret_ref` with `sealer` and constructs a [`DkimSigner`].
    pub fn from_sealed(
        domain: impl Into<String>,
        selector: impl Into<String>,
        alg: DkimAlg,
        sealed_secret_ref: &str,
        sealer: &DkimKeySealer,
    ) -> Result<Self, MailError> {
        let raw_pem = sealer.open(sealed_secret_ref)?;
        let pem = String::from_utf8(raw_pem).map_err(|e| {
            MailError::new(
                ErrorCode::Internal,
                format!("Unsealed DKIM private key is not UTF-8: {e}"),
            )
        })?;
        Self::from_pem(domain, selector, alg, &pem)
    }

    /// Loads the active DKIM signer for `domain` from `mail_domains`.
    /// Uses `sealer` when supplied, otherwise falls back to `store.sealer()`.
    pub async fn load_for_domain(
        store: &MailStore,
        sealer: Option<&DkimKeySealer>,
        domain: &str,
    ) -> Result<Option<Self>, MailError> {
        let clean_domain = domain.trim().to_ascii_lowercase();
        if clean_domain.is_empty() {
            return Ok(None);
        }
        if let Some(custom_sealer) = sealer {
            let row: Option<(String, String, String)> = match store.db() {
                DbPool::Sqlite(pool) => sqlx::query_as(
                    "SELECT dkim_selector, dkim_alg, dkim_secret_ref FROM mail_domains WHERE domain = $1",
                )
                .bind(&clean_domain)
                .fetch_optional(pool)
                .await
                .map_err(|e| MailError::new(ErrorCode::Internal, format!("Database error: {e}")))?,
                DbPool::Postgres(pool) => sqlx::query_as(
                    "SELECT dkim_selector, dkim_alg, dkim_secret_ref FROM mail_domains WHERE domain = $1",
                )
                .bind(&clean_domain)
                .fetch_optional(pool)
                .await
                .map_err(|e| MailError::new(ErrorCode::Internal, format!("Database error: {e}")))?,
            };
            let Some((selector, alg_str, secret_ref)) = row else {
                return Ok(None);
            };
            let alg = DkimAlg::parse(Some(&alg_str))?;
            Self::from_sealed(clean_domain, selector, alg, &secret_ref, custom_sealer).map(Some)
        } else {
            let Some(material) = store.get_dkim_signing_material(&clean_domain).await? else {
                return Ok(None);
            };
            Self::from_material(&material).map(Some)
        }
    }

    /// Loads both the active selector and any staged `dkim_next_*` selector for dual-selector
    /// transition signing if desired.
    pub async fn load_all_for_domain(
        store: &MailStore,
        sealer: Option<&DkimKeySealer>,
        domain: &str,
    ) -> Result<Vec<Self>, MailError> {
        let clean_domain = domain.trim().to_ascii_lowercase();
        if clean_domain.is_empty() {
            return Ok(Vec::new());
        }
        let effective_sealer = sealer.unwrap_or_else(|| store.sealer().as_ref());
        #[allow(clippy::type_complexity)]
        let row: Option<(String, String, String, Option<String>, Option<String>)> = match store.db() {
            DbPool::Sqlite(pool) => sqlx::query_as(
                "SELECT dkim_selector, dkim_alg, dkim_secret_ref, dkim_next_selector, dkim_next_secret_ref
                 FROM mail_domains WHERE domain = $1",
            )
            .bind(&clean_domain)
            .fetch_optional(pool)
            .await
            .map_err(|e| MailError::new(ErrorCode::Internal, format!("Database error: {e}")))?,
            DbPool::Postgres(pool) => sqlx::query_as(
                "SELECT dkim_selector, dkim_alg, dkim_secret_ref, dkim_next_selector, dkim_next_secret_ref
                 FROM mail_domains WHERE domain = $1",
            )
            .bind(&clean_domain)
            .fetch_optional(pool)
            .await
            .map_err(|e| MailError::new(ErrorCode::Internal, format!("Database error: {e}")))?,
        };
        let Some((selector, alg_str, secret_ref, next_selector, next_secret_ref)) = row else {
            return Ok(Vec::new());
        };
        let alg = DkimAlg::parse(Some(&alg_str))?;
        let mut signers = vec![Self::from_sealed(
            &clean_domain,
            selector,
            alg,
            &secret_ref,
            effective_sealer,
        )?];
        if let (Some(next_sel), Some(next_ref)) = (next_selector, next_secret_ref) {
            if !next_sel.trim().is_empty() && !next_ref.trim().is_empty() {
                if let Ok(next_signer) =
                    Self::from_sealed(&clean_domain, next_sel, alg, &next_ref, effective_sealer)
                {
                    signers.push(next_signer);
                }
            }
        }
        Ok(signers)
    }

    pub fn domain(&self) -> &str {
        &self.domain
    }

    pub fn selector(&self) -> &str {
        &self.selector
    }

    pub fn alg(&self) -> DkimAlg {
        self.alg
    }

    /// Generates the `DKIM-Signature: ...\r\n` header for `raw_rfc5322`.
    pub fn sign_header(&self, raw_rfc5322: &[u8]) -> Result<String, MailError> {
        let signer = AuthDkimSigner::from_key(self.key.clone())
            .domain(self.domain.as_str())
            .selector(self.selector.as_str())
            .headers([
                "From",
                "To",
                "Cc",
                "Subject",
                "Date",
                "Message-ID",
                "Reply-To",
                "In-Reply-To",
                "References",
                "MIME-Version",
                "Content-Type",
            ]);
        let signature = signer.sign(raw_rfc5322).map_err(|e| {
            MailError::new(ErrorCode::Internal, format!("DKIM signing failed: {e}"))
        })?;
        Ok(signature.to_header())
    }

    /// Prepends a valid `DKIM-Signature` header to `raw_rfc5322`.
    pub fn sign(&self, raw_rfc5322: &[u8]) -> Result<Vec<u8>, MailError> {
        let header = self.sign_header(raw_rfc5322)?;
        let mut out = Vec::with_capacity(header.len() + raw_rfc5322.len());
        out.extend_from_slice(header.as_bytes());
        out.extend_from_slice(raw_rfc5322);
        Ok(out)
    }
}
