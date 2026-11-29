import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { UniverType } from "@univerjs/protocol";
import type { TaskView } from "@open-workspace/core/task";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";

/*
 * CL-10 with the roles as processes (N5): the API in a process of its own (`--roles api,collab`) and workers in theirs
 * (`--roles worker`). A worker is killed while it holds a conversion and a change a document task made, both at the
 * point where only their end is left to record; another worker does both, once: the export's file is there and the
 * document advanced one revision. Transcription is not built yet (R6): the document task stands in for the second kind
 * of work, on a queue of its own. A worker asked to stop, which gives back what it holds at once, is
 * platform/server-core/src/tasks/queue.test.ts's.
 */

const main = fileURLToPath(new URL("./main.ts", import.meta.url));

for (const database of ["sqlite", "postgres"] as const) {
  test(`${database}: CL-10: a worker killed while it holds a conversion and a document task; another does both once`, async () => {
    const data = await mkdtemp(join(tmpdir(), "workspace-roles-"));
    const postgres = database === "postgres" ? await startTestPostgres() : undefined;
    const env = {
      WORKSPACE_DATA: data, WORKSPACE_DATABASE: database, WORKSPACE_DATABASE_URL: await postgres?.database(),
      WORKSPACE_MODULES: "files,office,exchange", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
    };
    const port = await freePort();
    const address = `http://127.0.0.1:${port}`;
    const client = env.WORKSPACE_DATABASE_URL ? new pg.Client({ connectionString: env.WORKSPACE_DATABASE_URL }) : undefined;
    await client?.connect();
    let sqlite: DatabaseSync | undefined;
    const processes = new Set<ChildProcess>();
    let log = "";
    const launch = async (roles: string) => {
      const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", main], {
        env: { PATH: process.env.PATH, ...env, PORT: String(port), HOST: "127.0.0.1", WORKSPACE_ROLES: roles }, stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      processes.add(child);
      child.once("exit", () => processes.delete(child));
      const record = (chunk: Buffer) => { log = (log + chunk.toString()).slice(-5000); };
      child.stdout!.on("data", record);
      child.stderr!.on("data", record);
      const ready = once(child, "message", { signal: AbortSignal.timeout(90_000) });
      const exited = once(child, "exit").then(() => { throw new Error(`The process exited before it was ready: ${log}`); });
      assert.deepEqual((await Promise.race([ready, exited]))[0], "ready");
      return child;
    };
    const stop = async (child: ChildProcess | undefined, signal: NodeJS.Signals = "SIGTERM") => {
      if (!child || child.exitCode !== null || child.signalCode) return;
      const ended = once(child, "exit");
      child.kill(signal);
      await ended;
    };
    const sql = async (text: string) => { if (client) await client.query(text); else (sqlite ??= new DatabaseSync(join(data, "workspace.sqlite"))).exec(text); };
    const row = async (id: string) => client
      ? (await client.query("SELECT state, attempts, lease_owner FROM tasks WHERE id=$1", [id])).rows[0]
      : (sqlite ??= new DatabaseSync(join(data, "workspace.sqlite"))).prepare("SELECT state, attempts, lease_owner FROM tasks WHERE id=?").get(id) as { state: string; attempts: number; lease_owner: string };
    try {
      await launch("api,collab");
      const post = async <T>(route: string, body: object, key?: string) => {
        const answer = await fetch(address + route, { method: "POST", headers: { "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) }, body: JSON.stringify(body) });
        assert.ok(answer.ok, await answer.clone().text());
        return await answer.json() as T;
      };
      const sheet = await post<{ id: string }>("/workspace-api/files", { kind: "sheet", name: "Budget", parentId: null });
      await post(`/workspace-api/files/${sheet.id}/unit`, {});
      const doc = await post<{ id: string }>("/workspace-api/files", { kind: "doc", name: "Minutes", parentId: null });
      await post(`/workspace-api/files/${doc.id}/unit`, {});

      // Both tasks run to their last step under the first worker, whose recording of their end the database holds back.
      await sql("CREATE TABLE held_completions (task TEXT PRIMARY KEY, lease_owner TEXT NOT NULL)");
      await sql(client
        ? `CREATE FUNCTION hold_end() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
             IF NEW.state = 'done' AND OLD.kind IN ('exchange.file.export', 'office.doc.write') THEN
               INSERT INTO held_completions VALUES (OLD.id, OLD.lease_owner) ON CONFLICT DO NOTHING;
               RETURN NULL;
             END IF;
             RETURN NEW;
           END $$;
           CREATE TRIGGER hold_end BEFORE UPDATE OF state ON tasks FOR EACH ROW EXECUTE FUNCTION hold_end()`
        : `CREATE TRIGGER hold_end BEFORE UPDATE OF state ON tasks
           WHEN NEW.state='done' AND OLD.kind IN ('exchange.file.export', 'office.doc.write')
           BEGIN INSERT OR IGNORE INTO held_completions VALUES (OLD.id, OLD.lease_owner); SELECT RAISE(IGNORE); END`);
      const exported = await post<{ taskID: string }>(`/universer-api/exchange/${UniverType.UNIVER_SHEET}/export`, { unitID: sheet.id, format: "xlsx" });
      assert.ok(exported.taskID, JSON.stringify(exported));
      const conversion = exported.taskID;
      assert.equal((await row(conversion))?.state, "queued");
      const append = { id: doc.id, text: "Recorded once" };
      const writing = post("/workspace-api/capabilities/office.doc.write", append, "cl-10").catch(() => undefined);
      let edit: TaskView | undefined;
      for (const deadline = Date.now() + 60_000; !edit && Date.now() < deadline; await wait(25)) {
        edit = (await post<TaskView[]>("/workspace-api/capabilities/workspace.task.list", {})).find((entry) => entry.kind === "office.doc.write");
      }
      assert.ok(edit && edit.state === "queued", log);
      const firstWorker = await launch("worker");
      // Held: both stay running under the first worker, with their work done and their end not recorded.
      const unitRevision = async () => (await post<{ revision: number }>(`/workspace-api/files/${doc.id}/unit`, {})).revision;
      for (const deadline = Date.now() + 90_000; ; await wait(100)) {
        const [a, b] = [await row(conversion), await row(edit.id)];
        const held = client ? (await client.query("SELECT task, lease_owner FROM held_completions")).rows
          : sqlite!.prepare("SELECT task, lease_owner FROM held_completions").all();
        if (held.length === 2) {
          assert.deepEqual([a?.state, a?.attempts, b?.state, b?.attempts], ["running", 1, "running", 1]);
          const ownerOf = (task: string) => held.find(entry => entry.task === task)?.lease_owner;
          assert.equal(ownerOf(conversion), a.lease_owner);
          assert.equal(ownerOf(edit.id), b.lease_owner);
          assert.equal(await unitRevision(), 2);
          break;
        }
        assert.ok(Date.now() < deadline, JSON.stringify({ a, b, held, log }));
      }
      await stop(firstWorker, "SIGKILL");
      await sql(client ? "DROP TRIGGER hold_end ON tasks; DROP FUNCTION hold_end()" : "DROP TRIGGER hold_end");

      // Another worker takes both once their leases run out, and does each once.
      const secondWorker = await launch("worker");
      for (const deadline = Date.now() + 90_000; ; await wait(100)) {
        const [a, b] = [await row(conversion), await row(edit.id)];
        if (a?.state === "done" && b?.state === "done") break;
        assert.ok(Date.now() < deadline && a?.state !== "failed" && b?.state !== "failed", JSON.stringify({ a, b, log }));
      }
      // The call that asked for the change may have given up waiting; asked again with its key, it is answered below.
      await writing;
      const converted = await post<TaskView & { output: { fileID: string } }>("/workspace-api/capabilities/workspace.task.get", { id: conversion });
      assert.equal(converted.attempts, 2);
      const download = await fetch(`${address}/universer-api/file/${converted.output.fileID}/download`);
      assert.deepEqual([...new Uint8Array(await download.arrayBuffer()).subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
      assert.equal((await post<TaskView>("/workspace-api/capabilities/workspace.task.get", { id: edit.id })).attempts, 2);
      assert.equal(await unitRevision(), 2, "the document changed once");
      assert.equal(await post("/workspace-api/capabilities/office.doc.write", append, "cl-10"), "Recorded once");

      await stop(secondWorker);
    } finally {
      for (const child of [...processes]) await stop(child, "SIGKILL");
      sqlite?.close();
      await client?.end();
      await postgres?.stop();
      removeTestDirectory(data);
    }
  });
}

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
