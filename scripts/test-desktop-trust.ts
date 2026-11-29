import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createPrivateKey, generateKeyPairSync, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { certificate, newSerial } from "../platform/server-core/src/tls/certificate.ts";
import { initializeLanHttps, renewLanHttps } from "../platform/server-core/src/tls/lan.ts";

if (process.argv[2] !== "--disposable") throw new Error("This test changes system trust. Use --disposable on a fresh test machine.");
const run = promisify(execFile);
const directory = await mkdtemp(join(tmpdir(), "workspace-desktop-trust-"));
const address = "192.168.42.7";
const marker = "Enrolled workspace";
const windows = process.platform === "win32", mac = process.platform === "darwin";

try {
  const { directory: issued } = await initializeLanHttps(directory, address);
  const read = (file: string) => readFile(join(issued, file), "utf8");
  const root = new X509Certificate(await read("root.pem"));
  const source = join(issued, windows ? "public.cer" : "root.pem");
  if (windows) await writeFile(source, root.raw);
  const issuer = await read("issuer.pem"), signer = createPrivateKey(await read("issuer-key.pem"));
  const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const curl = windows ? join(system, "curl.exe") : "/usr/bin/curl";
  const powershell = join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
  const shell = (script: string) => run(powershell, ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; " + script], {
    env: { ...process.env, OWS_TEST_ANCHOR: source, OWS_TEST_THUMBPRINT: root.fingerprint.replaceAll(":", "") },
  });
  const redHat = process.platform === "linux" && await readFile("/etc/os-release", "utf8").then(text => /^ID="?fedora"?$/m.test(text));
  const anchors = redHat ? "/etc/pki/ca-trust/source/anchors" : "/usr/local/share/ca-certificates";
  const installed = join(anchors, "open-workspace-test-" + root.fingerprint256.replaceAll(":", "") + ".crt");
  const refreshLinux = () => redHat ? run("update-ca-trust", ["extract"]) : run("update-ca-certificates", []);
  async function enroll(add: boolean) {
    if (windows) {
      if (add) await shell("Import-Certificate -FilePath $env:OWS_TEST_ANCHOR -CertStoreLocation Cert:\\LocalMachine\\Root | Out-Null");
      else await shell("Remove-Item -LiteralPath ('Cert:\\LocalMachine\\Root\\' + $env:OWS_TEST_THUMBPRINT)");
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
    const server = createServer({ cert: pem, key: pem }, (_request, response) => response.end(marker));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const target = server.address();
      assert.ok(target && typeof target === "object");
      const host = name.includes(":") ? "[" + name + "]" : name;
      const port = target.port;
      const args = ["--disable", "--noproxy", "*", "--silent", "--show-error", "--max-time", "10",
        "--connect-to", host + ":" + port + ":127.0.0.1:" + port, "https://" + host + ":" + port + "/"];
      if (allowed) assert.equal((await run(curl, args)).stdout, marker);
      else await assert.rejects(run(curl, args), (err: Error & { code?: number; stderr?: string }) =>
        err.code === 60 || err.code === 35 && /CERT_|0x800[bB]01|SEC_E_/i.test(err.stderr ?? ""));
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  }
  const original = await read("server.pem");
  await probe(original, address, false);
  try {
    await enroll(true);
    await probe(original, address, true);
    console.log("System client accepted the enrolled private IPv4 address.");
    const key = generateKeyPairSync("ec", { namedCurve: "P-256" });
    for (const name of ["192.168.42.8", "other.invalid", "::1"]) {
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
  console.log("Desktop trust passed: refused before enrollment, accepted the private IPv4, refused other IPv4, DNS and IPv6 identities, accepted renewal, and refused after removal.");
} finally { await rm(directory, { recursive: true, force: true }); }
