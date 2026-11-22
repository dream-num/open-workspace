import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";

/*
 * The mail import service's runner (services/mail-import/README.md): one run is Vandelay's import of a source into an
 * archive of its own, then its export of that archive into the target JMAP account. The credentials come with the run
 * and go to Vandelay through its environment, never to disk or a log; the archive is erased when the run ends, is
 * stopped or fails. The workspace's task asks how a run stands and ends it.
 */

interface Run {
  id: string;
  state: "importing" | "exporting" | "done" | "failed" | "stopped";
  reason?: string;
  child?: ChildProcess;
  archive: string;
  startedAt: number;
  endedAt?: number;
}

interface RunInput {
  source: { kind: "imap" | "maildir" | "takeout"; url: string; user?: string; password?: string };
  target: { url: string; user: string; password: string };
}

const data = process.env.VANDELAY_DATA ?? "/data";
const binary = process.env.VANDELAY_BINARY ?? "vandelay";
const runs = new Map<string, Run>();

function step(run: Run, args: string[], password: string | undefined) {
  return new Promise<void>((done, fail) => {
    const child = spawn(binary, args, { stdio: ["ignore", "ignore", "pipe"], env: { PATH: process.env.PATH, ...(password ? { VANDELAY_PASSWORD: password } : {}) } });
    run.child = child;
    let errors = "";
    child.stderr?.on("data", (chunk: Buffer) => { errors = (errors + chunk.toString()).slice(-2000); });
    child.once("error", fail);
    child.once("exit", (code, signal) => (code === 0 ? done() : fail(new Error(signal ? `stopped (${signal})` : errors.split("\n").filter(Boolean).at(-1) ?? `ended with ${code}`))));
  });
}

async function start(input: RunInput): Promise<Run> {
  const run: Run = { id: randomUUID(), state: "importing", archive: join(data, `${randomUUID()}.sqlite`), startedAt: Date.now() };
  runs.set(run.id, run);
  void (async () => {
    try {
      const source = input.source.kind === "imap"
        ? ["import", "imap", "--url", input.source.url, "--auth-basic", input.source.user ?? "", run.archive]
        : ["import", input.source.kind, input.source.url, run.archive];
      await step(run, source, input.source.password);
      run.state = "exporting";
      await step(run, ["export", "--url", input.target.url, "--auth-basic", input.target.user, run.archive], input.target.password);
      run.state = "done";
    } catch (error) {
      if (run.state !== "stopped") { run.state = "failed"; run.reason = (error as Error).message; }
    } finally {
      run.endedAt = Date.now();
      delete run.child;
      await rm(run.archive, { force: true });
    }
  })();
  return run;
}

const view = ({ child: _child, archive: _archive, ...run }: Run) => run;

async function handle(request: IncomingMessage, response: ServerResponse) {
  const json = (status: number, value: unknown) => { response.writeHead(status, { "Content-Type": "application/json" }); response.end(JSON.stringify(value)); };
  const url = new URL(request.url ?? "/", "http://runner");
  const id = /^\/runs\/([0-9a-f-]+)$/.exec(url.pathname)?.[1];
  if (request.method === "POST" && url.pathname === "/runs") {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    return json(201, view(await start(JSON.parse(Buffer.concat(chunks).toString()) as RunInput)));
  }
  const run = id ? runs.get(id) : undefined;
  if (!run) return json(404, { message: "There is no such run." });
  if (request.method === "GET") return json(200, view(run));
  if (request.method === "DELETE") {
    run.state = run.state === "done" ? "done" : "stopped";
    run.child?.kill("SIGTERM");
    await rm(run.archive, { force: true });
    runs.delete(run.id);
    return json(200, view(run));
  }
  return json(405, { message: "Not allowed." });
}

const server = createServer((request, response) => { handle(request, response).catch((error: Error) => { response.writeHead(500); response.end(error.message); }); });
server.listen(Number(process.env.PORT ?? 8080), process.env.HOST ?? "0.0.0.0");
