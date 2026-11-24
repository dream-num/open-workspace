import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssignmentRecord, MigrationRecord, RegionRecord, RegionRepository } from "./repository.ts";

/* What every store of regions does, run against each (memory here, both databases in platform/database). */

const ada = { id: "ada", name: "Ada" };
const region = (id: string, change: Partial<RegionRecord> = {}): RegionRecord =>
  ({ id, name: `Region ${id}`, storage: ["database", "objects"], processing: ["api", "worker"], version: 1, registeredAt: 100, changedAt: 100, changedBy: ada, ...change });
const assignment = (workspace: string, to: string, change: Partial<AssignmentRecord> = {}): AssignmentRecord =>
  ({ workspace, region: to, version: 1, assignedAt: 200, assignedBy: ada, ...change });
const migration = (id: string, change: Partial<MigrationRecord> = {}): MigrationRecord => ({
  id, workspace: "default", source: "local-primary", target: "eu-central", state: "planned", version: 1, assignmentVersion: 0,
  findings: [{ check: "target", state: "passed", message: "Region eu-central keeps a database and objects." }], inventory: [{ kind: "database", items: 12 }],
  oldCopiesDays: 30, requestedAt: 300, requestedBy: ada, history: [{ at: 300, state: "planned", by: ada }], ...change,
});

export function regionRepositoryContract(name: string, make: () => RegionRepository | Promise<RegionRepository>) {
  test(`${name}: regions are kept as the operator registered them, changed in place and removed (GLB-055)`, async () => {
    const store = await make();
    await store.putRegion(region("us-east"));
    await store.putRegion(region("eu-central", { place: "Frankfurt, Germany", storage: ["database", "objects", "search", "backups"], processing: ["api", "worker", "models"] }));
    assert.deepEqual((await store.regions()).map((entry) => entry.id), ["eu-central", "us-east"]);
    assert.deepEqual(await store.region("eu-central"), region("eu-central", { place: "Frankfurt, Germany", storage: ["database", "objects", "search", "backups"], processing: ["api", "worker", "models"] }));
    assert.equal(await store.region("nowhere"), undefined);
    await store.putRegion(region("us-east", { name: "Virginia", version: 2, changedAt: 150, changedBy: { id: "grace", name: "Grace" } }));
    assert.deepEqual(await store.region("us-east"), region("us-east", { name: "Virginia", version: 2, changedAt: 150, changedBy: { id: "grace", name: "Grace" } }));
    assert.equal(await store.removeRegion("us-east"), true);
    assert.equal(await store.removeRegion("us-east"), false);
    assert.deepEqual((await store.regions()).map((entry) => entry.id), ["eu-central"]);
  });

  test(`${name}: an organization has one assignment, replaced by the next, and a region knows how many it holds`, async () => {
    const store = await make();
    assert.equal(await store.assignment("default"), undefined);
    await store.putAssignment(assignment("default", "eu-central"));
    await store.putAssignment(assignment("other", "eu-central", { assignedAt: 210 }));
    assert.deepEqual(await store.assignment("default"), assignment("default", "eu-central"));
    assert.equal(await store.assigned("eu-central"), 2);
    await store.putAssignment(assignment("default", "us-east", { version: 2, assignedAt: 400, migration: "m1" }));
    assert.deepEqual(await store.assignment("default"), assignment("default", "us-east", { version: 2, assignedAt: 400, migration: "m1" }));
    assert.deepEqual([await store.assigned("eu-central"), await store.assigned("us-east"), await store.assigned("nowhere")], [1, 1, 0]);
  });

  test(`${name}: a move is kept with its plan and its trail, per organization, and the one that has not ended is found (GLB-058)`, async () => {
    const store = await make();
    await store.putMigration(migration("m1", { state: "failed", endedAt: 310, error: { code: "unavailable", message: "The target did not answer." } }));
    await store.putMigration(migration("m2", { requestedAt: 400, note: "Before the audit" }));
    await store.putMigration(migration("m3", { workspace: "other", requestedAt: 500 }));
    assert.deepEqual(await store.migration("default", "m2"), migration("m2", { requestedAt: 400, note: "Before the audit" }));
    assert.equal(await store.migration("other", "m2"), undefined);
    assert.deepEqual((await store.migrations("default", 10)).map((entry) => entry.id), ["m2", "m1"]);
    assert.deepEqual((await store.migrations("default", 1)).map((entry) => entry.id), ["m2"]);
    assert.equal((await store.activeMigration("default"))?.id, "m2");
    assert.equal(await store.moving("eu-central"), 2);
    const switched = migration("m2", {
      requestedAt: 400, state: "completed", version: 6, authorizedAt: 410, authorizedBy: { id: "grace", name: "Grace" }, task: "t1", copied: { database: 12 },
      recoveryPoint: { id: "rp1", at: 420, assignmentVersion: 0 }, switchedAt: 430, endedAt: 430, oldCopies: { state: "kept", until: 9000 },
      history: [{ at: 400, state: "planned", by: ada }, { at: 410, state: "queued", by: { id: "grace", name: "Grace" } }, { at: 430, state: "completed", note: "Switched" }],
    });
    await store.putMigration(switched);
    assert.deepEqual(await store.migration("default", "m2"), switched);
    assert.equal(await store.activeMigration("default"), undefined);
    assert.deepEqual([await store.moving("eu-central"), await store.moving("local-primary"), (await store.activeMigration("other"))?.id], [1, 1, "m3"]);
  });

  test(`${name}: a change that fails leaves nothing behind`, async () => {
    const store = await make();
    await store.putMigration(migration("m1", { state: "verifying" }));
    await assert.rejects(store.atomically(async (inside) => {
      await inside.putAssignment(assignment("default", "eu-central", { migration: "m1" }));
      await inside.putMigration(migration("m1", { state: "completed", endedAt: 500 }));
      await inside.putRegion(region("ap-south"));
      throw new Error("stop");
    }), /stop/);
    assert.deepEqual([await store.assignment("default"), (await store.migration("default", "m1"))?.state, await store.region("ap-south")], [undefined, "verifying", undefined]);
    await store.atomically(async (inside) => {
      await inside.putAssignment(assignment("default", "eu-central", { migration: "m1" }));
      await inside.putMigration(migration("m1", { state: "completed", endedAt: 500 }));
    });
    assert.deepEqual([(await store.assignment("default"))?.region, (await store.migration("default", "m1"))?.state], ["eu-central", "completed"]);
  });
}
