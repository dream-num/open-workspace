import { execFile, spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, copyFile, link, mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { getCACertificates } from "node:tls";
import { promisify } from "node:util";
import { createZstdDecompress } from "node:zlib";

const execute = promisify(execFile);
const release = "v2.0.0-assets";
const builds = {
  x64: { name: "x86_64-v1", size: 43049790, archive: "1e4df9d39b6a62d4c98fd8732c57525b03e4c61654df1d2b7cfb61da9af97a0d", binary: "1014a57a5df4d081023b379b5e13f741634999545cab31169b840cee490d4b02" },
  arm64: { name: "aarch64-v8", size: 42328149, archive: "4a2b885d492817bcee21fcc43f8053384d9e6a9af3245faac679fa9612e40444", binary: "74bd1ef6ba7201c0274bf05d59a744bc1d31f3f40f90b3c1dfe9afce9e570f6a" },
};

async function digest(path) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest("hex");
}

const executable = data => join(data, "services", "chat", release, "tuwunel");

/** The release can be carried into an offline installation. Its executable is shared, each organization's data is private. */
export async function installChat({ data, archive, platform = process.platform, arch = process.arch, fetcher = fetch }) {
  const build = builds[arch];
  if (platform !== "linux" || !build) throw new Error("Managed chat requires Linux x64 or ARM64. Connect an existing private homeserver in Admin on this platform.");
  const directory = join(data, "services", "chat", release);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const binary = executable(data);
  if (!archive) {
    try {
      if (await digest(binary) !== build.binary) throw new Error("The installed Tuwunel executable differs from the pinned release.");
      return;
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const stage = await mkdtemp(join(directory, ".install-"));
  try {
    const compressed = join(stage, "release.zst");
    if (archive) {
      if ((await stat(archive)).size !== build.size) throw new Error("The selected Tuwunel archive has the wrong size.");
      await copyFile(archive, compressed);
    } else {
      const name = release + "-release-default-" + build.name + "-linux-gnu-tuwunel.zst";
      const response = await fetcher("https://github.com/matrix-construct/tuwunel/releases/download/" + release + "/" + name, { signal: AbortSignal.timeout(300_000) });
      if (!response.ok || !response.body) throw new Error("Could not download Tuwunel " + release + ". Supply its pinned archive with --archive FILE.zst.");
      let bytes = 0;
      const limit = new Transform({ transform(chunk, _encoding, done) {
        bytes += chunk.length;
        done(bytes > build.size ? new Error("The Tuwunel download exceeds the pinned archive size.") : null, chunk);
      } });
      await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(compressed, { mode: 0o600 }));
    }
    if (await digest(compressed) !== build.archive) throw new Error("The Tuwunel archive did not match the published checksum.");
    const ready = join(stage, "tuwunel");
    await pipeline(createReadStream(compressed), createZstdDecompress(), createWriteStream(ready, { mode: 0o600 }));
    if (await digest(ready) !== build.binary) throw new Error("The unpacked Tuwunel executable differs from the qualified release.");
    await chmod(ready, 0o700);
    // Detect missing runtime libraries and the parent-death signal utility before admitting any node.
    await execute("setpriv", ["--pdeathsig", "TERM", ready, "--version"], { env: { PATH: process.env.PATH }, timeout: 10_000 });
    try { await link(ready, binary); } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (await digest(binary) !== build.binary) throw new Error("The installed Tuwunel executable differs from the pinned release.");
    }
  } finally { await rm(stage, { recursive: true, force: true }); }
}

function probeToken(chat) {
  const part = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const payload = part({ alg: "HS256", typ: "JWT" }) + "." + part({ sub: "open-workspace-host", iss: chat.issuer, aud: chat.audience, exp: Math.floor(Date.now() / 1000) + 30 });
  return payload + "." + createHmac("sha256", chat.jwtKey).update(payload).digest("base64url");
}

/** Confirm the authenticated server identity before the workspace admits connections for this organization. */
async function waitForChat(chat, signal) {
  while (!signal.aborted) {
    try {
      const response = await fetch(chat.url + "/_matrix/client/v3/login", { method: "POST", headers: { "content-type": "application/json" },
        redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
        body: JSON.stringify({ type: "org.matrix.login.jwt", token: probeToken(chat), device_id: "OWS_HOST" }) });
      if (response.ok && (await response.json()).user_id === "@open-workspace-host:" + chat.serverName) return;
    } catch { /* The native listener may still be opening its database. */ }
    await delay(150, undefined, { signal });
  }
  signal.throwIfAborted();
}

async function nativeTrust(home, env) {
  if (env.SSL_CERT_FILE || env.SSL_CERT_DIR) return {
    ...(env.SSL_CERT_FILE && { SSL_CERT_FILE: env.SSL_CERT_FILE }),
    ...(env.SSL_CERT_DIR && { SSL_CERT_DIR: env.SSL_CERT_DIR }),
  };
  if (getCACertificates("system").length) return {};
  // The native homeserver initializes TLS even for its private loopback listener.
  const certificates = getCACertificates("default");
  if (!certificates.length) throw new Error("Configure a trusted CA bundle for the private Chat homeserver.");
  const bundle = join(home, "tls-roots.pem");
  const stage = await mkdtemp(join(home, ".tls-roots-"));
  try {
    const file = join(stage, "roots.pem");
    await writeFile(file, certificates.join("\n") + "\n", { mode: 0o600 });
    await rename(file, bundle);
  } finally { await rm(stage, { recursive: true, force: true }); }
  return { SSL_CERT_FILE: bundle };
}

export async function startChat({ data, membership, heartbeatMs, env }) {
  const { chat, file } = membership;
  const close = new AbortController();
  const port = file.address.split(":")[1];
  const home = chat.directory;
  const trust = await nativeTrust(home, env).catch(async error => {
    await membership.close();
    throw error;
  });
  const native = {
    PATH: env.PATH, ...trust, TUWUNEL_SERVER_NAME: chat.serverName, TUWUNEL_DATABASE_PATH: join(home, "database"),
    TUWUNEL_HTTP__LISTEN__ADDRESS: '["127.0.0.1"]', TUWUNEL_HTTP__LISTEN__PORT: port,
    TUWUNEL_FEDERATION__ENABLE: "false", TUWUNEL_REGISTRATION__ENABLE: "false", TUWUNEL_JWT__ENABLE: "true",
    TUWUNEL_JWT__KEY: chat.jwtKey, TUWUNEL_JWT__ISSUER: JSON.stringify([chat.issuer]), TUWUNEL_JWT__AUDIENCE: JSON.stringify([chat.audience]),
    TUWUNEL_JWT__REQUIRE_EXP: "true",
  };
  // Linux closes the native worker even if the parent is killed before Node's exit hooks run.
  const child = spawn("setpriv", ["--pdeathsig", "TERM", executable(data)], { cwd: home, env: native, stdio: "ignore" });
  let timer, check, force;
  const stop = () => {
    child.kill("SIGTERM");
    force ??= setTimeout(() => child.kill("SIGKILL"), 15_000).unref();
  };
  const onExit = () => child.kill("SIGTERM");
  process.once("exit", onExit);
  const stopped = new Promise(resolve => {
    child.once("error", () => close.abort());
    child.once("close", resolve);
  }).then(async () => {
    close.abort();
    clearInterval(timer);
    clearTimeout(force);
    process.off("exit", onExit);
    await check;
    await membership.close();
  });
  try {
    const signal = AbortSignal.any([close.signal, AbortSignal.timeout(60_000)]);
    await waitForChat(chat, signal);
    if (!await membership.heartbeat()) throw new Error("This Chat node no longer has an active membership.");
    timer = setInterval(() => {
      if (!check) check = membership.heartbeat().then(active => { if (!active) stop(); }, stop).finally(() => { check = undefined; });
    }, heartbeatMs);
    timer.unref();
    return { stop, stopped };
  } catch {
    stop();
    await stopped;
    throw new Error("The private Chat homeserver could not start with its enrolled identity. Check the local port, release and system libraries.");
  }
}
