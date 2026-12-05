import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkServerIdentity, connect, createServer } from "node:tls";
import test from "node:test";
import { certificate, newSerial } from "./certificate.ts";
import { exportLanRoot, lanTrustArtifact, lanTrustCommands, publicLanEnrollment } from "./enrollment.ts";
import { initializeLanHttps, readLanInfo, renewLanHttps, selectTlsMode } from "./lan.ts";
import { renderEnrollmentQrSvg } from "./qr.ts";

async function verifyTls(bundle: string, root: string, hostOrIp: string) {
  const server = createServer({ cert: bundle, key: bundle }, socket => socket.end());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const client = connect({ host: "127.0.0.1", port: address.port, ca: root, checkServerIdentity: (_, cert) => checkServerIdentity(hostOrIp, cert) });
    try { await once(client, "secureConnect"); } finally { client.destroy(); }
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}

test("OPS-AT-01: local CA generates IP-SAN leaf matching private IPv4, optional loopback, ULA IPv6 and hostname while constraining unrelated targets", async t => {
  const data = await mkdtemp(join(tmpdir(), "ows-bp41-ca-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const ip = "192.168.77.10";
  const ula = "fd12:3456:789a::1";
  await assert.rejects(initializeLanHttps(data, ip, Date.now(), { extraIps: ["8.8.8.8"] }), /private IPv4, loopback, or private IPv6 ULA/);

  const { directory, fingerprint } = await initializeLanHttps(data, ip, Date.now(), {
    extraIps: ["127.0.0.1", ula],
    hostnames: ["workspace.local"],
  });
  const rootPem = await readFile(join(directory, "root.pem"), "utf8");
  const issuerPem = await readFile(join(directory, "issuer.pem"), "utf8");
  const serverPem = await readFile(join(directory, "server.pem"), "utf8");
  const root = new X509Certificate(rootPem);
  const issuer = new X509Certificate(issuerPem);
  const leaf = new X509Certificate(serverPem);

  assert.equal(root.fingerprint256, fingerprint);
  assert.deepEqual(await readLanInfo(data), { ip, fingerprint });
  assert.equal(issuer.checkIssued(root), true);
  assert.equal(issuer.verify(root.publicKey), true);
  assert.equal(leaf.checkIssued(issuer), true);
  assert.equal(leaf.verify(issuer.publicKey), true);
  assert.equal(leaf.checkIP(ip), ip);
  assert.equal(leaf.checkIP("127.0.0.1"), "127.0.0.1");
  assert.equal(leaf.checkIP(ula), ula);
  assert.equal(leaf.checkHost("workspace.local", { subject: "never", wildcards: false }), "workspace.local");
  assert.match(leaf.subjectAltName ?? "", /IP Address:192\.168\.77\.10/);
  assert.match(leaf.subjectAltName ?? "", /IP Address:127\.0\.0\.1/);
  assert.match(leaf.subjectAltName ?? "", /DNS:workspace\.local/);

  for (const target of [ip, "127.0.0.1", "workspace.local"]) {
    await verifyTls(serverPem, rootPem, target);
  }

  // Unrelated IPs and public domains signed by the intermediate are still rejected by NameConstraints.
  const signer = createPrivateKey(await readFile(join(directory, "issuer-key.pem"), "utf8"));
  const rogue = generateKeyPairSync("ec", { namedCurve: "P-256" });
  for (const disallowed of ["192.168.77.11", "example.com"]) {
    const other = certificate({
      serial: newSerial(),
      subject: { organization: "Test", common: disallowed },
      issuer: { organization: "Open Workspace local HTTPS", common: `OWS issuer ${ip}` },
      publicKey: rogue.publicKey,
      issuerPublicKey: issuer.publicKey,
      signer,
      authority: false,
      names: [disallowed],
      serverOnly: true,
      notBefore: new Date(Date.now() - 60_000),
      notAfter: new Date(Date.now() + 86_400_000),
    }) + issuerPem + rogue.privateKey.export({ type: "pkcs8", format: "pem" });
    await assert.rejects(verifyTls(other, rootPem, disallowed), /subtree violation/);
  }

  // Renewal preserves all configured IP and hostname SAN entries.
  await renewLanHttps(data);
  const renewed = new X509Certificate(await readFile(join(directory, "server.pem"), "utf8"));
  assert.notEqual(renewed.fingerprint256, leaf.fingerprint256);
  assert.equal(renewed.checkIP(ip), ip);
  assert.equal(renewed.checkIP("127.0.0.1"), "127.0.0.1");
  assert.equal(renewed.checkIP(ula), ula);
  assert.equal(renewed.checkHost("workspace.local", { subject: "never", wildcards: false }), "workspace.local");
});

test("OPS-AT-02: trust artifacts for macOS, Windows, Linux and iOS carry verified root and fingerprint with no private keys, plus QR SVG", async t => {
  const data = await mkdtemp(join(tmpdir(), "ows-bp41-trust-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const ip = "192.168.88.12";
  const { directory, fingerprint } = await initializeLanHttps(data, ip);
  const root = new X509Certificate(await readFile(join(directory, "root.pem")));

  const ps1 = await lanTrustArtifact(data, ip, "ps1");
  assert.equal(ps1.filename, "open-workspace-trust.ps1");
  assert.equal(ps1.encoding, "utf8");
  assert.match(ps1.content, /certutil\.exe -addstore -f Root/);
  assert.match(ps1.content, /-Uninstall/);
  assert.ok(ps1.content.includes(fingerprint));
  assert.ok(ps1.content.includes(root.raw.toString("base64")));
  assert.ok(!ps1.content.includes("PRIVATE KEY"));

  const mac = await lanTrustArtifact(data, ip, "command");
  assert.equal(mac.filename, "open-workspace-trust.command");
  assert.match(mac.content, /mktemp -d "\$\{TMPDIR:-\/tmp\}\/open-workspace-root\.XXXXXX"/);
  assert.match(mac.content, /trap 'rm -rf "\$TMP_DIR"' EXIT/);
  assert.match(mac.content, /security add-trusted-cert -d -r trustRoot -k \/Library\/Keychains\/System\.keychain/);
  assert.match(mac.content, /--remove/);
  assert.ok(mac.content.includes(fingerprint));
  assert.ok(!mac.content.includes("PRIVATE KEY"));

  const linux = await lanTrustArtifact(data, ip, "sh");
  assert.equal(linux.filename, "open-workspace-trust.sh");
  assert.match(linux.content, /update-ca-certificates/);
  assert.match(linux.content, /update-ca-trust extract/);
  assert.match(linux.content, /--remove/);
  assert.ok(linux.content.includes(fingerprint));
  assert.ok(!linux.content.includes("PRIVATE KEY"));

  const mobile = await lanTrustArtifact(data, ip, "mobileconfig");
  assert.equal(mobile.filename, "open-workspace.mobileconfig");
  assert.match(mobile.content, /com\.apple\.security\.root/);
  assert.ok(mobile.content.includes(root.raw.toString("base64")));
  assert.ok(mobile.content.includes(fingerprint));
  assert.ok(!mobile.content.includes("PRIVATE KEY"));

  const cer = await lanTrustArtifact(data, ip, "cer");
  assert.equal(cer.encoding, "base64");
  assert.deepEqual(Buffer.from(cer.content, "base64"), root.raw);

  // Exporting scripts writes exclusive files on disk.
  for (const ext of ["ps1", "command", "sh"]) {
    const out = join(data, `trust.${ext}`);
    assert.equal(await exportLanRoot(data, ip, out), fingerprint);
    assert.ok((await readFile(out, "utf8")).includes(fingerprint));
  }

  const qr = renderEnrollmentQrSvg(`http://${ip}:8443/token/open-workspace.mobileconfig`);
  assert.match(qr, /^<svg\b[\s\S]*<\/svg>$/);

  const commands = lanTrustCommands(ip, fingerprint);
  assert.equal(commands.ip, ip);
  assert.equal(commands.fingerprint, fingerprint);
  assert.match(commands.macos, /\.mobileconfig/);
  assert.match(commands.windows, /\.ps1/);
  assert.match(commands.linux, /\.sh/);
});

test("OPS-004: selectTlsMode chooses ACME for a public domain, local CA for a private IPv4 and HTTP otherwise", () => {
  assert.deepEqual(selectTlsMode({ domain: "Work.Example.COM" }), { mode: "acme", domain: "work.example.com" });
  assert.deepEqual(selectTlsMode({ domain: "work.example.com", ip: "192.168.1.20" }), { mode: "acme", domain: "work.example.com" });
  assert.deepEqual(selectTlsMode({ ip: "192.168.1.20" }), { mode: "local-ca", ip: "192.168.1.20" });
  assert.deepEqual(selectTlsMode({}), { mode: "http" });
  assert.throws(() => selectTlsMode({ domain: "192.168.1.20" }), /public DNS name/);
  assert.throws(() => selectTlsMode({ domain: "localhost" }), /public DNS name/);
  assert.throws(() => selectTlsMode({ ip: "8.8.8.8" }), /private IPv4/);
});

test("TLS hardening: rejects dotted-quad IPv6, non-local hostnames, tampered san.json, invalid enrollment inputs and excludes IPv4 when only IPv6 is permitted", async t => {
  const data = await mkdtemp(join(tmpdir(), "ows-bp41-hardening-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const ip = "192.168.77.20";

  // Dotted-quad IPv6 and public/single-label hostnames are refused at initialization.
  await assert.rejects(initializeLanHttps(data, ip, Date.now(), { extraIps: ["fd00::192.168.1.1"] }), /private IPv4, loopback, or private IPv6 ULA/);
  for (const badHost of ["example.com", "com", "localhost", ".local"]) {
    await assert.rejects(initializeLanHttps(data, ip, Date.now(), { hostnames: [badHost] }), /multi-label local DNS hostname/);
  }

  const { directory, fingerprint } = await initializeLanHttps(data, ip, Date.now(), { hostnames: ["ows.internal"] });
  // Tampering with san.json is caught during renewal.
  await writeFile(join(directory, "san.json"), JSON.stringify({ extraIps: ["8.8.8.8"], hostnames: [] }));
  await assert.rejects(renewLanHttps(data), /private IPv4, loopback, or private IPv6 ULA/);
  await writeFile(join(directory, "san.json"), JSON.stringify({ extraIps: [], hostnames: ["example.com"] }));
  await assert.rejects(renewLanHttps(data), /multi-label local DNS hostname/);

  // Enrollment helpers validate private IPv4 and SHA-256 fingerprint formats.
  await assert.rejects(publicLanEnrollment(data, "8.8.8.8", ".cer"), /private IPv4/);
  await assert.rejects(publicLanEnrollment(data, "192.168.77.20</string>", ".mobileconfig"), /private IPv4/);
  assert.throws(() => lanTrustCommands("8.8.8.8", fingerprint), /private IPv4/);
  assert.throws(() => lanTrustCommands(ip, "not-a-fingerprint"), /SHA-256 fingerprint/);

  // Certificate helper rejects dotted-quad IPv6 directly and excludes IPv4 when only IPv6 is permitted.
  const ca = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const leaf = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const dates = { notBefore: new Date(Date.now() - 60_000), notAfter: new Date(Date.now() + 86_400_000) };
  assert.throws(() => certificate({
    ...dates, serial: newSerial(), subject: { organization: "Test", common: "bad" }, issuer: { organization: "Test", common: "bad" },
    publicKey: ca.publicKey, issuerPublicKey: ca.publicKey, signer: ca.privateKey, authority: true, permittedIps: ["fd00::192.168.1.1"],
  }), /dotted-quad/i);
  const v6Root = certificate({
    ...dates, serial: newSerial(), subject: { organization: "Test", common: "v6-root" }, issuer: { organization: "Test", common: "v6-root" },
    publicKey: ca.publicKey, issuerPublicKey: ca.publicKey, signer: ca.privateKey, authority: true, permittedIps: ["fd12:3456:789a::1"],
  });
  const v4Leaf = certificate({
    ...dates, serial: newSerial(), subject: { organization: "Test", common: "192.168.77.20" }, issuer: { organization: "Test", common: "v6-root" },
    publicKey: leaf.publicKey, issuerPublicKey: ca.publicKey, signer: ca.privateKey, authority: false, names: ["192.168.77.20"], serverOnly: true,
  }) + leaf.privateKey.export({ type: "pkcs8", format: "pem" });
  await assert.rejects(verifyTls(v4Leaf, v6Root, "192.168.77.20"), /subtree violation/);
});
