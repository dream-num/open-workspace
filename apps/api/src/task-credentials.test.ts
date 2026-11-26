import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { TASK_REFERENCE_TOKEN_TYPE, TASK_TOKEN_EXCHANGE } from "@open-workspace/core/api";
import type { MentionTask } from "@open-workspace/core/mention-task";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { TASK_CREDENTIALS, type TaskCredentials } from "@open-workspace/identity-server";
import type { ServerModule } from "@open-workspace/server-core/module";
import { createLogger } from "./logs.ts";
import { installed } from "./modules.ts";
import { accountsServer, bearer } from "./testing.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": mention task credentials (AGP-084)", async t => {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  const records = new Map<string, MentionTask>();
  let issuer: TaskCredentials;
  const fixture: ServerModule = {
    manifest: { id: "taskfixture", platform: 1, version: "1", requires: [TASK_CREDENTIALS] },
    start(_context, services) {
      issuer = services.get(TASK_CREDENTIALS);
      issuer.registerTasks(async (_workspace, id) => records.get(id));
      return {};
    },
  };
  const lines: string[] = [];
  const log = createLogger({ format: "json", level: "debug", write: line => lines.push(line) });
  try {
    const api = await accountsServer(t, {
      WORKSPACE_DATABASE: engine, ...(postgres && { WORKSPACE_DATABASE_URL: await postgres.database() }),
      WORKSPACE_MODULES: "files,drive,office,organization,authorization,admin,models,copilot,taskfixture",
    }, [...installed, fixture], { log });
    const owner = await api.person("owner", "owner");
    const ada = await api.person("ada", "member", "default", 600_000);
    const ben = await api.person("ben", "member", "default", 600_000);
    const { client } = await api.app("Mentioned connector", ada);
    await api.app("Mentioned connector", ben, "read write", "default", client);
    const grant = (await api.database.apps.grantOf("default", "ada", client))!;
    const file = async (name: string) => {
      const response = await api.capability("office.document.create", { kind: "sheet", name }, ada);
      assert.equal(response.status, 200);
      return response.body.id as string;
    };
    const inside = await file("Named sheet");
    const outside = await file("Other sheet");
    const items: string[] = [];
    for (const id of [inside, outside]) {
      const item = randomUUID();
      await api.database.apps.putGrantItem({ id: item, grant: grant.id, acts: ["drive.file.read"],
        resource: { kind: "drive.file", id }, confirm: false, source: "consent", grantedBy: "ada", createdAt: Date.now() });
      items.push(item);
    }
    function task(author = "ada") {
      const target = { workspace: "default", type: "drive.file", id: inside };
      const record = { id: randomUUID(), workspace: "default", connector: client, author,
        conversation: "room", thread: "thread", message: "mention", state: "running", files: [inside],
        reach: { capability: "drive.file.read", channel: "automation", targets: [target], uses: [{ resource: target, action: "read" }], items } } satisfies MentionTask;
      records.set(record.id, record);
      return record;
    }
    const secrets: string[] = [];
    const reference = async (record: MentionTask, person = record.author) => {
      const value = await issuer.reference({ workspace: record.workspace, client, person, task: record.id });
      secrets.push(value);
      return value;
    };
    const exchange = (subject_token: string, extra = {}) => api.token({
      grant_type: TASK_TOKEN_EXCHANGE, subject_token, subject_token_type: TASK_REFERENCE_TOKEN_TYPE, ...extra,
    });
    const redeem = async (record: MentionTask) => {
      const result = await exchange(await reference(record));
      assert.equal(result.status, 200);
      secrets.push(result.body.access_token);
      return result.body.access_token as string;
    };
    await t.test("concurrent exchanges issue one bearer and no refresh token", async () => {
      const record = task();
      const before = Date.now();
      const ref = await reference(record);
      const stored = await api.database.apps.token(hash(ref));
      assert.ok(stored && stored.expiresAt >= before + 600_000 && stored.expiresAt <= Date.now() + 600_000);
      assert.equal(await api.database.apps.token(ref), undefined);
      const pair = await Promise.all([exchange(ref), exchange(ref)]);
      assert.deepEqual(pair.map(result => result.status).sort(), [200, 400]);
      const success = pair.find(result => result.status === 200)!;
      assert.equal(pair.find(result => result.status === 400)!.body.error, "invalid_grant");
      assert.equal(success.headers["cache-control"], "no-store");
      assert.deepEqual(Object.keys(success.body).sort(), ["access_token", "expires_in", "issued_token_type", "scope", "token_type"]);
      assert.equal(success.body.issued_token_type, "urn:ietf:params:oauth:token-type:access_token");
      assert.equal(success.body.token_type, "Bearer");
      assert.equal(success.body.expires_in, 3600);
      assert.equal(success.body.scope, "read write");
      secrets.push(success.body.access_token);
      const token = await api.database.apps.token(hash(success.body.access_token));
      assert.deepEqual([token?.kind, token?.user.id, token?.client.id, token?.grant.workspace, token?.task],
        ["task-access", "ada", client, "default", record.id]);
      const resolved = await issuer.resolve(success.body.access_token);
      assert.deepEqual(resolved?.principal.via, { client, name: "Mentioned connector", grant: grant.id, task: record.id });
      assert.deepEqual(resolved?.checkReach(record.reach.targets, record.reach.uses), record.reach.items);
      assert.equal((await exchange(ref)).body.error, "invalid_grant");
    });
    await t.test("an expired reference and one with the wrong type or connector grant nothing", async () => {
      const record = task();
      const ref = randomUUID();
      await api.database.apps.putTaskReference(hash(ref), grant.id, record.id, Date.now() - 600_000, Date.now());
      assert.equal((await exchange(ref)).body.error, "invalid_grant");
      const fresh = await reference(record);
      assert.equal((await exchange(fresh, { client_id: "other" })).body.error, "invalid_grant");
      assert.equal((await exchange(fresh, { subject_token_type: "other" })).body.error, "invalid_request");
    });
    await t.test("the issuer and the exchange both check the task's person (AGP-002)", async () => {
      const record = task("ben");
      await assert.rejects(reference(record, "ada"), { code: "forbidden" });
      const ref = await reference(record);
      records.set(record.id, { ...record, author: "ada" });
      assert.equal((await exchange(ref)).body.error, "invalid_grant");
    });
    await t.test("the task resolver checks every target, workspace, source and action against the recorded reach", async () => {
      const record = task();
      const resolved = await issuer.resolve(await redeem(record));
      assert.ok(resolved);
      const [named] = record.reach.targets;
      for (const other of [{ ...named, id: outside }, { ...named, workspace: "other" }, { ...named, type: "chat.message" },
        { ...named, source: { connection: "other", id: inside } }]) {
        assert.throws(() => resolved.checkReach([named, other], [{ resource: named, action: "read" }, { resource: other, action: "read" }]), { code: "forbidden" });
      }
      assert.throws(() => resolved.checkReach([named], [{ resource: named, action: "edit" }]), { code: "forbidden" });
      assert.throws(() => resolved.checkReach([], []), { code: "forbidden" });
    });
    await t.test("redispatch replaces the old bearer and grant revocation ends the replacement", async () => {
      const record = task("ben");
      const first = await redeem(record);
      const next = await redeem(record);
      assert.equal(await issuer.resolve(first), undefined);
      const secondGrant = (await api.database.apps.grantOf(record.workspace, record.author, client))!;
      assert.equal((await issuer.resolve(next))?.principal.via?.grant, secondGrant.id);
      await api.database.apps.revokeGrant(secondGrant.id, Date.now());
      assert.equal(await issuer.resolve(next), undefined);
      await api.app("Mentioned connector", ben, "read write", "default", client);
    });
    await t.test("a bearer expires even while its task runs and its grant stands", async () => {
      const record = task();
      const ref = await reference(record);
      const access = randomUUID();
      const now = Date.now();
      assert.equal(await api.database.apps.exchangeTaskReference(hash(ref), hash(access), now, now), true);
      assert.equal(await issuer.resolve(access), undefined);
    });
    for (const state of ["completed", "failed", "cancelled"] as const) {
      await t.test(state + " prevents exchange and ends outstanding credentials", async () => {
        const pending = task();
        const ref = await reference(pending);
        records.set(pending.id, { ...pending, state });
        assert.equal((await exchange(ref)).body.error, "invalid_grant");
        const running = task();
        const token = await redeem(running);
        records.set(running.id, { ...running, state });
        assert.equal(await issuer.resolve(token), undefined);
        await issuer.end(running.workspace, running.id);
        assert.ok((await api.database.apps.token(hash(token)))?.revokedAt);
        assert.equal((await api.capability("drive.file.read", { id: inside }, bearer(token))).status, 401);
        assert.equal((await api.mcp("tools/call", { name: "drive_file_read", arguments: { id: inside } }, bearer(token))).status, 401);
      });
    }
    for (const channel of ["http", "mcp"] as const) {
      const read = async (token: string, id: string) => {
        if (channel === "http") {
          const { status, body } = await api.capability("drive.file.read", { id }, bearer(token));
          return status === 200 ? "allowed" : body.detail?.resolution ?? body.code;
        }
        const { status, body } = await api.mcp("tools/call", { name: "drive_file_read", arguments: { id } }, bearer(token));
        if (status !== 200) return body.error?.data?.code ?? status;
        return body.result.isError ? body.result.structuredContent.detail?.resolution : "allowed";
      };
      await t.test(channel + ": current grant and file access allow only the named file", async () => {
        const token = await redeem(task());
        const named = await read(token, inside);
        const other = await read(token, outside);
        assert.equal(named, "allowed");
        assert.ok(other === "ask_resource_owner" || other === "approve_yourself");
      });
      await t.test(channel + ": the second member needs personal access even with a grant item", async () => {
        const record = task("ben");
        const second = (await api.database.apps.grantOf("default", "ben", client))!;
        const item = randomUUID();
        await api.database.apps.putGrantItem({ id: item, grant: second.id, acts: ["drive.file.read"],
          resource: { kind: "drive.file", id: inside }, confirm: false, source: "consent", grantedBy: "ben", createdAt: Date.now() });
        record.reach.items = [item];
        assert.equal(await read(await redeem(record), inside), "ask_resource_owner");
      });
      await t.test(channel + ": organization policy still decides each call", async () => {
        const token = await redeem(task());
        const version = channel === "http" ? 0 : 2;
        const set = (value: string, expectedVersion: number) => api.capability("admin.setting.change",
          { key: "copilot.agentAppDrive", value, expectedVersion }, owner);
        assert.equal((await set("off", version)).status, 200);
        try { assert.equal(await read(token, inside), "forbidden_by_policy"); }
        finally { assert.equal((await set("change", version + 1)).status, 200); }
      });
      await t.test(channel + ": a replacement grant cannot enlarge a running task", async () => {
        const record = task();
        const old = randomUUID();
        const item = { id: old, grant: grant.id, acts: ["drive.file.read"], resource: { kind: "drive.file", id: inside },
          source: "consent" as const, confirm: false, grantedBy: "ada", createdAt: Date.now() };
        await api.database.apps.putGrantItem(item);
        record.reach.items = [old];
        const token = await redeem(record);
        await api.database.apps.revokeGrantItem(old, Date.now());
        await api.database.apps.putGrantItem({ ...item, id: randomUUID() });
        assert.equal(await read(token, inside), "approve_yourself");
      });
    }
    await t.test("audit rows, published events and request logs contain no reference or bearer", async () => {
      const filter = { workspace: "default", limit: 1000 };
      const audit = await api.database.work.audit.list(filter);
      const events = await api.database.work.outbox.list(filter);
      assert.ok(audit.length && events.length && lines.length);
      for (const surface of [audit, events, lines]) {
        const serialized = JSON.stringify(surface);
        assert.equal(secrets.some(value => serialized.includes(value)), false);
      }
    });
  } finally {
    if (postgres) t.after(() => postgres.stop());
  }
});
