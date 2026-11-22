import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { WorkspaceError } from "@open-workspace/core/errors";
import { stalwartAdmin } from "./providers/stalwart.ts";

/*
 * The local test (MAIL-011, MAT-01): Stalwart's official release, pinned by version and checked by its checksum,
 * fetched from upstream into the data directory, never shipped with the workspace (decision 0027). It runs as a program
 * of its own beside the server, keeps its mail in SQLite under the data directory, listens on the machine itself only,
 * and serves the demonstration domain alone. Setting it up again keeps the accounts and mail that are there.
 *
 * Stalwart 1.x keeps its settings in its own store and reads only where that store is from its configuration file. A
 * first start in recovery mode, which listens on one port for its administrator, binds the listeners to the loopback
 * address; every later start uses them. The management calls are those of the 1.1.1 sources (`x:NetworkListener`,
 * `x:Domain`, `x:Account`); they were written without a running release and are to be confirmed on one (DESIGN.md, Open).
 */

/** The release the local test fetches. A new version is a change here, with its checksums. */
export const STALWART_RELEASE = {
  version: "1.1.1",
  /**
   * Each platform's archive and its SHA-256. A checksum not recorded here is given by the deployment
   * (`WORKSPACE_MAIL_STALWART_SHA256`) from upstream's release page; without one the command refuses to run what it
   * fetched. The machine this was written on could not reach upstream's release files to record them.
   */
  assets: {
    "darwin-arm64": { file: "stalwart-aarch64-apple-darwin.tar.gz", sha256: "" },
    "darwin-x64": { file: "stalwart-x86_64-apple-darwin.tar.gz", sha256: "" },
    "linux-x64": { file: "stalwart-x86_64-unknown-linux-gnu.tar.gz", sha256: "" },
    "linux-arm64": { file: "stalwart-aarch64-unknown-linux-gnu.tar.gz", sha256: "" },
  } as Record<string, { file: string; sha256: string }>,
};

/** This machine, as the release table names it: the archive is chosen by the running platform and processor. */
export const platformKey = () => `${process.platform}-${process.arch}`;

/**
 * The words of a command line, where a word in double or single quotes may hold spaces: a program's path on macOS or
 * Windows often does ("Application Support", "Program Files"). Nothing else of a shell is understood.
 */
export function commandWords(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3]);
}

export interface LocalOptions {
  /** Where the instance keeps its program, configuration and mail: a folder of the data directory. */
  directory: string;
  /** A program to run in place of the release, as words: for the tests, a stand-in that answers the same. */
  command?: string[];
  /** Where releases are fetched from: upstream's GitHub releases unless the deployment names a mirror. */
  releases: string;
  /** The checksum the deployment gives for this platform's archive, where none is recorded above. */
  sha256?: string;
  fetch?: typeof fetch;
}

export interface LocalPorts { port: number; recoveryPort: number; smtpPort: number; imapPort: number }

/** A port of the machine itself that nothing listens on now. */
export async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });
}

async function sha256Of(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** The program to run: the stand-in's command, or the pinned release, fetched once and checked by its checksum. */
export async function program(options: LocalOptions, release = STALWART_RELEASE): Promise<string[]> {
  if (options.command?.length) return options.command;
  const key = platformKey();
  const asset = release.assets[key];
  if (!asset) throw new WorkspaceError("unsupported", `The local test runs on ${Object.keys(release.assets).join(", ")}; this machine is ${key}.`);
  const expected = (asset.sha256 || options.sha256 || "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) {
    throw new WorkspaceError("not_configured", `No checksum is recorded for Stalwart ${release.version} on ${key}. Set WORKSPACE_MAIL_STALWART_SHA256 to the SHA-256 of ${asset.file} from upstream's release page, so that only that file runs.`);
  }
  const folder = join(options.directory, "release", release.version);
  const binary = join(folder, "stalwart");
  const marker = join(folder, "sha256");
  if (existsSync(binary) && (await readFile(marker, "utf8").catch(() => "")).trim() === expected) return [binary];
  await mkdir(folder, { recursive: true });
  const archive = join(folder, `${asset.file}.part`);
  const address = `${options.releases.replace(/\/$/, "")}/v${release.version}/${asset.file}`;
  const response = await (options.fetch ?? fetch)(address, { redirect: "follow" }).catch((error: Error) => {
    throw new WorkspaceError("unavailable", `Stalwart's release could not be fetched from ${address}: ${error.message}.`);
  });
  if (!response.ok) throw new WorkspaceError("unavailable", `Stalwart's release could not be fetched from ${address}: ${response.status}.`);
  await writeFile(archive, new Uint8Array(await response.arrayBuffer()));
  const actual = await sha256Of(archive);
  if (actual !== expected) {
    await rm(archive, { force: true });
    throw new WorkspaceError("precondition_failed", `${asset.file} does not have the expected checksum: it is ${actual}, not ${expected}. It was not run.`);
  }
  await run("tar", ["-xzf", archive, "-C", folder]);
  await rm(archive, { force: true });
  if (!existsSync(binary)) throw new WorkspaceError("unavailable", `${asset.file} holds no program named stalwart.`);
  await chmod(binary, 0o755);
  await writeFile(marker, expected);
  return [binary];
}

function run(command: string, args: string[]) {
  return new Promise<void>((done, fail) => {
    const child = spawn(command, args, { stdio: "ignore" });
    child.once("error", fail);
    child.once("exit", (code) => (code === 0 ? done() : fail(new Error(`${command} ended with ${code}.`))));
  });
}

/** The running instances of this process, by organization. */
const running = new Map<string, ChildProcess>();

export async function stopLocal(workspace: string) {
  const child = running.get(workspace);
  running.delete(workspace);
  if (!child || child.exitCode !== null) return;
  await new Promise<void>((done) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); done(); }, 5_000);
    child.once("exit", () => { clearTimeout(timer); done(); });
    child.kill("SIGTERM");
  });
}

export const stopAllLocal = () => Promise.all([...running.keys()].map(stopLocal));

/** Starts the program and waits until it answers its administrator at `port`. */
async function start(workspace: string, words: string[], directory: string, port: number, admin: { login: string; secret: string }, recovery: boolean, recoveryPort: number) {
  await stopLocal(workspace);
  // A program left by a server that ended without stopping it would hold the port: it is stopped first.
  const pidFile = join(directory, "stalwart.pid");
  const left = Number(await readFile(pidFile, "utf8").catch(() => ""));
  if (left > 0) { try { process.kill(left, "SIGTERM"); } catch { /* gone already */ } await new Promise((done) => setTimeout(done, 300)); }
  const config = join(directory, "config.json");
  const child = spawn(words[0], [...words.slice(1), "--config", config], {
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      ...process.env, STALWART_RECOVERY_ADMIN: `${admin.login}:${admin.secret}`, STALWART_RECOVERY_MODE: recovery ? "1" : "0",
      STALWART_RECOVERY_MODE_PORT: String(recoveryPort), STALWART_HOSTNAME: "localhost", STALWART_PUBLIC_URL: `http://127.0.0.1:${port}`,
    },
  });
  let errors = "";
  child.stderr?.on("data", (chunk: Buffer) => { errors = (errors + chunk.toString()).slice(-2000); });
  running.set(workspace, child);
  if (child.pid) await writeFile(pidFile, String(child.pid));
  const address = `http://127.0.0.1:${recovery ? recoveryPort : port}`;
  const until = Date.now() + 30_000;
  for (;;) {
    if (child.exitCode !== null) throw new WorkspaceError("unavailable", `Stalwart ended as it started (${child.exitCode}): ${errors.trim() || "no reason given"}.`);
    try {
      await stalwartAdmin({ address, ...admin, timeoutMs: 2_000 }).health();
      return address;
    } catch (error) {
      if (Date.now() > until) {
        await stopLocal(workspace);
        throw new WorkspaceError("unavailable", `Stalwart did not answer within 30 seconds: ${(error as Error).message}`);
      }
      await new Promise((done) => setTimeout(done, 250));
    }
  }
}

export interface LocalInstance { address: string; ports: LocalPorts }

/**
 * Sets the local test up, or starts it again as it was: the release, the configuration with SQLite under `directory`,
 * the listeners on the loopback address, and the demonstration domain. Accounts are the caller's to add.
 */
export async function startLocal(workspace: string, options: LocalOptions, admin: { login: string; secret: string }, ports?: LocalPorts): Promise<LocalInstance> {
  await mkdir(options.directory, { recursive: true });
  const words = await program(options);
  const ready = join(options.directory, "listeners");
  // The listeners are kept in Stalwart's own store once made: an instance set up before keeps their ports.
  const kept = JSON.parse(await readFile(ready, "utf8").catch(() => "null")) as LocalPorts | null;
  const chosen: LocalPorts = kept ?? ports ?? { port: await freePort(), recoveryPort: await freePort(), smtpPort: await freePort(), imapPort: await freePort() };
  const config = join(options.directory, "config.json");
  if (!existsSync(config)) {
    await writeFile(`${config}.part`, JSON.stringify({ "@type": "Sqlite", path: join(options.directory, "data", "stalwart.db") }, null, 2));
    await mkdir(join(options.directory, "data"), { recursive: true });
    await rename(`${config}.part`, config);
  }
  if (!kept) {
    const recovery = await start(workspace, words, options.directory, chosen.port, admin, true, chosen.recoveryPort);
    await stalwartAdmin({ address: recovery, ...admin }).listen([
      { name: "http-local", protocol: "http", bind: `127.0.0.1:${chosen.port}` },
      { name: "smtp-local", protocol: "smtp", bind: `127.0.0.1:${chosen.smtpPort}` },
      { name: "imap-local", protocol: "imap", bind: `127.0.0.1:${chosen.imapPort}` },
    ]);
    await stopLocal(workspace);
    await writeFile(ready, JSON.stringify(chosen));
  }
  const address = await start(workspace, words, options.directory, chosen.port, admin, false, chosen.recoveryPort);
  return { address, ports: chosen };
}

/** A secret for an account the workspace signs in to Stalwart with: long, random, and sealed once made. */
export const newSecret = () => randomBytes(24).toString("base64url");
