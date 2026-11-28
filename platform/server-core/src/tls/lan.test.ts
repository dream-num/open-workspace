import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkServerIdentity, connect, createServer } from "node:tls";
import test from "node:test";
import { certificate, newSerial } from "./certificate.ts";
import { initializeLanHttps, renewLanHttps } from "./lan.ts";

async function verify(bundle: string, root: string, name: string) {
  const server = createServer({ cert: bundle, key: bundle }, socket => socket.end());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const client = connect({ host: "127.0.0.1", port: address.port, ca: root, checkServerIdentity: (_, cert) => checkServerIdentity(name, cert) });
    try { await once(client, "secureConnect"); } finally { client.destroy(); }
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
}

test("NIT-02: one private IPv4 identity survives retries and renewal, with chain constraints on the issuing key", async t => {
  const data = await mkdtemp(join(tmpdir(), "ows-lan-https-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const ip = "192.168.42.7";
  for (const value of ["0.0.0.0", "192.168.42.0/24", "example.com", "172.32.0.1", "::1"]) {
    await assert.rejects(initializeLanHttps(data, value), /private IPv4/);
  }
  assert.deepEqual(await readdir(data), []);
  const [one, two] = await Promise.all([initializeLanHttps(data, ip), initializeLanHttps(data, ip)]);
  assert.deepEqual(one, two);
  await assert.rejects(initializeLanHttps(data, "10.1.2.3"), /different HTTPS address/);
  const read = (name: string) => readFile(join(one.directory, name), "utf8");
  const root = await read("root.pem"), issuer = await read("issuer.pem"), before = await read("server.pem");
  assert.equal(new X509Certificate(root).fingerprint256, one.fingerprint);
  assert.ok(!root.includes("PRIVATE KEY") && !issuer.includes("PRIVATE KEY"));
  assert.deepEqual((await readdir(one.directory)).sort(), ["ip", "issuer-key.pem", "issuer.pem", "root.pem", "server.pem"]);
  if (process.platform !== "win32") assert.equal((await stat(join(one.directory, "issuer-key.pem"))).mode & 0o777, 0o600);
  await verify(before, root, ip);
  await assert.rejects(verify(before, root, "192.168.42.8"), /match|altnames/i);

  // Sign otherwise valid unrelated leaves with the actual retained key. A hostname-only test would miss a broad issuer.
  const signer = createPrivateKey(await read("issuer-key.pem"));
  const leaf = generateKeyPairSync("ec", { namedCurve: "P-256" });
  for (const name of ["192.168.42.8", "elsewhere.example", "elsewhere.invalid", "::1"]) {
    const other = certificate({
      serial: newSerial(), subject: { organization: "Test", common: name }, issuer: { organization: "Open Workspace local HTTPS", common: `OWS issuer ${ip}` },
      publicKey: leaf.publicKey, issuerPublicKey: new X509Certificate(issuer).publicKey, signer, authority: false, names: [name], serverOnly: true,
      notBefore: new Date(Date.now() - 60000), notAfter: new Date(Date.now() + 86400000),
    }) + issuer + leaf.privateKey.export({ type: "pkcs8", format: "pem" });
    await assert.rejects(verify(other, root, name), /subtree violation/);
  }

  await renewLanHttps(data);
  const after = await read("server.pem");
  assert.notEqual(new X509Certificate(before).fingerprint256, new X509Certificate(after).fingerprint256);
  await verify(after, root, ip);
  await assert.rejects(renewLanHttps(data, Date.parse(new X509Certificate(issuer).validTo) + 1), /validity period/);
  assert.equal(await read("server.pem"), after);
  await writeFile(join(one.directory, "ip"), "192.168.42.8");
  await assert.rejects(renewLanHttps(data), /issuer does not match the enrolled address/);
  assert.equal(await read("server.pem"), after);
});
