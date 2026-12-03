import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const version = "4.32.0";
const archives: Record<string, [number, string]> = {
  linux_amd64: [19895185, "304c9622cb413e894e0b5c683bda37e23736977c229314384640d8c986e3f330"],
  linux_arm64: [18006646, "dfc5372d90bf0e019de7c87dc02378bdb3cdc19db917514a2914326683833bfc"],
  darwin_amd64: [20488778, "95294a2d61b6490b48f0131f3099c63b328689ff64dc1203b3cdb53e8964bf85"],
  darwin_arm64: [19076524, "9f27d84c511b5d1d9b2e8fe11cca5e48afab86a0e6d1e1b7964bd8b2d1f88b5c"],
  windows_amd64: [20418866, "229715d4b2dbe58b58508e6b3f5c8b2d8a9d8f73300237a5098f92088ce8f333"],
  windows_arm64: [18160127, "502321886bb662e987fe19f9aeb76d45ad1161a5b478a7d90e75606ed91a94cf"],
};
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
export async function privateFile(path: string, contents: string) {
  const next = path + "." + randomUUID();
  try {
    await writeFile(next, contents, { flag: "wx", mode: 0o600 });
    await rename(next, path);
  } finally { await rm(next, { force: true }); }
}
export interface DnsProfile {
  domain: string; email: string; provider: "cloudflare" | "alidns"; port: number; account: string; credential: string;
}

/** The release and archive member are fixed. Only the opted-in host downloads the external client's executable. */
async function installClient(dir: string, signal: AbortSignal) {
  const windows = process.platform === "win32", executable = windows ? "lego.exe" : "lego";
  const target = (windows ? "windows" : process.platform) + "_" + (process.arch === "x64" ? "amd64" : process.arch);
  const metadata = archives[target];
  if (!metadata) throw new Error("unsupportedHost");
  const binary = join(dir, "lego-" + version + (windows ? ".exe" : ""));
  try { await stat(binary); return binary; } catch (error) { if (!missing(error)) throw error; }
  const name = "lego_v" + version + "_" + target + (windows ? ".zip" : ".tar.gz");
  const temp = await mkdtemp(join(dir, "download-"));
  try {
    const result = await fetch("https://github.com/go-acme/lego/releases/download/v" + version + "/" + name,
      { signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]) });
    if (!result.ok || !result.body) throw new Error("clientUnavailable");
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of result.body as unknown as AsyncIterable<Uint8Array>) {
      size += part.byteLength;
      if (size > metadata[0]) throw new Error("clientUnavailable");
      parts.push(part);
    }
    const bytes = Buffer.concat(parts);
    if (size !== metadata[0] || createHash("sha256").update(bytes).digest("hex") !== metadata[1]) throw new Error("clientUnavailable");
    await writeFile(join(temp, name), bytes, { mode: 0o600 });
    await exec("tar", ["-xf", join(temp, name), "-C", temp, executable, "LICENSE"], { timeout: 45_000, signal, windowsHide: true });
    await chmod(join(temp, executable), 0o700);
    await rename(join(temp, "LICENSE"), join(dir, "lego-" + version + "-LICENSE"));
    await rename(join(temp, executable), binary);
    return binary;
  } catch { throw new Error("clientUnavailable"); }
  finally { await rm(temp, { recursive: true, force: true }); }
}

/** Staging and production use separate accounts and certificate directories. Secrets travel only in the child environment. */
export async function issueDnsCertificate(dir: string, profile: DnsProfile, staging: boolean, signal: AbortSignal) {
  const binary = await installClient(dir, signal);
  const state = join(dir, staging ? "staging" : "production");
  await mkdir(state, { recursive: true, mode: 0o700 });
  const path = join(state, "certificates", profile.domain);
  const exists = await stat(path + ".json").then(() => true, error => { if (missing(error)) return false; throw error; });
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "SystemRoot", "SYSTEMROOT", "HOME", "TMPDIR", "TEMP", "TMP", "HTTPS_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (profile.provider === "cloudflare") env.CF_DNS_API_TOKEN = profile.credential;
  else { env.ALICLOUD_ACCESS_KEY = profile.account; env.ALICLOUD_SECRET_KEY = profile.credential; }
  const ca = staging ? "https://acme-staging-v02.api.letsencrypt.org/directory" : "https://acme-v02.api.letsencrypt.org/directory";
  const args = ["--accept-tos", "--email", profile.email, "--server", ca, "--dns", profile.provider, "--domains", profile.domain, "--path", state,
    ...(exists ? ["renew", "--days", staging ? "365" : "30"] : ["run"])];
  try {
    await exec(binary, args, { env, timeout: 10 * 60_000, signal, windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
    const chain = await readFile(path + ".crt", "utf8"), key = await readFile(path + ".key", "utf8");
    return chain.trimEnd() + "\n" + key.trimEnd() + "\n";
  } catch { throw new Error("challengeFailed"); }
}
