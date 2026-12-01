import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import pg from "pg";
import type { TaskView } from "@open-workspace/core/task";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";
import { accountsServer, kindGrant, type Headers } from "./testing.ts";

test("the first Smart Doc loads the Linux formula binding without network diagnostics", {
  skip: process.platform !== "linux" || process.env.UNIVER_NODE_SDK_RUNTIME_DIR_OVERRIDE !== undefined,
}, async (context) => {
  const { capability, person } = await accountsServer(context, { WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" });
  const writer = await person("writer", "member");
  const report = process.report;
  assert.ok("excludeNetwork" in report);
  const previous = report.excludeNetwork;
  context.after(() => { report.excludeNetwork = previous; });
  report.excludeNetwork = false;
  const original = report.getReport.bind(report);
  const probes: unknown[] = [];
  const afterLoad: unknown[] = [];
  context.mock.method(report, "getReport", (error?: Error) => {
    probes.push(report.excludeNetwork);
    queueMicrotask(() => afterLoad.push(report.excludeNetwork));
    assert.equal(report.excludeNetwork, true, "libc detection must not resolve network interfaces");
    return original(error);
  });

  const created = await capability("office.document.create", { kind: "smartdoc", name: "Cold start", text: "# Friday\n\nReady for review." }, writer);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.deepEqual(probes, [true]);
  assert.deepEqual(afterLoad, [false]);
  assert.equal(report.excludeNetwork, false);
  const read = await capability("office.doc.read", { id: created.body.id }, writer);
  assert.equal(read.status, 200);
  assert.match(read.body, /Ready for review\./);
  assert.deepEqual(probes, [true]);
});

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
      return result.json() as T;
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
      assert.deepEqual([done.state, done.attempts, done.output], ["done", 2, undefined]);
      assert.deepEqual(await call("office.tool.result", { id: job.id }), { value: result });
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
      removeTestDirectory(data);
    }
  });
}

for (const database of ["sqlite", "postgres"] as const) {
  test(`an Office job can be submitted and cancelled with the worker offline (${database})`, async (context) => {
    const pgServer = database === "postgres" ? await startTestPostgres() : undefined;
    const url = await pgServer?.database();
    const { capability, person, data } = await accountsServer(context, { WORKSPACE_DATABASE: database, WORKSPACE_DATABASE_URL: url ?? "", WORKSPACE_WORKER: "off" });
    if (pgServer) context.after(() => pgServer.stop());
    const ada = await person("ada", "member");
    const caller = { ...ada, "idempotency-key": "waiting-office-job" };
    const input = { capability: "office.document.create", input: { kind: "doc", name: "Draft", text: "Waiting for a worker" } };
    const sqlite = url ? undefined : new DatabaseSync(join(data, "workspace.sqlite"));
    const client = url ? new pg.Client({ connectionString: url }) : undefined;
    await client?.connect();
    try {
      // The queue row is committed, but the API cannot finish its submission receipt.
      if (client) {
        await client.query(`CREATE FUNCTION lose_submit_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN IF NEW.capability = 'office.tool.submit' AND NEW.state = 'done' THEN RAISE EXCEPTION 'lost submission receipt'; END IF; RETURN NEW; END $$`);
        await client.query("CREATE TRIGGER lose_receipt BEFORE UPDATE ON idempotency_keys FOR EACH ROW EXECUTE FUNCTION lose_submit_receipt()");
      } else sqlite!.exec("CREATE TRIGGER lose_receipt BEFORE UPDATE ON idempotency_keys WHEN NEW.capability='office.tool.submit' AND NEW.state='done' BEGIN SELECT RAISE(ABORT, 'lost submission receipt'); END");
      assert.equal((await capability("office.tool.submit", input, caller)).status, 500);
      if (client) await client.query("DROP TRIGGER lose_receipt ON idempotency_keys");
      else sqlite!.exec("DROP TRIGGER lose_receipt");
    } finally { sqlite?.close(); await client?.end(); }
    const already = (await capability("workspace.task.list", { states: ["queued"] }, ada)).body as TaskView[];
    const queued = already.filter((task) => task.kind === "office.document.create");
    assert.equal(queued.length, 1);
    const accepted = await capability("office.tool.submit", input, caller);
    assert.equal(accepted.body.id, queued[0].id);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    const id = accepted.body.id;
    assert.deepEqual(Object.keys(accepted.body), ["id"]);
    const task = (await capability("workspace.task.get", { id }, ada)).body;
    assert.deepEqual([task.state, task.attempts, task.position, task.queue], ["queued", 0, 0, "office-headless"]);
    assert.equal((await capability("workspace.task.cancel", { id }, ada)).status, 200);
    assert.equal((await capability("workspace.task.get", { id }, ada)).body.state, "cancelled");
    assert.equal((await capability("office.tool.result", { id }, ada)).status, 404);
  });

  test(`Office job content requires its original user and app grant plus current file access (${database})`, async (context) => {
    const pgServer = database === "postgres" ? await startTestPostgres() : undefined;
    const { capability, app, person } = await accountsServer(context, { WORKSPACE_DATABASE: database, WORKSPACE_DATABASE_URL: await pgServer?.database() ?? "", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" });
    if (pgServer) context.after(() => pgServer.stop());
    const ada = await person("ada", "member"), grace = await person("grace", "member"), admin = await person("admin", "admin");
    const first = await app("Assistant One", grace, { scope: "read", items: [kindGrant("drive.file", "edit", "read"), kindGrant("workspace.task", "read")] });
    const second = await app("Assistant Two", grace, { scope: "read", items: [kindGrant("workspace.task", "read")] });
    const secret = "Quarterly figures are 41719";
    const doc = await capability("office.document.create", { kind: "doc", name: "Private", text: secret }, ada);
    assert.equal(doc.status, 200, JSON.stringify(doc.body));
    const id = doc.body.id;
    const subject = { kind: "user", id: "grace" };
    assert.equal((await capability("drive.access.grant", { id, subject, role: "viewer" }, ada)).status, 200);
    const enable = async (headers: Headers) => {
      const accepted = await capability("office.tool.submit", { capability: "office.doc.read", input: { id } }, headers);
      assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
      const task = { id: accepted.body.id };
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const entry = (await capability("workspace.task.get", task, headers)).body;
        if (entry.state === "done") return task;
        assert.notEqual(entry.state, "failed", JSON.stringify(entry));
        await wait(50);
      }
      throw new Error("The queued document read did not finish");
    };
    const task = await enable(first.headers);
    assert.deepEqual((await capability("office.tool.result", task, first.headers)).body, { value: secret });
    for (const headers of [second.headers, grace, ada, admin]) {
      assert.equal((await capability("office.tool.result", task, headers)).status, 404);
    }
    for (const [name, input, headers] of [
      ["workspace.task.get", task, first.headers], ["workspace.task.list", {}, grace], ["admin.task.list", {}, admin],
    ] as const) {
      const result = await capability(name, input, headers);
      assert.equal(result.status, 200);
      assert.ok(JSON.stringify(result.body).includes(task.id));
      assert.ok(!JSON.stringify(result.body).includes(secret));
      assert.ok(!JSON.stringify(result.body).includes("checkpoint"));
    }
    const sheet = (await capability("office.document.create", { kind: "sheet", name: "Workbook", rows: [[1]] }, ada)).body.id;
    assert.equal((await capability("drive.access.grant", { id: sheet, subject, role: "viewer" }, ada)).status, 200);
    const privateName = "Payroll-41719";
    const rejected = (await capability("office.tool.submit", { capability: "office.sheet.read", input: { id: sheet, sheet: privateName } }, first.headers)).body;
    const until = Date.now() + 20_000;
    let failed: TaskView;
    do {
      failed = (await capability("workspace.task.get", rejected, first.headers)).body;
      if (failed.state === "failed") break;
      assert.ok(Date.now() < until, JSON.stringify(failed));
      await wait(50);
    } while (true);
    assert.equal(failed.error?.code, "invalid_input");
    assert.ok(!JSON.stringify(failed).includes(privateName));
    assert.ok(!JSON.stringify((await capability("admin.task.list", {}, admin)).body).includes(privateName));
    const details = await capability("office.tool.result", rejected, first.headers);
    assert.equal(details.status, 400);
    assert.ok(details.body.message.includes(privateName), JSON.stringify(details.body));
    assert.equal((await capability("office.tool.result", rejected, second.headers)).status, 404);
    assert.equal((await capability("drive.access.revoke", { id: sheet, subject }, ada)).status, 200);
    assert.equal((await capability("office.tool.result", rejected, first.headers)).status, 403);
    assert.equal((await capability("drive.access.revoke", { id, subject }, ada)).status, 200);
    const lost = await capability("office.tool.result", task, first.headers);
    assert.equal(lost.status, 403);
    assert.deepEqual([lost.body.code, lost.body.detail?.resolution], ["forbidden", "ask_resource_owner"]);
    assert.equal((await capability("drive.access.grant", { id, subject, role: "viewer" }, ada)).status, 200);
    const grants = (await capability("identity.app.list", {}, grace)).body as { name: string; grant: string }[];
    const grant = grants.find((entry) => entry.name === "Assistant One")!.grant;
    assert.equal((await capability("identity.app.revoke", { grant }, grace)).status, 200);
    assert.equal((await capability("office.tool.result", task, first.headers)).status, 401);
    assert.equal((await capability("office.tool.result", task, second.headers)).status, 404);
  });
}
