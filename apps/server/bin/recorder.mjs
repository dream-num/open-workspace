import { execFile, fork } from "node:child_process";
import { createHmac } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { once } from "node:events";

const extract = promisify(execFile);
const name = "@open-workspace/recorder-service";

/** The private recorder tarball contains its entire runtime. Read just its two known files, even on machines without npm. */
export async function installRecorder(data, archive, version) {
  if (!archive) throw new Error("Select the recorder package for this release with --package FILE.tgz.");
  const directory = join(data, "services", "recorder");
  const releases = join(directory, "releases");
  await mkdir(releases, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(releases, ".install-"));
  try {
    const source = join(stage, "package.tgz");
    await copyFile(resolve(archive), source);
    const args = ["-xOzf", source];
    const { stdout } = await extract("tar", [...args, "package/package.json"], { encoding: "utf8" });
    const manifest = JSON.parse(stdout);
    if (manifest.name !== name || manifest.version !== version || manifest.bin?.["open-workspace-recorder"] !== "./recorder.mjs" ||
        Object.keys(manifest.dependencies ?? {}).length) {
      throw new Error("Choose the self-contained Open Workspace recorder package for version " + version + ".");
    }
    const { stdout: program } = await extract("tar", [...args, "package/recorder.mjs"], { encoding: "buffer" });
    await rm(source);
    await writeFile(join(stage, "recorder.mjs"), program, { mode: 0o600 });
    const destination = join(releases, version);
    try {
      await rename(stage, destination);
    } catch (error) {
      if (!["ENOTEMPTY", "EEXIST", "EPERM"].includes(error.code)) throw error;
      // A retried or simultaneous installation may have put this exact release in place.
      if (!program.equals(await readFile(join(destination, "recorder.mjs")))) {
        throw new Error("The installed recorder for this version differs from the selected package.");
      }
    }
    return join(destination, "recorder.mjs");
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}


/** The child gets the recorder settings and a role-specific secret. Store credentials stay with the workspace. */
export async function startLocalRecorder({ data, version, membership, heartbeatMs, env }) {
  const dir = join(data, "services", "recorder");
  const { file } = membership;
  const port = Number(file.address.split(":")[1]);
  const secret = createHmac("sha256", file.privateKey).update("Open Workspace local recorder RPC").digest("base64url");
  const childEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (["PATH", "HOME", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG"].includes(key.toUpperCase()) ||
        /^WORKSPACE_(?:RECORDING_(?:PORTS|SEGMENT_SECONDS|SESSIONS|TRACKS)|FFMPEG|FFPROBE)$/.test(key)) childEnv[key] = value;
  }
  Object.assign(childEnv, {
    HOST: "127.0.0.1", PORT: String(port), WORKSPACE_RECORDING_SECRET: secret,
    WORKSPACE_RECORDING_DIRECTORY: join(dir, "sessions"),
  });
  const child = fork(join(dir, "releases", version, "recorder.mjs"), [], { cwd: dir, env: childEnv, execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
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
    const [message] = await Promise.race([ready, stopped.then(() => { throw new Error("The local recorder exited before opening its port."); })]);
    if (message !== "ready" || !await membership.heartbeat()) throw new Error("The local recorder could not start with its enrolled identity.");
    timer = setInterval(() => {
      if (check) return;
      check = membership.heartbeat().then(active => { if (!active) stop(); }, stop).finally(() => { check = undefined; });
    }, heartbeatMs);
    timer.unref();
    env.WORKSPACE_RECORDING_URL = "http://127.0.0.1:" + port;
    env.WORKSPACE_RECORDING_SECRET = secret;
    return { stop, stopped };
  } catch (error) {
    stop();
    await stopped;
    throw error;
  }
}
