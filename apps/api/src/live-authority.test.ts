import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { test } from "node:test";
import type { Principal } from "@open-workspace/core/api";
import { callNode, type NodeIdentity } from "@open-workspace/server-core/cluster/control";
import { issueCertificate, makeAuthority, makeNodeKeys } from "@open-workspace/server-core/cluster/x509";
import { checkingLiveCredentials } from "@open-workspace/server-core/identity";
import { liveCheckHandler, remoteLiveChecks, startLiveAuthority } from "./live-authority.ts";

const person = (id: string): Principal => ({
  user: { id, name: id }, kind: "person", scopes: ["read"], workspace: { id: "w", name: "w", role: "member" },
});
const resource = { workspace: "w", id: "room", type: "chat.room" };
const request = (cookie: string) => ({ headers: { cookie }, socket: {} }) as IncomingMessage;

test("Live checks pin the shard, retain the lane and recheck each audience in order", async t => {
  const ca = makeAuthority("test");
  function node(id: string): NodeIdentity & { serial: string } {
    const { privateKey, publicKey } = makeNodeKeys();
    return {
      cluster: "test", node: id, name: id, address: "127.0.0.1:0", control: [], roles: ["live"],
      authority: ca.certificate, privateKey, ...issueCertificate(ca, { node: id, publicKey }),
    };
  }
  const primary = node("primary");
  const client = node("shard");
  let allow = true;
  let holding = false;
  let large = 0;
  const lanes: unknown[] = [];
  const listener = await startLiveAuthority({ role: "primary", identity: primary, peerSerial: client.serial },
    async req => {
      lanes.push(checkingLiveCredentials.getStore());
      return req.headers.cookie === "revoked" ? undefined : person(req.headers.cookie!);
    }, () => ({
      readBatch: async (ref, readers) => {
        lanes.push(checkingLiveCredentials.getStore());
        if (ref.id === "large") {
          large++;
          await t.waitFor(() => assert.equal(holding, false));
        }
        return readers.map(c => ref.id === "room" && allow && c.actor.id === "one");
      },
    }));
  const address = "127.0.0.1:" + listener.port;
  let local = 0;
  const remote = remoteLiveChecks({ role: "client", identity: client, primary: { node: primary.node, address } },
    async () => { local++; return person("local"); });
  try {
    const [one, two, revoked] = await checkingLiveCredentials.run("refresh", () =>
      Promise.all(["one", "two", "revoked"].map(id => remote.identify(request(id)))));
    assert.ok(one && two);
    assert.equal(revoked, undefined);
    assert.deepEqual(await Promise.all([
      remote.read(resource, [two, one]),
      remote.read({ ...resource, id: "other" }, [one]),
      remote.read({ ...resource, workspace: "other" }, [two]),
    ]), [[false, true], [false], undefined]);
    allow = false;
    assert.deepEqual(await remote.read(resource, [one]), [false]);
    assert.deepEqual(lanes, ["refresh", "refresh", "refresh", "audience", "audience", "audience"]);
    // Even a partial large page must not collect a private read into the
    // same HTTP request. The read observes the latest policy.
    holding = true;
    const bulk = remote.read({ ...resource, id: "large" }, Array(128).fill(one));
    const point = remote.read(resource, [one]);
    await t.waitFor(() => assert.equal(large, 1));
    assert.deepEqual(await point, [false]);
    holding = false;
    assert.deepEqual(await bulk, Array(128).fill(false));
    assert.equal(local, 0);
    assert.equal(await remote.read(resource, [person("one")]), undefined);
    assert.equal((await callNode(node("other"), address, "/cluster/live/checks", {}, { node: primary.node })).status, 403);
    await listener.close();
    assert.equal((await remote.identify(request("one")))?.user.id, "local");
    assert.equal(await remote.read(resource, [one]), undefined);
  } finally {
    holding = false;
    remote.close();
    await listener.close();
  }
});

test("expired, foreign and fabricated Live handles cannot obtain a read", async () => {
  let now = 0;
  const handle = liveCheckHandler(async () => person("one"), () => ({ readBatch: async () => [true] }), () => now);
  const results = await handle({ lane: "delivery", sessions: [{ cookie: "one" }] });
  const row = results?.[0];
  assert.ok(row && typeof row === "object" && "handle" in row);
  const group = { readers: [row.handle], resource };
  const read = { lane: "delivery", audiences: [group] };
  assert.deepEqual(await handle(read), [[true]]);
  assert.deepEqual(await handle({ ...read, audiences: [group, { ...group, readers: ["unknown"] }] }), [[true], null]);
  assert.deepEqual(await handle({ ...read, audiences: [{ ...group, resource: { ...resource, workspace: "other" } }] }), [null]);
  await assert.rejects(handle({ ...read, audiences: Array(33).fill(group) }));
  await assert.rejects(handle({ ...read, audiences: [{ ...group, readers: Array(1025).fill(row.handle) }] }));
  now = 5000;
  assert.deepEqual(await handle(read), [null]);
  await assert.rejects(handle({ ...read, lane: "refresh" }));
});
