//! Clean-room RFC 5322 / MIME / RFC 2047 / RFC 2231 / RFC 3464 conformance & adversarial suite
//! for `open-workspace-mail-mime`.

use open_workspace_mail_mime::{
    build_dsn, build_rfc5322, is_reply_or_forward_subject, normalize_subject, parse_dsn,
    parse_rfc5322, BuildAttachmentInput, BuildMessageInput, DsnAction, DsnInput, MimeLimits,
};
use open_workspace_mail_model::api::CalendarInvitePayload;
use open_workspace_mail_model::{EmailAddress, ErrorCode};
use std::collections::BTreeMap;

#[test]
fn rfc2047_encoded_words_cjk_emoji_and_folding() {
    // RFC 2047 §6.2: linear whitespace between adjacent encoded-words MUST be ignored,
    // while whitespace between an encoded-word and ordinary text is preserved.
    let raw = concat!(
        "From: =?UTF-8?B?5byg5LiJ?= <zhangsan@example.test>\r\n",
        "To: =?UTF-8?Q?Ren=C3=A9_M=C3=BCller?= <rene@example.test>\r\n",
        "Subject: =?UTF-8?B?56ys5LiA5q61?=\r\n",
        " =?UTF-8?B?56ys5LqM5q61?= Q3 =?UTF-8?Q?Report_=F0=9F=9A=80?=\r\n",
        "Date: Thu, 12 Dec 2026 09:30:00 +0800\r\n",
        "Message-ID: <rfc2047-01@example.test>\r\n",
        "MIME-Version: 1.0\r\n",
        "Content-Type: text/plain; charset=UTF-8\r\n",
        "\r\n",
        "Body text.\r\n"
    );

    let parsed = parse_rfc5322(raw.as_bytes(), &MimeLimits::default()).expect("parse rfc2047");
    assert_eq!(parsed.from.len(), 1);
    assert_eq!(parsed.from[0].email, "zhangsan@example.test");
    assert_eq!(parsed.from[0].name.as_deref(), Some("\u{5f20}\u{4e09}"));
    assert_eq!(parsed.to.len(), 1);
    assert_eq!(
        parsed.to[0].name.as_deref(),
        Some("Ren\u{00e9} M\u{00fc}ller")
    );
    assert_eq!(
        parsed.subject,
        "\u{7b2c}\u{4e00}\u{6bb5}\u{7b2c}\u{4e8c}\u{6bb5} Q3 Report \u{1f680}"
    );
    assert_eq!(parsed.sent_offset.as_deref(), Some("+08:00"));
}

#[test]
fn rfc2231_continuations_and_percent_encoded_cjk_filenames() {
    // RFC 2231 §4.1: split parameter continuations with charset+language prefix.
    // "季度报告-2026.pdf" in UTF-8 percent encoding.
    let raw = concat!(
        "From: sender@example.test\r\n",
        "To: alice@example.test\r\n",
        "Subject: RFC 2231 attachment\r\n",
        "Message-ID: <rfc2231-01@example.test>\r\n",
        "MIME-Version: 1.0\r\n",
        "Content-Type: multipart/mixed; boundary=\"b2231\"\r\n",
        "\r\n",
        "--b2231\r\n",
        "Content-Type: text/plain; charset=utf-8\r\n",
        "\r\n",
        "See attached PDF.\r\n",
        "--b2231\r\n",
        "Content-Type: application/pdf\r\n",
        "Content-Disposition: attachment;\r\n",
        " filename*0*=utf-8'zh-CN'%E5%AD%A3%E5%BA%A6%E6%8A%A5;\r\n",
        " filename*1*=%E5%91%8A-2026.pdf\r\n",
        "Content-Transfer-Encoding: base64\r\n",
        "\r\n",
        "JVBERi0xLjQ=\r\n",
        "--b2231--\r\n"
    );

    let parsed = parse_rfc5322(raw.as_bytes(), &MimeLimits::default()).expect("parse rfc2231");
    assert_eq!(parsed.attachments.len(), 1);
    assert_eq!(
        parsed.attachments[0].filename,
        "\u{5b63}\u{5ea6}\u{62a5}\u{544a}-2026.pdf"
    );
    assert_eq!(parsed.attachments[0].content_type, "application/pdf");
    assert_eq!(parsed.attachments[0].bytes, b"%PDF-1.4");
}

#[test]
fn multi_charset_gbk_shift_jis_iso8859_and_qp_soft_breaks() {
    // GBK bytes for "你好世界": C4 E3 BA C3 CA C0 BD E7
    let mut gbk_raw = Vec::new();
    gbk_raw.extend_from_slice(
        concat!(
            "From: gbk@example.test\r\n",
            "To: alice@example.test\r\n",
            "Subject: GBK Test\r\n",
            "Message-ID: <gbk-01@example.test>\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: text/plain; charset=GBK\r\n",
            "Content-Transfer-Encoding: 8bit\r\n",
            "\r\n"
        )
        .as_bytes(),
    );
    gbk_raw.extend_from_slice(&[0xC4, 0xE3, 0xBA, 0xC3, 0xCA, 0xC0, 0xBD, 0xE7]);
    let gbk_parsed = parse_rfc5322(&gbk_raw, &MimeLimits::default()).expect("parse gbk");
    assert!(
        gbk_parsed
            .body_text
            .contains("\u{4f60}\u{597d}\u{4e16}\u{754c}"),
        "expected GBK decoded Chinese, got: {:?}",
        gbk_parsed.body_text
    );

    // ISO-8859-1 with Quoted-Printable soft line break (=\r\n) and =E9 ('é')
    let qp_raw = concat!(
        "From: qp@example.test\r\n",
        "To: alice@example.test\r\n",
        "Subject: QP Soft Break\r\n",
        "Message-ID: <qp-01@example.test>\r\n",
        "MIME-Version: 1.0\r\n",
        "Content-Type: text/plain; charset=ISO-8859-1\r\n",
        "Content-Transfer-Encoding: quoted-printable\r\n",
        "\r\n",
        "Caf=E9 =\r\n",
        "na=EFve\r\n"
    );
    let qp_parsed = parse_rfc5322(qp_raw.as_bytes(), &MimeLimits::default()).expect("parse qp");
    assert_eq!(qp_parsed.body_text.trim(), "Caf\u{00e9} na\u{00ef}ve");

    // Shift_JIS bytes for "テスト": 83 65 83 58 83 67
    let mut sjis_raw = Vec::new();
    sjis_raw.extend_from_slice(
        concat!(
            "From: jp@example.test\r\n",
            "To: alice@example.test\r\n",
            "Subject: SJIS\r\n",
            "Message-ID: <sjis-01@example.test>\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: text/plain; charset=Shift_JIS\r\n",
            "Content-Transfer-Encoding: 8bit\r\n",
            "\r\n"
        )
        .as_bytes(),
    );
    sjis_raw.extend_from_slice(&[0x83, 0x65, 0x83, 0x58, 0x83, 0x67]);
    let sjis_parsed = parse_rfc5322(&sjis_raw, &MimeLimits::default()).expect("parse shift_jis");
    assert!(
        sjis_parsed.body_text.contains("\u{30c6}\u{30b9}\u{30c8}"),
        "expected Shift_JIS decoded Japanese, got: {:?}",
        sjis_parsed.body_text
    );
}

#[test]
fn nested_rfc822_multipart_related_and_signed_structures() {
    let raw = concat!(
        "From: \"Doe, John\" <john@example.test>\r\n",
        "To: Team: alice@example.test, bob@example.test;\r\n",
        "Subject: Forwarded with inline and signature\r\n",
        "In-Reply-To: <parent-1@example.test>\r\n",
        "References: <root-0@example.test>\r\n",
        " <parent-1@example.test>\r\n",
        "Message-ID: <nested-01@example.test>\r\n",
        "MIME-Version: 1.0\r\n",
        "Content-Type: multipart/mixed; boundary=\"outer\"\r\n",
        "\r\n",
        "--outer\r\n",
        "Content-Type: multipart/related; boundary=\"rel\"\r\n",
        "\r\n",
        "--rel\r\n",
        "Content-Type: multipart/alternative; boundary=\"alt\"\r\n",
        "\r\n",
        "--alt\r\n",
        "Content-Type: text/plain; charset=UTF-8\r\n",
        "\r\n",
        "Plain body.\r\n",
        "--alt\r\n",
        "Content-Type: text/html; charset=UTF-8\r\n",
        "\r\n",
        "<p>Rich <img src=\"cid:logo@example.test\"></p>\r\n",
        "--alt--\r\n",
        "--rel\r\n",
        "Content-Type: image/png; name=\"logo.png\"\r\n",
        "Content-ID: <logo@example.test>\r\n",
        "Content-Disposition: inline; filename=\"logo.png\"\r\n",
        "Content-Transfer-Encoding: base64\r\n",
        "\r\n",
        "iVBORw0KGgo=\r\n",
        "--rel--\r\n",
        "--outer\r\n",
        "Content-Type: message/rfc822\r\n",
        "Content-Disposition: attachment; filename=\"forwarded.eml\"\r\n",
        "\r\n",
        "From: inner@example.test\r\n",
        "To: john@example.test\r\n",
        "Subject: Inner Message\r\n",
        "Message-ID: <inner-1@example.test>\r\n",
        "\r\n",
        "Secret inner body.\r\n",
        "--outer--\r\n"
    );

    let parsed = parse_rfc5322(raw.as_bytes(), &MimeLimits::default()).expect("parse nested");
    assert_eq!(parsed.from[0].name.as_deref(), Some("Doe, John"));
    assert_eq!(parsed.from[0].email, "john@example.test");
    assert_eq!(parsed.to.len(), 2);
    assert_eq!(parsed.in_reply_to, vec!["parent-1@example.test"]);
    assert_eq!(
        parsed.references,
        vec!["root-0@example.test", "parent-1@example.test"]
    );
    assert_eq!(parsed.body_text.trim(), "Plain body.");
    assert!(parsed
        .body_html
        .as_deref()
        .unwrap_or("")
        .contains("cid:logo@example.test"));

    let inline = parsed
        .attachments
        .iter()
        .find(|a| a.is_inline)
        .expect("inline logo");
    assert_eq!(inline.cid.as_deref(), Some("logo@example.test"));

    let eml = parsed
        .attachments
        .iter()
        .find(|a| a.content_type == "message/rfc822")
        .expect("attached message/rfc822");
    assert!(String::from_utf8_lossy(&eml.bytes).contains("Secret inner body."));
}

#[test]
fn subject_normalization_handles_unicode_case_length_drift_without_panic() {
    // Regression: Turkish dotted capital 'İ' (U+0130, 2 UTF-8 bytes) lowercases to
    // "i\u{0307}" (3 UTF-8 bytes). Computing offset from `current.len() - after_prefix.len()`
    // previously underflowed and panicked!
    assert_eq!(
        normalize_subject("Re: \u{0130}\u{0130}\u{0130}stanbul"),
        "\u{0130}\u{0130}\u{0130}stanbul"
    );
    assert_eq!(
        normalize_subject("RE[2]: Fwd: \u{56de}\u{590d}\u{ff1a}\u{0130}nvoice"),
        "\u{0130}nvoice"
    );
    assert!(is_reply_or_forward_subject("Re: \u{0130}stanbul"));
    assert!(!is_reply_or_forward_subject("\u{0130}stanbul"));
    assert_eq!(normalize_subject("Re: "), "");
    assert!(!is_reply_or_forward_subject("Re: "));
}

#[test]
fn adversarial_malformed_mime_corpus_never_panics() {
    let limits = MimeLimits::default();
    let corpus: Vec<&[u8]> = vec![
        b"",
        b"\r\n\r\n",
        b"Subject: header only without body",
        b"From: broken\r\nTo: <<<<>>>>\r\nSubject: =?UTF-8?B?!!!not-base64?=\r\n\r\nhi",
        b"Content-Type: multipart/mixed; boundary=\"unclosed\"\r\n\r\n--unclosed\r\nContent-Type: text/plain\r\n\r\ntruncated part",
        b"Content-Type: multipart/mixed; boundary=\"\"\r\n\r\n----\r\nbody",
        b"From: a@b.test\r\nSubject: nul\0byte\r\n\r\nhello\0world",
        b"\xff\xfe\xfdFrom: non-utf8\x80\x81\r\n\r\n\xfe\xff",
        b"Content-Type: text/plain\r\nContent-Transfer-Encoding: bogus-cte-xyz\r\n\r\nraw fallback",
        b"Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"empty.bin\"\r\nContent-Transfer-Encoding: base64\r\n\r\n",
        b"Date: Thu, 99 Foo 9999 99:99:99 +9999\r\nSubject: Bad date\r\n\r\nok",
    ];

    for (idx, raw) in corpus.iter().enumerate() {
        let res = parse_rfc5322(raw, &limits);
        // Must either parse cleanly or return a structured MailError, never panic.
        if let Err(err) = res {
            assert_eq!(
                err.code,
                ErrorCode::InvalidInput,
                "case {idx} returned unexpected error code: {err:?}"
            );
        }
    }
}

#[test]
fn build_and_parse_roundtrip_unicode_calendar_links_and_bcc() {
    let mut headers = BTreeMap::new();
    headers.insert(
        "X-Open-Workspace-File-Links".to_string(),
        "https://ws.example.test/#/file/f-123".to_string(),
    );
    let input = BuildMessageInput {
        message_id: "roundtrip-01@example.test".to_string(),
        from: EmailAddress {
            email: "alice@example.test".to_string(),
            name: Some("Alice \u{5973}\u{58eb}".to_string()),
        },
        to: vec![EmailAddress {
            email: "bob@example.test".to_string(),
            name: Some("Bob".to_string()),
        }],
        cc: vec![EmailAddress {
            email: "carol@example.test".to_string(),
            name: None,
        }],
        bcc: vec![EmailAddress {
            email: "secret-bcc@example.test".to_string(),
            name: None,
        }],
        reply_to: vec![EmailAddress {
            email: "reply@example.test".to_string(),
            name: None,
        }],
        subject: "\u{9879}\u{76ee}\u{8fdb}\u{5ea6} — Q4".to_string(),
        text: "Plain \u{4e2d}\u{6587} body.".to_string(),
        html: Some("<p>HTML <b>\u{4e2d}\u{6587}</b> <img src=\"cid:pic1\"></p>".to_string()),
        in_reply_to: Some("<orig-0@example.test>".to_string()),
        references: vec!["<orig-0@example.test>".to_string()],
        language: Some("zh-CN".to_string()),
        auto_submitted: None,
        calendar: Some(CalendarInvitePayload {
            method: "REQUEST".to_string(),
            content: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n".to_string(),
        }),
        attachments: vec![
            BuildAttachmentInput {
                filename: "pic.png".to_string(),
                content_type: "image/png".to_string(),
                bytes: vec![0x89, b'P', b'N', b'G'],
                cid: Some("pic1".to_string()),
                is_inline: true,
            },
            BuildAttachmentInput {
                filename: "\u{62a5}\u{544a}.txt".to_string(),
                content_type: "text/plain".to_string(),
                bytes: b"hello report".to_vec(),
                cid: None,
                is_inline: false,
            },
        ],
        headers,
        ai_generated: true,
        redact_bcc: true,
        sent_at_secs: Some(1_765_500_000),
    };

    let wire = build_rfc5322(&input).expect("build wire");
    assert!(
        !String::from_utf8_lossy(&wire).contains("secret-bcc@example.test"),
        "wire copy MUST redact Bcc"
    );
    let parsed = parse_rfc5322(&wire, &MimeLimits::default()).expect("parse wire");
    assert_eq!(parsed.message_id, "roundtrip-01@example.test");
    assert_eq!(parsed.subject, "\u{9879}\u{76ee}\u{8fdb}\u{5ea6} — Q4");
    assert!(parsed.body_text.contains("\u{4e2d}\u{6587}"));
    assert!(parsed.ai_generated);
    assert_eq!(parsed.languages, vec!["zh-CN"]);
    assert!(parsed.bcc.is_empty());
    assert!(
        parsed.attachments.len() >= 3,
        "expected >= 3 attachments, got {:?}",
        parsed
            .attachments
            .iter()
            .map(|a| (&a.filename, &a.content_type, a.is_inline, &a.cid))
            .collect::<Vec<_>>()
    ); // inline png + txt + invite.ics

    // Sent-folder archival copy preserves Bcc when redact_bcc = false.
    let mut sent_input = input;
    sent_input.redact_bcc = false;
    let sent_copy = build_rfc5322(&sent_input).expect("build sent copy");
    let parsed_sent = parse_rfc5322(&sent_copy, &MimeLimits::default()).expect("parse sent copy");
    assert_eq!(parsed_sent.bcc.len(), 1);
    assert_eq!(parsed_sent.bcc[0].email, "secret-bcc@example.test");
}

#[test]
fn rfc3464_dsn_delayed_failed_and_loop_suppression() {
    // Delayed DSN (4.x.x)
    let delayed = build_dsn(&DsnInput {
        reporting_mta: "mx.openworkspace.test".to_string(),
        from_address: "MAILER-DAEMON@openworkspace.test".to_string(),
        original_mail_from: "alice@openworkspace.test".to_string(),
        original_auto_submitted: None,
        original_env_id: Some("env-delay-1".to_string()),
        original_message_id: Some("<msg-delay-1@openworkspace.test>".to_string()),
        recipient: "defer@remote.example".to_string(),
        action: DsnAction::Delayed,
        status_code: "4.4.1".to_string(),
        diagnostic: "smtp; 451 4.4.1 Connection timed out".to_string(),
        original_headers: Some("Subject: Delayed msg\r\n".to_string()),
    })
    .expect("build delayed dsn")
    .expect("should emit delayed dsn");
    let parsed = parse_dsn(&delayed)
        .expect("parse delayed dsn")
        .expect("dsn payload");
    assert_eq!(parsed.original_envelope_id.as_deref(), Some("env-delay-1"));
    assert_eq!(parsed.recipients.len(), 1);
    assert_eq!(parsed.recipients[0].action, "delayed");
    assert_eq!(parsed.recipients[0].status, "4.4.1");

    // Loop prevention: null reverse-path ("", "<>") or Auto-Submitted: auto-replied MUST suppress DSN.
    for (orig_from, auto_sub) in [
        ("", None),
        ("<>", None),
        ("mailer-daemon@remote.example", None),
        ("alice@openworkspace.test", Some("auto-replied")),
        ("alice@openworkspace.test", Some("auto-generated")),
    ] {
        let suppressed = build_dsn(&DsnInput {
            reporting_mta: "mx.openworkspace.test".to_string(),
            from_address: "MAILER-DAEMON@openworkspace.test".to_string(),
            original_mail_from: orig_from.to_string(),
            original_auto_submitted: auto_sub.map(str::to_string),
            original_env_id: None,
            original_message_id: None,
            recipient: "nobody@remote.example".to_string(),
            action: DsnAction::Failed,
            status_code: "5.1.1".to_string(),
            diagnostic: "550 User unknown".to_string(),
            original_headers: None,
        })
        .expect("dsn loop check");
        assert!(
            suppressed.is_none(),
            "DSN MUST be suppressed for from={orig_from:?} auto_submitted={auto_sub:?}"
        );
    }
}
