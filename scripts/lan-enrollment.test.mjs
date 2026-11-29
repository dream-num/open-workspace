import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { initializeLanHttps } from "../platform/server-core/src/tls/lan.ts";
import { exportLanRoot } from "../apps/server/bin/lan-enrollment.mjs";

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
