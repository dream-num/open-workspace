import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  buildExpectedDnsRecords,
  canonicalizeIp,
  createFakeDnsResolver,
  isInternalHostname,
  isPrivateOrReservedIp,
  normalizeDomain,
  normalizeIp,
  normalizeSelector,
  SPF_MAX_LOOKUPS,
  verifyDeliverability,
  type DnsResolver,
  type FakeDnsFixture,
} from "./deliverability.ts";

// Valid 256-byte base64 blob standing for a 2048-bit RSA DER public key, plus a 32-byte Ed25519 public key.
const RSA_2048_PUB = Buffer.alloc(270, 0x31).toString("base64");
const RSA_1024_PUB = Buffer.alloc(140, 0x32).toString("base64");
const ED25519_PUB = Buffer.alloc(32, 0x33).toString("base64");
const DIFFERENT_RSA_PUB = Buffer.alloc(270, 0x44).toString("base64");

function healthyFixture(domain = "acme.example"): FakeDnsFixture {
  const mailHost = `mail.${domain}`;
  const ip = "198.51.101.25"; // Public non-reserved IPv4 (outside 198.51.100.0/24 TEST-NET-2)
  return {
    mx: { [domain]: [{ priority: 10, exchange: mailHost }] },
    a: { [mailHost]: [ip] },
    ptr: { [ip]: [mailHost] },
    txt: {
      [domain]: [`v=spf1 mx a:${mailHost} ip4:${ip} -all`],
      [`default._domainkey.${domain}`]: [`v=DKIM1; k=rsa; p=${RSA_2048_PUB}`],
      [`_dmarc.${domain}`]: [`v=DMARC1; p=reject; adkim=s; aspf=s; pct=100; rua=mailto:dmarc-reports@${domain}`],
      [`_mta-sts.${domain}`]: ["v=STSv1; id=2026120501"],
      [`_smtp._tls.${domain}`]: [`v=TLSRPTv1; rua=mailto:tls-reports@${domain}`],
    },
    mtaStsPolicies: {
      [domain]: `version: STSv1\nmode: enforce\nmx: ${mailHost}\nmax_age: 604800\n`,
    },
  };
}

describe("domain, selector, IP validation and private-IP detection", () => {
  test("normalizeDomain accepts valid FQDNs and strips trailing dot", () => {
    assert.equal(normalizeDomain("  Acme.Example. "), "acme.example");
    assert.equal(normalizeDomain("sub-1.mail.company.co.uk"), "sub-1.mail.company.co.uk");
  });

  test("normalizeDomain rejects malformed domains and DNS injection payloads", () => {
    for (const bad of [
      "", "localhost", "192.168.1.1", "::1", "-bad.example", "bad-.example",
      "a..b.example", "*.example.com", "evil.com; rm -rf /", "evil.com\n_dmarc",
      "bad_label.example.com", "a.123", `${"a".repeat(64)}.example.com`,
      `${"a.".repeat(130)}com`, "user@example.com", "https://example.com",
    ]) {
      assert.throws(() => normalizeDomain(bad), /Invalid domain|Enter a valid domain/, `Expected reject for "${bad}"`);
    }
  });

  test("normalizeSelector and normalizeIp reject invalid inputs", () => {
    assert.equal(normalizeSelector("s2026"), "s2026");
    assert.equal(normalizeSelector("mail.v1"), "mail.v1");
    assert.throws(() => normalizeSelector("bad..sel"), /Invalid DKIM selector/);
    assert.throws(() => normalizeSelector("bad;sel"), /Invalid DKIM selector/);

    assert.equal(normalizeIp("203.0.114.10"), "203.0.114.10");
    assert.equal(normalizeIp("2001:4860:4860::8888"), "2001:4860:4860::8888");
    assert.throws(() => normalizeIp("not-an-ip"), /Invalid IP address/);
  });

  test("isPrivateOrReservedIp classifies private, reserved, mapped, and NAT64 IPv4/IPv6 bypass forms", () => {
    for (const priv of [
      "127.0.0.1", "10.0.0.5", "172.16.1.1", "192.168.1.10", "100.64.0.1", "100.100.100.200", "169.254.169.254",
      "::", "::0", "::1", "0:0:0:0:0:0:0:1",
      "::ffff:10.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "0:0:0:0:0:ffff:127.0.0.1",
      "::ffff:0:127.0.0.1", "64:ff9b::a9fe:a9fe", "64:ff9b:1::1",
      "100::1", "2001::1", "2001:db8::1", "2002:0a00:0001::1",
      "fc00::1", "fd00:ec2::254", "fe80::1", "fec0::1", "ff02::1",
    ]) {
      assert.equal(isPrivateOrReservedIp(priv), true, `expected private/reserved for ${priv}`);
    }
    for (const pub of [
      "198.51.101.25", "1.1.1.1", "8.8.8.8",
      "2001:4860:4860::8888", "2606:4700:4700::1111", "::ffff:0101:0101", "64:ff9b::0101:0101",
    ]) {
      assert.equal(isPrivateOrReservedIp(pub), false, `expected public for ${pub}`);
    }
  });

  test("isInternalHostname flags reserved internal suffixes and canonicalizeIp normalizes IPv6", () => {
    for (const internal of ["localhost", "db.local", "api.internal", "printer.home.arpa", "1.0.0.127.in-addr.arpa"]) {
      assert.equal(isInternalHostname(internal), true, internal);
    }
    assert.equal(isInternalHostname("mail.acme.example"), false);
    assert.equal(canonicalizeIp("2001:4860:4860::8888"), canonicalizeIp("2001:4860:4860:0:0:0:0:8888"));
  });
});

describe("verifyDeliverability — healthy domain and copy-paste records", () => {
  test("passes all checks with 100/100 score on a properly configured domain", async () => {
    const resolver = createFakeDnsResolver(healthyFixture("acme.example"));
    const report = await verifyDeliverability({
      domain: "acme.example",
      mailHost: "mail.acme.example",
      dkimKeys: [{ selector: "default", keyType: "rsa", publicKey: RSA_2048_PUB }],
      domainVerified: true,
      onMailServer: true,
      checkMtaStsPolicy: true,
      now: 1700000000000,
    }, resolver);

    assert.equal(report.status, "pass");
    assert.equal(report.score, 100);
    assert.deepEqual(report.warnings, []);
    assert.equal(report.domain, "acme.example");
    assert.equal(report.checkedAt, 1700000000000);
    assert.equal(report.domainVerified, true);
    assert.equal(report.onMailServer, true);
    for (const check of report.checks) {
      assert.equal(check.status, "pass", `${check.id}: ${check.summary}`);
    }
    assert.ok(report.records.some((r) => r.purpose === "mx" && r.type === "MX" && r.value === "mail.acme.example"));
    assert.ok(report.records.some((r) => r.purpose === "dkim" && r.value.includes(RSA_2048_PUB)));
  });

  test("buildExpectedDnsRecords generates copy-paste records with and without mail server keys", () => {
    const withKeys = buildExpectedDnsRecords({
      domain: "corp.example",
      mailHost: "mx.corp.example",
      outboundIp: "198.51.101.99",
      dkimKeys: [{ selector: "ed1", keyType: "ed25519", publicKey: ED25519_PUB }],
    });
    assert.equal(withKeys.find((r) => r.purpose === "spf")?.value, "v=spf1 mx a:mx.corp.example ip4:198.51.101.99 ~all");
    assert.equal(withKeys.find((r) => r.purpose === "dkim")?.host, "ed1._domainkey.corp.example");
    assert.equal(withKeys.find((r) => r.purpose === "ptr")?.host, "198.51.101.99");

    const withoutKeys = buildExpectedDnsRecords({ domain: "corp.example" });
    assert.equal(withoutKeys.find((r) => r.purpose === "mx")?.value, "mail.corp.example");
    assert.ok(withoutKeys.find((r) => r.purpose === "dkim")?.value.includes("<paste-public-key-from-mail-server>"));
  });
});

describe("verifyDeliverability — MX edge cases", () => {
  test("fails when MX is missing, mismatched, unresolvable, or points to a private IP", async () => {
    // Missing MX
    const empty = await verifyDeliverability({ domain: "acme.example" }, createFakeDnsResolver({}));
    assert.equal(empty.checks.find((c) => c.id === "mx")?.status, "fail");

    // Configured mailHost not in MX
    const wrongMx = healthyFixture("acme.example");
    wrongMx.mx = { "acme.example": [{ priority: 10, exchange: "other.provider.net" }] };
    wrongMx.a = { "other.provider.net": ["198.51.101.50"], "mail.acme.example": ["198.51.101.25"] };
    const rWrong = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example" }, createFakeDnsResolver(wrongMx));
    assert.equal(rWrong.checks.find((c) => c.id === "mx")?.status, "fail");
    assert.match(rWrong.checks.find((c) => c.id === "mx")!.summary, /does not point to configured mail server/);

    // Private IP MX fails and redacts private IP literal in production mode; passes when allowPrivateIps is true
    const privMx = healthyFixture("acme.example");
    privMx.a = { "mail.acme.example": ["192.168.10.20"] };
    privMx.ptr = { "192.168.10.20": ["mail.acme.example"] };
    const rPrivFail = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example" }, createFakeDnsResolver(privMx));
    const mxPrivCheck = rPrivFail.checks.find((c) => c.id === "mx")!;
    const ptrPrivCheck = rPrivFail.checks.find((c) => c.id === "ptr")!;
    assert.equal(mxPrivCheck.status, "fail");
    assert.equal(ptrPrivCheck.status, "fail");
    assert.ok(!`${mxPrivCheck.summary} ${mxPrivCheck.detail ?? ""}`.includes("192.168.10.20"), "MX report must redact private IP");
    assert.ok(!`${ptrPrivCheck.summary} ${ptrPrivCheck.detail ?? ""} ${(ptrPrivCheck.observed ?? []).join(" ")}`.includes("192.168.10.20"), "PTR report must redact private IP");

    const rPrivOk = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example", allowPrivateIps: true }, createFakeDnsResolver(privMx));
    assert.equal(rPrivOk.checks.find((c) => c.id === "mx")?.status, "pass");
    assert.equal(rPrivOk.checks.find((c) => c.id === "ptr")?.status, "pass");

    // Reserved internal TLDs rejected when !allowPrivateIps
    await assert.rejects(
      () => verifyDeliverability({ domain: "corp.internal" }, createFakeDnsResolver({})),
      /reserved or internal suffix/,
    );
    await assert.rejects(
      () => verifyDeliverability({ domain: "acme.example", mailHost: "mx.service.local" }, createFakeDnsResolver({})),
      /reserved or internal suffix/,
    );
  });
});

describe("verifyDeliverability — SPF edge cases (RFC 7208)", () => {
  test("fails on multiple SPF TXT records per RFC 7208 §3.2", async () => {
    const f = healthyFixture("acme.example");
    f.txt!["acme.example"] = ["v=spf1 mx ~all", "v=spf1 include:_spf.other.example ~all"];
    const r = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example" }, createFakeDnsResolver(f));
    const spf = r.checks.find((c) => c.id === "spf")!;
    assert.equal(spf.status, "fail");
    assert.match(spf.summary, /Multiple SPF records/);
  });

  test("fails when recursive SPF DNS lookups exceed 10", async () => {
    const f = healthyFixture("acme.example");
    // 6 includes on root, each including a child = 12 lookups (> 10).
    f.txt!["acme.example"] = ["v=spf1 include:s1.example include:s2.example include:s3.example include:s4.example include:s5.example include:s6.example -all"];
    for (let i = 1; i <= 6; i++) {
      f.txt![`s${i}.example`] = [`v=spf1 include:leaf${i}.example ~all`];
      f.txt![`leaf${i}.example`] = ["v=spf1 ip4:198.51.101.25 ~all"];
    }
    const r = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example" }, createFakeDnsResolver(f));
    const spf = r.checks.find((c) => c.id === "spf")!;
    assert.equal(spf.status, "fail");
    assert.match(spf.summary, /exceeds RFC 7208 limit of 10/);
  });

  test("fails on +all and warns on ?all or missing all or deprecated ptr", async () => {
    const fPlus = healthyFixture("acme.example");
    fPlus.txt!["acme.example"] = ["v=spf1 mx +all"];
    const rPlus = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example" }, createFakeDnsResolver(fPlus));
    assert.equal(rPlus.checks.find((c) => c.id === "spf")?.status, "fail");
    assert.match(rPlus.checks.find((c) => c.id === "spf")!.summary, /\+all/);

    const fNeutral = healthyFixture("acme.example");
    fNeutral.txt!["acme.example"] = ["v=spf1 mx ?all"];
    const rNeutral = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example" }, createFakeDnsResolver(fNeutral));
    assert.equal(rNeutral.checks.find((c) => c.id === "spf")?.status, "warn");
    assert.match(rNeutral.checks.find((c) => c.id === "spf")!.summary, /\?all/);

    const fPtr = healthyFixture("acme.example");
    fPtr.txt!["acme.example"] = ["v=spf1 mx ptr ~all"];
    const rPtr = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example" }, createFakeDnsResolver(fPtr));
    assert.equal(rPtr.checks.find((c) => c.id === "spf")?.status, "warn");
    assert.match(rPtr.checks.find((c) => c.id === "spf")!.summary, /ptr/);
  });

  test("handles multi-chunk TXT strings and SPF include cycles safely", async () => {
    const f = healthyFixture("acme.example");
    f.txt!["acme.example"] = [["v=spf1 mx ", "a:mail.acme.example ", "-all"]];
    const r = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example" }, createFakeDnsResolver(f));
    assert.equal(r.checks.find((c) => c.id === "spf")?.status, "pass");

    const fCycle = healthyFixture("acme.example");
    fCycle.txt!["acme.example"] = ["v=spf1 include:loop.example -all"];
    fCycle.txt!["loop.example"] = ["v=spf1 include:acme.example -all"];
    const rCycle = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example" }, createFakeDnsResolver(fCycle));
    assert.equal(rCycle.checks.find((c) => c.id === "spf")?.status, "fail");
    assert.match(rCycle.checks.find((c) => c.id === "spf")!.summary, /loop/);
  });

  test("caps total recursive SPF DNS lookups on a wide/deep crafted tree and supports diamond includes, CIDR ranges, and macros", async () => {
    // Wide/deep crafted SPF tree: 5 branches × 5 leaves = 30+ potential includes, must stop at <= SPF_MAX_LOOKUPS + 1 TXT calls!
    const fDeep = healthyFixture("acme.example");
    fDeep.txt!["acme.example"] = ["v=spf1 include:b1.example include:b2.example include:b3.example include:b4.example include:b5.example -all"];
    for (let b = 1; b <= 5; b++) {
      fDeep.txt![`b${b}.example`] = [`v=spf1 include:l${b}a.example include:l${b}b.example include:l${b}c.example include:l${b}d.example include:l${b}e.example ~all`];
      for (const s of ["a", "b", "c", "d", "e"]) {
        fDeep.txt![`l${b}${s}.example`] = [`v=spf1 include:deep${b}${s}.example ~all`];
        fDeep.txt![`deep${b}${s}.example`] = ["v=spf1 ip4:198.51.101.25 ~all"];
      }
    }
    const baseResolver = createFakeDnsResolver(fDeep);
    let spfTxtCalls = 0;
    const countingResolver: DnsResolver = {
      ...baseResolver,
      async resolveTxt(hostname) {
        if (!hostname.startsWith("_") && !hostname.includes("._domainkey.") && !hostname.includes("._bimi.")) {
          spfTxtCalls += 1;
        }
        return baseResolver.resolveTxt(hostname);
      },
    };
    const rDeep = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example" }, countingResolver);
    assert.equal(rDeep.checks.find((c) => c.id === "spf")?.status, "fail");
    assert.ok(spfTxtCalls <= SPF_MAX_LOOKUPS + 1, `SPF TXT queries must be capped at <= ${SPF_MAX_LOOKUPS + 1}, saw ${spfTxtCalls}`);

    // Legitimate diamond include (A -> B, C -> shared D) must NOT trigger false cycle detection!
    const fDiamond = healthyFixture("acme.example");
    fDiamond.txt!["acme.example"] = ["v=spf1 include:b.example include:c.example -all"];
    fDiamond.txt!["b.example"] = ["v=spf1 include:shared.example ~all"];
    fDiamond.txt!["c.example"] = ["v=spf1 include:shared.example ~all"];
    fDiamond.txt!["shared.example"] = ["v=spf1 ip4:198.51.101.0/24 ~all"];
    const rDiamond = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example" }, createFakeDnsResolver(fDiamond));
    assert.equal(rDiamond.checks.find((c) => c.id === "spf")?.status, "pass", rDiamond.checks.find((c) => c.id === "spf")?.summary);

    // CIDR ip4 containment authorizes mail host IP, while invalid CIDR /33 fails syntax
    const fCidr = healthyFixture("acme.example");
    fCidr.txt!["acme.example"] = ["v=spf1 ip4:198.51.101.0/24 -all"];
    const rCidr = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example" }, createFakeDnsResolver(fCidr));
    assert.equal(rCidr.checks.find((c) => c.id === "spf")?.status, "pass");

    const fBadCidr = healthyFixture("acme.example");
    fBadCidr.txt!["acme.example"] = ["v=spf1 ip4:198.51.101.0/33 -all"];
    const rBadCidr = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example" }, createFakeDnsResolver(fBadCidr));
    assert.equal(rBadCidr.checks.find((c) => c.id === "spf")?.status, "fail");

    // SPF macro include target does not crash or query invalid hostname
    const fMacro = healthyFixture("acme.example");
    fMacro.txt!["acme.example"] = ["v=spf1 include:%{i}.spf.acme.example -all"];
    const rMacro = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example" }, createFakeDnsResolver(fMacro));
    assert.equal(rMacro.checks.find((c) => c.id === "spf")?.status, "pass");
  });
});

describe("verifyDeliverability — DKIM edge cases (RFC 6376)", () => {
  test("rejects revoked (empty p=), mismatched public key, and supports Ed25519 + warns on 1024-bit RSA", async () => {
    // Revoked key
    const fRevoked = healthyFixture("acme.example");
    fRevoked.txt!["default._domainkey.acme.example"] = ["v=DKIM1; k=rsa; p="];
    const rRevoked = await verifyDeliverability({ domain: "acme.example" }, createFakeDnsResolver(fRevoked));
    assert.equal(rRevoked.checks.find((c) => c.id === "dkim")?.status, "fail");
    assert.match(rRevoked.checks.find((c) => c.id === "dkim")!.summary, /revoked/);

    // Public key mismatch against mail server active key
    const fMismatch = healthyFixture("acme.example");
    fMismatch.txt!["default._domainkey.acme.example"] = [`v=DKIM1; k=rsa; p=${DIFFERENT_RSA_PUB}`];
    const rMismatch = await verifyDeliverability({
      domain: "acme.example",
      dkimKeys: [{ selector: "default", keyType: "rsa", publicKey: RSA_2048_PUB }],
    }, createFakeDnsResolver(fMismatch));
    assert.equal(rMismatch.checks.find((c) => c.id === "dkim")?.status, "fail");
    assert.match(rMismatch.checks.find((c) => c.id === "dkim")!.summary, /does not match/);

    // Valid Ed25519 key
    const fEd = healthyFixture("acme.example");
    fEd.txt!["ed2026._domainkey.acme.example"] = [`v=DKIM1; k=ed25519; p=${ED25519_PUB}`];
    const rEd = await verifyDeliverability({
      domain: "acme.example",
      dkimKeys: [{ selector: "ed2026", keyType: "ed25519", publicKey: ED25519_PUB }],
    }, createFakeDnsResolver(fEd));
    assert.equal(rEd.checks.find((c) => c.id === "dkim")?.status, "pass");

    // 1024-bit RSA key triggers warning
    const fSmall = healthyFixture("acme.example");
    fSmall.txt!["default._domainkey.acme.example"] = [`v=DKIM1; k=rsa; p=${RSA_1024_PUB}`];
    const rSmall = await verifyDeliverability({ domain: "acme.example" }, createFakeDnsResolver(fSmall));
    assert.equal(rSmall.checks.find((c) => c.id === "dkim")?.status, "warn");
    assert.match(rSmall.checks.find((c) => c.id === "dkim")!.summary, /2048/);
  });
});

describe("verifyDeliverability — DMARC edge cases (RFC 7489)", () => {
  test("warns on p=none, fails on multiple DMARC records or bad alignment, passes on quarantine/reject + rua", async () => {
    const fNone = healthyFixture("acme.example");
    fNone.txt!["_dmarc.acme.example"] = ["v=DMARC1; p=none; rua=mailto:dmarc@acme.example"];
    const rNone = await verifyDeliverability({ domain: "acme.example" }, createFakeDnsResolver(fNone));
    assert.equal(rNone.checks.find((c) => c.id === "dmarc")?.status, "warn");
    assert.match(rNone.checks.find((c) => c.id === "dmarc")!.summary, /p=none/);

    const fDup = healthyFixture("acme.example");
    fDup.txt!["_dmarc.acme.example"] = ["v=DMARC1; p=reject;", "v=DMARC1; p=quarantine;"];
    const rDup = await verifyDeliverability({ domain: "acme.example" }, createFakeDnsResolver(fDup));
    assert.equal(rDup.checks.find((c) => c.id === "dmarc")?.status, "fail");
    assert.match(rDup.checks.find((c) => c.id === "dmarc")!.summary, /Multiple DMARC/);

    const fBadAlign = healthyFixture("acme.example");
    fBadAlign.txt!["_dmarc.acme.example"] = ["v=DMARC1; p=reject; adkim=x"];
    const rBadAlign = await verifyDeliverability({ domain: "acme.example" }, createFakeDnsResolver(fBadAlign));
    assert.equal(rBadAlign.checks.find((c) => c.id === "dmarc")?.status, "fail");

    const fQuarantine = healthyFixture("acme.example");
    fQuarantine.txt!["_dmarc.acme.example"] = ["v=DMARC1; p=quarantine; adkim=r; aspf=r; pct=100; rua=mailto:dmarc@acme.example"];
    const rQuarantine = await verifyDeliverability({ domain: "acme.example" }, createFakeDnsResolver(fQuarantine));
    assert.equal(rQuarantine.checks.find((c) => c.id === "dmarc")?.status, "pass");
  });
});

describe("verifyDeliverability — PTR / FCrDNS, MTA-STS, TLS-RPT, and BIMI", () => {
  test("fails when PTR is missing, mismatched, or fails forward confirmation (FCrDNS)", async () => {
    const fNoPtr = healthyFixture("acme.example");
    fNoPtr.ptr = {};
    const rNoPtr = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example" }, createFakeDnsResolver(fNoPtr));
    assert.equal(rNoPtr.checks.find((c) => c.id === "ptr")?.status, "fail");
    assert.match(rNoPtr.checks.find((c) => c.id === "ptr")!.summary, /No PTR/);

    const fMismatch = healthyFixture("acme.example");
    fMismatch.ptr = { "198.51.101.25": ["vps-999.cloud.invalid"] };
    const rMismatch = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example" }, createFakeDnsResolver(fMismatch));
    assert.equal(rMismatch.checks.find((c) => c.id === "ptr")?.status, "fail");
    assert.match(rMismatch.checks.find((c) => c.id === "ptr")!.summary, /does not match mail server hostname/);

    // PTR matches hostname, but forward A lookup points elsewhere -> FCrDNS failure
    const fFcrdns = healthyFixture("acme.example");
    fFcrdns.a = { "mail.acme.example": ["198.51.101.77"] };
    fFcrdns.ptr = { "198.51.101.25": ["mail.acme.example"] };
    const rFcrdns = await verifyDeliverability({
      domain: "acme.example",
      mailHost: "mail.acme.example",
      outboundIp: "198.51.101.25",
    }, createFakeDnsResolver(fFcrdns));
    assert.equal(rFcrdns.checks.find((c) => c.id === "ptr")?.status, "fail");
    assert.match(rFcrdns.checks.find((c) => c.id === "ptr")!.summary, /FCrDNS/);
  });

  test("validates MTA-STS policy modes, TLS-RPT, and optional BIMI", async () => {
    const f = healthyFixture("acme.example");
    delete f.txt!["_mta-sts.acme.example"];
    delete f.txt!["_smtp._tls.acme.example"];
    const rMissing = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example" }, createFakeDnsResolver(f));
    assert.equal(rMissing.status, "warn");
    assert.equal(rMissing.checks.find((c) => c.id === "mta_sts")?.status, "warn");
    assert.equal(rMissing.checks.find((c) => c.id === "tls_rpt")?.status, "warn");
    assert.equal(rMissing.checks.find((c) => c.id === "bimi")?.status, "pass");

    const fTesting = healthyFixture("acme.example");
    fTesting.mtaStsPolicies!["acme.example"] = "version: STSv1\nmode: testing\nmx: mail.acme.example\nmax_age: 86400\n";
    fTesting.txt!["default._bimi.acme.example"] = ["v=BIMI1; l=https://acme.example/logo.svg; a=https://acme.example/vmc.pem"];
    const rTesting = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example", checkMtaStsPolicy: true }, createFakeDnsResolver(fTesting));
    assert.equal(rTesting.checks.find((c) => c.id === "mta_sts")?.status, "warn");
    assert.equal(rTesting.checks.find((c) => c.id === "bimi")?.status, "pass");

    // Malformed BIMI logo URL fails
    const fBadBimi = healthyFixture("acme.example");
    fBadBimi.txt!["default._bimi.acme.example"] = ["v=BIMI1; l=http://insecure.example/logo.png;"];
    const rBadBimi = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example" }, createFakeDnsResolver(fBadBimi));
    assert.equal(rBadBimi.checks.find((c) => c.id === "bimi")?.status, "fail");

    // Multiple TLS-RPT TXT records fail per RFC 8460 §3
    const fDupTls = healthyFixture("acme.example");
    fDupTls.txt!["_smtp._tls.acme.example"] = ["v=TLSRPTv1; rua=mailto:a@acme.example", "v=TLSRPTv1; rua=mailto:b@acme.example"];
    const rDupTls = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example" }, createFakeDnsResolver(fDupTls));
    assert.equal(rDupTls.checks.find((c) => c.id === "tls_rpt")?.status, "fail");
    assert.match(rDupTls.checks.find((c) => c.id === "tls_rpt")!.summary, /Multiple TLS-RPT/);

    // Canonical IPv6 FCrDNS match (expanded vs compressed)
    const fV6 = healthyFixture("acme.example");
    fV6.a = {};
    fV6.aaaa = { "mail.acme.example": ["2001:4860:4860:0:0:0:0:8888"] };
    fV6.ptr = { "2001:4860:4860::8888": ["mail.acme.example"] };
    const rV6 = await verifyDeliverability({
      domain: "acme.example",
      mailHost: "mail.acme.example",
      outboundIp: "2001:4860:4860::8888",
    }, createFakeDnsResolver(fV6));
    assert.equal(rV6.checks.find((c) => c.id === "ptr")?.status, "pass");

    // checkMtaStsPolicy requested on a resolver without fetchMtaStsPolicy clarifies it was not executed
    const fNoPolicyFetcher = healthyFixture("acme.example");
    delete fNoPolicyFetcher.mtaStsPolicies;
    const rNoPolicy = await verifyDeliverability({ domain: "acme.example", mailHost: "mail.acme.example", checkMtaStsPolicy: true }, createFakeDnsResolver(fNoPolicyFetcher));
    assert.match(rNoPolicy.checks.find((c) => c.id === "mta_sts")!.detail ?? "", /was not executed/);
  });
});
