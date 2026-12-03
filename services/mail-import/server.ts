import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { chmod, mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sealer, secretKey } from "@open-workspace/server-core/config/sealer";
import { ImportSourceError, type PrivateImportGrant } from "@open-workspace/mail-server/import-identities";
import type { Progress } from "./verified-export.ts";
import { copyMailbox } from "./copy.ts";

interface Run {
  revision: number;
  state: "running" | "complete" | "stopped" | "failed" | "ending" | "ended";
  reason?: "interrupted" | "copy_failed" | "disk_full" | "reconnect" | "source_unavailable" | "ambiguous";
  folders?: Progress["folders"];
  failures?: Progress["failures"];
}
type Pair = Pick<Parameters<typeof copyMailbox>[0], "source" | "target"> & { retryOnly?: boolean };

type Source = Pair["source"] & { grant?: PrivateImportGrant; claim?: { id: string; until: number }; lastRefresh?: string; revoked?: true };
type Change = Omit<Pair, "source"> & { source?: Source; revision: number; sourceVersion?: string; force?: boolean; claim?: string; grant?: PrivateImportGrant; access?: string; revoked?: boolean };

async function payload(request: IncomingMessage): Promise<Change> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 32_768) throw new Error("Invalid request.");
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** A single worker owns its private volume. A process exit releases the OS file lock. */
export async function createImportWorker(options: { directory: string; token: string; binary: string; copy?: typeof copyMailbox; now?: () => number; retentionDays?: number }) {
  if (!options.token) throw new Error("The import worker needs its shared credential.");
  const now = options.now ?? Date.now;
  const days = options.retentionDays;
  if (days !== undefined && (!Number.isSafeInteger(days) || days < 1 || days > 3650)) throw new Error("Retention must be 1 to 3650 days.");
  const root = options.directory;
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  async function privateDatabase(name: string) {
    const path = join(root, name), file = await open(path, "a", 0o600);
    try { await file.chmod(0o600); } finally { await file.close(); }
    return new DatabaseSync(path);
  }
  const lock = await privateDatabase("worker.lock");
  try { lock.exec("BEGIN IMMEDIATE"); } catch {
    lock.close();
    throw new Error("The import directory already has a running worker.");
  }
  const states = await privateDatabase("jobs.sqlite");
  states.exec("CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, record TEXT NOT NULL)");
  if (!states.prepare("PRAGMA table_info(jobs)").all().some(row => row.name === "updated_at")) {
    states.exec("ALTER TABLE jobs ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0");
    states.prepare("UPDATE jobs SET updated_at=?").run(now());
  }
  states.exec("CREATE INDEX IF NOT EXISTS jobs_expiry ON jobs(updated_at)");
  const readJob = states.prepare("SELECT record FROM jobs WHERE id=?");
  const writeJob = states.prepare("INSERT INTO jobs(id,record,updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record,updated_at=excluded.updated_at");
  const read = (id: string): Run | undefined => {
    const row = readJob.get(id);
    return row && JSON.parse(String(row.record));
  };
  const save = (id: string, run: Run) => writeJob.run(id, JSON.stringify(run), now());
  const encryption = sealer(() => secretKey(undefined, join(root, "import.key")));
  const sourceFile = (id: string, version: string) => join(root, id, "source-" + version + ".sealed");
  const validVersion = (version: unknown): version is string => typeof version === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(version);
  async function login(id: string, version: string): Promise<Source | undefined> {
    const file = await readFile(sourceFile(id, version), "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    return file && JSON.parse(encryption.open(file));
  }
  async function saveSource(id: string, version: string, source: Source) {
    const path = sourceFile(id, version);
    await writeFile(path + ".next", encryption.seal(JSON.stringify(source)), { mode: 0o600 });
    await rename(path + ".next", path);
  }
  const erase = (id: string) => rm(join(root, id), { recursive: true, force: true });
  async function expire() {
    const day = 86_400_000;
    const expired = states.prepare(`SELECT id,record FROM jobs WHERE
      json_extract(record,'$.state')='ending' OR (updated_at<=? AND json_extract(record,'$.state')='complete') OR
      (updated_at<=? AND json_extract(record,'$.state') IN ('stopped','failed'))
      ORDER BY updated_at LIMIT 100`).all(now() - (days ?? 60) * day, now() - (days ?? 90) * day);
    for (const row of expired) {
      const id = String(row.id), run: Run = JSON.parse(String(row.record));
      save(id, { revision: run.revision, state: "ending" });
      await erase(id);
      save(id, { revision: run.revision, state: "ended" });
    }
  }
  try {
    await expire();
    for (const row of states.prepare("SELECT id,record FROM jobs WHERE json_extract(record,'$.state')!='ended'").all()) {
      const id = String(row.id), run: Run = JSON.parse(String(row.record));
      if (run.state === "ending") {
        await erase(id);
        save(id, { revision: run.revision, state: "ended" });
        continue;
      }
      if (run.state === "running") save(id, { revision: run.revision, state: "stopped", reason: "interrupted" });
      // An unfinished export snapshot is disposable. The IMAP checkpoint belongs to account.sqlite.
      const directory = join(root, id);
      const names = await readdir(directory).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
      for (const name of names) {
        if (name.startsWith(".mail-export-")) await rm(join(directory, name), { recursive: true, force: true });
      }
    }
  } catch (error) { states.close(); lock.close(); throw error; }
  const active = new Map<string, { controller: AbortController; done: Promise<void>; renewed: number }>();
  const leaseMs = 60_000;
  const leases = setInterval(() => {
    for (const run of active.values()) if (now() - run.renewed > leaseMs) run.controller.abort();
  }, leaseMs / 4);
  leases.unref();
  function start(id: string, revision: number, pair: Pair) {
    const controller = new AbortController();
    save(id, { revision, state: "running" });
    let lastReport = 0;
    const done = (async () => {
      const directory = join(root, id), archive = join(directory, "account.sqlite");
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const file = await open(archive, "a", 0o600);
        await file.close();
        const copied = await (options.copy ?? copyMailbox)({ binary: options.binary, archive, ...pair, signal: controller.signal,
          verified: { retryOnly: pair.retryOnly, progress(update) {
            const now = Date.now();
            if (now - lastReport >= 500 && read(id)?.state === "running") {
              save(id, { revision, state: "running", ...update });
              lastReport = now;
            }
          } } });
        if ([...Object.values(copied.read), ...Object.values(copied.written)].some((part) => part.failed > 0)) {
          throw new Error("Some items failed to copy.");
        }
        if (read(id)?.state === "running") {
          const partial = !!copied.progress?.failures.length;
          save(id, { revision, state: partial ? "failed" : "complete", ...(partial && { reason: copied.progress?.failures.some(item => item.reason === "disk_full") ? "disk_full" as const : "copy_failed" as const }), ...copied.progress });
        }
      } catch (error) {
        if (read(id)?.state === "running") {
          const reason = error instanceof ImportSourceError ? error.reason :
            (error as NodeJS.ErrnoException)?.code === "ENOSPC" || (error as { errcode?: number })?.errcode === 13 ? "disk_full" : "copy_failed";
          save(id, controller.signal.aborted ? { revision, state: "stopped", reason: "interrupted" } : { revision, state: "failed", reason });
        }
      } finally { active.delete(id); }
    })();
    active.set(id, { controller, done, renewed: now() });
  }
  async function change(id: string, action: string | undefined, body: Change): Promise<[number, unknown]> {
    const current = read(id);
    if (!Number.isSafeInteger(body.revision) || body.revision < 1) return [400, { error: "invalid_revision" }];
    if (action === "grant" || action === "refresh") {
      if (!validVersion(body.sourceVersion) || !current || current.revision > body.revision || current.state === "ending" || current.state === "ended") return [409, { error: "stale" }];
      const source = await login(id, body.sourceVersion);
      if (!source?.grant || source.revoked) return [200, { reconnect: true }];
      if (action === "grant") {
        if (!body.force && source.grant.renewAt > now()) return [200, { renewAt: source.grant.renewAt }];
        if (source.claim && source.claim.until > now()) return [429, { error: "busy" }];
        const claim = { id: randomUUID(), until: now() + 30_000 };
        await saveSource(id, body.sourceVersion, { ...source, claim });
        return [200, { claim: claim.id, refresh: source.grant.refresh, application: source.grant.application }];
      }
      if (!body.claim || body.claim !== source.claim?.id) {
        return body.claim && source.lastRefresh === body.claim ? [200, { renewAt: source.grant.renewAt }] : [409, { error: "stale" }];
      }
      if (body.revoked || (body.grant && body.access)) {
        const next: Source = body.revoked ? { ...source, revoked: true, grant: undefined, token: undefined } : { ...source, grant: body.grant, token: body.access };
        await saveSource(id, body.sourceVersion, { ...next, claim: undefined, lastRefresh: body.claim });
        // Do not leave a process with a superseded token. Its next attempt reopens the same native checkpoint.
        if (current.revision === body.revision && current.state === "running") {
          save(id, { ...current, state: "stopped", reason: "interrupted" });
          const running = active.get(id);
          running?.controller.abort();
          await running?.done;
        }
        return body.revoked ? [200, { reconnect: true }] : [200, { renewAt: body.grant!.renewAt }];
      }
      await saveSource(id, body.sourceVersion, { ...source, claim: undefined });
      return [200, { released: true }];
    }
    if (action === "source" || action === "match" || action === "discard") {
      if (!validVersion(body.sourceVersion)) return [400, { error: "invalid_version" }];
      const path = sourceFile(id, body.sourceVersion);
      if (action === "discard") {
        await rm(path, { force: true });
        return [200, current ?? { state: "stopped", revision: 0 }];
      }
      if (current?.state === "ended" || current?.state === "ending" || !body.source?.user || !(body.source.password || body.source.token)) {
        return [409, { error: "source_unavailable" }];
      }
      const prior = await login(id, body.sourceVersion);
      if (prior) {
        const next = body.source;
        const same = prior.user === next.user && prior.password === next.password && prior.token === next.token &&
          prior.server.host === next.server.host && prior.server.port === next.server.port && prior.server.security === next.server.security;
        return same ? [200, current] : [409, { error: "different_source" }];
      }
      if (action === "match") return [409, { error: "source_unavailable" }];
      // An official task only sees the immutable source version selected by the workspace CAS. Stage no generation change.
      if (!current) save(id, { state: "stopped", revision: 0 });
      await mkdir(join(root, id), { recursive: true, mode: 0o700 });
      await saveSource(id, body.sourceVersion, body.source);
      return [200, read(id)];
    }
    if (current && body.revision < current.revision) return [409, { error: "stale" }];
    if (current?.state === "ended") return action === "end" ? [200, current] : [409, { error: "ended" }];
    if (action === "renew") {
      const running = active.get(id);
      if (running && body.revision === current?.revision && current.state === "running") running.renewed = now();
      return current ? [200, current] : [404, { error: "not_found" }];
    }
    const recovering = action === "resume" && current?.revision === body.revision && ((current.state === "stopped" && current.reason === "interrupted") || (current.state === "failed" && current.reason === "reconnect" && validVersion(body.sourceVersion) && (await login(id, body.sourceVersion))?.lastRefresh));
    if (action === "resume" && !recovering) return [409, { error: "stale" }];
    if (action && !recovering) {
      if (current?.state === "ending" && action !== "end") return [409, { error: "ending" }];
      if (current?.revision === body.revision && current.state === "stopped" && action === "stop") return [200, current];
      // Cancel only the currently running generation, including when a W14 attempt loses its authority.
      const cancelledRun = action === "cancel" && current?.revision === body.revision && current.state === "running";
      if (action === "cancel" && !cancelledRun) return [200, current ?? { revision: body.revision, state: "stopped" }];
      if (current?.revision === body.revision && current.state !== "ending" && action !== "end" && !cancelledRun) return [409, { error: "stale" }];
      save(id, { revision: body.revision, state: action === "end" ? "ending" : "stopped", ...(cancelledRun && { reason: "interrupted" as const }) });
      const running = active.get(id);
      running?.controller.abort();
      await running?.done;
      if (action === "end") {
        await erase(id);
        save(id, { revision: body.revision, state: "ended" });
      }
      return [200, read(id)];
    }
    if (current?.state === "ending") return [409, { error: "ending" }];
    if (!recovering && current?.revision === body.revision) return [200, current];
    if (active.size) return [429, { error: "busy" }];
    let source = body.source;
    if (!source && current && validVersion(body.sourceVersion)) {
      try { source = await login(id, body.sourceVersion) as Pair["source"]; }
      catch { return [409, { error: "source_unavailable" }]; }
    }
    if (!source?.server?.host || !source.user || !(source.password || source.token) || !body.target?.account || !body.target.password) return [400, { error: "pair_required" }];
    start(id, body.revision, { source: { server: source.server, user: source.user, ...(source.token ? { token: source.token } : { password: source.password! }) }, target: body.target, retryOnly: body.retryOnly === true });
    return [202, read(id)];
  }
  // Starts run in the background. Serialize short control operations including a stop's wait for the actual child.
  let control = Promise.resolve();
  const maintenance = () => {
    const sweep = control.then(expire);
    control = sweep.catch(() => {});
    return sweep;
  };
  const retention = setInterval(() => void maintenance().catch(() => {}), 60 * 60_000);
  retention.unref();
  const token = createHash("sha256").update("Bearer " + options.token).digest();
  const server = createServer(async (request, response) => {
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
    };
    try {
      const actual = createHash("sha256").update(request.headers.authorization ?? "").digest();
      if (!timingSafeEqual(actual, token)) return send(401, { error: "unauthorized" });
      const match = /^\/jobs\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:\/(stop|end|cancel|renew|resume|source|match|discard|grant|refresh))?$/.exec(request.url ?? "");
      if (!match) return send(404, { error: "not_found" });
      const [, id, action] = match;
      if (request.method === "GET" && !action) {
        const current = read(id);
        return current ? send(200, current) : send(404, { error: "not_found" });
      }
      if (request.method !== "POST") return send(405, { error: "method" });
      const body = await payload(request);
      const changed = control.then(() => change(id, action, body));
      control = changed.then(() => {}, () => {});
      const [status, result] = await changed;
      return send(status, result);
    } catch { return send(400, { error: "invalid_request" }); }
  });
  return { server, maintenance, async close() {
    clearInterval(leases);
    clearInterval(retention);
    const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
    await control;
    for (const run of active.values()) run.controller.abort();
    await Promise.all([...active.values()].map((run) => run.done));
    server.closeAllConnections();
    await stopped;
    states.close();
    lock.close();
  } };
}
