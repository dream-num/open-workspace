//! Inbound security pipeline: malware/EICAR detection, dangerous attachment blocking,
//! ClamAV `zINSTREAM`, Rspamd HTTP `/checkv2` (`Open` / `Closed`), builtin spam scoring,
//! personal blocked-sender matching, and organization filtering rules.

use open_workspace_mail_model::gateway::GatewayRoutePolicy;
use open_workspace_mail_model::{ErrorCode, MailError};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

pub const EICAR_TEST_SIGNATURE: &str =
    "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";

pub const GTUBE_SPAM_SIGNATURE: &str =
    "XJS*C4JDBQADN1.NSBN3*2IDNEN*GTUBE-STANDARD-ANTI-UBE-TEST-FILE*C.34X";

pub const DANGEROUS_EXTENSIONS: &[&str] = &[".exe", ".bat", ".cmd", ".scr", ".pif", ".com", ".vbs"];

const SPAM_PHRASES: &[&str] = &[
    "free money now",
    "click here to claim prize",
    "urgent wire transfer",
    "act now limited time offer",
    "you have won a lottery",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RspamdFailMode {
    #[default]
    Open,
    Closed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClamAvVerdict {
    Clean,
    Infected(String),
}

#[derive(Debug, Clone, PartialEq)]
pub struct RspamdVerdict {
    pub score: f64,
    pub required_score: Option<f64>,
    pub action: String,
    pub is_spam: bool,
    pub reject: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OrgRuleOutcome {
    pub reject_reason: Option<String>,
    pub quarantine: bool,
    pub route_to: Option<String>,
    pub tags: Vec<String>,
}

/// Checks whether an attachment filename has a blocked executable extension, normalizing
/// pre-NUL segments, ASCII control characters, and trailing dots/spaces.
pub fn is_dangerous_executable_filename(raw_name: &str) -> bool {
    let before_nul = raw_name.split('\0').next().unwrap_or("");
    for candidate_raw in [raw_name, before_nul] {
        let cleaned: String = candidate_raw.chars().filter(|c| !c.is_control()).collect();
        let normalized = cleaned
            .trim()
            .trim_end_matches(['.', ' '])
            .to_ascii_lowercase();
        if !normalized.is_empty()
            && DANGEROUS_EXTENSIONS
                .iter()
                .any(|ext| normalized.ends_with(ext))
        {
            return true;
        }
    }
    false
}

pub fn contains_eicar_bytes(haystack: &[u8]) -> bool {
    let needle = EICAR_TEST_SIGNATURE.as_bytes();
    if needle.is_empty() || haystack.len() < needle.len() {
        return false;
    }
    haystack.windows(needle.len()).any(|w| w == needle)
}

/// Scans `raw_bytes` via ClamAV clamd `zINSTREAM` TCP protocol.
pub async fn scan_clamav_instream(
    addr: SocketAddr,
    raw_bytes: &[u8],
    timeout: Duration,
) -> Result<ClamAvVerdict, MailError> {
    tokio::time::timeout(timeout, async {
        let mut stream = TcpStream::connect(addr).await.map_err(|e| {
            MailError::new(
                ErrorCode::Unavailable,
                format!("ClamAV connection failed: {e}"),
            )
        })?;

        stream.write_all(b"zINSTREAM\0").await.map_err(|e| {
            MailError::new(ErrorCode::Unavailable, format!("ClamAV write failed: {e}"))
        })?;

        for chunk in raw_bytes.chunks(32 * 1024) {
            let len_be = (chunk.len() as u32).to_be_bytes();
            stream.write_all(&len_be).await.map_err(|e| {
                MailError::new(
                    ErrorCode::Unavailable,
                    format!("ClamAV chunk header write failed: {e}"),
                )
            })?;
            stream.write_all(chunk).await.map_err(|e| {
                MailError::new(
                    ErrorCode::Unavailable,
                    format!("ClamAV chunk write failed: {e}"),
                )
            })?;
        }

        stream.write_all(&0u32.to_be_bytes()).await.map_err(|e| {
            MailError::new(
                ErrorCode::Unavailable,
                format!("ClamAV terminator write failed: {e}"),
            )
        })?;
        stream.flush().await.map_err(|e| {
            MailError::new(ErrorCode::Unavailable, format!("ClamAV flush failed: {e}"))
        })?;

        let mut resp = Vec::with_capacity(256);
        let mut buf = [0u8; 512];
        loop {
            let n = stream.read(&mut buf).await.map_err(|e| {
                MailError::new(ErrorCode::Unavailable, format!("ClamAV read failed: {e}"))
            })?;
            if n == 0 {
                break;
            }
            resp.extend_from_slice(&buf[..n]);
            if resp.contains(&0) || resp.len() >= 4096 {
                break;
            }
        }

        let text = String::from_utf8_lossy(&resp)
            .trim_end_matches(['\0', '\r', '\n', ' '])
            .to_string();
        if text.contains("FOUND") {
            Ok(ClamAvVerdict::Infected(text))
        } else if text.ends_with("OK") || text == "stream: OK" {
            Ok(ClamAvVerdict::Clean)
        } else {
            Err(MailError::new(
                ErrorCode::Unavailable,
                format!("Unexpected ClamAV response: {text}"),
            ))
        }
    })
    .await
    .map_err(|_| MailError::new(ErrorCode::Unavailable, "ClamAV scan timed out."))?
}

#[derive(Debug, Deserialize)]
struct RspamdCheckResponse {
    #[serde(default)]
    score: f64,
    #[serde(default)]
    required_score: Option<f64>,
    #[serde(default)]
    action: Option<String>,
    #[serde(default)]
    is_skipped: bool,
}

/// Calls Rspamd HTTP `POST /checkv2` and honors `RspamdFailMode::{Open, Closed}` on errors.
pub async fn check_rspamd(
    client: &reqwest::Client,
    base_url: &str,
    raw_bytes: &[u8],
    sender_ip: Option<&str>,
    mail_from: Option<&str>,
    rcpt_to: &[String],
    fail_mode: RspamdFailMode,
) -> Result<Option<RspamdVerdict>, MailError> {
    let endpoint = format!("{}/checkv2", base_url.trim_end_matches('/'));
    let mut req = client
        .post(&endpoint)
        .header("Content-Type", "message/rfc822")
        .body(raw_bytes.to_vec());

    if let Some(ip) = sender_ip.filter(|s| !s.trim().is_empty()) {
        req = req.header("IP", ip.trim());
    }
    if let Some(from) = mail_from.filter(|s| !s.trim().is_empty()) {
        req = req.header("From", from.trim());
    }
    for rcpt in rcpt_to {
        if !rcpt.trim().is_empty() {
            req = req.header("Rcpt", rcpt.trim());
        }
    }

    let resp = match req.send().await {
        Ok(r) => r,
        Err(err) => {
            return handle_rspamd_error(fail_mode, format!("Rspamd request failed: {err}"));
        }
    };

    if !resp.status().is_success() {
        return handle_rspamd_error(fail_mode, format!("Rspamd returned HTTP {}", resp.status()));
    }

    let body: RspamdCheckResponse = match resp.json().await {
        Ok(b) => b,
        Err(err) => {
            return handle_rspamd_error(fail_mode, format!("Invalid Rspamd JSON: {err}"));
        }
    };

    if body.is_skipped {
        return Ok(None);
    }

    let action = body
        .action
        .unwrap_or_else(|| "no action".to_string())
        .trim()
        .to_ascii_lowercase();
    let reject = action == "reject" || action == "soft reject";
    let threshold = body.required_score.unwrap_or(5.0);
    let is_spam =
        reject || action == "add header" || action == "rewrite subject" || body.score >= threshold;

    Ok(Some(RspamdVerdict {
        score: body.score,
        required_score: body.required_score,
        action,
        is_spam,
        reject,
    }))
}

fn handle_rspamd_error(
    fail_mode: RspamdFailMode,
    msg: String,
) -> Result<Option<RspamdVerdict>, MailError> {
    match fail_mode {
        RspamdFailMode::Open => {
            tracing::warn!(error = %msg, "Rspamd unavailable; failing open");
            Ok(None)
        }
        RspamdFailMode::Closed => Err(MailError::new(ErrorCode::Unavailable, msg)),
    }
}

pub fn evaluate_builtin_spam(
    subject: &str,
    body_text: &str,
    body_html: Option<&str>,
    headers: &HashMap<String, String>,
    policy: &GatewayRoutePolicy,
) -> (bool, f64, Vec<String>) {
    if !policy.spam_filter_enabled {
        return (false, 0.0, Vec::new());
    }
    let threshold = policy.spam_threshold.unwrap_or(5.0);
    let mut score = 0.0f64;
    let mut reasons = Vec::new();

    let combined = format!("{subject}\n{body_text}\n{}", body_html.unwrap_or(""));
    if combined.contains(GTUBE_SPAM_SIGNATURE) {
        score += 100.0;
        reasons.push("GTUBE spam test signature".to_string());
    }
    if let Some(flag) = headers.get("x-spam-flag") {
        if flag.trim().eq_ignore_ascii_case("yes") {
            score += 10.0;
            reasons.push("X-Spam-Flag: YES".to_string());
        }
    }
    if let Some(raw_score) = headers.get("x-spam-score") {
        if let Ok(parsed) = raw_score.trim().parse::<f64>() {
            if parsed.is_finite() && parsed > 0.0 {
                score += parsed;
                reasons.push(format!("X-Spam-Score: {parsed}"));
            }
        }
    }
    let lower = combined.to_ascii_lowercase();
    for phrase in SPAM_PHRASES {
        if lower.contains(phrase) {
            score += 3.0;
            reasons.push("Spam phrase matched".to_string());
        }
    }

    (score >= threshold, score, reasons)
}

pub fn matches_blocked_sender(sender: &str, blocked: &[String]) -> bool {
    let clean = sender.trim().to_ascii_lowercase();
    if clean.is_empty() {
        return false;
    }
    blocked.iter().any(|pattern| {
        let p = pattern.trim().to_ascii_lowercase();
        if p.is_empty() {
            false
        } else if p.starts_with('@') {
            clean.ends_with(&p)
        } else {
            clean == p
        }
    })
}

pub fn evaluate_org_rules(
    rules: &[serde_json::Value],
    from: &str,
    to: &[String],
    subject: &str,
    headers: &HashMap<String, String>,
    attachment_names: &[String],
) -> OrgRuleOutcome {
    let mut out = OrgRuleOutcome::default();
    let clean_from = from.trim().to_ascii_lowercase();
    let from_domain = clean_from.rsplit_once('@').map(|(_, d)| d).unwrap_or("");
    let clean_to: Vec<String> = to.iter().map(|s| s.trim().to_ascii_lowercase()).collect();
    let lower_subject = subject.to_ascii_lowercase();

    for rule in rules {
        let enabled = rule
            .get("enabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        if !enabled {
            continue;
        }
        let direction = rule
            .get("direction")
            .and_then(|v| v.as_str())
            .unwrap_or("inbound");
        if direction != "inbound" && direction != "both" {
            continue;
        }

        let Some(cond) = rule.get("conditions") else {
            continue;
        };
        if !rule_conditions_match(
            cond,
            &clean_from,
            from_domain,
            &clean_to,
            &lower_subject,
            headers,
            attachment_names,
        ) {
            continue;
        }

        let Some(action) = rule.get("action") else {
            continue;
        };
        let action_type = action.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match action_type {
            "tag" => {
                if let Some(tag) = action.get("tag").and_then(|v| v.as_str()) {
                    let clean_tag = tag.trim();
                    if !clean_tag.is_empty() {
                        out.tags.push(clean_tag.to_string());
                    }
                }
            }
            "route" => {
                if out.route_to.is_none() {
                    if let Some(dest) = action.get("routeTo").and_then(|v| v.as_str()) {
                        let clean = dest.trim().to_ascii_lowercase();
                        if !clean.is_empty() {
                            out.route_to = Some(clean);
                        }
                    }
                }
            }
            "reject" => {
                out.reject_reason = Some(
                    rule.get("name")
                        .and_then(|v| v.as_str())
                        .map(|n| format!("Rejected by organization rule: {n}"))
                        .unwrap_or_else(|| "Rejected by organization mail rule.".to_string()),
                );
                break;
            }
            "quarantine" => {
                out.quarantine = true;
                break;
            }
            _ => {}
        }
    }

    out
}

fn rule_conditions_match(
    cond: &serde_json::Value,
    from: &str,
    from_domain: &str,
    to: &[String],
    lower_subject: &str,
    headers: &HashMap<String, String>,
    attachment_names: &[String],
) -> bool {
    if let Some(s) = cond.get("sender").and_then(|v| v.as_str()) {
        if from != s.trim().to_ascii_lowercase() {
            return false;
        }
    }
    if let Some(sd) = cond.get("senderDomain").and_then(|v| v.as_str()) {
        let want = sd.trim().to_ascii_lowercase();
        let want = want.strip_prefix('@').unwrap_or(&want);
        if from_domain != want && !from_domain.ends_with(&format!(".{want}")) {
            return false;
        }
    }
    if let Some(rcpt) = cond.get("recipient").and_then(|v| v.as_str()) {
        let want = rcpt.trim().to_ascii_lowercase();
        let domain_suffix = format!("@{}", want.strip_prefix('@').unwrap_or(&want));
        if !to.iter().any(|r| r == &want || r.ends_with(&domain_suffix)) {
            return false;
        }
    }
    if let Some(sc) = cond.get("subjectContains").and_then(|v| v.as_str()) {
        if !lower_subject.contains(&sc.trim().to_ascii_lowercase()) {
            return false;
        }
    }
    let header_name = cond
        .get("headerName")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase());
    let header_contains = cond
        .get("headerContains")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase());
    if let Some(ref hname) = header_name {
        let Some(val) = headers.get(hname) else {
            return false;
        };
        if let Some(ref needle) = header_contains {
            if !val.to_ascii_lowercase().contains(needle) {
                return false;
            }
        }
    } else if let Some(ref needle) = header_contains {
        if !headers
            .values()
            .any(|v| v.to_ascii_lowercase().contains(needle))
        {
            return false;
        }
    }

    if let Some(has_att) = cond.get("hasAttachment").and_then(|v| v.as_bool()) {
        if (!attachment_names.is_empty()) != has_att {
            return false;
        }
    }
    if let Some(att_needle) = cond.get("attachmentNameContains").and_then(|v| v.as_str()) {
        let needle = att_needle.trim().to_ascii_lowercase();
        if !attachment_names
            .iter()
            .any(|n| n.to_ascii_lowercase().contains(&needle))
        {
            return false;
        }
    }

    true
}

/// Extracts unfolded top-level RFC 5322 headers keyed by lowercase header name.
pub fn extract_raw_top_headers(raw_bytes: &[u8]) -> HashMap<String, String> {
    let mut map: HashMap<String, String> = HashMap::new();
    let mut current_name: Option<String> = None;
    let mut current_val = String::new();

    let text = String::from_utf8_lossy(raw_bytes);
    for line in text.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.is_empty() {
            break;
        }
        if line.starts_with(' ') || line.starts_with('\t') {
            if current_name.is_some() {
                current_val.push(' ');
                current_val.push_str(line.trim());
            }
            continue;
        }
        if let Some(name) = current_name.take() {
            map.insert(name, current_val.trim().to_string());
            current_val.clear();
        }
        if let Some((name, val)) = line.split_once(':') {
            let key = name.trim().to_ascii_lowercase();
            if !key.is_empty() {
                current_name = Some(key);
                current_val.push_str(val.trim());
            }
        }
    }
    if let Some(name) = current_name {
        map.insert(name, current_val.trim().to_string());
    }
    map
}
