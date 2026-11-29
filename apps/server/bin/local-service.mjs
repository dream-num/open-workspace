import { execFile, fork } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { once } from "node:events";
import { installModelAssets } from "./llm-assets.mjs";
import { installSpeechAssets } from "./speech-assets.mjs";

const execute = promisify(execFile);
const workerName = process.platform === "win32" ? "mediasoup-worker.exe" : "mediasoup-worker";
export const localServices = {
  llm: { port: 3060, prefix: "WORKSPACE_LLM" },
  speech: { port: 3050, prefix: "WORKSPACE_SPEECH" },
  recorder: { port: 3040, url: "recording.recorderUrl", secret: "recording.recorderSecret", prefix: "WORKSPACE_RECORDING" },
  media: { port: 3030, url: "rtc.mediaUrl", secret: "rtc.mediaSecret", prefix: "WORKSPACE_RTC_MEDIA" },
};

async function digest(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** Install only the known files, including notices, from a trusted release without requiring npm on the host. */
export async function installLocalService({ data, role, archive, version, worker, assets }) {
  if (!archive) throw new Error("Select the " + role + " package for this release with --package FILE.tgz.");
  if (role === "media" && !worker) throw new Error("Select the matching native mediasoup worker with --worker FILE.");
  if (role === "llm" && !assets) throw new Error("Select the directory containing the chosen offline GGUF models using --assets DIRECTORY.");
  if (role === "speech" && !assets) throw new Error("Select the directory with the pinned speech runtime and model using --assets DIRECTORY.");
  const releases = join(data, "services", role, "releases");
  await mkdir(releases, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(releases, ".install-"));
  try {
    const source = join(stage, "package.tgz");
    await copyFile(resolve(archive), source);
    const entry = role + ".mjs";
    const args = ["-xOzf", source];
    const { stdout } = await execute("tar", [...args, "package/package.json"], { encoding: "utf8" });
    const manifest = JSON.parse(stdout);
    const deps = Object.keys(manifest.dependencies ?? {});
    const runtime = { speech: "sherpa-onnx-node", llm: "node-llama-cpp" }[role];
    const expectedDependencies = runtime ? deps.length === 1 && deps[0] === runtime &&
      manifest.dependencies[runtime] === manifest.openWorkspace?.[role]?.version : !deps.length;
    if (manifest.name !== "@open-workspace/" + role + "-service" || manifest.version !== version ||
        manifest.bin?.["open-workspace-" + role] !== "./" + entry || !expectedDependencies ||
        (role === "media" && !manifest.openWorkspace?.mediaWorkerVersion)) {
      throw new Error("Choose the self-contained Open Workspace " + role + " package for version " + version + ".");
    }
    const files = role === "media" || role === "llm" ? [entry, "third-party-licenses.txt"] : [entry];
    for (const file of files) {
      const { stdout: contents } = await execute("tar", [...args, "package/" + file], { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 });
      await writeFile(join(stage, file), contents, { mode: 0o600 });
    }
    if (role === "media") {
      await copyFile(resolve(worker), join(stage, workerName));
      await chmod(join(stage, workerName), 0o700);
      try {
        await execute(process.execPath, [join(stage, entry), "--check-worker"], {
          cwd: stage, env: { SYSTEMROOT: process.env.SystemRoot ?? process.env.SYSTEMROOT, MEDIASOUP_WORKER_BIN: join(stage, workerName) },
          timeout: 30_000, killSignal: "SIGKILL",
        });
      } catch {
        throw new Error("Select a working mediasoup " + manifest.openWorkspace.mediaWorkerVersion + " worker for this host.");
      }
      files.push(workerName);
    }
    if (role === "llm") {
      files.push(...await installModelAssets(stage, source, assets, manifest.openWorkspace.llm));
      // The same version can be reinstalled only with the same host binding and selected model set.
      await writeFile(join(stage, "model-release.json"), JSON.stringify({ archive: await digest(source), weights: files.filter(file => file.startsWith("model/")) }));
      files.push("model-release.json");
    }
    if (role === "speech") {
      files.push(...await installSpeechAssets(stage, assets, manifest));
      const environment = { PATH: process.env.PATH, SYSTEMROOT: process.env.SystemRoot ?? process.env.SYSTEMROOT,
        WORKSPACE_SPEECH_MODEL_DIRECTORY: join(stage, "model") };
      await execute(process.env.WORKSPACE_FFMPEG || "ffmpeg", ["-version"], { env: environment, timeout: 5000 });
      await execute(process.execPath, [join(stage, entry), "--check-model"], { cwd: stage, env: environment, timeout: 30_000 });
    }
    await rm(source);
    const destination = join(releases, version);
    try {
      await rename(stage, destination);
    } catch (error) {
      if (!["ENOTEMPTY", "EEXIST", "EPERM"].includes(error.code)) throw error;
      for (const file of files) {
        if (await digest(join(stage, file)) !== await digest(join(destination, file))) {
          throw new Error("The installed " + role + " for this version differs from the selected package.");
        }
      }
    }
    return join(destination, entry);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

/** Only the settings needed by this service reach its child. Workspace store credentials stay in the parent. */
export function localServiceSecret(file, role) {
  return createHmac("sha256", file.privateKey).update("Open Workspace local " + role + " RPC").digest("base64url");
}

export async function startLocalService({ data, role, version, membership, heartbeatMs, env }) {
  const dir = join(data, "services", role);
  const release = join(dir, "releases", version);
  const { file } = membership;
  const port = Number(file.address.split(":")[1]);
  const secret = localServiceSecret(file, role);
  const prefix = localServices[role].prefix;
  const allowed = role === "llm" ? undefined : role === "speech" ? /^WORKSPACE_FFMPEG$/ : role === "media" ? /^WORKSPACE_RTC_(?:WORKERS|LISTEN_IP|ANNOUNCED_ADDRESS|PORTS|EXIT_ADDRESSES|CONSUMERS_PER_WORKER|SINGLE_ROUTER_RECEIVERS)$/ :
    /^WORKSPACE_(?:RECORDING_(?:PORTS|SEGMENT_SECONDS|SESSIONS|TRACKS)|FFMPEG|FFPROBE)$/;
  const childEnv = { HOST: "127.0.0.1", PORT: String(port), [prefix + "_SECRET"]: secret };
  for (const [key, value] of Object.entries(env)) {
    if (["PATH", "HOME", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG"].includes(key.toUpperCase()) || allowed?.test(key)) childEnv[key] = value;
  }
  if (role === "media") {
    childEnv.WORKSPACE_RTC_NODE = file.node;
    childEnv.MEDIASOUP_WORKER_BIN = join(release, workerName);
  } else if (role === "llm") childEnv.WORKSPACE_LLM_DIRECTORY = join(release, "model");
  else if (role === "speech") childEnv.WORKSPACE_SPEECH_MODEL_DIRECTORY = join(release, "model");
  else childEnv.WORKSPACE_RECORDING_DIRECTORY = join(dir, "sessions");
  const child = fork(join(release, role + ".mjs"), [], { cwd: dir, env: childEnv, execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
  let timer;
  let check;
  const stop = () => child.kill();
  process.once("exit", stop);
  const stopped = new Promise(resolveExit => child.once("close", resolveExit)).then(async () => {
    clearInterval(timer);
    process.off("exit", stop);
    await check;
    await membership.close();
  });
  try {
    const ready = once(child, "message", { signal: AbortSignal.timeout(30_000) });
    const [message] = await Promise.race([ready, stopped.then(() => { throw new Error("The local " + role + " exited before opening its port."); })]);
    if (message !== "ready" || !await membership.heartbeat()) throw new Error("The local " + role + " could not start with its enrolled identity.");
    timer = setInterval(() => {
      if (check) return;
      check = membership.heartbeat().then(active => { if (!active) stop(); }, stop).finally(() => { check = undefined; });
    }, heartbeatMs);
    timer.unref();
    if (role === "speech" || role === "llm") {
      // Only deployment administrators configure a model connection. Give the operator its key locally.
      const staging = await mkdtemp(join(dir, ".connection-"));
      try {
        const keyFile = join(staging, "provider.key");
        await writeFile(keyFile, secret, { mode: 0o600 });
        await rename(keyFile, join(dir, "provider.key"));
      } finally { await rm(staging, { recursive: true, force: true }); }
    } else {
      env[prefix + "_URL"] = "http://127.0.0.1:" + port;
      env[prefix + "_SECRET"] = secret;
    }
    return { stop, stopped };
  } catch (error) {
    stop();
    await stopped;
    throw error;
  }
}
