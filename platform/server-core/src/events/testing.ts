import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { EventEnvelope } from "@open-workspace/core/event";
import { purgeExpiredEvents, type OutboxRepository } from "./repository.ts";

/* What every outbox does, run against each (memory here, both databases in platform/database). */

const event = (id: string, change: Partial<EventEnvelope> = {}): EventEnvelope => ({
  specversion: "1.0", id, source: "/workspaces/default/modules/drive", type: "drive.file.created", subject: `f-${id}`,
  time: "2026-11-21T10:00:00.000Z", datacontenttype: "application/json", data: { id: `f-${id}`, name: "Notes" }, typeversion: 1,
  workspace: "default", module: "drive", resourcetype: "drive.file", actorid: "ada", actorkind: "person", requestid: "r1", correlationid: "r1", causationid: "r1",
  ...change,
});

export function outboxContract(name: string, make: () => OutboxRepository | Promise<OutboxRepository>) {
  test(`${name}: retention applies by workspace, by dispatch time and only to dispatched events`, async () => {
    const store = await make();
    const day = 86_400_000;
    const now = 400 * day;
    for (const workspace of ["default", "other"]) {
      for (const age of [31, 90, 91, 181, 365, 366]) {
        const id = workspace + age;
        await store.add(event(id, { workspace }), 1);
        await store.dispatched([id], now - age * day);
      }
    }
    await store.add(event("queued"), 1);
    await purgeExpiredEvents(store, now, async workspace => workspace === "other" ? 365 : 90);
    const kept = async (workspace: string) => (await store.list({ workspace, limit: 10 })).map(row => row.id);
    assert.deepEqual(await kept("default"), ["queued", "default90", "default31"]);
    assert.deepEqual(await kept("other"), ["other365", "other181", "other91", "other90", "other31"]);
    await purgeExpiredEvents(store, now, async () => 180);
    assert.deepEqual(await kept("other"), ["other91", "other90", "other31"]);
    await purgeExpiredEvents(store, now, async workspace => workspace === "default" ? 30 : 365);
    assert.deepEqual(await kept("default"), ["queued"]);
    assert.deepEqual(await kept("other"), ["other91", "other90", "other31"]);
  });

  test(`${name}: author and half-open publication interval filter before pagination and respect private audiences`, async () => {
    const store = await make();
    await store.add(event("old"), 9);
    await store.add(event("first"), 10);
    await store.add(event("second"), 11);
    await store.add(event("other", { actorid: "grace" }), 11);
    await store.add(event("private", { audience: "actor" }), 12);
    await store.add(event("next"), 13);
    const query = { workspace: "default", actorId: "ada", since: 10, until: 13, reader: { id: "grace", kind: "person" }, limit: 1 };
    assert.deepEqual((await store.list(query)).map(row => row.id), ["second"]);
    assert.deepEqual((await store.list({ ...query, before: "second" })).map(row => row.id), ["first"]);
  });

  test(`${name}: outbox statistics follow pending timestamps independently of dispatch order`, async () => {
    const store = await make();
    assert.deepEqual(await store.stats(), { undispatched: 0 });
    await store.add(event("first"), 30);
    await store.add(event("oldest", { workspace: "other" }), 10);
    await store.add(event("second"), 30);
    assert.deepEqual(await store.stats(), { undispatched: 3, oldestUndispatchedAt: 10 });
    assert.deepEqual((await store.undispatched(2)).map(entry => entry.id), ["first", "oldest"]);
    await store.dispatched(["oldest"], 40);
    assert.deepEqual(await store.stats(), { undispatched: 2, oldestUndispatchedAt: 30 });
    await store.dispatched(["first", "second"], 50);
    assert.deepEqual(await store.stats(), { undispatched: 0 });
  });

  test(`${name}: events before and after consent have distinct positions even at the same instant`, async () => {
    const store = await make();
    for (const id of ["before", "consent", "after"]) await store.add(event(id), 10);
    const position = async (id: string) => {
      const value = await store.position("default", id);
      assert.ok(value);
      return BigInt(value);
    };
    const consent = await position("consent");
    assert.ok(await position("before") < consent);
    assert.ok(await position("after") > consent);
    assert.equal(await store.position("other", "after"), undefined);
    await store.dispatched(["before", "consent", "after"], 11);
    await store.purge(12, "default");
    assert.equal(await store.position("default", "consent"), undefined);
    await store.add(event("later"), 10);
    assert.ok(await position("later") > consent);
  });

  test(`${name}: events are kept as published, handed on once, in order, and listed by organization`, async () => {
    const store = await make();
    await store.add(event("e1"), 1);
    await store.add(event("e2", { type: "drive.file.changed" }), 2);
    await store.add(event("e3", { workspace: "other" }), 3);
    assert.deepEqual(await store.get("e1"), event("e1"));
    assert.deepEqual((await store.undispatched(2)).map((entry) => entry.id), ["e1", "e2"]);
    await store.dispatched(["e1", "e2"], 10);
    assert.deepEqual((await store.undispatched(10)).map((entry) => entry.id), ["e3"]);
    assert.deepEqual((await store.list({ workspace: "default", limit: 10 })).map((entry) => entry.id), ["e2", "e1"]);
    assert.deepEqual((await store.list({ workspace: "default", type: "drive.file.created", limit: 10 })).map((entry) => entry.id), ["e1"]);
    assert.deepEqual((await store.list({ workspace: "default", before: "e2", limit: 10 })).map((entry) => entry.id), ["e1"]);
    await store.purge(11, "default");
    assert.deepEqual([await store.get("e1"), (await store.get("e3"))?.id], [undefined, "e3"], "an event handed on is forgotten once it is old; one waiting is kept");
  });

  test(`${name}: a reader goes on from a cursor, oldest first, within what is kept`, async () => {
    const store = await make();
    for (const [index, id] of ["e1", "e2", "e3", "e4", "e5"].entries()) await store.add(event(id, index === 2 ? { workspace: "other" } : {}), (index + 1) * 10);
    const ids = (events: EventEnvelope[]) => events.map((entry) => entry.id);
    assert.deepEqual(ids(await store.following({ workspace: "default", since: 0, limit: 10 })), ["e1", "e2", "e4", "e5"]);
    assert.deepEqual(ids(await store.following({ workspace: "default", after: "e2", since: 0, limit: 10 })), ["e4", "e5"]);
    assert.deepEqual(ids(await store.following({ workspace: "default", after: "e1", since: 0, limit: 2 })), ["e2", "e4"]);
    assert.deepEqual(ids(await store.following({ workspace: "default", since: 25, limit: 10 })), ["e4", "e5"], "nothing published before `since`");
    assert.deepEqual(ids(await store.following({ workspace: "default", after: "e5", since: 0, limit: 10 })), []);
    assert.deepEqual(ids(await store.following({ workspace: "other", after: "e1", since: 0, limit: 10 })), ["e3"]);
  });

  test(`${name}: an event published in a transaction that fails is not there`, async () => {
    const store = await make();
    await assert.rejects(store.atomically(async (inside) => { await inside.add(event("gone"), 1); throw new Error("no"); }), /no/);
    assert.equal(await store.get("gone"), undefined);
    assert.deepEqual(await store.undispatched(10), []);
  });

  test(`${name}: a transaction asked for while another runs begins once that one has ended, and sees what it kept`, async () => {
    const store = await make();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const order: string[] = [];
    const first = store.atomically(async (inside) => {
      await inside.add(event("held"), 1);
      await held;
      order.push("the first ends");
    });
    await wait(20);
    const second = store.atomically(async (inside) => {
      order.push("the second begins");
      return inside.get("held");
    });
    await wait(20);
    order.push("released");
    release();
    const [, seen] = await Promise.all([first, second]);
    assert.deepEqual(order, ["released", "the first ends", "the second begins"]);
    assert.equal(seen?.id, "held");
  });
}
