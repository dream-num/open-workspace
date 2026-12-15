import assert from "node:assert/strict";
import { test } from "node:test";
import { routes } from "@open-workspace/core/api";
import fastify from "fastify";
import { admitCapabilities, capabilityAdmission } from "./admission.ts";

test("RT1: shared admission sheds before work, releases disconnected waiters and recovers in FIFO order", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pool = { max: 1, waiting: 1 };
  const admission = capabilityAdmission(() => pool);
  assert.equal(capabilityAdmission(() => undefined).acquire("test"), undefined);
  let index = 0;
  const take = () => {
    const ticket = admission.acquire(String(index++));
    assert.ok(ticket);
    return ticket;
  };
  const active = take(), other = take(), cancelled = take(), queued = take();
  const rest = Array.from({ length: 6 }, take);
  assert.equal(await active.ready, true);
  assert.equal(admission.acquire("extra"), false);
  cancelled.release();
  assert.equal(await cancelled.ready, false);
  const after = take();
  active.release();
  active.release();
  assert.equal(await queued.ready, true);
  t.mock.timers.tick(10_000);
  assert.equal(await after.ready, false);
  assert.deepEqual(await Promise.all(rest.map(turn => turn.ready)), Array(6).fill(false));
  pool.waiting = 0;
  const recovered = take();
  assert.equal(await recovered.ready, true);
  recovered.release();
  queued.release();
  other.release();
});

test("RT1: overload refuses before a capability runs and leaves the health endpoint available", async t => {
  const app = fastify();
  t.after(() => app.close());
  app.addHook("onRequest", admitCapabilities(() => ({ max: 1, waiting: 0 })));
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  const url = routes.capability("test.write");
  let writes = 0;
  app.post(url, async () => {
    writes++;
    await held;
    return { ok: true };
  });
  app.get("/health", async () => ({ ready: true }));
  app.post(routes.capability("test.read"), async () => ({ ok: true }));
  await app.ready();
  const post = async () => app.inject({ method: "POST", url });
  // Two writes run, six wait, and another route can still start.
  const pending = Array.from({ length: 8 }, post);
  await new Promise(resolve => setImmediate(resolve));
  try {
    const refused = await app.inject({ method: "POST", url: url + "?another=1" });
    assert.equal(refused.statusCode, 503);
    assert.equal(refused.headers["retry-after"], "1");
    assert.equal(refused.headers["x-workspace-window"], "2");
    assert.equal(refused.headers["x-workspace-admission"], "refused");
    assert.equal(refused.json().admitted, false);
    assert.equal((await app.inject("/health")).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: routes.capability("test.read") })).statusCode, 200);
    assert.equal(writes, 2);
  } finally { resume(); }
  for (const reply of await Promise.all(pending)) assert.equal(reply.statusCode, 200);
  assert.equal((await post()).statusCode, 200);
  assert.equal(writes, 9);
});


test("RT1: a full write window holds a burst in order and lets queued reads make progress", async () => {
  const pool = { max: 1, waiting: 1 };
  const admission = capabilityAdmission(() => pool);
  const take = (route: string) => {
    const ticket = admission.acquire(route);
    assert.ok(ticket);
    return ticket;
  };
  const first = take("send"), second = take("send");
  const cancelled = take("send"), third = take("send"), fourth = take("send");
  const read = take("read");
  cancelled.release();
  assert.equal(await cancelled.ready, false);
  pool.waiting = 0;
  const mark = take("mark");
  assert.equal(await read.ready, true);
  assert.equal(await mark.ready, true);
  const order: number[] = [];
  void third.ready.then(() => order.push(3));
  void fourth.ready.then(() => order.push(4));
  first.release();
  assert.equal(await third.ready, true);
  assert.deepEqual(order, [3]);
  second.release();
  assert.equal(await fourth.ready, true);
  assert.deepEqual(order, [3, 4]);
  for (const ticket of [third, fourth, read, mark]) ticket.release();
});
