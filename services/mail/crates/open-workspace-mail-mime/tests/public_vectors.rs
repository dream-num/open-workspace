//! Replay small public test tables through the same parser as native delivery.
//! See fixtures/mail_vectors/LICENSES for the revisions and notices.
#[path = "fixtures/mail_vectors/headers.rs"]
mod headers;

use open_workspace_mail_mime::{parse_rfc5322, MimeLimits, ParsedMessage};

fn parse(fields: &str, body: &str) -> ParsedMessage {
    let raw = format!(
        "From: sender@example.test\r\nMessage-ID: <vector@example.test>\r\n{fields}\r\n\r\n{body}"
    );
    parse_rfc5322(raw.as_bytes(), &MimeLimits::default()).expect("parse MIME vector")
}

#[test]
fn public_subject_decoding() {
    let mut count = 0;
    for (source, cases) in [
        ("Go", headers::GO_HEADERS),
        ("MimeKit", headers::MIMEKIT_HEADERS),
        ("libmime", headers::LIBMIME_HEADERS),
        ("go-message", headers::GO_MESSAGE_CHARSETS),
    ] {
        for (i, &(wire, expected)) in cases.iter().enumerate() {
            let message = parse(&format!("Subject: {wire}"), "body");
            assert_eq!(message.body_text, "body");
            assert_eq!(message.subject, expected, "{source} {i}: {wire:?}");
            count += 1;
        }
    }
    assert_eq!(count, 67);
}

#[test]
fn malformed_words_have_explicit_recovery() {
    // Keep malformed Q fragments literal, handle adjacent truncated base64
    // words independently and replace invalid UTF-8 instead of guessing Latin-1.
    assert_eq!(headers::RECOVERY.len(), 11);
    for &(wire, upstream, native) in headers::RECOVERY {
        let message = parse(&format!("Subject: {wire}"), "body");
        assert_eq!(message.subject, native, "{wire:?} (upstream {upstream:?})");
        assert!(!message.subject.chars().any(|ch| ch.is_ascii_control()));
    }
}

#[test]
fn decoded_text_nul_does_not_reach_storage_or_preview() {
    for (encoding, encoded) in [("quoted-printable", "a=00b"), ("base64", "YQBi")] {
        let message = parse(
            &format!(
                "Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: {encoding}"
            ),
            encoded,
        );
        assert_eq!(message.body_text, "a\u{fffd}b");
        assert_eq!(message.preview, message.body_text);
    }
}

#[test]
fn go_message_transfer_encodings_and_header_comments() {
    for (encoding, encoded, decoded) in [
        ("binary", "café", "café"),
        ("8bit", "café", "café"),
        ("7bit", "hi there", "hi there"),
        ("quoted-printable", "caf=C3=A9", "café"),
        ("base64", "Y2Fmw6k=", "café"),
    ] {
        let message = parse(
            &format!(
                "Date: Mon, 22 Jul 2019 13:57:29 -0500 (GMT-05:00)\r\n\
             In-Reply-To: <a@example.test> (one)\r\n\t<b@example.test> (two)\r\n\
             Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: {encoding}"
            ),
            encoded,
        );
        assert_eq!(message.body_text, decoded, "{encoding}");
        assert_eq!(message.in_reply_to, ["a@example.test", "b@example.test"]);
        assert_eq!(message.sent_at, Some(1_563_821_849_000));
    }
}

fn check_attachment(encoded: &str, expected: &[u8]) {
    let message = parse(
        "Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=bytes.bin\r\nContent-Transfer-Encoding: quoted-printable",
        encoded,
    );
    assert_eq!(message.attachments.len(), 1);
    let part = &message.attachments[0];
    assert_eq!(part.size, expected.len(), "{encoded:?}");
    assert_eq!(part.bytes, expected, "{encoded:?}");
}

#[test]
fn libqp_byte_values_and_soft_breaks() {
    let bytes: Vec<u8> = (0..=255).collect();
    for width in 1..=25 {
        let lines: Vec<String> = bytes
            .chunks(width)
            .map(|chunk| chunk.iter().map(|b| format!("={b:02x}")).collect())
            .collect();
        let encoded = lines.join("=\r\n");
        check_attachment(&encoded, &bytes);
        check_attachment(&encoded.to_ascii_uppercase(), &bytes);
    }
}

#[test]
fn exhaustive_short_quoted_printable_payloads() {
    // Go's quotedprintable.TestExhaustive enumerates short inputs. Enumerate
    // complete tokens so every case has a byte-for-byte independent oracle.
    let tokens: [(&str, &[u8]); 6] = [
        ("A", b"A"),
        ("=00", b"\0"),
        ("=ff", b"\xff"),
        ("=3D", b"="),
        ("=20", b" "),
        ("=\r\n", b""),
    ];
    for mut n in 0..tokens.len().pow(5) {
        let mut encoded = String::new();
        let mut expected = Vec::new();
        for _ in 0..5 {
            let (token, decoded) = tokens[n % tokens.len()];
            encoded.push_str(token);
            expected.extend_from_slice(decoded);
            n /= tokens.len();
        }
        check_attachment(&encoded, &expected);
    }
}

#[test]
fn encoded_controls_are_not_stored_in_subjects() {
    for code in [0, 10, 13, 22, 127] {
        let message = parse(&format!("Subject: =?utf-8?q?A={code:02X}B?="), "body");
        assert_eq!(message.subject, "A\u{fffd}B");
    }
}
