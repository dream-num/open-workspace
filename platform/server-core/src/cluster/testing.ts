import assert from "node:assert/strict";
import { test } from "node:test";
import { sharedCooldowns } from "./repository.ts";
import type { ClusterRecord, ClusterRepository, NodeRecord, TokenRecord } from "./repository.ts";

/* What every store of the cluster does, run against each (memory here, both databases in platform/database). */

export const clusterRecord = (id = "c1", change: Partial<ClusterRecord> = {}): ClusterRecord => ({
  id, version: "1.0.0", features: ["drive", "office"], authority: { certificate: "-----BEGIN CERTIFICATE-----", sealedKey: "sealed" },
  fingerprint: "fp", createdAt: 1, updatedAt: 1, ...change,
});
export const nodeRecord = (id: string, change: Partial<NodeRecord> = {}): NodeRecord => ({
  id, name: `machine-${id}`, roles: ["api", "worker"], address: "10.0.0.1:3011", version: "1.0.0", features: ["drive", "office"],
  state: "active", load: {}, serial: `S-${id}`, certificate: "pem", expiresAt: 1_000_000, joinedAt: 1, changedAt: 1, ...change,
});
export const tokenRecord = (id: string, change: Partial<TokenRecord> = {}): TokenRecord => ({
  id, lookup: `L-${id}`, sealedSecret: "sealed", roles: ["media"], workspace: "default", createdBy: { id: "olga", name: "Olga" },
  createdAt: 1, expiresAt: 1000, usesLeft: 1, uses: 0, ...change,
});

export function clusterRepositoryContract(name: string, make: () => ClusterRepository | Promise<ClusterRepository>) {
  test(`${name}: the cluster's row is made once, and the first one made is the one kept`, async () => {
    const store = await make();
    assert.equal(await store.cluster(), undefined);
    const first = await store.createCluster(clusterRecord("c1"));
    assert.deepEqual(first, clusterRecord("c1"));
    assert.deepEqual(await store.createCluster(clusterRecord("c2", { fingerprint: "other" })), clusterRecord("c1"));
    await store.updateCluster({ version: "1.1.0", features: ["drive"], updatedAt: 5 });
    assert.deepEqual(await store.cluster(), clusterRecord("c1", { version: "1.1.0", features: ["drive"], updatedAt: 5 }));
    assert.equal(typeof await store.now(), "number");
  });

  test(`${name}: machines are kept as they joined, found by serial, beat, drain and once removed stay removed`, async () => {
    const store = await make();
    await store.createCluster(clusterRecord());
    const full = nodeRecord("n1", { token: "t1", load: { cpu: 0.5, memory: 0.25, rooms: 3 }, heartbeatAt: 2 });
    await store.addNode(full);
    await store.addNode(nodeRecord("n2", { joinedAt: 3, roles: ["media"] }));
    assert.deepEqual(await store.node("n1"), full);
    assert.equal(await store.node("none"), undefined);
    assert.equal((await store.nodeBySerial("S-n2"))?.id, "n2");
    assert.deepEqual((await store.nodes()).map((node) => node.id), ["n1", "n2"]);
    const beat = await store.heartbeat("n2", 10, { cpu: 0.1 });
    assert.deepEqual([beat?.heartbeatAt, beat?.load], [10, { cpu: 0.1 }]);
    assert.equal((await store.setNodeState("n2", "draining", 11))?.state, "draining");
    assert.equal((await store.heartbeat("n2", 12, {}))?.heartbeatAt, 12);
    const removed = await store.setNodeState("n1", "removed", 13);
    assert.deepEqual([removed?.state, removed?.changedAt], ["removed", 13]);
    assert.equal((await store.heartbeat("n1", 14, { cpu: 1 }))?.heartbeatAt, 2, "a removed machine's heartbeat is not written");
    assert.equal((await store.setNodeState("n1", "active", 15))?.state, "removed", "a removed machine does not come back by itself");
    assert.equal(await store.heartbeat("none", 1, {}), undefined);
  });

  test(`${name}: a machine upgraded says which release and features it runs, unless it was removed (N7)`, async () => {
    const store = await make();
    await store.createCluster(clusterRecord());
    await store.addNode(nodeRecord("n1"));
    await store.addNode(nodeRecord("n2", { joinedAt: 2 }));
    const upgraded = await store.setNodeRelease("n1", { version: "1.1.0", features: ["office", "drive", "chat"] });
    assert.deepEqual([upgraded?.version, upgraded?.features], ["1.1.0", ["chat", "drive", "office"]]);
    assert.equal((await store.node("n2"))?.version, "1.0.0", "the others stay as they are");
    await store.setNodeState("n2", "removed", 5);
    assert.equal((await store.setNodeRelease("n2", { version: "1.1.0", features: [] }))?.version, "1.0.0", "a removed machine is not written");
    assert.equal(await store.setNodeRelease("none", { version: "1.1.0", features: [] }), undefined);
  });

  test(`${name}: each process keeps what it serves, drains it, withdraws it, and what a silent process left is forgotten (N5)`, async () => {
    const store = await make();
    await store.createCluster(clusterRecord());
    await store.serve("n1", "p1", [{ role: "api", address: "10.0.0.1:3010" }, { role: "collab", address: "10.0.0.1:3010" }], "ready", 10, 0);
    await store.serve("n1", "p2", [{ role: "collab", address: "10.0.0.1:3012" }], "ready", 11, 0);
    await store.serve("n2", "p3", [{ role: "api", address: "10.0.0.2:3010" }], "ready", 12, 0);
    const listed = async () => (await store.endpoints()).map((entry) => [entry.node, entry.process, entry.role, entry.address, entry.state, entry.heartbeatAt]);
    assert.deepEqual(await listed(), [
      ["n1", "p1", "api", "10.0.0.1:3010", "ready", 10], ["n1", "p1", "collab", "10.0.0.1:3010", "ready", 10], ["n1", "p2", "collab", "10.0.0.1:3012", "ready", 11],
      ["n2", "p3", "api", "10.0.0.2:3010", "ready", 12],
    ]);
    // A process writes what it serves now: its other rows go, and those of others stay.
    await store.serve("n1", "p1", [{ role: "api", address: "10.0.0.1:3010" }], "draining", 20, 0);
    assert.deepEqual((await listed()).filter((entry) => entry[1] === "p1"), [["n1", "p1", "api", "10.0.0.1:3010", "draining", 20]]);
    await store.withdraw("n1", "p2");
    assert.deepEqual((await listed()).map((entry) => entry[1]), ["p1", "p3"]);
    // A process that stopped without withdrawing is forgotten when another writes after its time.
    await store.serve("n1", "p1", [{ role: "api", address: "10.0.0.1:3010" }], "ready", 30, 15);
    assert.deepEqual((await listed()).map((entry) => entry[1]), ["p1"]);
  });

  test(`${name}: a token is spent once per use, never after it expired or was revoked, and listed newest first`, async () => {
    const store = await make();
    await store.createCluster(clusterRecord());
    const full = tokenRecord("t1", { note: "The media machine", roles: ["media", "recorder"] });
    await store.addToken(full);
    await store.addToken(tokenRecord("t2", { createdAt: 2, usesLeft: 2 }));
    await store.addToken(tokenRecord("t3", { createdAt: 3 }));
    assert.deepEqual(await store.token("t1"), full);
    assert.equal((await store.tokenByLookup("L-t2"))?.id, "t2");
    assert.deepEqual((await store.tokens(10)).map((entry) => entry.id), ["t3", "t2", "t1"]);
    assert.deepEqual((await store.tokens(1)).map((entry) => entry.id), ["t3"]);
    assert.equal(await store.spendToken("t1", 10), true);
    assert.equal(await store.spendToken("t1", 10), false, "used");
    assert.deepEqual([(await store.token("t1"))?.usesLeft, (await store.token("t1"))?.uses], [0, 1]);
    assert.equal(await store.spendToken("t2", 1000), false, "expired");
    assert.equal(await store.spendToken("t2", 10), true);
    assert.equal((await store.revokeToken("t3", 20))?.revokedAt, 20);
    assert.equal((await store.revokeToken("t3", 30))?.revokedAt, 20, "revoked once");
    assert.equal(await store.spendToken("t3", 21), false, "revoked");
    assert.equal(await store.revokeToken("none", 1), undefined);
  });

  test(`${name}: retry deadlines survive a new process and concurrent shorter waits (N7)`, async () => {
    const store = await make();
    const one = sharedCooldowns(store);
    const two = sharedCooldowns(store);
    assert.equal(await one.remaining("a"), 0);
    const before = await store.now();
    await Promise.all([one.extend("a", 60_000), two.extend("a", 10_000)]);
    await two.extend("a", 1000);
    assert.ok((await store.lease("cooldown:a"))!.expiresAt >= before + 60_000);
    assert.ok(await sharedCooldowns(store).remaining("a") > 0);
    assert.equal(await two.remaining("b"), 0);
  });

  test(`${name}: a lease is held by one machine at a time, renewed by it, let go by it alone, and taken over once it lapsed (N7)`, async () => {
    const store = await make();
    assert.equal(await store.lease("upgrade"), undefined);
    // When a holder took a lease is the store's own time as it took it, whatever time the caller read.
    const before = await store.now();
    const first = await store.takeLease("upgrade", "n1", 100, 115);
    assert.deepEqual({ ...first, takenAt: 0 }, { name: "upgrade", holder: "n1", takenAt: 0, expiresAt: 115 });
    assert.ok(first.takenAt >= before && first.takenAt <= await store.now());
    assert.deepEqual(await store.takeLease("upgrade", "n2", 105, 120), first, "held: n2 does not get it");
    assert.deepEqual(await store.takeLease("upgrade", "n1", 110, 125), { ...first, expiresAt: 125 }, "renewed, keeping when it was taken");
    assert.equal((await store.takeLease("other", "n2", 110, 125)).holder, "n2", "each lease is its own");
    await store.releaseLease("upgrade", "n2");
    assert.equal((await store.lease("upgrade"))?.holder, "n1", "only its holder lets it go");
    await new Promise((resolve) => setTimeout(resolve, 2));
    const taken = await store.takeLease("upgrade", "n2", 125, 140);
    assert.deepEqual([taken.holder, taken.expiresAt], ["n2", 140], "lapsed: taken over");
    assert.ok(taken.takenAt > first.takenAt, "a later holder's time is later");
    assert.equal((await store.takeLease("upgrade", "n1", 126, 141)).holder, "n2");
    await store.releaseLease("upgrade", "n2");
    assert.equal(await store.lease("upgrade"), undefined);
    // Given back and taken again, its row made anew: still later, though the caller passes an earlier time (BR6).
    await new Promise((resolve) => setTimeout(resolve, 2));
    const again = await store.takeLease("upgrade", "n1", 1, 142);
    assert.ok(again.takenAt > taken.takenAt);
    assert.equal((await store.takeLease("upgrade", "n1", 127, 142)).holder, "n1", "let go: free at once");
    // Leases by a prefix of their names, and those that lapsed long ago forgotten (BR6's kept connections).
    await store.takeLease("kept:a", "n1", 130, 140);
    await store.takeLease("kept:b", "n2", 130, 160);
    await store.takeLease("keptother", "n2", 130, 140);
    assert.deepEqual((await store.leases("kept:")).map((lease) => [lease.name, lease.holder]), [["kept:a", "n1"], ["kept:b", "n2"]]);
    assert.equal(await store.forgetLeases("kept:", 150), 1);
    assert.deepEqual((await store.leases("kept")).map((lease) => lease.name), ["kept:b", "keptother"]);
    assert.equal((await store.lease("upgrade"))?.holder, "n1", "other leases stay");
  });

  test(`${name}: what a change does inside atomically is undone when it fails`, async () => {
    const store = await make();
    await store.createCluster(clusterRecord());
    await store.addToken(tokenRecord("t1"));
    await assert.rejects(store.atomically(async (inside) => {
      assert.equal(await inside.spendToken("t1", 5), true);
      await inside.addNode(nodeRecord("n1"));
      throw new Error("refused");
    }), /refused/);
    assert.equal((await store.token("t1"))?.usesLeft, 1);
    assert.equal(await store.node("n1"), undefined);
  });
}
