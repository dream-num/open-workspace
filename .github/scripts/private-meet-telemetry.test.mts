import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { applyDockerEvent, counters, receiver, recorder } from "./private-meet-telemetry.ts";

const run = "46281773122-1";
function sample(host: string) {
  return {
    run, host, sampledAt: Date.now(), state: { status: "running" as const, dockerOom: false, exitCode: 0 },
    events: { listening: true, lastOomAt: null, lastDieAt: null, exitCode: null },
    counters: { memoryBytes: 2048, oomKills: 0, taskMaxEvents: 0, shmUsedKiB: 7 },
    browser: true, rendererCrashes: 1, browserDisconnects: 0, endpointCount: 32,
    extra: "never-persist-this-field",
  };
}
async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "meet-director-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  async function peer(host: string) {
    const server = await receiver(async () => sample(host), 80);
    async function close() {
      if (!server.listening) return;
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    t.after(close);
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return { close, port: address.port };
  }
  return { a: await peer("win-univer"), b: await peer("win1"), journal: join(dir, "telemetry.jsonl"), ready: join(dir, "ready") };
}

test("captures only named cgroup counters and shared-memory use", () => {
  assert.deepEqual(counters("memoryBytes 1024\noomKills 2\ntaskLimit max\ntaskMaxEvents 1\nshmUsedKiB 242\nprivateValue 99\nshmSizeKiB -20"),
    { memoryBytes: 1024, oomKills: 2, taskMaxEvents: 1, shmUsedKiB: 242 });
});

test("keeps a Docker OOM event after automatic container removal", () => {
  const events = { listening: true, lastOomAt: null, lastDieAt: null, exitCode: null };
  applyDockerEvent(events, "oom 1499990001");
  applyDockerEvent(events, "die 1499990002 137");
  applyDockerEvent(events, "destroy 1499990003");
  assert.deepEqual(events, { listening: true, lastOomAt: 1499990001, lastDieAt: 1499990002, exitCode: 137 });
});

test("preserves both histories, reports the missing receiver and rejects a swapped identity", async t => {
  const { a, b, journal } = await fixture(t);
  const tick = recorder(run, new Map([["win-univer", a.port], ["win1", b.port]]), journal);
  const first = await tick();
  assert.ok(first.every(row => row.reachable));
  await b.close();
  const second = await tick();
  assert.equal(second.find(row => row.host === "win-univer")?.reachable, true);
  const lost = second.find(row => row.host === "win1");
  assert.equal(lost?.reachable, false);
  assert.equal(lost?.lastSampleAt, first.find(row => row.host === "win1")?.sample?.sampledAt);
  const raw = readFileSync(journal, "utf8");
  assert.ok(!raw.includes("never-persist"));
  const lines = raw.trim().split("\n").map(row => JSON.parse(row));
  assert.equal(lines.length, 4);
  assert.equal(lines.find(row => row.host === "win1" && row.reachable).sample.counters.shmUsedKiB, 7);
  assert.equal((await recorder(run, new Map([["win1", a.port]]), journal)())[0].reachable, false);
});

test("the real director command signals a stopped stage after three lost synthetic samples", async t => {
  const { a, b, journal, ready } = await fixture(t);
  const script = fileURLToPath(new URL("./private-meet-telemetry.ts", import.meta.url));
  const child = spawn(process.execPath, [script, "record", run, String(a.port), String(b.port), journal, ready], { stdio: "ignore" });
  t.after(() => { child.kill(); });
  async function waitFor(path: string) {
    const end = Date.now() + 12_000;
    while (!existsSync(path) && Date.now() < end && child.exitCode === null) await pause(100);
    assert.ok(existsSync(path));
  }
  await waitFor(ready);
  await b.close();
  await waitFor(ready + ".lost");
  const rows = readFileSync(journal, "utf8").trim().split("\n").map(row => JSON.parse(row));
  assert.ok(rows.filter(r => r.host === "win1" && !r.reachable).length >= 3);
  assert.ok(rows.filter(r => r.host === "win-univer").every(r => r.reachable));
});
