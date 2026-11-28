import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createImportWorker } from "./server.ts";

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
