import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import pg from "pg";
import { openBlobStores } from "@open-workspace/connector-storage";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import type { StoredBlob } from "@open-workspace/server-core/storage";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";

for (const kind of ["sqlite", "postgres"] as const) {
  test(`Office recovers a committed change after an outbox outage and rolls back an unpublished export (${kind})`, async () => {
    const data = await mkdtemp(join(tmpdir(), "workspace-office-outbox-"));
    const postgres = kind === "postgres" ? await startTestPostgres() : undefined;
    const url = await postgres?.database();
    const storageEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) => key === "WORKSPACE_STORAGE" || key.startsWith("WORKSPACE_S3_")));
    const prefix = `t1-recovery-${kind}-${randomUUID()}`;
    const config = (worker: string, modules?: string) => readConfig({
      ...storageEnvironment, WORKSPACE_S3_PREFIX: prefix, WORKSPACE_DATA: data, WORKSPACE_DATABASE: kind, WORKSPACE_DATABASE_URL: url, WORKSPACE_WORKER: worker,
      WORKSPACE_MODULES: modules, WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", WORKSPACE_WORKER_INTERVAL: "50",
    });
    const { stores } = openBlobStores(config("off").storage, data);
    const blobs = stores.area("blobs");
    const objects = async () => {
      const listed: StoredBlob[] = [];
      for await (const item of blobs.list()) listed.push(item);
      return listed;
    };
    let api = await compose(config("embedded"));
    const pgClient = url ? new pg.Client({ connectionString: url }) : undefined;
    const sqlite = url ? undefined : new DatabaseSync(join(data, "workspace.sqlite"));
    await pgClient?.connect();
    const exec = async (query: string) => pgClient ? (await pgClient.query(query)).rows : sqlite!.exec(query);
    const failEvent = async (name: "office.document.changed" | "office.document.exported" | "office.sheet.range.changed") => {
      if (pgClient) {
        await exec(`CREATE OR REPLACE FUNCTION reject_office_event() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN IF NEW.type = '${name}' THEN RAISE EXCEPTION 'simulated outbox failure'; END IF; RETURN NEW; END $$`);
        await exec("CREATE TRIGGER reject_office BEFORE INSERT ON outbox FOR EACH ROW EXECUTE FUNCTION reject_office_event()");
      } else {
        await exec(`CREATE TRIGGER reject_office BEFORE INSERT ON outbox WHEN NEW.type = '${name}' BEGIN SELECT RAISE(ABORT, 'simulated outbox failure'); END`);
      }
    };
    const restore = () => exec(pgClient ? "DROP TRIGGER reject_office ON outbox" : "DROP TRIGGER reject_office");
    const call = (id: string, input: object, key?: string) => api.app.inject({ method: "POST", url: `/workspace-api/capabilities/${id}`, payload: input,
      headers: key ? { "idempotency-key": key } : undefined });
    const ok = async (id: string, input: object, key?: string) => {
      const response = await call(id, input, key);
      assert.equal(response.statusCode, 200, `${id}: ${response.body}`);
      return response.json();
    };
    const until = async (query: () => Promise<boolean>) => {
      const deadline = Date.now() + 30_000;
      while (!await query()) { assert.ok(Date.now() < deadline, "Timed out waiting for the worker"); await wait(50); }
    };
    try {
      const file = await ok("office.document.create", { kind: "doc", name: "Notes", text: "Start" });
      await failEvent("office.document.changed");
      const append = { id: file.id, text: "Only once" };
      const text = await ok("office.doc.write", append, "one-change");
      assert.equal(await ok("office.doc.write", append, "one-change"), text);
      assert.equal((await ok("office.doc.read", { id: file.id })).split("Only once").length, 2);
      const events = async (type: string, subject = file.id) => (await ok("admin.event.list", { type, limit: 100 })).filter((event: { subject: string }) => event.subject === subject);
      assert.equal((await events("office.document.changed")).length, 0);
      await api.close();
      await restore();
      api = await compose(config("embedded"));
      await until(async () => (await events("office.document.changed")).length === 1);
      assert.equal((await events("office.document.changed"))[0].data.capability, "office.doc.write");
      assert.equal(await ok("office.doc.write", append, "one-change"), text);

      // Restart after the edited event was delivered but before its changed sibling reached the outbox.
      const sheet = await ok("office.document.create", { kind: "sheet", name: "Revisions" });
      await failEvent("office.sheet.range.changed");
      await ok("office.sheet.write", { id: sheet.id, cell: "B4", rows: [[23]] });
      await until(async () => (await events("office.sheet.range.edited", sheet.id)).length === 1);
      assert.deepEqual(await events("office.sheet.range.changed", sheet.id), []);
      await api.close();
      await restore();
      api = await compose(config("embedded"));
      await until(async () => (await events("office.sheet.range.changed", sheet.id)).length === 1);
      assert.equal((await events("office.sheet.range.edited", sheet.id)).length, 1);
      const [recovered] = await events("office.sheet.range.changed", sheet.id);
      assert.deepEqual(recovered.data.ranges, [{ startRow: 3, endRow: 3, startColumn: 1, endColumn: 1 }]);

      await failEvent("office.document.exported");
      const task = await ok("office.document.export", { id: file.id }, "one-export");
      const status = async () => ok("workspace.task.get", { id: task.id });
      await until(async () => (await status()).state === "retrying");
      const copies = async () => (await ok("drive.file.list", {})).filter((entry: { name: string }) => entry.name === "Notes.docx");
      assert.equal((await copies()).length, 0);
      assert.deepEqual(await objects(), []);
      await restore();
      assert.equal((await ok("office.document.export", { id: file.id }, "one-export")).id, task.id);
      await until(async () => (await status()).state === "done");
      const [copy] = await copies();
      const published = await objects();
      assert.equal(published.length, 1);
      const object = published[0];
      assert.ok(object.key.startsWith(copy.id + "."));
      const result = (await status()).output;
      assert.deepEqual([copy.id, object.size], [result.id, result.size]);
      const digest = createHash("sha256");
      for await (const chunk of await blobs.read(object.key)) digest.update(chunk);
      const rowQuery = "SELECT blob_key, size, sha256 FROM file_contents WHERE file_id = ";
      const row = pgClient ? (await pgClient.query(rowQuery + "$1", [copy.id])).rows[0] : sqlite!.prepare(rowQuery + "?").get(copy.id)!;
      assert.deepEqual([row.blob_key, Number(row.size), row.sha256], [object.key, object.size, digest.digest("hex")]);
      assert.equal((await copies()).length, 1);
      assert.equal((await events("office.document.exported")).length, 1);
      // The original actor can still follow a queue entry made under the older capability-wide key after upgrading.
      await exec("UPDATE tasks SET idempotency_key = 'office.document.export:one-export' WHERE kind = 'workspace.capability.run'");
      assert.equal((await ok("office.document.export", { id: file.id }, "one-export")).id, task.id);
      assert.equal((await call("office.document.export", { id: file.id, name: "Other" }, "one-export")).statusCode, 409);
      assert.equal((await copies()).length, 1);

      await api.close();
      api = await compose(config("embedded", "files,office,organization,admin"));
      const offline = await ok("office.document.create", { kind: "doc", name: "Snapshot", text: "Initial" });
      await failEvent("office.document.changed");
      const fallback = { id: offline.id, text: "Append once" };
      assert.equal((await call("office.doc.write", fallback, "snapshot-change")).statusCode, 500);
      assert.equal(await ok("office.doc.read", { id: offline.id }), "Initial");
      await restore();
      assert.equal(await ok("office.doc.write", fallback, "snapshot-change"), "Initial\nAppend once");
      assert.equal(await ok("office.doc.write", fallback, "snapshot-change"), "Initial\nAppend once");
    } finally {
      await api.close();
      await stores.close();
      await pgClient?.end();
      sqlite?.close();
      await postgres?.stop();
      removeTestDirectory(data);
    }
  });
}
