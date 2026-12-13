//! Lane 1 crate: RFC 5322/MIME parsing & assembly, multilingual subject normalization,
//! thread grouping, and RFC 3464 DSN parsing (decision 0105).

use mail_builder::headers::address::Address as BuilderAddress;
use mail_builder::headers::content_type::ContentType as BuilderContentType;
use mail_builder::headers::date::Date as BuilderDate;
use mail_builder::headers::message_id::MessageId as BuilderMessageId;
use mail_builder::headers::raw::Raw as BuilderRaw;
use mail_builder::headers::text::Text as BuilderText;
use mail_builder::mime::{BodyPart, MimePart};
use mail_builder::MessageBuilder;
use mail_parser::{HeaderName, HeaderValue, MessageParser, PartFlags, PartKind};
use open_workspace_mail_model::api::CalendarInvitePayload;
use open_workspace_mail_model::{EmailAddress, ErrorCode, MailError};
use std::collections::{BTreeMap, HashSet};
use uuid::Uuid;

/// Maximum MIME nesting depth allowed before rejecting a message as malformed.
pub const MAX_MIME_DEPTH: usize = 16;

/// Maximum MIME parts per message allowed before rejecting a message.
pub const MAX_MIME_PARTS: usize = 500;

/// Maximum decoded text extraction budget per message (16 MiB).
pub const MAX_DECODED_TEXT_BYTES: usize = 16 * 1024 * 1024;

/// Maximum physical header line length in bytes (RFC 5322 §2.1.1).
pub const MAX_HEADER_LINE_BYTES: usize = 1_000;

/// Default maximum raw message size (50 MiB).
pub const DEFAULT_MAX_MESSAGE_BYTES: usize = 50 * 1024 * 1024;

/// 30-day subject-fallback window for thread grouping when `In-Reply-To`/`References` are absent.
pub const THREAD_SUBJECT_FALLBACK_WINDOW_MS: i64 = 30 * 24 * 60 * 60 * 1_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MimeLimits {
    pub max_parts: usize,
    pub max_depth: usize,
    pub max_header_line: usize,
    pub max_message_bytes: usize,
    pub max_decoded_text_bytes: usize,
}

impl Default for MimeLimits {
    fn default() -> Self {
        Self {
            max_parts: MAX_MIME_PARTS,
            max_depth: MAX_MIME_DEPTH,
            max_header_line: MAX_HEADER_LINE_BYTES,
            max_message_bytes: DEFAULT_MAX_MESSAGE_BYTES,
            max_decoded_text_bytes: MAX_DECODED_TEXT_BYTES,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedAttachment {
    pub part_id: String,
    pub filename: String,
    pub content_type: String,
    pub size: usize,
    pub cid: Option<String>,
    pub is_inline: bool,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedMessage {
    pub message_id: String,
    pub generated_message_id: bool,
    pub in_reply_to: Vec<String>,
    pub references: Vec<String>,
    pub from: Vec<EmailAddress>,
    pub to: Vec<EmailAddress>,
    pub cc: Vec<EmailAddress>,
    pub bcc: Vec<EmailAddress>,
    pub reply_to: Vec<EmailAddress>,
    pub subject: String,
    pub preview: String,
    pub body_text: String,
    pub body_html: Option<String>,
    pub sent_at: Option<i64>,
    pub sent_offset: Option<String>,
    pub languages: Vec<String>,
    pub attachments: Vec<ParsedAttachment>,
    pub auto_submitted: Option<String>,
    pub precedence: Option<String>,
    pub list_unsubscribe: Option<String>,
    pub return_path: Option<String>,
    pub ai_generated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildAttachmentInput {
    pub filename: String,
    pub content_type: String,
    pub bytes: Vec<u8>,
    pub cid: Option<String>,
    pub is_inline: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildMessageInput {
    pub message_id: String,
    pub from: EmailAddress,
    pub to: Vec<EmailAddress>,
    pub cc: Vec<EmailAddress>,
    pub bcc: Vec<EmailAddress>,
    pub reply_to: Vec<EmailAddress>,
    pub subject: String,
    pub text: String,
    pub html: Option<String>,
    pub in_reply_to: Option<String>,
    pub references: Vec<String>,
    pub language: Option<String>,
    pub auto_submitted: Option<String>,
    pub calendar: Option<CalendarInvitePayload>,
    pub attachments: Vec<BuildAttachmentInput>,
    pub headers: BTreeMap<String, String>,
    pub ai_generated: bool,
    pub redact_bcc: bool,
    pub sent_at_secs: Option<i64>,
}

impl Default for BuildMessageInput {
    fn default() -> Self {
        Self {
            message_id: String::new(),
            from: EmailAddress {
                email: String::new(),
                name: None,
            },
            to: Vec::new(),
            cc: Vec::new(),
            bcc: Vec::new(),
            reply_to: Vec::new(),
            subject: String::new(),
            text: String::new(),
            html: None,
            in_reply_to: None,
            references: Vec::new(),
            language: None,
            auto_submitted: None,
            calendar: None,
            attachments: Vec::new(),
            headers: BTreeMap::new(),
            ai_generated: false,
            redact_bcc: true,
            sent_at_secs: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DsnAction {
    Failed,
    Delayed,
}

impl DsnAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Failed => "failed",
            Self::Delayed => "delayed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DsnInput {
    pub reporting_mta: String,
    pub from_address: String,
    pub original_mail_from: String,
    pub original_auto_submitted: Option<String>,
    pub original_env_id: Option<String>,
    pub original_message_id: Option<String>,
    pub recipient: String,
    pub action: DsnAction,
    pub status_code: String,
    pub diagnostic: String,
    pub original_headers: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DsnRecipientStatus {
    pub final_recipient: String,
    pub action: String,
    pub status: String,
    pub diagnostic_code: Option<String>,
    pub remote_mta: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedDsn {
    pub reporting_mta: Option<String>,
    pub original_envelope_id: Option<String>,
    pub recipients: Vec<DsnRecipientStatus>,
}

/// Normalizes a subject line by stripping leading reply/forward prefixes across languages
/// and collapsing whitespace for thread grouping.
pub fn normalize_subject(raw: &str) -> String {
    const PREFIXES: &[&str] = &[
        "re",
        "fwd",
        "fw",
        "aw",
        "sv",
        "antw",
        "\u{56de}\u{590d}",
        "\u{8f6c}\u{53d1}",
        "\u{7b54}\u{590d}",
    ];
    let mut current = raw.trim();
    loop {
        let mut stripped = None;
        for prefix in PREFIXES {
            if let Some(head) = current.get(..prefix.len()) {
                if head.eq_ignore_ascii_case(prefix) {
                    let mut rest = current[prefix.len()..].trim_start();
                    if let Some(after_bracket) = rest.strip_prefix('[') {
                        if let Some(close) = after_bracket.find(']') {
                            if after_bracket[..close].chars().all(|c| c.is_ascii_digit()) {
                                rest = after_bracket[close + 1..].trim_start();
                            }
                        }
                    }
                    if let Some(after_colon) = rest
                        .strip_prefix(':')
                        .or_else(|| rest.strip_prefix('\u{ff1a}'))
                    {
                        stripped = Some(after_colon.trim_start());
                        break;
                    }
                }
            }
        }
        match stripped {
            Some(next) => current = next,
            None => break,
        }
    }
    current.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Returns `true` if `raw` begins with a recognized reply or forward prefix.
pub fn is_reply_or_forward_subject(raw: &str) -> bool {
    let trimmed = raw.trim();
    let normalized = normalize_subject(trimmed);
    let collapsed: String = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
    normalized != collapsed && !normalized.is_empty()
}

/// Validates a raw message byte slice size against configured hard bounds.
pub fn validate_message_size(raw_bytes: &[u8], max_bytes: usize) -> Result<(), MailError> {
    if raw_bytes.len() > max_bytes {
        return Err(MailError::new(
            ErrorCode::InvalidInput,
            format!(
                "Message size {} exceeds limit of {} bytes.",
                raw_bytes.len(),
                max_bytes
            ),
        ));
    }
    Ok(())
}

/// Normalizes an RFC 5322 Message-ID by stripping outer angle brackets and whitespace.
pub fn normalize_message_id(raw: &str) -> String {
    raw.trim()
        .trim_start_matches('<')
        .trim_end_matches('>')
        .trim()
        .to_string()
}

fn valid_message_id(raw: Option<&str>) -> Option<String> {
    let cleaned = sanitize_header_value(&normalize_message_id(raw?));
    (!cleaned.is_empty() && !cleaned.contains(char::is_whitespace)).then_some(cleaned)
}

/// Ensures a valid bare Message-ID (without outer `< >`), generating one with `domain` if absent.
pub fn ensure_message_id(raw: Option<&str>, domain: &str) -> String {
    valid_message_id(raw).unwrap_or_else(|| generate_message_id(domain))
}

fn generate_message_id(domain: &str) -> String {
    let clean_domain = sanitize_header_value(domain.trim());
    let host = if clean_domain.is_empty() {
        "openworkspace.local"
    } else {
        clean_domain.as_str()
    };
    format!("{}@{}", Uuid::new_v4(), host)
}

/// Collapses whitespace and truncates text to at most `max_chars` characters for message previews.
pub fn extract_preview(text: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let mut out = String::new();
    let mut count = 0usize;
    for word in text.split_whitespace() {
        if count > 0 {
            if count + 1 > max_chars {
                break;
            }
            out.push(' ');
            count += 1;
        }
        for ch in word.chars() {
            if count >= max_chars {
                return out;
            }
            out.push(ch);
            count += 1;
        }
    }
    out
}

/// Decode-time controls can be introduced by RFC 2047 even if the raw
/// header contains only printable ASCII. Use one projection for storage
/// and IMAP ENVELOPE, leaving the original message bytes untouched.
pub fn display_subject(subject: &str) -> String {
    subject.replace(|ch: char| ch.is_ascii_control() && ch != '\t', "\u{fffd}")
}

/// Strips CR, LF, and NUL characters to prevent SMTP/RFC 5322 header injection.
pub fn sanitize_header_value(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = false;
    for ch in raw.chars() {
        if matches!(ch, '\r' | '\n' | '\0') {
            if !prev_space && !out.is_empty() {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = ch == ' ';
        }
    }
    out.trim().to_string()
}

fn is_valid_header_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn validate_top_header_lines(raw_bytes: &[u8], max_header_line: usize) -> Result<(), MailError> {
    let mut pos = 0usize;
    while pos < raw_bytes.len() {
        let line_end = raw_bytes[pos..]
            .iter()
            .position(|&b| b == b'\n')
            .map(|rel| pos + rel)
            .unwrap_or(raw_bytes.len());
        let mut line = &raw_bytes[pos..line_end];
        if line.ends_with(b"\r") {
            line = &line[..line.len() - 1];
        }
        if line.is_empty() {
            // End of top-level RFC 5322 header section.
            break;
        }
        if line.len() > max_header_line {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                format!(
                    "Header line length {} exceeds limit of {} bytes.",
                    line.len(),
                    max_header_line
                ),
            ));
        }
        if line_end >= raw_bytes.len() {
            break;
        }
        pos = line_end + 1;
    }
    Ok(())
}

fn convert_address_list(list: Option<mail_parser::AddressList<'_>>) -> Vec<EmailAddress> {
    let Some(list) = list else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for mb in list.mailboxes() {
        if let Some(addr) = mb.address() {
            let clean = addr.trim().to_ascii_lowercase();
            if !clean.is_empty() {
                out.push(EmailAddress {
                    email: clean,
                    name: mb
                        .name()
                        .map(|n| n.trim().to_string())
                        .filter(|n| !n.is_empty()),
                });
            }
        }
    }
    out
}

fn parse_content_language_tags(raw: &str, out: &mut Vec<String>, seen: &mut HashSet<String>) {
    for piece in raw.split(',') {
        let mut cleaned = String::with_capacity(piece.len());
        let mut depth = 0usize;
        for ch in piece.chars() {
            if ch == '(' {
                depth += 1;
            } else if ch == ')' {
                depth = depth.saturating_sub(1);
            } else if depth == 0 {
                cleaned.push(ch);
            }
        }
        let tag = cleaned.trim();
        if !tag.is_empty()
            && tag.split('-').all(|seg| {
                !seg.is_empty() && seg.len() <= 8 && seg.chars().all(|c| c.is_ascii_alphanumeric())
            })
        {
            let key = tag.to_ascii_lowercase();
            if seen.insert(key) {
                out.push(tag.to_string());
            }
        }
    }
}

fn detect_script_fallback(text: &str) -> Option<&'static str> {
    let mut cjk = 0usize;
    let mut kana = 0usize;
    let mut hangul = 0usize;
    let mut arabic = 0usize;
    let mut cyrillic = 0usize;
    for ch in text.chars().take(4096) {
        match ch {
            '\u{3040}'..='\u{30FF}' => kana += 1,
            '\u{AC00}'..='\u{D7AF}' => hangul += 1,
            '\u{4E00}'..='\u{9FFF}' => cjk += 1,
            '\u{0600}'..='\u{06FF}' => arabic += 1,
            '\u{0400}'..='\u{04FF}' => cyrillic += 1,
            _ => {}
        }
    }
    if kana > 0 {
        Some("ja")
    } else if hangul > 0 {
        Some("ko")
    } else if cjk > 0 {
        Some("zh")
    } else if arabic > 0 {
        Some("ar")
    } else if cyrillic > 0 {
        Some("ru")
    } else {
        None
    }
}

fn extract_sent_offset(message: &mail_parser::Message<'_>) -> Option<String> {
    let dt = message.date()?;
    if let Some(raw_header) = message.headers().get(HeaderName::Date) {
        if let Ok(raw_str) = std::str::from_utf8(raw_header.raw_value()) {
            let trimmed = raw_str.trim();
            if trimmed.ends_with("-0000") || trimmed.contains(" -0000") {
                return None;
            }
        }
    }
    let sign = if dt.tz_before_gmt && (dt.tz_hour > 0 || dt.tz_minute > 0) {
        '-'
    } else {
        '+'
    };
    Some(format!("{sign}{:02}:{:02}", dt.tz_hour, dt.tz_minute))
}

fn compute_max_tree_depth(message: &mail_parser::Message<'_>) -> usize {
    fn walk_part(part: mail_parser::MessagePart<'_>, depth: usize) -> usize {
        match part.kind() {
            PartKind::Multipart => {
                let mut best = depth;
                for child in part.children() {
                    best = best.max(walk_part(child, depth + 1));
                }
                best
            }
            PartKind::Message(nested) => walk_part(nested.root_part(), depth + 1),
            _ => depth,
        }
    }
    walk_part(message.root_part(), 1)
}

/// Parses an RFC 5322 / MIME byte message while enforcing strict MIME bomb and size limits.
pub fn parse_rfc5322(raw_bytes: &[u8], limits: &MimeLimits) -> Result<ParsedMessage, MailError> {
    validate_message_size(raw_bytes, limits.max_message_bytes)?;
    validate_top_header_lines(raw_bytes, limits.max_header_line)?;

    let parser = MessageParser::new()
        .max_depth(limits.max_depth)
        .max_parts(limits.max_parts);
    let parsed = parser
        .parse(raw_bytes)
        .ok_or_else(|| MailError::new(ErrorCode::InvalidInput, "Malformed RFC 5322 message."))?;

    if parsed.parts().count() > limits.max_parts {
        return Err(MailError::new(
            ErrorCode::InvalidInput,
            format!("MIME part count exceeds limit of {}.", limits.max_parts),
        ));
    }
    for part in parsed.parts() {
        if part
            .flags()
            .intersects(PartFlags::LIMIT_REACHED | PartFlags::NESTING_LIMIT)
        {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                "Message exceeded MIME depth or part count limit.",
            ));
        }
    }
    if compute_max_tree_depth(&parsed) > limits.max_depth {
        return Err(MailError::new(
            ErrorCode::InvalidInput,
            format!("MIME nesting depth exceeds limit of {}.", limits.max_depth),
        ));
    }

    let mut decoded_text_budget = 0usize;
    let mut text_segments = Vec::new();
    for part in parsed.text_body() {
        let len_hint = part.decoded_len();
        if decoded_text_budget.saturating_add(len_hint) > limits.max_decoded_text_bytes {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                format!(
                    "Decoded text body exceeds limit of {} bytes.",
                    limits.max_decoded_text_bytes
                ),
            ));
        }
        let s = part.text().unwrap_or_default().into_owned();
        decoded_text_budget = decoded_text_budget.saturating_add(s.len());
        if decoded_text_budget > limits.max_decoded_text_bytes {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                format!(
                    "Decoded text body exceeds limit of {} bytes.",
                    limits.max_decoded_text_bytes
                ),
            ));
        }
        if part.is_content_type("text", "html") {
            let stripped = mail_parser::html_to_text(&s);
            if !stripped.trim().is_empty() {
                text_segments.push(stripped);
            }
        } else if !s.is_empty() {
            text_segments.push(s);
        }
    }

    let mut html_segments = Vec::new();
    for part in parsed.html_body() {
        if !part.is_content_type("text", "html") {
            continue;
        }
        let len_hint = part.decoded_len();
        if decoded_text_budget.saturating_add(len_hint) > limits.max_decoded_text_bytes {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                format!(
                    "Decoded HTML body exceeds limit of {} bytes.",
                    limits.max_decoded_text_bytes
                ),
            ));
        }
        let s = part.text().unwrap_or_default().into_owned();
        decoded_text_budget = decoded_text_budget.saturating_add(s.len());
        if decoded_text_budget > limits.max_decoded_text_bytes {
            return Err(MailError::new(
                ErrorCode::InvalidInput,
                format!(
                    "Decoded HTML body exceeds limit of {} bytes.",
                    limits.max_decoded_text_bytes
                ),
            ));
        }
        if !s.is_empty() {
            html_segments.push(s);
        }
    }

    let body_html = if html_segments.is_empty() {
        None
    } else {
        Some(html_segments.join("\n"))
    };
    let mut body_text = text_segments.join("\n");
    if body_text.trim().is_empty() {
        if let Some(ref html) = body_html {
            body_text = mail_parser::html_to_text(html);
        }
    }

    // PostgreSQL text cannot store NUL. Apply the same replacement on
    // both databases before indexing and deriving the preview.
    if body_text.contains('\0') {
        body_text = body_text.replace('\0', "\u{fffd}");
    }

    let from = convert_address_list(parsed.from());
    let to = convert_address_list(parsed.to());
    let cc = convert_address_list(parsed.cc());
    let bcc = convert_address_list(parsed.bcc());
    let reply_to = convert_address_list(parsed.reply_to());

    let default_domain = from
        .first()
        .and_then(|a| a.email.split('@').nth(1))
        .unwrap_or("openworkspace.local");
    let message_id = valid_message_id(parsed.message_id());
    let generated_message_id = message_id.is_none();
    let message_id = message_id.unwrap_or_else(|| generate_message_id(default_domain));

    let in_reply_to: Vec<String> = parsed
        .in_reply_to()
        .map(|list| {
            list.iter()
                .map(normalize_message_id)
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let references: Vec<String> = parsed
        .references()
        .map(|list| {
            list.iter()
                .map(normalize_message_id)
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();

    let subject = display_subject(parsed.subject().unwrap_or_default());
    let preview = extract_preview(&body_text, 240);

    let sent_at = parsed.date().map(|dt| dt.to_timestamp() * 1_000);
    let sent_offset = extract_sent_offset(&parsed);

    let mut languages = Vec::new();
    let mut seen_langs = HashSet::new();
    for header in parsed.headers().all(HeaderName::ContentLanguage) {
        match header.value() {
            HeaderValue::TextList(list) => {
                for item in list.iter() {
                    parse_content_language_tags(item, &mut languages, &mut seen_langs);
                }
            }
            HeaderValue::Text(t) => {
                parse_content_language_tags(t, &mut languages, &mut seen_langs);
            }
            _ => {
                if let Ok(raw_str) = std::str::from_utf8(header.raw_value()) {
                    parse_content_language_tags(raw_str, &mut languages, &mut seen_langs);
                }
            }
        }
    }
    for part in parsed.parts() {
        if let Some(list) = part.content_language() {
            for item in list.iter() {
                parse_content_language_tags(item, &mut languages, &mut seen_langs);
            }
        }
    }
    if languages.is_empty() {
        if let Some(fallback) = detect_script_fallback(&body_text) {
            languages.push(fallback.to_string());
        }
    }

    let mut attachments = Vec::new();
    let mut seen_part_ids = HashSet::new();
    for part in parsed.attachments().chain(
        parsed
            .parts()
            .filter(|p| p.is_inline() && p.content_id().is_some()),
    ) {
        if !seen_part_ids.insert(part.id()) {
            continue;
        }
        let bytes = part.decoded().into_owned();
        let ct = part
            .content_type()
            .map(|ct| match ct.subtype() {
                Some(sub) => format!(
                    "{}/{}",
                    ct.ctype().to_ascii_lowercase(),
                    sub.to_ascii_lowercase()
                ),
                None => ct.ctype().to_ascii_lowercase(),
            })
            .unwrap_or_else(|| "application/octet-stream".to_string());
        let cid = part
            .content_id()
            .map(normalize_message_id)
            .filter(|s| !s.is_empty());
        let is_inline = part.is_inline() && cid.is_some();
        let filename = part
            .attachment_name()
            .map(sanitize_header_value)
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| format!("attachment-{}", part.id()));
        attachments.push(ParsedAttachment {
            part_id: format!("part-{}", part.id()),
            filename,
            content_type: ct,
            size: bytes.len(),
            cid,
            is_inline,
            bytes,
        });
    }

    let raw_text_header = |name: &str| -> Option<String> {
        parsed.headers().get(name).and_then(|h| {
            std::str::from_utf8(h.raw_value())
                .ok()
                .map(sanitize_header_value)
                .filter(|s| !s.is_empty())
        })
    };

    let auto_submitted = raw_text_header("Auto-Submitted");
    let precedence = raw_text_header("Precedence");
    let list_unsubscribe = raw_text_header("List-Unsubscribe");
    let return_path = parsed
        .return_path()
        .and_then(|rp| rp.iter().next().map(|s| s.trim().to_string()))
        .or_else(|| raw_text_header("Return-Path"));
    let ai_generated = raw_text_header("X-Open-Workspace-AI-Generated")
        .is_some_and(|v| v.eq_ignore_ascii_case("true"));

    Ok(ParsedMessage {
        message_id,
        generated_message_id,
        in_reply_to,
        references,
        from,
        to,
        cc,
        bcc,
        reply_to,
        subject,
        preview,
        body_text,
        body_html,
        sent_at,
        sent_offset,
        languages,
        attachments,
        auto_submitted,
        precedence,
        list_unsubscribe,
        return_path,
        ai_generated,
    })
}

fn to_builder_address(addr: &EmailAddress) -> Result<BuilderAddress<'static>, MailError> {
    let email = sanitize_header_value(&addr.email);
    if email.is_empty() || !email.contains('@') {
        return Err(MailError::new(
            ErrorCode::InvalidInput,
            format!("Invalid email address: {}", addr.email),
        ));
    }
    let name = addr
        .name
        .as_deref()
        .map(sanitize_header_value)
        .filter(|n| !n.is_empty());
    Ok(BuilderAddress::new_address(name, email))
}

fn to_builder_address_list(
    list: &[EmailAddress],
) -> Result<Option<BuilderAddress<'static>>, MailError> {
    if list.is_empty() {
        return Ok(None);
    }
    let mut items = Vec::with_capacity(list.len());
    for addr in list {
        items.push(to_builder_address(addr)?);
    }
    Ok(Some(BuilderAddress::new_list(items)))
}

const RESERVED_BUILDER_HEADERS: &[&str] = &[
    "from",
    "sender",
    "to",
    "cc",
    "bcc",
    "reply-to",
    "subject",
    "date",
    "message-id",
    "in-reply-to",
    "references",
    "mime-version",
    "content-type",
    "content-transfer-encoding",
    "content-disposition",
    "content-language",
    "auto-submitted",
];

/// Builds a standards-compliant RFC 5322 / MIME byte stream, neutralizing CRLF header injection
/// and stripping `Bcc` headers when `input.redact_bcc == true`.
pub fn build_rfc5322(input: &BuildMessageInput) -> Result<Vec<u8>, MailError> {
    let from_addr = to_builder_address(&input.from)?;
    let domain = input
        .from
        .email
        .split('@')
        .nth(1)
        .unwrap_or("openworkspace.local");
    let msg_id = ensure_message_id(
        if input.message_id.trim().is_empty() {
            None
        } else {
            Some(&input.message_id)
        },
        domain,
    );

    let mut builder = MessageBuilder::new()
        .from(from_addr)
        .message_id(BuilderMessageId::new(msg_id))
        .subject(BuilderText::new(sanitize_header_value(&input.subject)));

    if let Some(secs) = input.sent_at_secs {
        builder = builder.date(BuilderDate::new(secs));
    }
    if let Some(to_list) = to_builder_address_list(&input.to)? {
        builder = builder.to(to_list);
    }
    if let Some(cc_list) = to_builder_address_list(&input.cc)? {
        builder = builder.cc(cc_list);
    }
    if !input.redact_bcc {
        if let Some(bcc_list) = to_builder_address_list(&input.bcc)? {
            builder = builder.bcc(bcc_list);
        }
    }
    if let Some(reply_to_list) = to_builder_address_list(&input.reply_to)? {
        builder = builder.reply_to(reply_to_list);
    }
    if let Some(ref irt) = input.in_reply_to {
        let clean = sanitize_header_value(&normalize_message_id(irt));
        if !clean.is_empty() {
            builder = builder.in_reply_to(BuilderMessageId::new(clean));
        }
    }
    if !input.references.is_empty() {
        let refs: Vec<String> = input
            .references
            .iter()
            .map(|r| sanitize_header_value(&normalize_message_id(r)))
            .filter(|r| !r.is_empty())
            .collect();
        if !refs.is_empty() {
            builder = builder.references(refs);
        }
    }
    if let Some(ref lang) = input.language {
        let clean = sanitize_header_value(lang);
        if !clean.is_empty() {
            builder = builder.header("Content-Language", BuilderText::new(clean));
        }
    }
    if let Some(ref auto_sub) = input.auto_submitted {
        let clean = sanitize_header_value(auto_sub);
        if !clean.is_empty() {
            builder = builder.header("Auto-Submitted", BuilderRaw::new(clean));
        }
    }
    if input.ai_generated {
        builder = builder.header(
            "X-Open-Workspace-AI-Generated",
            BuilderRaw::new("true".to_string()),
        );
    }

    for (name, val) in &input.headers {
        let clean_name = name.trim();
        if !is_valid_header_name(clean_name) {
            continue;
        }
        if RESERVED_BUILDER_HEADERS
            .iter()
            .any(|reserved| reserved.eq_ignore_ascii_case(clean_name))
        {
            continue;
        }
        let clean_val = sanitize_header_value(val);
        if !clean_val.is_empty() {
            builder = builder.header(clean_name.to_string(), BuilderText::new(clean_val));
        }
    }

    let has_complex_parts = !input.attachments.is_empty() || input.calendar.is_some();
    if !has_complex_parts {
        builder = builder.text_body(input.text.clone());
        if let Some(ref html) = input.html {
            builder = builder.html_body(html.clone());
        }
    } else {
        builder = builder.text_body(input.text.clone());
        if let Some(ref html) = input.html {
            builder = builder.html_body(html.clone());
        }
        for att in &input.attachments {
            let ct_clean = sanitize_header_value(&att.content_type);
            let ct = if ct_clean.is_empty() {
                "application/octet-stream".to_string()
            } else {
                ct_clean
            };
            let filename = sanitize_header_value(&att.filename);
            if att.is_inline {
                let cid = att
                    .cid
                    .as_deref()
                    .map(|c| sanitize_header_value(&normalize_message_id(c)))
                    .filter(|c| !c.is_empty())
                    .unwrap_or_else(|| Uuid::new_v4().to_string());
                let mut part = MimePart::new(ct, att.bytes.clone()).inline().cid(cid);
                if !filename.is_empty() {
                    part = part.header(
                        "Content-Disposition",
                        BuilderContentType::new("inline").attribute("filename", filename),
                    );
                }
                builder.attachments.get_or_insert_with(Vec::new).push(part);
            } else {
                builder = builder.attachment(ct, filename, att.bytes.clone());
            }
        }
        if let Some(ref cal) = input.calendar {
            let method = sanitize_header_value(&cal.method);
            let ct = BuilderContentType::new("text/calendar")
                .attribute("charset", "UTF-8")
                .attribute(
                    "method",
                    if method.is_empty() {
                        "REQUEST".to_string()
                    } else {
                        method
                    },
                );
            let part = MimePart::new(ct, BodyPart::Text(cal.content.clone().into()))
                .attachment("invite.ics");
            builder.attachments.get_or_insert_with(Vec::new).push(part);
        }
    }

    builder
        .write_to_vec()
        .map_err(|e| MailError::new(ErrorCode::Internal, format!("MIME build failed: {e}")))
}

/// Builds an RFC 3464 delivery status notification (`multipart/report; report-type=delivery-status`),
/// enforcing RFC 3834 / RFC 5321 bounce loop prevention (`Ok(None)` when original sender is empty/`<>`
/// or `Auto-Submitted` is set to anything other than `no`).
pub fn build_dsn(input: &DsnInput) -> Result<Option<Vec<u8>>, MailError> {
    let orig_sender = input.original_mail_from.trim();
    let bare_sender = orig_sender
        .trim_matches(|c| c == '<' || c == '>')
        .trim()
        .to_ascii_lowercase();
    if bare_sender.is_empty() || bare_sender.starts_with("mailer-daemon@") {
        return Ok(None);
    }
    if let Some(ref auto_sub) = input.original_auto_submitted {
        let lower = auto_sub.trim().to_ascii_lowercase();
        if !lower.is_empty() && lower != "no" {
            return Ok(None);
        }
    }

    let reporting_mta = sanitize_header_value(&input.reporting_mta);
    let recipient = sanitize_header_value(&input.recipient);
    let status_code = sanitize_header_value(&input.status_code);
    let diagnostic = sanitize_header_value(&input.diagnostic);

    let mut dsn_fields = format!("Reporting-MTA: dns; {reporting_mta}\r\n");
    if let Some(ref env_id) = input.original_env_id {
        let clean_env = sanitize_header_value(env_id);
        if !clean_env.is_empty() {
            dsn_fields.push_str(&format!("Original-Envelope-Id: {clean_env}\r\n"));
        }
    }
    dsn_fields.push_str("\r\n");
    dsn_fields.push_str(&format!("Final-Recipient: rfc822;{recipient}\r\n"));
    dsn_fields.push_str(&format!("Action: {}\r\n", input.action.as_str()));
    dsn_fields.push_str(&format!("Status: {status_code}\r\n"));
    dsn_fields.push_str(&format!("Diagnostic-Code: smtp; {diagnostic}\r\n"));

    let human_subject = match input.action {
        DsnAction::Failed => "Delivery Status Notification (Failure)",
        DsnAction::Delayed => "Delivery Status Notification (Delay)",
    };
    let human_body = format!(
        "This is an automated delivery status notification from {reporting_mta}.\r\n\r\n\
         Recipient: {recipient}\r\n\
         Action: {}\r\n\
         Status: {status_code}\r\n\
         Diagnostic: {diagnostic}\r\n",
        input.action.as_str()
    );

    let mut parts = vec![
        MimePart::new("text/plain", BodyPart::Text(human_body.into())),
        MimePart::new("message/delivery-status", BodyPart::Text(dsn_fields.into())),
    ];
    if let Some(ref orig_hdrs) = input.original_headers {
        parts.push(MimePart::new(
            "text/rfc822-headers",
            BodyPart::Text(orig_hdrs.clone().into()),
        ));
    }

    let domain = input
        .from_address
        .split('@')
        .nth(1)
        .unwrap_or("openworkspace.local");
    let msg_id = ensure_message_id(None, domain);

    let ct =
        BuilderContentType::new("multipart/report").attribute("report-type", "delivery-status");
    let root_part = MimePart::new(ct, BodyPart::Multipart(parts));

    let builder = MessageBuilder::new()
        .from(BuilderAddress::new_address(
            Some("Mail Delivery Subsystem"),
            sanitize_header_value(&input.from_address),
        ))
        .to(BuilderAddress::new_address(
            Option::<String>::None,
            sanitize_header_value(orig_sender),
        ))
        .subject(BuilderText::new(human_subject))
        .message_id(BuilderMessageId::new(msg_id))
        .header(
            "Auto-Submitted",
            BuilderRaw::new("auto-replied".to_string()),
        )
        .body(root_part);

    let bytes = builder
        .write_to_vec()
        .map_err(|e| MailError::new(ErrorCode::Internal, format!("DSN build failed: {e}")))?;
    Ok(Some(bytes))
}

fn parse_dsn_blocks(body: &str) -> ParsedDsn {
    let normalized = body.replace("\r\n", "\n");
    let mut blocks = normalized.split("\n\n");
    let mut reporting_mta = None;
    let mut original_envelope_id = None;
    let mut recipients = Vec::new();

    let parse_kv = |block: &str| -> Vec<(String, String)> {
        let mut out: Vec<(String, String)> = Vec::new();
        for line in block.lines() {
            if line.starts_with(' ') || line.starts_with('\t') {
                if let Some(last) = out.last_mut() {
                    last.1.push(' ');
                    last.1.push_str(line.trim());
                }
                continue;
            }
            if let Some((k, v)) = line.split_once(':') {
                out.push((k.trim().to_ascii_lowercase(), v.trim().to_string()));
            }
        }
        out
    };

    if let Some(first) = blocks.next() {
        for (k, v) in parse_kv(first) {
            match k.as_str() {
                "reporting-mta" => {
                    reporting_mta = Some(
                        v.split_once(';')
                            .map(|(_, val)| val.trim().to_string())
                            .unwrap_or(v),
                    );
                }
                "original-envelope-id" => {
                    original_envelope_id = Some(v);
                }
                _ => {}
            }
        }
    }

    for block in blocks {
        if block.trim().is_empty() {
            continue;
        }
        let mut final_recipient = None;
        let mut action = None;
        let mut status = None;
        let mut diagnostic_code = None;
        let mut remote_mta = None;
        for (k, v) in parse_kv(block) {
            match k.as_str() {
                "final-recipient" | "original-recipient" if final_recipient.is_none() => {
                    let addr = v
                        .split_once(';')
                        .map(|(_, val)| val.trim().to_ascii_lowercase())
                        .unwrap_or_else(|| v.to_ascii_lowercase());
                    final_recipient = Some(addr);
                }
                "final-recipient" => {
                    let addr = v
                        .split_once(';')
                        .map(|(_, val)| val.trim().to_ascii_lowercase())
                        .unwrap_or_else(|| v.to_ascii_lowercase());
                    final_recipient = Some(addr);
                }
                "action" => action = Some(v.to_ascii_lowercase()),
                "status" => status = Some(v),
                "diagnostic-code" => {
                    let diag = v
                        .split_once(';')
                        .map(|(_, val)| val.trim().to_string())
                        .unwrap_or(v);
                    diagnostic_code = Some(diag);
                }
                "remote-mta" => {
                    let host = v
                        .split_once(';')
                        .map(|(_, val)| val.trim().to_string())
                        .unwrap_or(v);
                    remote_mta = Some(host);
                }
                _ => {}
            }
        }
        if let (Some(final_recipient), Some(action), Some(status)) =
            (final_recipient, action, status)
        {
            recipients.push(DsnRecipientStatus {
                final_recipient,
                action,
                status,
                diagnostic_code,
                remote_mta,
            });
        }
    }

    ParsedDsn {
        reporting_mta,
        original_envelope_id,
        recipients,
    }
}

/// Parses an RFC 3464 `message/delivery-status` bounce report, if present.
pub fn parse_dsn(raw_bytes: &[u8]) -> Result<Option<ParsedDsn>, MailError> {
    let parser = MessageParser::new()
        .max_depth(MAX_MIME_DEPTH)
        .max_parts(MAX_MIME_PARTS);
    let parsed = parser
        .parse(raw_bytes)
        .ok_or_else(|| MailError::new(ErrorCode::InvalidInput, "Malformed RFC 5322 message."))?;

    for part in parsed.parts() {
        if part.is_content_type("message", "delivery-status") {
            let text = String::from_utf8_lossy(part.decoded().as_ref()).into_owned();
            return Ok(Some(parse_dsn_blocks(&text)));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_multilingual_reply_and_forward_prefixes() {
        assert_eq!(
            normalize_subject("Re: Fwd: [2] Hello   world"),
            "[2] Hello world"
        );
        assert_eq!(
            normalize_subject("Re[2]: Fwd: \u{56de}\u{590d}\u{ff1a} Quarterly   Plan"),
            "Quarterly Plan"
        );
    }

    #[test]
    fn rejects_deeply_nested_mime_bomb() {
        let mut raw = String::from("From: a@example.com\r\nSubject: Bomb\r\n");
        let depth = MAX_MIME_DEPTH + 2;
        for i in 0..depth {
            raw.push_str(&format!(
                "Content-Type: multipart/mixed; boundary=\"b{i}\"\r\n\r\n--b{i}\r\n"
            ));
        }
        raw.push_str("Content-Type: text/plain\r\n\r\nhi\r\n");
        for i in (0..depth).rev() {
            raw.push_str(&format!("--b{i}--\r\n"));
        }
        let err = parse_rfc5322(raw.as_bytes(), &MimeLimits::default()).unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
    }

    #[test]
    fn rejects_excessive_mime_parts() {
        let mut raw = String::from(
            "From: a@example.com\r\nSubject: Many\r\nContent-Type: multipart/mixed; boundary=\"m\"\r\n\r\n",
        );
        for i in 0..=MAX_MIME_PARTS {
            raw.push_str(&format!("--m\r\nContent-Type: text/plain\r\n\r\np{i}\r\n"));
        }
        raw.push_str("--m--\r\n");
        let err = parse_rfc5322(raw.as_bytes(), &MimeLimits::default()).unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
    }

    #[test]
    fn rejects_header_line_and_decoded_text_limits() {
        let long_hdr = format!(
            "From: a@example.com\r\nX-Long: {}\r\n\r\nhi\r\n",
            "a".repeat(1200)
        );
        let err = parse_rfc5322(long_hdr.as_bytes(), &MimeLimits::default()).unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);

        let limits = MimeLimits {
            max_decoded_text_bytes: 32,
            ..MimeLimits::default()
        };
        let big_body =
            b"From: a@example.com\r\nSubject: S\r\n\r\n0123456789012345678901234567890123456789";
        let err = parse_rfc5322(big_body, &limits).unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
    }

    #[test]
    fn extracts_sent_offset_languages_and_inline_cids() {
        let raw = concat!(
            "From: Li <li@example.cn>\r\n",
            "To: bob@example.com\r\n",
            "Date: Thu, 3 Dec 2026 09:00:00 +0800\r\n",
            "Subject: Report\r\n",
            "Content-Language: zh-CN, en-US\r\n",
            "Message-ID: <msg-1@example.cn>\r\n",
            "Content-Type: multipart/related; boundary=\"rel\"\r\n\r\n",
            "--rel\r\n",
            "Content-Type: text/html; charset=utf-8\r\n\r\n",
            "<p>Hello <img src=\"cid:img1@example.cn\"></p>\r\n",
            "--rel\r\n",
            "Content-Type: image/png; name=\"logo.png\"\r\n",
            "Content-Disposition: inline; filename=\"logo.png\"\r\n",
            "Content-ID: <img1@example.cn>\r\n",
            "Content-Transfer-Encoding: base64\r\n\r\n",
            "AQIDBA==\r\n",
            "--rel--\r\n"
        );
        let parsed = parse_rfc5322(raw.as_bytes(), &MimeLimits::default()).unwrap();
        assert_eq!(parsed.sent_offset.as_deref(), Some("+08:00"));
        assert_eq!(parsed.languages, vec!["zh-CN", "en-US"]);
        assert_eq!(parsed.attachments.len(), 1);
        assert!(parsed.attachments[0].is_inline);
        assert_eq!(
            parsed.attachments[0].cid.as_deref(),
            Some("img1@example.cn")
        );
        assert_eq!(parsed.attachments[0].bytes, vec![1, 2, 3, 4]);

        let unknown_offset =
            b"From: a@example.com\r\nDate: Thu, 3 Dec 2026 09:00:00 -0000\r\n\r\nhi";
        let parsed2 = parse_rfc5322(unknown_offset, &MimeLimits::default()).unwrap();
        assert_eq!(parsed2.sent_offset, None);
    }

    #[test]
    fn builds_rfc5322_neutralizing_crlf_injection_and_redacting_bcc() {
        let mut headers = BTreeMap::new();
        headers.insert(
            "X-Custom".to_string(),
            "ok\r\nBcc: evil@attacker.com".to_string(),
        );
        let input = BuildMessageInput {
            message_id: "m1@example.com".to_string(),
            from: EmailAddress {
                email: "alice@example.com".to_string(),
                name: Some("Alice\r\nBcc: evil2@attacker.com".to_string()),
            },
            to: vec![EmailAddress {
                email: "bob@example.com".to_string(),
                name: None,
            }],
            bcc: vec![EmailAddress {
                email: "secret@example.com".to_string(),
                name: None,
            }],
            subject: "Hi\r\nBcc: evil3@attacker.com".to_string(),
            text: "Hello Bob".to_string(),
            headers,
            redact_bcc: true,
            ..Default::default()
        };
        let raw = build_rfc5322(&input).unwrap();
        let text = String::from_utf8_lossy(&raw);
        for line in text.split("\r\n") {
            assert!(
                !line.to_ascii_lowercase().starts_with("bcc:"),
                "unexpected Bcc header line: {line}"
            );
        }
        let parsed = parse_rfc5322(&raw, &MimeLimits::default()).unwrap();
        assert!(parsed.bcc.is_empty());

        let mut with_bcc = input;
        with_bcc.redact_bcc = false;
        let raw_with_bcc = build_rfc5322(&with_bcc).unwrap();
        let parsed_with_bcc = parse_rfc5322(&raw_with_bcc, &MimeLimits::default()).unwrap();
        assert_eq!(parsed_with_bcc.bcc[0].email, "secret@example.com");
    }

    #[test]
    fn builds_and_parses_rfc3464_dsn_and_blocks_loops() {
        let suppressed = build_dsn(&DsnInput {
            reporting_mta: "mx.example.com".to_string(),
            from_address: "mailer-daemon@example.com".to_string(),
            original_mail_from: "<>".to_string(),
            original_auto_submitted: None,
            original_env_id: None,
            original_message_id: None,
            recipient: "bob@remote.org".to_string(),
            action: DsnAction::Failed,
            status_code: "5.1.1".to_string(),
            diagnostic: "550 User unknown".to_string(),
            original_headers: None,
        })
        .unwrap();
        assert!(suppressed.is_none());

        let suppressed_auto = build_dsn(&DsnInput {
            reporting_mta: "mx.example.com".to_string(),
            from_address: "mailer-daemon@example.com".to_string(),
            original_mail_from: "alice@example.com".to_string(),
            original_auto_submitted: Some("auto-replied".to_string()),
            original_env_id: None,
            original_message_id: None,
            recipient: "bob@remote.org".to_string(),
            action: DsnAction::Failed,
            status_code: "5.1.1".to_string(),
            diagnostic: "550 User unknown".to_string(),
            original_headers: None,
        })
        .unwrap();
        assert!(suppressed_auto.is_none());

        let dsn_bytes = build_dsn(&DsnInput {
            reporting_mta: "mx.example.com".to_string(),
            from_address: "mailer-daemon@example.com".to_string(),
            original_mail_from: "alice@example.com".to_string(),
            original_auto_submitted: Some("no".to_string()),
            original_env_id: Some("env-42".to_string()),
            original_message_id: Some("orig-1@example.com".to_string()),
            recipient: "bob@remote.org".to_string(),
            action: DsnAction::Failed,
            status_code: "5.1.1".to_string(),
            diagnostic: "550 5.1.1 User unknown".to_string(),
            original_headers: Some("Subject: Test\r\n".to_string()),
        })
        .unwrap()
        .expect("DSN generated");

        let parsed = parse_rfc5322(&dsn_bytes, &MimeLimits::default()).unwrap();
        assert_eq!(parsed.auto_submitted.as_deref(), Some("auto-replied"));

        let dsn = parse_dsn(&dsn_bytes).unwrap().expect("parsed DSN");
        assert_eq!(dsn.original_envelope_id.as_deref(), Some("env-42"));
        assert_eq!(dsn.recipients.len(), 1);
        assert_eq!(dsn.recipients[0].final_recipient, "bob@remote.org");
        assert_eq!(dsn.recipients[0].action, "failed");
        assert_eq!(dsn.recipients[0].status, "5.1.1");
        assert!(dsn.recipients[0]
            .diagnostic_code
            .as_deref()
            .unwrap()
            .contains("User unknown"));
    }
}
