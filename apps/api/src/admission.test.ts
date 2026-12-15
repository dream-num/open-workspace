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
  const pending = Array.from({ length: 2 }, post);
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
  assert.equal(writes, 3);
});
