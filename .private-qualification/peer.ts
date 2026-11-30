import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { accountsServer } from "../apps/api/src/testing.ts";
import { writeNodeFile } from "../platform/server-core/src/cluster/node-file.ts";

test("serve a joined member on the private Mac", {timeout: 240_000}, async (t) => {
  assert.equal(process.platform, "darwin");
  assert.equal(process.arch, "arm64");
  const state = process.env.N0_STATE!;
  const offer = JSON.parse(readFileSync(join(state, "mac-offer.json"), "utf8"));
  const input = createInterface({input: process.stdin});
  const lines = input[Symbol.asyncIterator]();
  try {
    const first = await lines.next();
    if (first.done) throw new Error("no node assignment");
    const { node, common, version, api } = JSON.parse(first.value);
    assert.deepEqual(node.roles.slice().sort(), ["api","worker"]);
    assert.equal(node.name, "second");
    assert.equal(node.address, "127.0.0.1:" + offer.control);
    assert.equal(api, offer.api);
    assert.equal(typeof version, "string");
    assert.deepEqual(Object.keys(common).sort(), ["WORKSPACE_MODULES","WORKSPACE_TESTING","WORKSPACE_WORKER","WORKSPACE_DRAIN_SECONDS","WORKSPACE_WORKER_INTERVAL"].sort());
    const data = mkdtempSync(join(state, "joined-"));
    writeNodeFile(data, node);
    const ctx = await accountsServer(t, { ...common, WORKSPACE_DATA: data, PORT: String(api) }, undefined, { version });
    await ctx.server.app.listen({port: api, host:"127.0.0.1"});
    process.stdout.write("N0_MAC_API_READY\n");
    const end = await lines.next();
    assert.equal(end.value, "CLOSE");
  } catch (error) {
    const message = error instanceof Error ? error.message : "peer bootstrap failed";
    // Credentials and the joined certificate belong only to the private pipe.
    const safe = message.replace(/(?:postgres|https?):\/\/[^ ]+|[A-Za-z0-9+/=]{28,}/gi, "[omitted]");
    process.stderr.write("N0_PEER_ERROR " + safe.split("\n")[0].slice(0,200) + "\n");
    throw new Error("private joined peer failed");
  } finally {
    input.close();
  }
});
