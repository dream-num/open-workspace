import assert from "node:assert/strict";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { createServer } from "node:http";
import { get } from "node:https";
import { once } from "node:events";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readConfig } from "@open-workspace/server-core/config";
import { setTimeout as delay } from "node:timers/promises";
import { initializeLanHttps, renewLanHttps } from "@open-workspace/server-core/tls/lan";
import { localCertificates } from "./lan-certificate.ts";
import { prepareLanListener } from "./lan-https.ts";

test("BP1-002: a single-machine TLS listener announces the enrolled IP and keeps the account backend private", async t => {
  const data = await mkdtemp(join(tmpdir(), "workspace-lan-listener-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const config = readConfig({ WORKSPACE_DATA: data, WORKSPACE_AUTH: "accounts", PORT: "3443" });
  await initializeLanHttps(data, "10.23.4.5");
  assert.equal((await prepareLanListener(config)).origin, "https://10.23.4.5:3443");
  await prepareLanListener(config, "https://10.23.4.5:3443/");
  await assert.rejects(prepareLanListener(config, "http://10.23.4.5:3443"), /WORKSPACE_URL/);
  await assert.rejects(prepareLanListener({ ...config, auth: "local" }), /accounts/);
  await assert.rejects(prepareLanListener({ ...config, host: "0.0.0.0" }), /loopback/);
  await assert.rejects(prepareLanListener({ ...config, worker: "only" }), /single machine/);
  await assert.rejects(prepareLanListener({ ...config, port: 0 }), /fixed TCP port/);
});

const day = 86_400_000;
test("BP1-002: renewal uses the enrolled issuer, retains a valid leaf on failure and retries after repair", async t => {
  const data = await mkdtemp(join(tmpdir(), "workspace-lan-renewal-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const ip = "192.168.1.23", start = Date.now() - 80 * day;
  const { directory } = await initializeLanHttps(data, ip, start);
  const certificates = await localCertificates(data, ip);
  const first = await certificates.current(start + day);
  await rename(join(directory, "issuer-key.pem"), join(directory, "offline-key.pem"));
  const fallback = await certificates.current(start + 70 * day);
  assert.ok("warning" in fallback);
  assert.equal(fallback.cert.fingerprint256, first.cert.fingerprint256);
  await assert.rejects(certificates.current(start + 95 * day), /expired/);
  assert.deepEqual(await readFile(join(directory, "server.pem")), first.bytes);
  await rename(join(directory, "offline-key.pem"), join(directory, "issuer-key.pem"));
  const renewed = await certificates.current(start + 95 * day);
  assert.notEqual(renewed.cert.fingerprint256, first.cert.fingerprint256);
  const issuer = new X509Certificate(await readFile(join(directory, "issuer.pem")));
  assert.ok(renewed.cert.verify(issuer.publicKey));
  assert.equal(renewed.cert.checkIP(ip), ip);
  assert.equal((await certificates.current(start + 96 * day)).cert.fingerprint256, renewed.cert.fingerprint256);
});

const address = Object.values(networkInterfaces()).flat().find(entry => entry?.family === "IPv4" && !entry.internal &&
  /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/.test(entry.address))?.address;
test("BP1-002: fresh TLS connections use renewed certificates on the running private-IP listener", { skip: !address }, async t => {
  const ip = address!, data = await mkdtemp(join(tmpdir(), "workspace-lan-live-renewal-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const { directory } = await initializeLanHttps(data, ip, Date.now() - 70 * day);
  const pem = join(directory, "server.pem");
  const due = await readFile(pem);
  const ca = await readFile(join(directory, "root.pem"));
  const backend = createServer((_request, response) => response.end("workspace"));
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  t.after(() => new Promise<void>(resolve => { backend.close(() => resolve()); backend.closeAllConnections(); }));
  const binding = backend.address();
  assert.ok(binding && typeof binding === "object");
  const config = readConfig({ WORKSPACE_DATA: data, WORKSPACE_AUTH: "accounts", PORT: String(binding.port) });
  const service = await (await prepareLanListener(config)).listen();
  t.after(() => service.close(0));
  const handshake = () => new Promise<string>((resolve, reject) => {
    const request = get({ host: ip, port: binding.port, path: "/", agent: false, ca, signal: AbortSignal.timeout(3000) }, response => {
      const tls = response.socket as import("node:tls").TLSSocket;
      const identity = tls.getPeerCertificate().fingerprint256;
      response.resume().once("end", () => response.statusCode === 200 ? resolve(identity) : reject(new Error("The backend became unavailable.")));
    });
    request.once("error", reject);
  });
  const first = await handshake();
  assert.notEqual(first, new X509Certificate(due).fingerprint256);
  await renewLanHttps(data);
  const next = new X509Certificate(await readFile(pem)).fingerprint256;
  assert.notEqual(first, next);
  async function waitFor(expected: (leaf: string) => boolean) {
    const deadline = Date.now() + 5000;
    let leaf = await handshake();
    while (!expected(leaf) && Date.now() < deadline) { await delay(35); leaf = await handshake(); }
    assert.ok(expected(leaf));
  }
  await waitFor(value => value === next);
  const later = join(data, "short-chain");
  const { directory: other } = await initializeLanHttps(later, ip);
  const replacement = await readFile(join(other, "issuer.pem"));
  await renewLanHttps(data);
  const full = await readFile(pem);
  const leaf = new X509Certificate(full);
  const key = createPrivateKey(full).export({ type: "pkcs8", format: "pem" });
  // Clients only know the enrolled root. Both missing and unrelated intermediates must leave a usable chain.
  for (const extra of ["", replacement.toString()]) {
    const incomplete = leaf.toString() + extra + key;
    await writeFile(join(directory, ".replacement"), incomplete);
    await rename(join(directory, ".replacement"), pem);
    const normalized = await (await localCertificates(data, ip)).current();
    assert.deepEqual(normalized.bytes, full);
    await waitFor(value => value === leaf.fingerprint256);
  }
  let observed!: () => void;
  const failed = new Promise<void>(resolve => { observed = resolve; });
  t.mock.method(console, "warn", (message: string) => { if (message.includes("could not reload")) observed(); });
  await writeFile(join(directory, ".invalid"), "invalid certificate bundle");
  await rename(join(directory, ".invalid"), pem);
  await Promise.race([failed, delay(5000, undefined, { ref: false }).then(() => assert.fail("The invalid bundle was not observed."))]);
  assert.equal(await handshake(), leaf.fingerprint256);
  await writeFile(join(directory, ".earlier"), due);
  await rename(join(directory, ".earlier"), pem);
  await waitFor(value => value !== leaf.fingerprint256 && value !== new X509Certificate(due).fingerprint256);
});
