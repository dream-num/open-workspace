// Input and expected output pairs. Sources and notices are in LICENSES.
pub const GO_HEADERS: &[(&str, &str)] = &[
    ("=?UTF-8?Q?=C2=A1Hola,_se=C3=B1or!?=", "¡Hola, señor!"),
    (
        "=?UTF-8?Q?Fran=C3=A7ois-J=C3=A9r=C3=B4me?=",
        "François-Jérôme",
    ),
    ("=?UTF-8?q?ascii?=", "ascii"),
    ("=?utf-8?B?QW5kcsOp?=", "André"),
    ("=?ISO-8859-1?Q?Rapha=EBl_Dupont?=", "Raphaël Dupont"),
    ("Jean", "Jean"),
    (
        "=?utf-8?b?IkFudG9uaW8gSm9zw6kiIDxqb3NlQGV4YW1wbGUub3JnPg==?=",
        "\"Antonio José\" <jose@example.org>",
    ),
    ("=?UTF-8?A?Test?=", "=?UTF-8?A?Test?="),
    ("=?UTF-8?Q?A=B?=", "=?UTF-8?Q?A=B?="),
    ("=?UTF-8?Q?=A?=", "=?UTF-8?Q?=A?="),
    ("=?UTF-8?A?A?=", "=?UTF-8?A?A?="),
    ("=?", "=?"),
    ("=?UTF-8?", "=?UTF-8?"),
    ("=?UTF-8?=", "=?UTF-8?="),
    ("=?UTF-8?Q", "=?UTF-8?Q"),
    ("=?UTF-8?Q?", "=?UTF-8?Q?"),
    ("=?UTF-8?Q?=", "=?UTF-8?Q?="),
    ("=?UTF-8?Q?A", "=?UTF-8?Q?A"),
    ("=?UTF-8?Q?A?", "=?UTF-8?Q?A?"),
    ("=?ISO-8859-1?Q?a?=", "a"),
    ("=?ISO-8859-1?Q?a?= b", "a b"),
    ("=?ISO-8859-1?Q?a?= =?ISO-8859-1?Q?b?=", "ab"),
    ("=?ISO-8859-1?Q?a?=  =?ISO-8859-1?Q?b?=", "ab"),
    ("=?ISO-8859-1?Q?a?= \r\n\t =?ISO-8859-1?Q?b?=", "ab"),
    ("=?ISO-8859-1?Q?a_b?=", "a b"),
];

pub const MIMEKIT_HEADERS: &[(&str, &str)] = &[
    ("=?utf-8?b?TQ?=", "M"),
    ("=?utf-8?b?TWE?=", "Ma"),
    ("=?utf-8?b?TQ=?=", "M"),
    ("=?utf-8?b?TQ?= =?iso-8859-1?b?TWE?=", "MMa"),
    ("prefix =?utf-8?b?TQ?= suffix", "prefix M suffix"),
    ("=?utf-8?q?Ren=C3=A9e?=", "Renée"),
    ("=?utf-8?q?=E6=9D=8E=F0=9F=98=80?=", "李😀"),
    ("=?utf-8?q?=C3?= =?utf-8?q?=A9?=", "é"),
    ("=?utf-8?b?ww==?= =?utf-8?b?qQ==?=", "é"),
    ("=?utf-8?q?=C3=A9=FF?=", "é�"),
    ("=?utf-8?q?=E2=82?=", "�"),
    ("=?unknown?q?=C3=A9?=", "é"),
    ("=?iso-8859-1?q?=C3=A9?=", "Ã©"),
    ("=?utf-16?b?QQBCAGkA?=", "ABi"),
    (
        "=?utf-8?q?=C3=A9?= =?iso-8859-1?q?=E9?= =?utf-8?q?=F0=9F=98=80?=",
        "éé😀",
    ),
    ("abc=? =?utf-8?q?caf=C3=A9?=", "abc=? café"),
    ("=? =?utf-8?q?caf=C3=A9?=", "=? café"),
    (
        "x =?foo bar =?utf-8?q?caf=C3=A9?= end",
        "x =?foo bar café end",
    ),
    ("=?utf-8?x? =?utf-8?q?caf=C3=A9?=", "=?utf-8?x? café"),
    (
        "=?utf-8?q?foo, bar =?utf-8?q?caf=C3=A9?=",
        "=?utf-8?q?foo, bar café",
    ),
    ("=?utf-8?q?foo=?utf-8?q?caf=C3=A9?=", "=?utf-8?q?foocafé"),
    ("=?iso-8859-1?q?caf=E9 au lait?=", "café au lait"),
];

pub const LIBMIME_HEADERS: &[(&str, &str)] = &[
    ("=?utf-8?Q?=c3=a1?=", "á"),
    ("=?gb2312?B?z/u30czh0NHIq8Pmyf28ti3Dv8jV0MXTw7ncvNK5qcT6x+HLybbU1csswNbP?=\r\n\t =?gb2312?B?7dDFz6Ih?=", "消费提醒全面升级-每日信用管家供您轻松对账,乐享信息!"),
    ("=?ISO-2022-JP?B?GyRCM1g5OzU7PVEwdzgmPSQ4IUYkMnFKczlwGyhC?=", "学校技術員研修検討会報告"),
    ("=?UTF-8?Q??= =?UTF-8?Q?=E4=BD=A0=E5=A5=BD?=", "你好"),
    ("=?UTF-8?B?w7U=?= =?ISO-8859-13?B?9Q==?=", "õõ"),
    ("=?UTF-8?Q?=C3=B5?= =?ISO-8859-13?Q?=F5?=", "õõ"),
    ("Hello: =?UTF-8?q?See_on_=C3=B5hin_test?=", "Hello: See on õhin test"),
    ("=?UTF-8?q?See_on_=C3=B5hin_test?=", "See on õhin test"),
    ("=?ISO-8859-13?Q?J=F5ge-va=DE?= zz =?ISO-8859-13?Q?J=F5ge-va=DE?= =?ISO-8859-13?Q?J=F5ge-va=DE?= =?ISO-8859-13?Q?J=F5ge-va=DE?=", "Jõge-vaŽ zz Jõge-vaŽJõge-vaŽJõge-vaŽ"),
    ("=?UTF-8?B?U3NzxZsgTGHFgmFsYQ==?= =?UTF-8?B?bGFsYQ==?=", "Sssś Lałalalala"),
    ("=?utf-8?B?R0xHOiBSZWd1bGF0aW9uIG9mIFRheGkgaW4gQ2hpbmEgLSDl?= =?utf-8?B?vKDkuIDlhbU=?=", "GLG: Regulation of Taxi in China - 张一兵"),
    ("Hello: =?UTF-8*EN?q?See_on_=C3=B5hin_test?=", "Hello: See on õhin test"),
];

pub const GO_MESSAGE_CHARSETS: &[(&str, &str)] = &[
    ("=?us-ascii?Q?=79=75=75=64=61=63=68=69?=", "yuudachi"),
    ("=?utf-8?Q?=63=61=66=C3=A9?=", "café"),
    ("=?utf8?Q?=63=61=66=C3=A9?=", "café"),
    ("=?windows-1250?Q?=8C=8D=8F=9C=9D=9F=BC=BE?=", "ŚŤŹśťźĽľ"),
    ("=?windows-1252?Q?=63=61=66=E9=20=80?=", "café €"),
    ("=?iso-8859-1?Q?=63=61=66=E9?=", "café"),
    ("=?gb2312?Q?=B2=E2=CA=D4?=", "测试"),
    ("=?iso8859-2?Q?=63=61=66=E9=20=FB?=", "café ű"),
];

// Noncanonical input, upstream recovery, and the native display policy.
pub const RECOVERY: &[(&str, &str, &str)] = &[
    // MIMEKIT_HEADERS
    ("=?utf-8?q?abc=?=", "abc=", "=?utf-8?q?abc=?="),
    ("=?utf-8?q?abc=4?=", "abc=4", "=?utf-8?q?abc=4?="),
    ("=?utf-8?q?=4?= =?utf-8?q?1?=", "A", "=?utf-8?q?=4?= 1"),
    ("=?utf-8?b?TW?= =?utf-8?b?Fu?=", "Man", "M�"),
    ("=?utf-8?q?abc=?= =?utf-8?b?TQ?=", "abc=M", "=?utf-8?q?abc=?= M"),
    ("=?utf-8?q?abc=?= text", "abc= text", "=?utf-8?q?abc=?= text"),
    ("=?unknown?q?=C3=A9=FF?=", "Ã©ÿ", "é�"),
    // LIBMIME_HEADERS
    ("=?utf-8?Q?a=zz?=", "a=zz", "=?utf-8?Q?a=zz?="),
    ("=?utf-8?Q?a=4z?=", "a=4z", "=?utf-8?Q?a=4z?="),
    ("=?utf-8?Q?a=4?=", "a=4", "=?utf-8?Q?a=4?="),
    ("=?utf-8?Q?=D0=B3=D0=BE=D1=81_?==?utf-8?Q?(=D0=BF=D0=B5=D1=80=D0=B5=\r\n D0=B4=D0=B0=D0=B9_=D0=BA=D0=BE=D0?=\r\n =?utf-8?Q?=BC=D1=83_=D0=BD=D0=B0=D0=B4=D0=BE_=D1=82=D0=BE=D0=B6=D0=B5?=", "гос (передай кому надо тоже", "гос =?utf-8?Q?(=D0=BF=D0=B5=D1=80=D0=B5= D0=B4=D0=B0=D0=B9_=D0=BA=D0=BE=D0?= �у надо тоже"),
];
