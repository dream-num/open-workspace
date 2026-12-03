import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createPrivateKey, generateKeyPairSync, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { exportLanRoot } from "../platform/server-core/src/tls/enrollment.ts";
import { certificate, newSerial } from "../platform/server-core/src/tls/certificate.ts";
import { initializeLanHttps, renewLanHttps } from "../platform/server-core/src/tls/lan.ts";

const applePolicy = process.platform === "darwin" && process.argv[2] === "--macos-policy";
if (!applePolicy && process.argv[2] !== "--disposable") throw new Error("This test changes system trust. Use --disposable on a fresh test machine.");
const run = promisify(execFile);
const directory = await mkdtemp(join(tmpdir(), "workspace-desktop-trust-"));
const marker = "Enrolled workspace";
const windows = process.platform === "win32", mac = process.platform === "darwin";
const lan = Object.values(networkInterfaces()).flat().find(entry => entry?.family === "IPv4" && !entry.internal &&
  /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/.test(entry.address));
const address = windows ? lan?.address : "192.168.42.7";
assert.ok(address, "Windows Chrome needs an assigned private test interface");

try {
  const { directory: issued } = await initializeLanHttps(directory, address);
  const read = (file: string) => readFile(join(issued, file), "utf8");
  const root = new X509Certificate(await read("root.pem"));
  const source = join(directory, windows ? "workspace.cer" : "workspace.crt");
  assert.equal(await exportLanRoot(directory, address, source), root.fingerprint256);
  if (mac) {
    const profile = join(directory, "workspace.mobileconfig");
    await exportLanRoot(directory, address, profile);
    await run("/usr/bin/plutil", ["-lint", profile]);
    const payload = await run("/usr/bin/plutil", ["-extract", "PayloadContent.0.PayloadType", "raw", profile]);
    assert.equal(payload.stdout.trim(), "com.apple.security.root");
    const exported = await run("/usr/bin/plutil", ["-extract", "PayloadContent.0.PayloadContent", "raw", profile]);
    assert.deepEqual(Buffer.from(exported.stdout, "base64"), root.raw);
  }
  const issuer = await read("issuer.pem"), signer = createPrivateKey(await read("issuer-key.pem"));
  const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32");

  const certutil = join(system, "certutil.exe");
  const redHat = process.platform === "linux" && await readFile("/etc/os-release", "utf8").then(text => /^ID="?fedora"?$/m.test(text));
  const anchors = redHat ? "/etc/pki/ca-trust/source/anchors" : "/usr/local/share/ca-certificates";
  const installed = join(anchors, "open-workspace-test-" + root.fingerprint256.replaceAll(":", "") + ".crt");
  const refreshLinux = () => redHat ? run("update-ca-trust", ["extract"]) : run("update-ca-certificates", []);
  let policyRoot = false;
  async function enroll(add: boolean) {
    if (applePolicy) { policyRoot = add; return; }
    if (windows) {
      if (add) await run(certutil, ["-addstore", "-f", "Root", source]);
      else await run(certutil, ["-delstore", "Root", root.fingerprint.replaceAll(":", "")]);
    } else if (mac) {
      if (add) await run("/usr/bin/security", ["add-trusted-cert", "-d", "-r", "trustRoot", "-p", "ssl", "-s", address, "-k", "/Library/Keychains/System.keychain", source]);
      else {
        await run("/usr/bin/security", ["remove-trusted-cert", "-d", source]);
        await run("/usr/bin/security", ["delete-certificate", "-Z", root.fingerprint256.replaceAll(":", ""), "/Library/Keychains/System.keychain"]);
      }
    } else if (process.platform === "linux") {
      if (add) { await mkdir(anchors, { recursive: true }); await copyFile(source, installed); }
      else await rm(installed, { force: true });
      await refreshLinux();
    } else throw new Error("Unknown desktop trust store.");
  }
  async function probe(pem: string, name: string, allowed: boolean) {
    if (applePolicy) {
      const leaf = join(directory, "presented.pem");
      await writeFile(leaf, new X509Certificate(pem).toString());
      const args = ["verify-cert", "-L", "-N", "-p", "ssl", "-n", name, "-c", leaf, "-c", join(issued, "issuer.pem")];
      if (policyRoot) args.push("-r", source);
      const checked = run("/usr/bin/security", args);
      if (allowed) await checked;
      else await assert.rejects(checked, (err: Error & { code?: number }) => err.code === 1);
      return;
    }
    const server = createServer({ cert: pem, key: pem }, (_request, response) => response.end(marker));
    server.listen(0, windows && name !== "other.invalid" ? name : "127.0.0.1");
    await once(server, "listening");
    try {
      const target = server.address();
      assert.ok(target && typeof target === "object");
      const host = name.includes(":") ? "[" + name + "]" : name;
      const port = target.port;
      // Schannel curl cannot validate literal IP SANs on some Windows builds. Exercise Chrome with LocalMachine trust.
      if (windows) {
        const { chromium } = createRequire(join(process.env.RUNNER_TEMP ?? tmpdir(), "desktop-trust/package.json"))("playwright-core");
        const browser = await chromium.launch({ channel: "chrome", headless: true,
          args: ["--no-proxy-server", "--host-resolver-rules=MAP other.invalid 127.0.0.1"] });
        try {
          const page = await browser.newPage();
          const navigation = page.goto("https://" + host + ":" + port + "/", { timeout: 15000 });
          if (allowed) { await navigation; assert.equal(await page.locator("body").innerText(), marker); }
          else await assert.rejects(navigation, /net::ERR_CERT_[A-Z_]+/);
        } finally { await browser.close(); }
        return;
      }
      const args = ["--disable", "--noproxy", "*", "--silent", "--show-error", "--max-time", "10",
        "--connect-to", host + ":" + port + ":127.0.0.1:" + port, "https://" + host + ":" + port + "/"];
      if (allowed) assert.equal((await run("/usr/bin/curl", args)).stdout, marker);
      else await assert.rejects(run("/usr/bin/curl", args), (err: Error & { code?: number; stderr?: string }) =>
        err.code === 60 || err.code === 35 && /CERT_|0x800[bB]01|SEC_E_/i.test(err.stderr ?? ""));
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  }
  const original = await read("server.pem");
  await probe(original, address, false);
  console.log(applePolicy ? "Testing macOS SSL policy with an explicit temporary anchor; the system keychain stays untouched." : "Verified refusal before enrollment. Installing the temporary public root.");
  await enroll(true);
  try {
    await probe(original, address, true);
    console.log("System client accepted the enrolled private IPv4 address.");
    const key = generateKeyPairSync("ec", { namedCurve: "P-256" });
    for (const name of [windows ? "127.0.0.1" : "192.168.42.8", "other.invalid", "::1"]) {
      const leaf = certificate({
        serial: newSerial(), subject: { common: name, organization: "Test" },
        issuer: { common: "OWS issuer " + address, organization: "Open Workspace local HTTPS" },
        signer, publicKey: key.publicKey, issuerPublicKey: new X509Certificate(issuer).publicKey,
        authority: false, serverOnly: true, names: [name],
        notBefore: new Date(Date.now() - 60000), notAfter: new Date(Date.now() + 86400000),
      });
      await probe(leaf + issuer + key.privateKey.export({ type: "pkcs8", format: "pem" }), name, false);
      console.log("System client refused the out-of-scope identity", name);
    }
    await renewLanHttps(directory);
    const renewed = await read("server.pem");
    assert.notEqual(new X509Certificate(renewed).fingerprint256, new X509Certificate(original).fingerprint256);
    await probe(renewed, address, true);
  } finally { await enroll(false); }
  await probe(await read("server.pem"), address, false);
  console.log(applePolicy ? "macOS SSL policy accepts the single allowed IPv4 and renewed leaf and rejects unrelated identities. Interactive system enrollment remains separate." : "Desktop trust passed: refused before enrollment, accepted the private IPv4, refused other IPv4, DNS and IPv6 identities, accepted renewal, and refused after removal.");
} finally { await rm(directory, { recursive: true, force: true }); }
