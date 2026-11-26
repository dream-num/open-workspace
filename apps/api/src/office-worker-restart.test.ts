import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { TaskView } from "@open-workspace/core/task";
import { UniverType } from "@univerjs/protocol";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";

for (const database of ["sqlite", "postgres"] as const) {
  test(`separate workers resume an interrupted export and a committed headless edit after losing their leases (${database})`, async () => {
    const data = await mkdtemp(join(tmpdir(), "office-worker-"));
    const postgres = database === "postgres" ? await startTestPostgres() : undefined;
    const env = {
      WORKSPACE_DATA: data, WORKSPACE_DATABASE: database, WORKSPACE_DATABASE_URL: await postgres?.database(),
      WORKSPACE_MODULES: "files,office,exchange", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
    };
    const listen = createServer();
    listen.listen(0, "127.0.0.1");
    await once(listen, "listening");
    const { port } = listen.address() as { port: number };
    await new Promise<void>((resolve) => listen.close(() => resolve()));
    const address = `http://127.0.0.1:${port}`;
    const client = env.WORKSPACE_DATABASE_URL ? new pg.Client({ connectionString: env.WORKSPACE_DATABASE_URL }) : undefined;
    await client?.connect();
    let sqlite: DatabaseSync | undefined;
    let worker: ChildProcess | undefined;
    let log = "";
    const launch = async (mode: "only" | "off") => {
      worker = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./main.ts", import.meta.url))], {
        env: { PATH: process.env.PATH, ...env, PORT: String(port), HOST: "127.0.0.1", WORKSPACE_WORKER: mode }, stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      const record = (chunk: Buffer) => { log = (log + chunk.toString()).slice(-5000); };
      worker.stdout!.on("data", record);
      worker.stderr!.on("data", record);
      const ready = once(worker, "message", { signal: AbortSignal.timeout(90_000) });
      const exited = once(worker, "exit").then(() => { throw new Error(`Process exited before ready: ${log}`); });
      assert.deepEqual((await Promise.race([ready, exited]))[0], "ready");
    };
    const stop = async (signal: NodeJS.Signals = "SIGTERM") => {
      if (!worker || worker.exitCode !== null || worker.signalCode) return;
      const ended = once(worker, "exit");
      worker.kill(signal);
      await ended;
    };
    try {
      await launch("off");
      const post = async <T>(route: string, body: object, key?: string) => {
        const answer = await fetch(address + route, { method: "POST", headers: { "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) }, body: JSON.stringify(body) });
        assert.ok(answer.ok, await answer.clone().text());
        return await answer.json() as T;
      };
      const { id } = await post<{ id: string }>("/workspace-api/files", { kind: "sheet", name: "Restart", parentId: null });
      await post(`/workspace-api/files/${id}/unit`, {});
      const { taskID } = await post<{ taskID: string }>(`/universer-api/exchange/${UniverType.UNIVER_SHEET}/export`, { unitID: id, format: "xlsx" });
      const status = () => post<TaskView & { output: { fileID: string } }>("/workspace-api/capabilities/workspace.task.get", { id: taskID });
      const queued = await status();
      assert.deepEqual([queued.kind, queued.queue, queued.state, queued.attempts], ["exchange.file.export", "exchange", "queued", 0]);
      await stop();
      if (!client) sqlite = new DatabaseSync(join(data, "workspace.sqlite"));
      const observe = async (jobId: string, state: string, stage?: string) => {
        const deadline = Date.now() + 95_000;
        for (;;) {
          const task = client
            ? (await client.query("SELECT state, attempts, checkpoint FROM tasks WHERE id=$1", [jobId])).rows[0]
            : sqlite!.prepare("SELECT state, attempts, checkpoint FROM tasks WHERE id=?").get(jobId)!;
          if (task.state === state && (!stage || JSON.parse(String(task.checkpoint ?? "null"))?.stage === stage)) return task;
          assert.ok(worker && worker.exitCode === null && !worker.signalCode, `Worker exited (${worker?.exitCode ?? worker?.signalCode}): ${log}`);
          assert.ok(!["done", "failed", "cancelled"].includes(task.state) && Date.now() < deadline, JSON.stringify({ task, log }));
          await wait(state === "running" ? 10 : 100);
        }
      };
      await launch("only");
      assert.equal((await observe(taskID, "running")).attempts, 1);
      await stop("SIGKILL");
      await launch("only");
      await observe(taskID, "done");
      await stop();
      await launch("off");
      const done = await status();
      assert.equal(done.attempts, 2);
      assert.ok(done.startedAt && done.endedAt && done.startedAt <= done.endedAt);
      const download = await fetch(`${address}/universer-api/file/${done.output.fileID}/download`);
      assert.equal(download.status, 200);
      assert.deepEqual([...new Uint8Array(await download.arrayBuffer()).subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);

      const doc = await post<{ id: string }>("/workspace-api/files", { kind: "doc", name: "Minutes", parentId: null });
      await post(`/workspace-api/files/${doc.id}/unit`, {});
      const append = { id: doc.id, text: "Recorded once" };
      const writing = post("/workspace-api/capabilities/office.doc.write", append, "original-append").catch(() => undefined);
      let edit: TaskView | undefined;
      const deadline = Date.now() + 30_000;
      while (!edit && Date.now() < deadline) {
        edit = (await post<TaskView[]>("/workspace-api/capabilities/workspace.task.list", {})).find((row) => row.kind === "office.doc.write");
        if (!edit) await wait(25);
      }
      assert.ok(edit && edit.state === "queued");
      await stop("SIGKILL");
      await writing;
      // Delay only W14's final acknowledgement. The SDK and the workspace's result have really committed.
      if (client) {
        await client.query(`CREATE FUNCTION hold_finish() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN IF OLD.kind = 'office.doc.write' AND NEW.state = 'done' THEN RETURN NULL; END IF; RETURN NEW; END $$`);
        await client.query("CREATE TRIGGER hold_finish BEFORE UPDATE OF state ON tasks FOR EACH ROW EXECUTE FUNCTION hold_finish()");
      } else sqlite!.exec("CREATE TRIGGER hold_finish BEFORE UPDATE OF state ON tasks WHEN OLD.kind='office.doc.write' AND NEW.state='done' BEGIN SELECT RAISE(IGNORE); END");
      await launch("only");
      await observe(edit.id, "running", "done");
      await stop("SIGKILL");
      if (client) await client.query("DROP TRIGGER hold_finish ON tasks");
      else sqlite!.exec("DROP TRIGGER hold_finish");
      await launch("only");
      await observe(edit.id, "done");
      await stop();
      await launch("off");
      const recovered = await post<TaskView>("/workspace-api/capabilities/workspace.task.get", { id: edit.id });
      assert.deepEqual([recovered.queue, recovered.attempts, recovered.output], ["office-headless", 2, undefined]);
      assert.equal("checkpoint" in recovered, false);
      assert.equal(await post("/workspace-api/capabilities/office.doc.write", append, "original-append"), "Recorded once");
      assert.deepEqual(await post("/workspace-api/capabilities/office.tool.result", { id: edit.id }), { value: "Recorded once" });
      const unit = await post<{ revision: number }>(`/workspace-api/files/${doc.id}/unit`, {});
      assert.equal(unit.revision, 2);
    } finally {
      await stop();
      sqlite?.close();
      await client?.end();
      await postgres?.stop();
      removeTestDirectory(data);
    }
  });
}
