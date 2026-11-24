import assert from "node:assert/strict";
import { test } from "node:test";
import type { Principal } from "@open-workspace/core/api";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { RestoreReport } from "@open-workspace/core/operations";
import type { Identity } from "../identity.ts";
import { createHold, heldIdentity, holdGate, memoryRestores, operationsCapabilityList } from "./restore.ts";
import { restoreRepositoryContract } from "./testing.ts";

/*
 * A restored server held until its administrators release it (EN3; ENT-043): who is let in, what runs, and the release.
 */

const report: RestoreReport = {
  id: "restore-1", state: "held", restoredAt: 10, backup: { id: "set-1", takenAt: 5, database: "sqlite" },
  journal: { read: 1, problems: [] }, applied: [], passedOver: [], invalidated: { sessions: 3 }, paused: 0,
};
const person = (scopes: string[]): Principal => ({ user: { id: scopes.includes("admin") ? "hedy" : "ada", name: "x" }, kind: "person", scopes: scopes as Principal["scopes"] });
const context = (scopes: string[]): ExecutionContext => ({ workspace: "acme", actor: { id: "hedy", name: "Hedy", kind: "person" }, scopes: scopes as ExecutionContext["scopes"], channel: "http", requestId: "r" });

test("held: only the deployment's administrators are let in, nothing changes but the release, then everything is", async () => {
  const repository = memoryRestores();
  await repository.put(report);
  const released: string[] = [];
  const hold = createHold({ repository, now: () => 20, onRelease: (done) => { released.push(done.id); } });
  await hold.load();
  assert.equal(hold.held(), true);

  let who = person(["read", "write"]);
  const identity: Identity = {
    identify: async () => who, methods: () => [],
    session: async () => ({ principal: who, methods: [], workspaces: [] }),
  };
  const held = heldIdentity(identity, hold);
  assert.equal(await held.identify(), undefined);
  assert.equal((await held.session()).principal, null);
  who = person(["read", "write", "admin"]);
  assert.equal((await held.identify())?.user.id, "hedy");

  await holdGate(hold, "drive.file.list", "query");
  await holdGate(hold, "workspace.restore.release", "command");
  await assert.rejects(holdGate(hold, "drive.access.grant", "command"), /held until one of the deployment's administrators releases it/);

  const [get, release] = operationsCapabilityList(hold, undefined);
  await assert.rejects(Promise.resolve(get!.run({}, context(["read"]))), /deployment's administrators/);
  assert.equal(((await get!.run({}, context(["read", "admin"]))) as RestoreReport).state, "held");
  await assert.rejects(Promise.resolve(release!.run({ id: "restore-1" }, context(["write"]))), /deployment's administrators release/);
  await assert.rejects(Promise.resolve(release!.run({ id: "another" }, context(["write", "admin"]))), /no restore by that id/);

  const done = await release!.run({ id: "restore-1" }, context(["write", "admin"])) as RestoreReport;
  assert.deepEqual([done.state, done.releasedBy, done.releasedAt], ["released", "hedy", 20]);
  assert.deepEqual(released, ["restore-1"]);
  assert.equal(hold.held(), false);
  who = person(["read", "write"]);
  assert.equal((await held.identify())?.user.id, "ada");
  await holdGate(hold, "drive.access.grant", "command");
  // Releasing again changes nothing and tells no one again.
  await release!.run({ id: "restore-1" }, context(["write", "admin"]));
  assert.deepEqual(released, ["restore-1"]);
});

test("a server that was never restored is not held, and says so", async () => {
  const hold = createHold({ repository: memoryRestores() });
  await hold.load();
  assert.equal(hold.held(), false);
  assert.equal(hold.apart(), false);
  const [get, , check] = operationsCapabilityList(hold, undefined);
  assert.equal(await get!.run({}, context(["read", "admin"])), null);
  assert.deepEqual(await check!.run({}, context(["read", "admin"])), { readable: false, entries: 0, problems: [] });
});

restoreRepositoryContract("memory", () => memoryRestores());
