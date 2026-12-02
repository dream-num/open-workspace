import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { MailStarChange } from "@open-workspace/mail-contracts";
import { memoryMail } from "./memory.ts";
import { messageStars } from "./stars.ts";

const person: ExecutionContext = { workspace: "home", actor: { kind: "person", id: "reader", name: "Reader" }, requestId: "original", channel: "http", scopes: ["write"] };
const target = { mailbox: "reader@example.test", message: "message", starred: true };

test("independent handlers sharing one reservation make a single provider write and event", async t => {
  const store = memoryMail();
  const sent: string[] = [];
  const bus = { publish: async (context: ExecutionContext) => { sent.push(context.requestId); } } as never;
  const firstNode = messageStars(store, bus, Date.now), otherNode = messageStars(store, bus, Date.now);
  let entered = false, resume = false;
  let provider = false, writes = 0;
  const inspect = async (change: MailStarChange) => {
    const observed = provider;
    entered = true;
    await t.waitFor(() => assert.equal(resume, true), { interval: 5 });
    await change(observed, async next => { provider = next; writes++; });
  };
  const first = firstNode(person, ["imap"], target, inspect);
  await t.waitFor(() => assert.equal(entered, true), { interval: 5 });
  const second = otherNode({ ...person, requestId: "other" }, ["imap"], target, inspect);
  resume = true;
  assert.deepEqual(await Promise.all([first, second]), [target, target]);
  assert.equal(writes, 1);
  assert.deepEqual(sent, ["original"]);
});

test("a new node takes over an expired reservation after the provider applied the flag", async t => {
  const store = memoryMail();
  let clock = 1, provider = false, writes = 0;
  const emitted: string[] = [];
  const run = () => messageStars(store, { publish: async (origin: ExecutionContext) => { emitted.push(origin.requestId); } } as never, () => clock);
  const put = store.putStarOperation.bind(store);
  const interrupted = t.mock.method(store, "putStarOperation", async (...args: Parameters<typeof put>) => {
    if (args[3]?.leaseUntil === 0) throw Error("process stopped before releasing its reservation");
    return put(...args);
  });
  await assert.rejects(run()(person, ["imap"], target, change => change(provider, async next => {
    provider = next; writes++;
    throw Error("reply lost");
  })), /process stopped/);
  interrupted.mock.restore();
  clock += 120_000;
  await run()({ ...person, requestId: "restarted" }, ["imap"], target, change => change(provider, async next => { provider = next; writes++; }));
  assert.equal(writes, 1);
  assert.deepEqual(emitted, ["original"]);
});

test("an opposite request recovers the interrupted provider result under its original event identity", async () => {
  for (const committed of [false, true]) {
    const store = memoryMail();
    let provider = false;
    const writes: boolean[] = [], events: { id?: string; request: string; flag: boolean }[] = [];
    const publish = async (context: ExecutionContext, _type: string, data: typeof target, options: { id?: string }) => { events.push({ id: options.id, request: context.requestId, flag: data.starred }); };
    const run = messageStars(store, { publish } as never, Date.now);
    await assert.rejects(run(person, ["imap"], target, change => change(provider, async wanted => {
      if (committed) provider = wanted;
      throw Error("provider reply lost");
    })), /reply lost/);
    const inspect = async (change: MailStarChange) => change(provider, async next => { provider = next; writes.push(next); });
    await run({ ...person, requestId: "undo" }, ["imap"], { ...target, starred: false }, inspect);
    assert.deepEqual(writes, committed ? [false] : []);
    assert.deepEqual(events.map(item => [item.flag, item.request]), committed ? [[true, "original"], [false, "undo"]] : []);
    assert.ok(events.every(item => item.id));
  }
});
