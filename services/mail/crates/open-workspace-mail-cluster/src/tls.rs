//! Cluster mTLS (`rustls::ServerConfig` / `ClientConfig`) PEM loaders and ephemeral
//! `--test` certificate generation.

use open_workspace_mail_model::{ErrorCode, MailError};
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::server::WebPkiClientVerifier;
use rustls::{ClientConfig, RootCertStore, ServerConfig};
use std::fs::File;
use std::io::BufReader;
use std::path::Path;
use std::sync::{Arc, Once};

static RUSTLS_INIT: Once = Once::new();

pub fn ensure_rustls_provider() {
    RUSTLS_INIT.call_once(|| {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    });
}

pub fn load_certs_pem(path: &Path) -> Result<Vec<CertificateDer<'static>>, MailError> {
    let file = File::open(path).map_err(|e| {
        MailError::new(
            ErrorCode::NotConfigured,
            format!("Failed to open certificate file {}: {e}", path.display()),
        )
    })?;
    let mut reader = BufReader::new(file);
    let certs: Vec<CertificateDer<'static>> = rustls_pemfile::certs(&mut reader)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| {
            MailError::new(
                ErrorCode::InvalidInput,
                format!("Failed to parse PEM certificates {}: {e}", path.display()),
            )
        })?;
    if certs.is_empty() {
        return Err(MailError::new(
            ErrorCode::InvalidInput,
            format!(
                "Certificate file {} contains no certificates.",
                path.display()
            ),
        ));
    }
    Ok(certs)
}

pub fn load_private_key_pem(path: &Path) -> Result<PrivateKeyDer<'static>, MailError> {
    let file = File::open(path).map_err(|e| {
        MailError::new(
            ErrorCode::NotConfigured,
            format!("Failed to open private key file {}: {e}", path.display()),
        )
    })?;
    let mut reader = BufReader::new(file);
    rustls_pemfile::private_key(&mut reader)
        .map_err(|e| {
            MailError::new(
                ErrorCode::InvalidInput,
                format!("Failed to parse PEM private key {}: {e}", path.display()),
            )
        })?
        .ok_or_else(|| {
            MailError::new(
                ErrorCode::InvalidInput,
                format!(
                    "Private key file {} contains no private key.",
                    path.display()
                ),
            )
        })
}

pub fn load_root_store(ca_path: Option<&Path>) -> Result<RootCertStore, MailError> {
    let mut roots = RootCertStore::empty();
    if let Some(path) = ca_path {
        for cert in load_certs_pem(path)? {
            roots.add(cert).map_err(|e| {
                MailError::new(
                    ErrorCode::InvalidInput,
                    format!("Failed to add CA certificate {}: {e}", path.display()),
                )
            })?;
        }
        return Ok(roots);
    }

    // Load standard system CA bundles when present so `rediss://` works without non-Apache bundles.
    for candidate in [
        "/etc/ssl/cert.pem",
        "/etc/ssl/certs/ca-certificates.crt",
        "/etc/pki/tls/certs/ca-bundle.crt",
        "/etc/ssl/ca-bundle.pem",
    ] {
        let p = Path::new(candidate);
        if p.exists() {
            if let Ok(certs) = load_certs_pem(p) {
                for cert in certs {
                    let _ = roots.add(cert);
                }
            }
        }
    }
    Ok(roots)
}

/// Builds a `rustls::ServerConfig` from PEM certificate/key files and optional cluster client-CA PEM
/// for mutual TLS (`client_ca_path: Some(...)`).
pub fn load_server_tls_config(
    cert_path: &Path,
    key_path: &Path,
    client_ca_path: Option<&Path>,
) -> Result<Arc<ServerConfig>, MailError> {
    ensure_rustls_provider();
    let certs = load_certs_pem(cert_path)?;
    let key = load_private_key_pem(key_path)?;

    let builder = ServerConfig::builder();
    let cfg = if let Some(ca_path) = client_ca_path {
        let roots = Arc::new(load_root_store(Some(ca_path))?);
        let verifier = WebPkiClientVerifier::builder(roots).build().map_err(|e| {
            MailError::new(
                ErrorCode::InvalidInput,
                format!("Failed to build cluster client verifier: {e}"),
            )
        })?;
        builder
            .with_client_cert_verifier(verifier)
            .with_single_cert(certs, key)
    } else {
        builder.with_no_client_auth().with_single_cert(certs, key)
    }
    .map_err(|e| {
        MailError::new(
            ErrorCode::InvalidInput,
            format!("Invalid TLS server certificate or key: {e}"),
        )
    })?;

    Ok(Arc::new(cfg))
}

/// Builds a `rustls::ClientConfig` from an optional CA certificate bundle and optional node
/// client certificate + private key for mutual TLS.
pub fn load_client_tls_config(
    ca_path: Option<&Path>,
    client_cert_path: Option<&Path>,
    client_key_path: Option<&Path>,
) -> Result<Arc<ClientConfig>, MailError> {
    ensure_rustls_provider();
    let roots = load_root_store(ca_path)?;
    let builder = ClientConfig::builder().with_root_certificates(roots);
    let cfg = match (client_cert_path, client_key_path) {
        (Some(cert_p), Some(key_p)) => {
            let certs = load_certs_pem(cert_p)?;
            let key = load_private_key_pem(key_p)?;
            builder.with_client_auth_cert(certs, key).map_err(|e| {
                MailError::new(
                    ErrorCode::InvalidInput,
                    format!("Invalid mTLS client certificate or key: {e}"),
                )
            })?
        }
        (None, None) => builder.with_no_client_auth(),
        _ => {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "mTLS client certificate and private key must be provided as a pair.",
            ));
        }
    };
    Ok(Arc::new(cfg))
}

/// Generates an ephemeral self-signed TLS server configuration strictly for `--test` mode.
pub fn generate_ephemeral_test_tls() -> Result<Arc<ServerConfig>, MailError> {
    ensure_rustls_provider();
    let cert = rcgen::generate_simple_self_signed(vec![
        "localhost".to_string(),
        "127.0.0.1".to_string(),
        "mail.openworkspace.local".to_string(),
    ])
    .map_err(|e| {
        MailError::new(
            ErrorCode::Internal,
            format!("Test cert generation failed: {e}"),
        )
    })?;

    let cert_der = CertificateDer::from(cert.cert.der().to_vec());
    let key_der = PrivateKeyDer::try_from(cert.key_pair.serialize_der()).map_err(|e| {
        MailError::new(
            ErrorCode::Internal,
            format!("Test key serialization failed: {e}"),
        )
    })?;

    let cfg = ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(vec![cert_der], key_der)
        .map_err(|e| MailError::new(ErrorCode::Internal, format!("Test TLS config failed: {e}")))?;
    Ok(Arc::new(cfg))
}
