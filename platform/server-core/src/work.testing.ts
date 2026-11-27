import assert from "node:assert/strict";
import { test } from "node:test";
import type { AuditRecord, AuditRepository } from "./audit.ts";
import type { IdempotencyRepository } from "./idempotency.ts";

/* What every audit log and idempotency store does, run against each (memory here, both databases in platform/database). */

// A record as the pipeline writes it names its task: a call that belongs to no chain is a task of its own.
const record = (id: string, change: Partial<AuditRecord> = {}): AuditRecord => ({
  id, workspace: "default", at: 100, actor: { id: "ada", name: "Ada", kind: "person" }, channel: "http", capability: "drive.file.create",
  outcome: "done", requestId: `r-${id}`, task: `r-${id}`, ...change,
});

export function auditContract(name: string, make: () => AuditRepository | Promise<AuditRepository>) {
  test(`${name}: audit records are kept as given and listed newest first by organization, with filters`, async () => {
    const store = await make();
    await store.add(record("a1", { correlationId: "c1", taskId: "t1", delegation: { client: "app-1", name: "Notes app", grant: "g-1" } }));
    await store.add(record("a2", { at: 200, outcome: "forbidden", actor: { id: "grace", name: "Grace", kind: "person" } }));
    await store.add(record("a3", { at: 300, capability: "drive.file.trash" }));
    await store.add(record("a4", { at: 400, workspace: "other" }));
    assert.deepEqual((await store.list({ workspace: "default", limit: 10 })).map((entry) => entry.id), ["a3", "a2", "a1"]);
    // The app a person acted through is kept with the record (AG-03).
    assert.deepEqual((await store.list({ workspace: "default", limit: 10 }))[2], record("a1", { correlationId: "c1", taskId: "t1", delegation: { client: "app-1", name: "Notes app", grant: "g-1" } }));
    assert.deepEqual((await store.list({ workspace: "default", actor: "grace", limit: 10 })).map((entry) => entry.id), ["a2"]);
    assert.deepEqual((await store.list({ workspace: "default", outcome: "done", limit: 10 })).map((entry) => entry.id), ["a3", "a1"]);
    assert.deepEqual((await store.list({ workspace: "default", capability: "drive.file.trash", limit: 10 })).map((entry) => entry.id), ["a3"]);
    assert.deepEqual((await store.list({ workspace: "default", before: "a3", limit: 1 })).map((entry) => entry.id), ["a2"]);
  });

  test(`${name}: the audit is filtered by a period, a kind of action and a file (ENT-015)`, async () => {
    const store = await make();
    const about = (id: string) => ({ resource: { workspace: "default", type: "drive.file", id } });
    await store.add(record("b1", { at: 1000, capability: "drive.file.download", operation: about("file-1") }));
    await store.add(record("b2", { at: 2000, capability: "drive.admin.file.transfer", operation: about("file-1") }));
    await store.add(record("b3", { at: 3000, capability: "drive.file.download", operation: about("file-2") }));
    await store.add(record("b4", { at: 4000, capability: "identity.session.end" }));
    const ids = async (filter: Omit<Parameters<AuditRepository["list"]>[0], "workspace" | "limit">) =>
      (await store.list({ workspace: "default", limit: 10, ...filter })).map((entry) => entry.id);
    assert.deepEqual(await ids({ from: 2000, to: 4000 }), ["b3", "b2"]);
    assert.deepEqual(await ids({ kind: "drive." }), ["b3", "b2", "b1"]);
    assert.deepEqual(await ids({ kind: "drive.admin." }), ["b2"]);
    assert.deepEqual(await ids({ resource: "file-1" }), ["b2", "b1"]);
    assert.deepEqual(await ids({ resource: "file-1", kind: "drive.file.", from: 0, to: 1001 }), ["b1"]);
    // A kind is a prefix of the capability's name, never a pattern: a `%` or `_` in it matches itself alone.
    assert.deepEqual(await ids({ kind: "drive_file" }), []);
    assert.deepEqual(await ids({ kind: "%" }), []);
  });

  test(`${name}: the audit answers by task, by operation, by grant and by the agent a record was made through (AGP-044)`, async () => {
    const store = await make();
    const app = { client: "app-1", name: "Notes app", grant: "g-1" };
    const ada = { id: "ada", name: "Ada", kind: "person" as const };
    await store.add(record("c1", { task: "task-1", operationId: "op-1", delegation: app, grantItems: ["item-1", "item-2"], operation: { acts: [{ act: "edit", resource: "drive.file" }] } }));
    await store.add(record("c2", { task: "task-1", operationId: "op-1", delegation: app, outcome: "unavailable" }));
    await store.add(record("c3", { task: "task-2", operationId: "op-2", delegation: { ...app, client: "app-2", grant: "g-2" } }));
    await store.add(record("c4", { task: "copilot.run:r1", operationId: "op-3", actor: { ...ada, agent: { id: "agent-1", name: "Mochi" } } }));
    await store.add(record("c5", { task: "task-3", operationId: "op-4", actor: { id: "robot", name: "Robot", kind: "service" } }));
    const { task: _none, ...written } = record("c6", { operationId: "op-5", correlationId: "chain-9" });
    await store.add(written);
    const ids = async (filter: Omit<Parameters<AuditRepository["list"]>[0], "workspace" | "limit">) =>
      (await store.list({ workspace: "default", limit: 10, ...filter })).map((entry) => entry.id);
    const [kept] = await store.list({ workspace: "default", operation: "op-1", limit: 1, outcome: "done" });
    assert.deepEqual([kept.task, kept.operationId, kept.grantItems, kept.operation], ["task-1", "op-1", ["item-1", "item-2"], { acts: [{ act: "edit", resource: "drive.file" }] }]);
    assert.deepEqual(await ids({ task: "task-1" }), ["c2", "c1"]);
    assert.deepEqual(await ids({ operation: "op-1" }), ["c2", "c1"], "one act and its retry");
    assert.deepEqual(await ids({ grant: "g-2" }), ["c3"]);
    assert.deepEqual(await ids({ agent: "app-1" }), ["c2", "c1"]);
    assert.deepEqual(await ids({ agent: "agent-1" }), ["c4"], "a person's own agent is named by its account");
    assert.deepEqual(await ids({ agent: "robot" }), ["c5"], "a service account is its own agent");
    assert.deepEqual(await ids({ agent: true }), ["c5", "c4", "c3", "c2", "c1"], "what a person did themselves is left out");
    assert.deepEqual(await ids({ actor: "ada", agent: true }), ["c4", "c3", "c2", "c1"]);
    // A record a module wrote itself, which names no task, belongs to the one its chain says.
    assert.deepEqual(await ids({ task: "chain-9" }), ["c6"]);
  });

  test(`${name}: audit preserves the exact service, origin and resource revision alongside a person's records`, async () => {
    const store = await make();
    const request = record("request");
    const service = record("service", {
      actor: { id: "worker", name: "Worker", kind: "system" }, taskId: "t-2", outcome: "forbidden",
      operation: {
        service: "processor", onBehalfOf: request.actor.id,
        parent: { workspace: "default", type: "example.session", id: "session-1" },
        resource: { workspace: "default", type: "example.output", id: "output-1" }, resourceRevision: 3, model: "model-1",
      },
    });
    const voice = record("session", {
      capability: "models.voice.session",
      operation: {
        resource: { workspace: "default", type: "models.voice.session", id: "session" },
        use: "copilot.voice", engine: "server", connection: "connection-1", model: "speech-1", seconds: 1.4, ending: "reviewed",
      },
    });
    await store.add(request);
    await store.add(service);
    await store.add(voice);
    assert.deepEqual(await store.list({ workspace: "default", limit: 3 }), [voice, service, request]);
  });
}

export function idempotencyContract(name: string, make: () => IdempotencyRepository | Promise<IdempotencyRepository>) {
  test(`${name}: a key is claimed once, keeps its answer until it expires, and can be released`, async () => {
    const store = await make();
    const entry = { workspace: "default", actor: "ada", key: "k1", capability: "drive.file.create", fingerprint: "f1", createdAt: 100, expiresAt: 1000 };
    assert.equal(await store.claim(entry), undefined);
    const pending = await store.claim({ ...entry, createdAt: 200 });
    assert.deepEqual([pending?.state, pending?.fingerprint, pending?.capability], ["pending", "f1", "drive.file.create"]);
    await store.complete("default", "ada", "k1", { id: "f-1", nested: [1] });
    const done = await store.claim({ ...entry, createdAt: 300 });
    assert.deepEqual([done?.state, done?.output], ["done", { id: "f-1", nested: [1] }]);
    // Another caller's key, or the same key in another organization, is another key.
    assert.equal(await store.claim({ ...entry, actor: "grace" }), undefined);
    assert.equal(await store.claim({ ...entry, workspace: "other" }), undefined);
    // An expired key is free again.
    assert.equal(await store.claim({ ...entry, createdAt: 1000, expiresAt: 2000 }), undefined);
    await store.release("default", "ada", "k1");
    assert.equal(await store.claim({ ...entry, createdAt: 1100, expiresAt: 2000 }), undefined);
    await store.sweep(5000);
    assert.equal(await store.claim({ ...entry, createdAt: 5000, expiresAt: 6000 }), undefined);
  });

  test(`${name}: a key is read without being claimed, and not once it ran out`, async () => {
    const store = await make();
    const entry = { workspace: "default", actor: "ada", key: "k-read", capability: "drive.file.create", fingerprint: "f1", createdAt: 100, expiresAt: 1000 };
    assert.equal(await store.get("default", "ada", "k-read", 100), undefined);
    assert.equal(await store.claim(entry), undefined);
    assert.deepEqual([(await store.get("default", "ada", "k-read", 200))?.state, (await store.get("default", "ada", "k-read", 200))?.fingerprint], ["pending", "f1"]);
    await store.complete("default", "ada", "k-read", { id: "f-1" });
    const done = await store.get("default", "ada", "k-read", 300);
    assert.deepEqual([done?.state, done?.output, done?.capability], ["done", { id: "f-1" }, "drive.file.create"]);
    // Reading changes nothing: the key is still the first claim's, and another caller's is another key.
    assert.equal((await store.claim({ ...entry, createdAt: 400 }))?.state, "done");
    assert.equal(await store.get("default", "grace", "k-read", 300), undefined);
    assert.equal(await store.get("default", "ada", "k-read", 1000), undefined);
  });
}
