import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { chmod, mkdir, open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Progress } from "./verified-export.ts";
import { copyMailbox } from "./copy.ts";

interface Run {
  revision: number;
  state: "running" | "complete" | "stopped" | "failed" | "ending" | "ended";
  reason?: "interrupted" | "copy_failed";
  folders?: Progress["folders"];
  failures?: Progress["failures"];
}
type Pair = Pick<Parameters<typeof copyMailbox>[0], "source" | "target"> & { retryOnly?: boolean };

async function payload(request: IncomingMessage): Promise<Pair & { revision: number }> {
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
export async function createImportWorker(options: { directory: string; token: string; binary: string; copy?: typeof copyMailbox }) {
  if (!options.token) throw new Error("The import worker needs its shared credential.");
  const root = options.directory;
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  const lock = new DatabaseSync(join(root, "worker.lock"));
  try { lock.exec("BEGIN IMMEDIATE"); } catch {
    lock.close();
    throw new Error("The import directory already has a running worker.");
  }
  const states = new DatabaseSync(join(root, "jobs.sqlite"));
  states.exec("CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, record TEXT NOT NULL)");
  const readJob = states.prepare("SELECT record FROM jobs WHERE id=?");
  const writeJob = states.prepare("INSERT INTO jobs VALUES(?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record");
  const read = (id: string): Run | undefined => {
    const row = readJob.get(id);
    return row && JSON.parse(String(row.record));
  };
  const save = (id: string, run: Run) => writeJob.run(id, JSON.stringify(run));
  const erase = (id: string) => rm(join(root, id), { recursive: true, force: true });
  try {
    for (const row of states.prepare("SELECT id,record FROM jobs").all()) {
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
  const active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  function start(id: string, revision: number, pair: Pair) {
    const controller = new AbortController();
    save(id, { revision, state: "running" });
    const done = (async () => {
      const directory = join(root, id), archive = join(directory, "account.sqlite");
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const file = await open(archive, "a", 0o600);
        await file.close();
        const copied = await (options.copy ?? copyMailbox)({ binary: options.binary, archive, ...pair, signal: controller.signal,
          verified: { retryOnly: pair.retryOnly, progress(update) {
            if (read(id)?.state === "running") save(id, { revision, state: "running", ...update });
          } } });
        if ([...Object.values(copied.read), ...Object.values(copied.written)].some((part) => part.failed > 0)) {
          throw new Error("Some items failed to copy.");
        }
        if (read(id)?.state === "running") {
          const partial = !!copied.progress?.failures.length;
          save(id, { revision, state: partial ? "failed" : "complete", ...(partial && { reason: "copy_failed" as const }), ...copied.progress });
        }
      } catch {
        if (read(id)?.state === "running") {
          save(id, controller.signal.aborted ? { revision, state: "stopped", reason: "interrupted" } : { revision, state: "failed", reason: "copy_failed" });
        }
      } finally { active.delete(id); }
    })();
    active.set(id, { controller, done });
  }
  async function change(id: string, action: string | undefined, body: Pair & { revision: number }): Promise<[number, unknown]> {
    const current = read(id);
    if (!Number.isSafeInteger(body.revision) || body.revision < 1) return [400, { error: "invalid_revision" }];
    if (current && body.revision < current.revision) return [409, { error: "stale" }];
    if (current?.state === "ended") return action === "end" ? [200, current] : [409, { error: "ended" }];
    if (action) {
      if (current?.state === "ending" && action !== "end") return [409, { error: "ending" }];
      if (current?.revision === body.revision && current.state === "stopped" && action === "stop") return [200, current];
      if (current?.revision === body.revision && current.state !== "ending") return [409, { error: "stale" }];
      save(id, { revision: body.revision, state: action === "end" ? "ending" : "stopped" });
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
    if (current?.revision === body.revision) return [200, current];
    if (active.size) return [429, { error: "busy" }];
    if (!body.source?.server?.host || !body.source.user || !body.source.password || !body.target?.account || !body.target.password) return [400, { error: "pair_required" }];
    start(id, body.revision, { source: body.source, target: body.target, retryOnly: body.retryOnly === true });
    return [202, read(id)];
  }
  // Starts run in the background. Serialize short control operations including a stop's wait for the actual child.
  let control = Promise.resolve();
  const token = createHash("sha256").update("Bearer " + options.token).digest();
  const server = createServer(async (request, response) => {
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
    };
    try {
      const actual = createHash("sha256").update(request.headers.authorization ?? "").digest();
      if (!timingSafeEqual(actual, token)) return send(401, { error: "unauthorized" });
      const match = /^\/jobs\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:\/(stop|end))?$/.exec(request.url ?? "");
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
  return { server, async close() {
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
