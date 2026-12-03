import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { initializeLanHttps } from "../platform/server-core/src/tls/lan.ts";
import { exportLanRoot, isEnrollmentHost, openLanEnrollment } from "../platform/server-core/src/tls/enrollment.ts";

test("NIT-02: device enrollment exports only the checked public root and preserves existing files", async t => {
  const data = await mkdtemp(join(tmpdir(), "workspace-enrollment-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const ip = "192.168.42.7";
  const { directory, fingerprint } = await initializeLanHttps(data, ip);
  const root = new X509Certificate(await readFile(join(directory, "root.pem")));
  for (const suffix of ["cer", "crt", "mobileconfig"]) {
    const out = join(data, "workspace." + suffix);
    assert.equal(await exportLanRoot(data, ip, out), fingerprint);
    const actual = await readFile(out);
    if (suffix === "mobileconfig") {
      assert.match(actual.toString(), /<key>PayloadScope<\/key><string>System<\/string>/);
      assert.equal(actual.toString().match(/<data>/g)?.length, 1);
      assert.deepEqual(Buffer.from(/<data>([^<]+)<\/data>/.exec(actual.toString())[1], "base64"), root.raw);
      assert.ok(actual.includes(Buffer.from(fingerprint)));
    } else assert.deepEqual(actual, suffix === "cer" ? root.raw : Buffer.from(root.toString()));
    await assert.rejects(exportLanRoot(data, ip, out), { code: "EEXIST" });
    assert.deepEqual(await readFile(out), actual);
  }
  await assert.rejects(exportLanRoot(data, ip, join(data, "unsupported")), /Choose a/);
  const other = await initializeLanHttps(join(data, "other"), ip);
  await writeFile(join(directory, "root.pem"), await readFile(join(other.directory, "root.pem")));
  await assert.rejects(exportLanRoot(data, ip, join(data, "other.crt")), /do not match/);
});

test("an enrollment URL accepts the enrolled literal host with the default HTTP port omitted", async () => {
  const ip = "192.168.1.2";
  assert.equal(isEnrollmentHost(new URL("http://" + ip + ":80/file").host, ip, 80), true);
  assert.equal(isEnrollmentHost(ip + ":80", ip, 80), true);
  assert.equal(isEnrollmentHost(ip, ip, 8080), false);
  assert.equal(isEnrollmentHost("other.example:80", ip, 80), false);
});

test("NIT-02: QR enrollment serves one public file at the enrolled private address", async t => {
  const { networkInterfaces } = await import("node:os");
  const { once } = await import("node:events");
  const { shareLanEnrollment } = await import("../apps/server/bin/lan-code.mjs");
  const ip = Object.values(networkInterfaces()).flat().find(entry => entry?.family === "IPv4" &&
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(entry.address))?.address;
  if (!ip) { t.skip("No private IPv4 interface on this host."); return; }
  const data = await mkdtemp(join(tmpdir(), "workspace-qr-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const { fingerprint } = await initializeLanHttps(data, ip);
  const out = join(data, "enroll.svg");
  const transfer = await shareLanEnrollment(data, ip, { out }, openLanEnrollment);
  t.after(() => transfer.server.close());
  assert.equal(transfer.fingerprint, fingerprint);
  assert.match(await readFile(out, "utf8"), /<svg/);
  assert.equal(new URL(transfer.url).hostname, ip);
  await assert.rejects(shareLanEnrollment(data, ip, { out }, openLanEnrollment), { code: "EEXIST" });
  const base = new URL(transfer.url).origin;
  assert.equal((await fetch(base + "/root.key")).status, 404);
  assert.equal((await fetch(transfer.url, { method: "POST" })).status, 404);
  const head = await fetch(transfer.url, { method: "HEAD" });
  assert.equal(head.headers.get("content-type"), "application/pkix-cert");
  assert.equal(await head.text(), "");
  const stopped = once(transfer.server, "close");
  const response = await fetch(transfer.url);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(new X509Certificate(Buffer.from(await response.arrayBuffer())).fingerprint256, fingerprint);
  await stopped;
  await assert.rejects(fetch(transfer.url));
});
