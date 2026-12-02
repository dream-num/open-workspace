import assert from "node:assert/strict";
import { test } from "node:test";
import { incomingCalls } from "../docs/protocols/rtc/incoming.mjs";

test("an offline phone expires its single native call UI and ignores a replay after restarting", async () => {
  let now = 1000, timer;
  const shown = [], dismissed = [], ended = new Map();
  const options = { workspace: "one", now: () => now, ended, list: async () => { throw Error("offline"); },
    schedule: (fn, delay) => { timer = { fn, delay }; return timer; }, cancel: () => { timer = undefined; },
    show: call => shown.push(call.id), end: id => dismissed.push(id) };
  const ring = { v: 1, kind: "call", workspace: "one", call: { id: "one-call", state: "ringing", expiresAt: now + 2500 } };
  const phone = incomingCalls(options);
  phone.push({ ...ring, workspace: "another" });
  phone.push(ring);
  phone.push(ring);
  assert.deepEqual(shown, ["one-call"]);
  assert.equal(timer.delay, 2000);
  now += 2000; timer.fn();
  assert.equal(timer.delay, 500);
  now += 500; timer.fn();
  assert.deepEqual(dismissed, ["one-call"]);
  assert.equal(timer, undefined);
  phone.close();
  const restarted = incomingCalls(options);
  restarted.push(ring);
  assert.deepEqual(shown, ["one-call"]);
  const later = { ...ring, call: { id: "other-call", state: "ringing", expiresAt: now + 30_000 } };
  restarted.push({ ...later, call: { ...later.call, state: "stopped" } });
  restarted.close();
  const fresh = incomingCalls(options);
  fresh.push(later);
  assert.deepEqual(shown, ["one-call"]);
  fresh.push(later, true);
  assert.deepEqual(shown, ["one-call", "other-call"]);
  assert.deepEqual(dismissed, ["one-call", "other-call"]);
  assert.equal(timer, undefined);
  fresh.close();
});
