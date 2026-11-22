import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import pg from "pg";
import type { TaskView } from "@open-workspace/core/task";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";

for (const database of ["sqlite", "postgres"] as const) {
  test(`queued document work recovers the original append when its SDK acknowledgement is lost (${database})`, async () => {
    const data = await mkdtemp(join(tmpdir(), "headless-office-"));
    const postgres = database === "postgres" ? await startTestPostgres() : undefined;
    const url = await postgres?.database();
    const server = await compose(readConfig({ WORKSPACE_DATA: data, WORKSPACE_DATABASE: database, WORKSPACE_DATABASE_URL: url,
      WORKSPACE_MODULES: "files,office,exchange", WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", WORKSPACE_WORKER_INTERVAL: "50" }));
    const sqlite = url ? undefined : new DatabaseSync(join(data, "workspace.sqlite"));
    const client = url ? new pg.Client({ connectionString: url }) : undefined;
    await client?.connect();
    async function call<T>(name: string, input: object) {
      const result = await server.app.inject({ method: "POST", url: `/workspace-api/capabilities/${name}`, payload: input });
      assert.equal(result.statusCode, 200, result.body);
      return result.json<T>();
    }
    try {
      const { id } = await call<{ id: string }>("office.document.create", { kind: "doc", name: "Minutes", text: "Begin" });
      // A real SDK submission has committed, but its success receipt cannot be written to the workspace.
      if (client) {
        await client.query(`CREATE FUNCTION lose_office_ack() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN IF NEW.kind = 'office.doc.write' AND NEW.checkpoint::json->>'stage' = 'done' THEN RAISE EXCEPTION 'lost acknowledgement'; END IF; RETURN NEW; END $$`);
        await client.query("CREATE TRIGGER lose_ack BEFORE UPDATE OF checkpoint ON tasks FOR EACH ROW EXECUTE FUNCTION lose_office_ack()");
      } else sqlite!.exec(`CREATE TRIGGER lose_ack BEFORE UPDATE OF checkpoint ON tasks WHEN NEW.kind='office.doc.write' AND json_extract(NEW.checkpoint,'$.stage')='done'
        BEGIN SELECT RAISE(ABORT, 'lost acknowledgement'); END`);
      const writing = call<string>("office.doc.write", { id, text: "Only once" });
      void writing.catch(() => undefined);
      let job: TaskView | undefined;
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        job = (await call<TaskView[]>("workspace.task.list", {})).find((item) => item.kind === "office.doc.write");
        if (job?.state === "retrying") break;
        assert.notEqual(job?.state, "failed", JSON.stringify(job));
        await wait(25);
      }
      assert.equal(job?.state, "retrying");
      assert.equal(job.queue, "office-headless");
      assert.equal("checkpoint" in job, false);
      if (client) await client.query("DROP TRIGGER lose_ack ON tasks");
      else sqlite!.exec("DROP TRIGGER lose_ack");
      const result = await writing;
      assert.equal(result, "Begin\nOnly once");
      const done = await call<TaskView>("workspace.task.get", { id: job.id });
      assert.deepEqual([done.state, done.attempts, done.output], ["done", 2, result]);
      assert.equal("checkpoint" in done, false);
      assert.equal(await call("office.doc.read", { id }), result);
      const revision = await server.app.inject({ method: "POST", url: `/workspace-api/files/${id}/unit`, payload: {} });
      assert.equal(revision.json().revision, 2);
      const jobs = await call<TaskView[]>("workspace.task.list", {});
      assert.ok(jobs.some((task) => task.kind === "office.doc.read" && task.queue === "office-headless" && task.state === "done"));
    } finally {
      await server.close();
      sqlite?.close();
      await client?.end();
      await postgres?.stop();
      await rm(data, { recursive: true, force: true });
    }
  });
}
