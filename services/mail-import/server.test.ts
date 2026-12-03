import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createImportWorker } from "./server.ts";

test("a private grant rotates once across workers, resumes its native checkpoint past an hour, and is erased on revocation or ending", async t => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-import-renewal-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let now = Date.now();
  const token = randomUUID(), id = randomUUID(), sourceVersion = randomUUID(), refresh = randomUUID();
  const entered: string[] = [], runs = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const worker = await createImportWorker({ directory, token, binary: "unused", now: () => now, copy: async options => {
    assert.equal("grant" in options.source, false);
    entered.push(options.source.token!);
    runs[entered.length - 1].resolve();
    await once(options.signal!, "abort");
    return { read: {}, written: {} };
  } });
  t.after(() => worker.close());
  worker.server.listen(0, "127.0.0.1");
  await once(worker.server, "listening");
  const address = worker.server.address();
  assert.ok(address && typeof address === "object");
  const base = "http://127.0.0.1:" + address.port + "/jobs/" + id;
  const request = async (action: string, body: object = {}) => {
    const response = await fetch(base + action, { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ revision: 2, sourceVersion, ...body }) });
    return { status: response.status, data: await response.json() };
  };
  const grant = { refresh, expiresAt: now + 3_600_000, renewAt: now + 3_540_000, application: "selected-app" };
  const source = { server: { host: "imap.gmail.com", port: 993, security: "tls" }, user: "owner@example.test", token: "first", grant };
  const target = { url: "http://127.0.0.1", user: "new", account: "new", password: "fixture" };
  await request("/source", { source, revision: 1 });
  assert.deepEqual((await request("/grant")).data, { renewAt: grant.renewAt });
  assert.equal((await request("", { target })).status, 202);
  await runs[0].promise;
  now += 3_600_001;
  const [a, b] = await Promise.all([request("/grant"), request("/grant")]);
  assert.deepEqual([a.status, b.status].sort(), [200, 429]);
  const claim = (a.status === 200 ? a : b).data;
  assert.equal(claim.refresh, refresh);
  assert.equal((await request("/refresh", { claim: "stale", access: "unused", grant })).status, 409);
  const rotated = { ...grant, refresh: randomUUID(), renewAt: now + 3_540_000, expiresAt: now + 3_600_000 };
  assert.deepEqual((await request("/refresh", { claim: claim.claim, access: "second", grant: rotated })).data, { renewAt: rotated.renewAt });
  assert.deepEqual((await request("/refresh", { claim: claim.claim, access: "second", grant: rotated })).data, { renewAt: rotated.renewAt });
  assert.deepEqual((await request("/renew")).data, { revision: 2, state: "stopped", reason: "interrupted" });
  assert.equal((await request("/resume", { target })).status, 202);
  await runs[1].promise;
  assert.deepEqual(entered, ["first", "second"]);
  const sealed = join(directory, id, "source-" + sourceVersion + ".sealed");
  assert.equal((await readFile(sealed, "utf8")).includes(rotated.refresh), false);
  const revoked = (await request("/grant", { force: true })).data;
  assert.equal(revoked.refresh, rotated.refresh);
  assert.deepEqual((await request("/refresh", { claim: revoked.claim, revoked: true })).data, { reconnect: true });
  assert.deepEqual((await request("/grant")).data, { reconnect: true });
  assert.equal((await request("/resume", { target })).status, 400);
  assert.deepEqual((await request("/end", { revision: 3 })).data, { revision: 3, state: "ended" });
  await assert.rejects(stat(sealed), { code: "ENOENT" });
  assert.equal((await request("/grant")).status, 409);
});

test("a revision starts one copy, a stop drains the child and ending removes the private archive across restarts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-import-control-"));
  const token = randomUUID(), id = randomUUID();
  const pair = { source: { server: { host: "127.0.0.1", port: 143, security: "none" }, user: "old", password: "source-private" },
    target: { url: "http://127.0.0.1", user: "new", account: "new", password: "target-private" } };
  const entered = Promise.withResolvers<void>(), aborted = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let starts = 0;
  const options = { directory, token, binary: "unused", copy: async ({ signal }: { signal?: AbortSignal }) => {
    starts++;
    entered.resolve();
    if (starts === 1) {
      signal!.addEventListener("abort", () => aborted.resolve(), { once: true });
      await finish.promise;
    }
    return { read: {}, written: {} };
  } };
  let worker = await createImportWorker(options);
  for (const name of ["worker.lock", "jobs.sqlite"]) assert.equal((await stat(join(directory, name))).mode & 0o777, 0o600);
  async function listen() {
    worker.server.listen(0, "127.0.0.1");
    await once(worker.server, "listening");
    const address = worker.server.address();
    assert.ok(address && typeof address === "object");
    return "http://127.0.0.1:" + address.port + "/jobs/" + id;
  }
  let url = await listen();
  const post = async (action: string, body: object) => {
    const response = await fetch(url + action, { method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(body) });
    return { status: response.status, result: await response.json() };
  };
  try {
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await post("", { revision: 1, ...pair })).status, 202);
    await entered.promise;
    assert.deepEqual((await post("", { revision: 1, ...pair })).result, { revision: 1, state: "running" });
    assert.equal(starts, 1);
    assert.equal((await stat(join(directory, id, "account.sqlite"))).mode & 0o777, 0o600);
    const stop = post("/stop", { revision: 2 });
    await aborted.promise;
    const repeated = post("", { revision: 1, ...pair });
    finish.resolve();
    assert.deepEqual((await stop).result, { revision: 2, state: "stopped" });
    assert.equal((await repeated).status, 409);
    assert.deepEqual((await post("/stop", { revision: 2 })).result, { revision: 2, state: "stopped" });
    assert.equal((await post("", { revision: 3, ...pair })).status, 202);
    const closed = await post("/end", { revision: 4 });
    assert.deepEqual(closed.result, { revision: 4, state: "ended" });
    assert.equal(starts, 2);
    await assert.rejects(stat(join(directory, id)), { code: "ENOENT" });
    await worker.close();
    worker = await createImportWorker(options);
    url = await listen();
    assert.deepEqual((await post("/end", { revision: 4 })).result, { revision: 4, state: "ended" });
    assert.equal((await post("", { revision: 5, ...pair })).status, 409);
    const state = await readFile(join(directory, "jobs.sqlite"));
    for (const value of [token, pair.source.password, pair.target.password]) assert.equal(state.includes(value), false);
  } finally { finish.resolve(); await worker.close(); await rm(directory, { recursive: true, force: true }); }
});

test("a process restart resumes only its interrupted generation, and retention erases the completed private archive", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-import-retention-"));
  const token = randomUUID(), id = randomUUID();
  let clock = Date.now(), attempts = 0;
  const entered = Promise.withResolvers<void>();
  const options = { directory, token, binary: "unused", retentionDays: 1, now: () => clock,
    async copy({ signal }: { signal?: AbortSignal }) {
      if (++attempts === 1) {
        entered.resolve();
        await once(signal!, "abort");
        signal!.throwIfAborted();
      }
      return { read: {}, written: {} };
    } };
  const pair = { revision: 1, source: { server: { host: "127.0.0.1" }, user: "a", password: "private-source" }, target: { account: "b", password: "private-target" } };
  let worker = await createImportWorker(options);
  async function listen() {
    worker.server.listen(0, "127.0.0.1");
    await once(worker.server, "listening");
    const address = worker.server.address();
    assert.ok(address && typeof address === "object");
    return "http://127.0.0.1:" + address.port + "/jobs/" + id;
  }
  let url = await listen();
  const call = async (action: string, body?: object) => {
    const response = await fetch(url + action, { method: body ? "POST" : "GET", headers: { authorization: "Bearer " + token }, ...(body && { body: JSON.stringify(body) }) });
    return { status: response.status, result: await response.json() };
  };
  try {
    assert.equal((await call("", pair)).status, 202);
    await entered.promise;
    assert.equal((await call("/renew", { revision: 1 })).result.state, "running");
    await worker.close();
    worker = await createImportWorker(options);
    url = await listen();
    assert.deepEqual((await call("")).result, { revision: 1, state: "stopped", reason: "interrupted" });
    assert.equal((await call("/resume", { ...pair, revision: 2 })).status, 409);
    assert.equal((await call("/resume", pair)).status, 202);
    while ((await call("")).result.state === "running") await Promise.resolve();
    assert.equal((await call("")).result.state, "complete");
    assert.equal(attempts, 2);
    clock += 86_400_000 + 1;
    await worker.maintenance();
    assert.deepEqual((await call("")).result, { revision: 1, state: "ended" });
    await assert.rejects(stat(join(directory, id)), { code: "ENOENT" });
    assert.equal((await call("", { ...pair, revision: 2 })).status, 409);
  } finally { await worker.close(); await rm(directory, { recursive: true, force: true }); }
});

test("an end racing an import-only sign-in erases it at the same generation and refuses later re-enrollment", async t => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-import-sign-in-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const id = randomUUID(), token = randomUUID(), sourceVersion = randomUUID();
  const worker = await createImportWorker({ directory, token, binary: "unused" });
  worker.server.listen(0, "127.0.0.1");
  await once(worker.server, "listening");
  t.after(() => worker.close());
  const address = worker.server.address();
  assert.ok(address && typeof address === "object");
  const url = "http://127.0.0.1:" + address.port + "/jobs/" + id;
  const send = (action: string, body: object) => fetch(url + action, { method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify({ revision: 1, ...body }) });
  const source = { server: { host: "127.0.0.1", port: 143, security: "none" }, user: "source", password: randomUUID() };
  assert.equal((await send("/source", { source, sourceVersion })).status, 200);
  assert.equal((await send("/source", { sourceVersion, source: { ...source, password: "a-different-input" } })).status, 409);
  const path = join(directory, id, "source-" + sourceVersion + ".sealed");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await readFile(path, "utf8")).includes(source.password), false);
  assert.deepEqual(await (await send("/end", {})).json(), { revision: 1, state: "ended" });
  assert.equal((await send("/source", { source, sourceVersion })).status, 409);
  await assert.rejects(stat(path), { code: "ENOENT" });
});
