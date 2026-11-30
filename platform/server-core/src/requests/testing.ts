import assert from "node:assert/strict";
import { test } from "node:test";
import type { RequestRecord, RequestRepository } from "./repository.ts";

/* What every request repository does, run against each (memory here, both databases in platform/database). */

const base = (id: string, change: Partial<RequestRecord> = {}): RequestRecord => ({
  id, workspace: "default", kind: "access", state: "waiting", key: `access:${id}`, asker: { id: "ada", name: "Ada", kind: "person" },
  route: [["person:grace"], ["administrators"]], stage: 0, lifeMs: 1000, createdAt: 100, expiresAt: 1100, ...change,
});

export function requestRepositoryContract(name: string, make: () => RequestRepository | Promise<RequestRepository>) {
  test(`${name}: a request is kept as it was given, and asking again while it waits answers the same one`, async () => {
    const store = await make();
    const whole = base("r1", {
      kind: "confirmation", key: "k", app: { client: "app", name: "Assistant", grant: "g1" }, capability: "mail.message.send", description: "Sends a mail.",
      action: "send_as", resource: { type: "mail.mailbox", id: "m1", name: "Sales" }, shown: { recipients: ["chen@example.com"], attachments: [{ id: "f1", version: "3" }] },
      rule: { key: "copilot.agentExternalActions", level: "organization" }, message: "Please", fingerprint: "abc", task: "t1", payload: { role: "editor" },
    });
    assert.deepEqual(await store.add(whole), whole);
    assert.deepEqual(await store.get("r1"), whole);
    assert.equal((await store.add(base("r2", { key: "k", createdAt: 200 }))).id, "r1", "the waiting request answers");
    assert.equal(await store.get("r2"), undefined);
    // The same key in another organization is another request.
    assert.equal((await store.add(base("r3", { key: "k", workspace: "other" }))).id, "r3");
    // Once it has ended, the key asks anew, and the newest is the latest.
    assert.equal((await store.end("r1", { state: "declined", at: 300, by: { id: "grace", name: "Grace" }, reason: "Not today" }))?.state, "declined");
    assert.deepEqual([(await store.get("r1"))?.decidedBy, (await store.get("r1"))?.reason, (await store.get("r1"))?.decidedAt], [{ id: "grace", name: "Grace" }, "Not today", 300]);
    assert.equal((await store.add(base("r4", { key: "k", createdAt: 400 }))).id, "r4");
    assert.equal((await store.latest("default", "k"))?.id, "r4");
    assert.equal((await store.latest("other", "k"))?.id, "r3");
    assert.equal(await store.latest("default", "none"), undefined);
  });

  test(`${name}: a request ends once, and an approved one is used once`, async () => {
    const store = await make();
    await store.add(base("r1"));
    assert.equal(await store.use("r1", 150), false, "a waiting request has nothing to use");
    const by = { id: "grace", name: "Grace", taskReview: "assignment-v2" };
    assert.equal((await store.end("r1", { state: "approved", at: 200, by }))?.state, "approved");
    assert.deepEqual((await store.get("r1"))?.decidedBy, by);
    assert.equal(await store.end("r1", { state: "declined", at: 300 }), undefined, "it no longer waited");
    assert.equal((await store.get("r1"))?.state, "approved");
    assert.equal(await store.use("r1", 400), true);
    assert.equal(await store.use("r1", 500), false);
    assert.equal((await store.get("r1"))?.usedAt, 400);
  });

  test(`${name}: requests are listed for their asker, and for a decider only while their stage is in turn`, async () => {
    const store = await make();
    await store.add(base("r1", { createdAt: 100 }));
    await store.add(base("r2", { createdAt: 200, asker: { id: "bob", name: "Bob", kind: "person" }, route: [["managers:drive.drive:d1", "person:grace"]] }));
    await store.add(base("r3", { createdAt: 300, route: [["person:hedy"]] }));
    await store.add(base("r4", { createdAt: 400, workspace: "other" }));
    const ids = async (filter: Parameters<RequestRepository["list"]>[0]) => (await store.list(filter)).map((request) => request.id);
    assert.deepEqual(await ids({ workspace: "default", limit: 10 }), ["r3", "r2", "r1"]);
    assert.deepEqual(await ids({ workspace: "default", asker: "ada", limit: 10 }), ["r3", "r1"]);
    assert.deepEqual(await ids({ workspace: "default", asker: "ada", limit: 1 }), ["r3"]);
    assert.deepEqual(await ids({ workspace: "default", deciders: ["person:grace"], limit: 10 }), ["r2", "r1"]);
    assert.deepEqual(await ids({ workspace: "default", deciders: ["managers:drive.drive:d1", "person:nobody"], limit: 10 }), ["r2"]);
    assert.deepEqual(await ids({ workspace: "default", deciders: ["administrators"], limit: 10 }), [], "the administrators' stage is not in turn");
    assert.deepEqual(await ids({ workspace: "default", deciders: [], limit: 10 }), []);
    await store.add(base("same-time", { createdAt: 200 }));
    assert.deepEqual(await ids({ workspace: "default", deciders: ["person:grace"], before: { createdAt: 200, id: "same-time" }, limit: 2 }), ["r2", "r1"]);
    await store.end("same-time", { state: "cancelled", at: 201 });
    // The next stage: the first deciders no longer see it, the administrators do.
    assert.equal(await store.advance("r1", 0, 5000), true);
    assert.equal(await store.advance("r1", 0, 9000), false, "it left that stage already");
    assert.deepEqual([(await store.get("r1"))?.stage, (await store.get("r1"))?.expiresAt], [1, 5000]);
    assert.equal(await store.advance("r1", 1, 9000), false, "there is no stage after the last");
    assert.deepEqual(await ids({ workspace: "default", deciders: ["person:grace"], limit: 10 }), ["r2"]);
    assert.deepEqual(await ids({ workspace: "default", deciders: ["administrators"], limit: 10 }), ["r1"]);
    // A decided request waits for nobody.
    await store.end("r2", { state: "approved", at: 500 });
    assert.deepEqual(await ids({ workspace: "default", deciders: ["person:grace", "managers:drive.drive:d1"], limit: 10 }), []);
    assert.deepEqual(await ids({ workspace: "default", states: ["approved"], limit: 10 }), ["r2"]);
  });

  test(`${name}: what ran out is found oldest first, decisions a task waits for are found, and old ends are forgotten`, async () => {
    const store = await make();
    await store.add(base("late", { expiresAt: 900 }));
    await store.add(base("later", { expiresAt: 950, task: "t2" }));
    await store.add(base("still", { expiresAt: 5000, task: "t3" }));
    await store.add(base("done", { expiresAt: 800, task: "t4" }));
    await store.end("done", { state: "approved", at: 850 });
    assert.deepEqual((await store.expired(1000, 10)).map((request) => request.id), ["late", "later"]);
    assert.deepEqual((await store.expired(1000, 1)).map((request) => request.id), ["late"]);
    await store.end("later", { state: "lapsed", at: 1000 });
    assert.deepEqual((await store.decidedSince(900, 10)).map((request) => request.id).sort(), ["later"]);
    assert.deepEqual((await store.decidedSince(0, 10)).map((request) => request.id).sort(), ["done", "later"]);
    await store.purge(900);
    assert.equal(await store.get("done"), undefined);
    assert.ok(await store.get("later"));
    assert.ok(await store.get("late"), "a waiting request is not forgotten");
  });

  test(`${name}: a change that fails inside a transaction is taken back`, async () => {
    const store = await make();
    await assert.rejects(store.atomically(async (inside) => {
      await inside.add(base("r1"));
      throw new Error("no");
    }), /no/);
    assert.equal(await store.get("r1"), undefined);
  });
}
