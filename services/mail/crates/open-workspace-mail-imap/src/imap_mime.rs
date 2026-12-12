use imap_codec::imap_types::body::{
    BasicFields, Body, BodyStructure, Disposition, Language, Location, MultiPartExtensionData,
    SinglePartExtensionData, SpecificFields,
};
use imap_codec::imap_types::core::{IString, NString, Vec1};
use imap_codec::imap_types::envelope::{Address as ImapAddress, Envelope};
use imap_codec::imap_types::fetch::{Part, Section};
use mail_parser::{
    Address as MailAddress, AddressList, HeaderName, Mailbox as MailMailbox, Message,
    MessageParser, MessagePart, MessageRef, PartKind,
};
use std::num::NonZeroU32;

/// Converts arbitrary bytes to an IMAP `NString`, sanitizing NUL bytes so encoding never fails.
pub fn bytes_to_nstring(bytes: &[u8]) -> NString<'static> {
    if let Ok(ns) = NString::try_from(bytes.to_vec()) {
        return ns;
    }
    let sanitized: Vec<u8> = bytes
        .iter()
        .map(|&b| if b == 0 { b' ' } else { b })
        .collect();
    NString::try_from(sanitized).unwrap_or(NString::NIL)
}

pub fn str_to_istring(s: &str) -> IString<'static> {
    if let Ok(is) = IString::try_from(s.to_string()) {
        return is;
    }
    let sanitized: String = s.chars().map(|c| if c == '\0' { ' ' } else { c }).collect();
    IString::try_from(sanitized).unwrap_or_else(|_| IString::try_from("").unwrap())
}

pub fn str_to_nstring(s: Option<&str>) -> NString<'static> {
    match s {
        Some(v) if !v.is_empty() => bytes_to_nstring(v.as_bytes()),
        _ => NString::NIL,
    }
}

fn push_imap_mailbox(out: &mut Vec<ImapAddress<'static>>, mb: MailMailbox<'_>) {
    let Some(addr) = mb.address() else {
        return;
    };
    let (local, host) = match addr.split_once('@') {
        Some((l, h)) => (l, h),
        None => (addr, ""),
    };
    out.push(ImapAddress {
        name: str_to_nstring(mb.name()),
        adl: NString::NIL,
        mailbox: str_to_nstring(Some(local)),
        host: str_to_nstring(if host.is_empty() { None } else { Some(host) }),
    });
}

fn convert_imap_addresses(list: Option<AddressList<'_>>) -> Vec<ImapAddress<'static>> {
    let Some(list) = list else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in list.iter() {
        match item {
            MailAddress::Mailbox(mb) => push_imap_mailbox(&mut out, mb),
            MailAddress::Group(grp) => {
                // RFC 3501 §7.4.2: group start is (NIL NIL "group-name" NIL),
                // followed by member mailboxes, terminated by (NIL NIL NIL NIL).
                out.push(ImapAddress {
                    name: NString::NIL,
                    adl: NString::NIL,
                    mailbox: str_to_nstring(grp.name()),
                    host: NString::NIL,
                });
                for mb in grp.mailboxes() {
                    push_imap_mailbox(&mut out, mb);
                }
                out.push(ImapAddress {
                    name: NString::NIL,
                    adl: NString::NIL,
                    mailbox: NString::NIL,
                    host: NString::NIL,
                });
            }
        }
    }
    out
}

fn raw_header_str(msg: MessageRef<'_>, name: &str) -> Option<String> {
    msg.headers().get(name).and_then(|h| {
        std::str::from_utf8(h.raw_value())
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    })
}

pub fn build_envelope_from_message(msg: MessageRef<'_>) -> Envelope<'static> {
    let date_raw = msg
        .headers()
        .get(HeaderName::Date)
        .and_then(|h| std::str::from_utf8(h.raw_value()).ok())
        .map(|s| s.trim().to_string());
    let subject = msg.subject().map(open_workspace_mail_mime::display_subject);
    let from = convert_imap_addresses(msg.from());
    let mut sender = convert_imap_addresses(msg.sender());
    if sender.is_empty() {
        sender = from.clone();
    }
    let mut reply_to = convert_imap_addresses(msg.reply_to());
    if reply_to.is_empty() {
        reply_to = from.clone();
    }
    let to = convert_imap_addresses(msg.to());
    let cc = convert_imap_addresses(msg.cc());
    let bcc = convert_imap_addresses(msg.bcc());
    let in_reply_to = raw_header_str(msg, "In-Reply-To");
    let message_id = raw_header_str(msg, "Message-ID");

    Envelope {
        date: str_to_nstring(date_raw.as_deref()),
        subject: str_to_nstring(subject.as_deref()),
        from,
        sender,
        reply_to,
        to,
        cc,
        bcc,
        in_reply_to: str_to_nstring(in_reply_to.as_deref()),
        message_id: str_to_nstring(message_id.as_deref()),
    }
}

pub fn build_envelope(raw: &[u8]) -> Envelope<'static> {
    match MessageParser::new().parse(raw) {
        Some(msg) => build_envelope_from_message(msg.root_part().message()),
        None => Envelope {
            date: NString::NIL,
            subject: NString::NIL,
            from: Vec::new(),
            sender: Vec::new(),
            reply_to: Vec::new(),
            to: Vec::new(),
            cc: Vec::new(),
            bcc: Vec::new(),
            in_reply_to: NString::NIL,
            message_id: NString::NIL,
        },
    }
}

pub fn build_body_structure(raw: &[u8], with_extension: bool) -> BodyStructure<'static> {
    match MessageParser::new().parse(raw) {
        Some(msg) => part_to_bodystructure(msg.root_part(), with_extension),
        None => fallback_bodystructure(raw.len() as u32),
    }
}

fn fallback_bodystructure(size: u32) -> BodyStructure<'static> {
    BodyStructure::Single {
        body: Body {
            basic: BasicFields {
                parameter_list: Vec::new(),
                id: NString::NIL,
                description: NString::NIL,
                content_transfer_encoding: str_to_istring("7BIT"),
                size,
            },
            specific: SpecificFields::Text {
                subtype: str_to_istring("PLAIN"),
                number_of_lines: 0,
            },
        },
        extension_data: None,
    }
}

fn part_disposition(part: &MessagePart<'_>) -> Disposition<'static> {
    let disp = part.content_disposition().map(|cd| {
        let name = str_to_istring(&cd.ctype().to_ascii_uppercase());
        let params: Vec<(IString<'static>, IString<'static>)> = cd
            .attributes()
            .map(|(k, v)| (str_to_istring(k), str_to_istring(v)))
            .collect();
        (name, params)
    });
    let lang = part
        .content_language()
        .map(|tl| tl.iter().map(|s| str_to_istring(s)).collect::<Vec<_>>())
        .unwrap_or_default();
    let loc = part
        .content_location()
        .map(|s| str_to_nstring(Some(s)))
        .unwrap_or(NString::NIL);

    Disposition {
        disposition: disp,
        tail: Some(Language {
            language: lang,
            tail: Some(Location {
                location: loc,
                extensions: Vec::new(),
            }),
        }),
    }
}

fn part_to_bodystructure(part: MessagePart<'_>, with_extension: bool) -> BodyStructure<'static> {
    match part.kind() {
        PartKind::Multipart => {
            let children: Vec<BodyStructure<'static>> = part
                .children()
                .map(|c| part_to_bodystructure(c, with_extension))
                .collect();
            let subtype = part
                .content_type()
                .and_then(|ct| ct.subtype())
                .unwrap_or("mixed")
                .to_ascii_uppercase();
            let bodies = match Vec1::try_from(children) {
                Ok(v) => v,
                Err(_) => Vec1::from(fallback_bodystructure(0)),
            };
            let extension_data = if with_extension {
                let parameter_list = part
                    .content_type()
                    .map(|ct| {
                        ct.attributes()
                            .map(|(k, v)| (str_to_istring(k), str_to_istring(v)))
                            .collect()
                    })
                    .unwrap_or_default();
                Some(MultiPartExtensionData {
                    parameter_list,
                    tail: Some(part_disposition(&part)),
                })
            } else {
                None
            };
            BodyStructure::Multi {
                bodies,
                subtype: str_to_istring(&subtype),
                extension_data,
            }
        }
        PartKind::Message(nested) => {
            let raw_body = part.raw_body();
            let number_of_lines = raw_body.iter().filter(|&&b| b == b'\n').count() as u32;
            let basic = build_basic_fields(&part, raw_body.len() as u32);
            let env = build_envelope_from_message(nested);
            let nested_bs = part_to_bodystructure(nested.root_part(), with_extension);
            BodyStructure::Single {
                body: Body {
                    basic,
                    specific: SpecificFields::Message {
                        envelope: Box::new(env),
                        body_structure: Box::new(nested_bs),
                        number_of_lines,
                    },
                },
                extension_data: if with_extension {
                    Some(SinglePartExtensionData {
                        md5: NString::NIL,
                        tail: Some(part_disposition(&part)),
                    })
                } else {
                    None
                },
            }
        }
        _ => {
            let raw_body = part.raw_body();
            let size = raw_body.len() as u32;
            let basic = build_basic_fields(&part, size);
            let (ctype, subtype) = part
                .content_type()
                .map(|ct| {
                    (
                        ct.ctype().to_ascii_uppercase(),
                        ct.subtype().unwrap_or("plain").to_ascii_uppercase(),
                    )
                })
                .unwrap_or_else(|| ("TEXT".to_string(), "PLAIN".to_string()));
            let specific = if ctype == "TEXT" {
                let number_of_lines = raw_body.iter().filter(|&&b| b == b'\n').count() as u32;
                SpecificFields::Text {
                    subtype: str_to_istring(&subtype),
                    number_of_lines,
                }
            } else {
                SpecificFields::Basic {
                    r#type: str_to_istring(&ctype),
                    subtype: str_to_istring(&subtype),
                }
            };
            BodyStructure::Single {
                body: Body { basic, specific },
                extension_data: if with_extension {
                    Some(SinglePartExtensionData {
                        md5: NString::NIL,
                        tail: Some(part_disposition(&part)),
                    })
                } else {
                    None
                },
            }
        }
    }
}

fn build_basic_fields(part: &MessagePart<'_>, size: u32) -> BasicFields<'static> {
    let parameter_list = part
        .content_type()
        .map(|ct| {
            ct.attributes()
                .map(|(k, v)| (str_to_istring(k), str_to_istring(v)))
                .collect()
        })
        .unwrap_or_default();
    let id = str_to_nstring(part.content_id());
    let description = str_to_nstring(part.content_description());
    let cte = part
        .content_transfer_encoding()
        .unwrap_or("7BIT")
        .to_ascii_uppercase();
    BasicFields {
        parameter_list,
        id,
        description,
        content_transfer_encoding: str_to_istring(&cte),
        size,
    }
}

fn split_header_and_body(raw: &[u8]) -> (&[u8], &[u8]) {
    let mut pos = 0usize;
    while pos < raw.len() {
        let line_end = raw[pos..]
            .iter()
            .position(|&b| b == b'\n')
            .map(|rel| pos + rel + 1)
            .unwrap_or(raw.len());
        let line = &raw[pos..line_end];
        let trimmed = line
            .strip_suffix(b"\r\n")
            .or_else(|| line.strip_suffix(b"\n"))
            .unwrap_or(line);
        if trimmed.is_empty() {
            return (&raw[..line_end], &raw[line_end..]);
        }
        pos = line_end;
    }
    (raw, &[])
}

fn filter_header_fields(headers_raw: &[u8], wanted: &[String], include: bool) -> Vec<u8> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    let mut keep_current = false;

    while pos < headers_raw.len() {
        let line_end = headers_raw[pos..]
            .iter()
            .position(|&b| b == b'\n')
            .map(|rel| pos + rel + 1)
            .unwrap_or(headers_raw.len());
        let line = &headers_raw[pos..line_end];
        let trimmed = line
            .strip_suffix(b"\r\n")
            .or_else(|| line.strip_suffix(b"\n"))
            .unwrap_or(line);

        if trimmed.is_empty() {
            // Preserve the delimiting blank line per RFC 3501 §6.4.5.
            out.extend_from_slice(b"\r\n");
            break;
        }
        if line.starts_with(b" ") || line.starts_with(b"\t") {
            if keep_current {
                out.extend_from_slice(line);
            }
        } else if let Some(colon) = trimmed.iter().position(|&b| b == b':') {
            let name = String::from_utf8_lossy(&trimmed[..colon])
                .trim()
                .to_ascii_lowercase();
            let matched = wanted.iter().any(|w| w.eq_ignore_ascii_case(&name));
            keep_current = if include { matched } else { !matched };
            if keep_current {
                out.extend_from_slice(line);
            }
        } else {
            keep_current = false;
        }
        pos = line_end;
    }

    if !out.ends_with(b"\r\n\r\n") && !out.ends_with(b"\n\n") && !out.ends_with(b"\r\n") {
        out.extend_from_slice(b"\r\n");
    }
    out
}

fn resolve_part<'m>(msg: &'m Message<'m>, path: &[NonZeroU32]) -> Option<MessagePart<'m>> {
    if path.is_empty() {
        return Some(msg.root_part());
    }
    let mut current = msg.root_part();
    for (idx, step) in path.iter().enumerate() {
        let one_based = step.get() as usize;
        match current.kind() {
            PartKind::Multipart => {
                let child = current.children().nth(one_based - 1)?;
                current = child;
            }
            PartKind::Message(nested) => {
                if one_based == 1 && !nested.root_part().is_multipart() {
                    current = nested.root_part();
                } else {
                    let child = nested.root_part().children().nth(one_based - 1)?;
                    current = child;
                }
            }
            _ => {
                // Non-multipart message has a single part "1".
                if idx == 0 && path.len() == 1 && one_based == 1 {
                    return Some(current);
                }
                return None;
            }
        }
    }
    Some(current)
}

pub fn extract_body_section(
    raw: &[u8],
    section: Option<&Section<'_>>,
    partial: Option<(u32, NonZeroU32)>,
) -> Vec<u8> {
    let full = match section {
        None => raw.to_vec(),
        Some(Section::Header(None)) => split_header_and_body(raw).0.to_vec(),
        Some(Section::Text(None)) => split_header_and_body(raw).1.to_vec(),
        Some(Section::HeaderFields(None, fields)) => {
            let names: Vec<String> = fields
                .as_ref()
                .iter()
                .map(|f| String::from_utf8_lossy(f.as_ref()).into_owned())
                .collect();
            let (hdrs, _) = split_header_and_body(raw);
            filter_header_fields(hdrs, &names, true)
        }
        Some(Section::HeaderFieldsNot(None, fields)) => {
            let names: Vec<String> = fields
                .as_ref()
                .iter()
                .map(|f| String::from_utf8_lossy(f.as_ref()).into_owned())
                .collect();
            let (hdrs, _) = split_header_and_body(raw);
            filter_header_fields(hdrs, &names, false)
        }
        Some(Section::Part(Part(path))) => {
            let parser = MessageParser::new();
            if let Some(msg) = parser.parse(raw) {
                if let Some(part) = resolve_part(&msg, path.as_ref()) {
                    part.raw_body().to_vec()
                } else {
                    Vec::new()
                }
            } else {
                Vec::new()
            }
        }
        Some(Section::Mime(Part(path))) => {
            let parser = MessageParser::new();
            if let Some(msg) = parser.parse(raw) {
                if let Some(part) = resolve_part(&msg, path.as_ref()) {
                    part.raw_headers().to_vec()
                } else {
                    Vec::new()
                }
            } else {
                Vec::new()
            }
        }
        Some(Section::Header(Some(Part(path)))) => {
            let parser = MessageParser::new();
            if let Some(msg) = parser.parse(raw) {
                if let Some(part) = resolve_part(&msg, path.as_ref()) {
                    split_header_and_body(part.raw_body()).0.to_vec()
                } else {
                    Vec::new()
                }
            } else {
                Vec::new()
            }
        }
        Some(Section::Text(Some(Part(path)))) => {
            let parser = MessageParser::new();
            if let Some(msg) = parser.parse(raw) {
                if let Some(part) = resolve_part(&msg, path.as_ref()) {
                    split_header_and_body(part.raw_body()).1.to_vec()
                } else {
                    Vec::new()
                }
            } else {
                Vec::new()
            }
        }
        Some(Section::HeaderFields(Some(Part(path)), fields)) => {
            let names: Vec<String> = fields
                .as_ref()
                .iter()
                .map(|f| String::from_utf8_lossy(f.as_ref()).into_owned())
                .collect();
            let parser = MessageParser::new();
            if let Some(msg) = parser.parse(raw) {
                if let Some(part) = resolve_part(&msg, path.as_ref()) {
                    let (hdrs, _) = split_header_and_body(part.raw_body());
                    filter_header_fields(hdrs, &names, true)
                } else {
                    Vec::new()
                }
            } else {
                Vec::new()
            }
        }
        Some(Section::HeaderFieldsNot(Some(Part(path)), fields)) => {
            let names: Vec<String> = fields
                .as_ref()
                .iter()
                .map(|f| String::from_utf8_lossy(f.as_ref()).into_owned())
                .collect();
            let parser = MessageParser::new();
            if let Some(msg) = parser.parse(raw) {
                if let Some(part) = resolve_part(&msg, path.as_ref()) {
                    let (hdrs, _) = split_header_and_body(part.raw_body());
                    filter_header_fields(hdrs, &names, false)
                } else {
                    Vec::new()
                }
            } else {
                Vec::new()
            }
        }
    };

    if let Some((offset, max_len)) = partial {
        let start = offset as usize;
        if start >= full.len() {
            return Vec::new();
        }
        let end = start.saturating_add(max_len.get() as usize).min(full.len());
        full[start..end].to_vec()
    } else {
        full
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use imap_codec::imap_types::core::AString;

    #[test]
    fn extracts_headers_fields_and_partial_slices() {
        let raw = concat!(
            "From: Alice <alice@example.com>\r\n",
            "To: Bob <bob@example.com>\r\n",
            "Subject: Hello World\r\n",
            "X-Extra: secret\r\n",
            "\r\n",
            "0123456789abcdef"
        )
        .as_bytes();

        let env = build_envelope(raw);
        assert_eq!(env.subject, bytes_to_nstring(b"Hello World"));
        assert_eq!(env.from.len(), 1);
        assert_eq!(env.from[0].mailbox, bytes_to_nstring(b"alice"));
        assert_eq!(env.from[0].host, bytes_to_nstring(b"example.com"));

        let hdr_fields = extract_body_section(
            raw,
            Some(&Section::HeaderFields(
                None,
                Vec1::from(AString::try_from("Subject").unwrap()),
            )),
            None,
        );
        let hdr_str = String::from_utf8(hdr_fields).unwrap();
        assert!(hdr_str.contains("Subject: Hello World\r\n"));
        assert!(!hdr_str.contains("X-Extra"));

        let partial = extract_body_section(
            raw,
            Some(&Section::Text(None)),
            Some((4, NonZeroU32::new(6).unwrap())),
        );
        assert_eq!(partial, b"456789");
    }

    #[test]
    fn builds_multipart_bodystructure_and_resolves_parts() {
        let raw = concat!(
            "From: a@example.com\r\n",
            "Subject: Multi\r\n",
            "Content-Type: multipart/mixed; boundary=\"bnd\"\r\n\r\n",
            "--bnd\r\n",
            "Content-Type: text/plain; charset=utf-8\r\n\r\n",
            "First part\r\n",
            "--bnd\r\n",
            "Content-Type: application/octet-stream; name=\"data.bin\"\r\n",
            "Content-Disposition: attachment; filename=\"data.bin\"\r\n\r\n",
            "XYZ\r\n",
            "--bnd--\r\n"
        )
        .as_bytes();

        let bs = build_body_structure(raw, true);
        match bs {
            BodyStructure::Multi { bodies, .. } => assert_eq!(bodies.as_ref().len(), 2),
            other => panic!("expected Multi, got {other:?}"),
        }

        let part1 = extract_body_section(
            raw,
            Some(&Section::Part(Part(Vec1::from(
                NonZeroU32::new(1).unwrap(),
            )))),
            None,
        );
        assert!(String::from_utf8_lossy(&part1).contains("First part"));
    }
}
