import assert from "node:assert/strict";
import { test } from "node:test";
import type { AuditRecord, AuditRepository } from "./audit.ts";
import type { IdempotencyRepository } from "./idempotency.ts";

/* What every audit log and idempotency store does, run against each (memory here, both databases in platform/database). */

const record = (id: string, change: Partial<AuditRecord> = {}): AuditRecord => ({
  id, workspace: "default", at: 100, actor: { id: "ada", name: "Ada", kind: "person" }, channel: "http", capability: "drive.file.create",
  outcome: "done", requestId: `r-${id}`, ...change,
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
}
