import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConfigRepository, StoredSetting } from "./repository.ts";

/* What every store of settings must do, as tests: the memory one here and each database's (platform/database). */

const setting = (more: Partial<StoredSetting> = {}): StoredSetting => ({
  scope: "organization", scopeId: "org", key: "files.maxUploadMegabytes", value: "64", lock: null, version: 1, changedBy: "ada", changedAt: 1, ...more,
});

export function configRepositoryContract(name: string, make: () => ConfigRepository | Promise<ConfigRepository>) {
  test(`${name}: a value is kept per place and key, and replaced by its place and key`, async () => {
    const store = await make();
    await store.put(setting());
    await store.put(setting({ scopeId: "other", value: "8" }));
    await store.put(setting({ scope: "user", scopeId: "ada", key: "workspace.theme", value: "\"dark\"" }));
    assert.deepEqual(await store.get("organization", "org", "files.maxUploadMegabytes"), setting());
    await store.put(setting({ value: "32", lock: "Set by the IT team", version: 2, changedAt: 2 }));
    assert.deepEqual(await store.list("organization", "org"), [setting({ value: "32", lock: "Set by the IT team", version: 2, changedAt: 2 })]);
    assert.equal((await store.list("organization", "other"))[0].value, "8");
    await store.remove("organization", "org", "files.maxUploadMegabytes");
    assert.equal(await store.get("organization", "org", "files.maxUploadMegabytes"), undefined);
    assert.equal((await store.list("user", "ada")).length, 1);
  });

  test(`${name}: a configuration snapshot includes only the supplied places`, async () => {
    const store = await make();
    const org = setting({ lock: "Policy" });
    const install = setting({ scope: "installation", scopeId: "desk", value: "24" });
    const person = setting({ scope: "user", scopeId: "person", value: null, version: 2 });
    for (const value of [org, install, person, setting({ scopeId: "person" }), setting({ scope: "user", scopeId: "other" })]) {
      await store.put(value);
    }
    const rows = await store.listAt({ organization: "org", installation: "desk", user: "person" });
    assert.deepEqual(rows.sort((a, b) => a.scope.localeCompare(b.scope)), [install, org, person]);
    assert.deepEqual(await store.listAt({ user: "person" }), [person]);
    assert.deepEqual(await store.listAt({ user: ["person", "person", "absent", "another"] }), [person]);
    assert.deepEqual(await store.listAt({ user: ["person", "person"] }), [person]);
    assert.deepEqual(await store.listAt({}), []);
  });

  test(`${name}: the history of a key at a place comes back newest first`, async () => {
    const store = await make();
    await store.record({ ...setting(), lock: null });
    await store.record({ ...setting({ value: null, version: 2, changedAt: 2 }), lock: null });
    await store.record({ ...setting({ value: "16", version: 1, changedAt: 3, changedBy: "grace" }), lock: "Policy" });
    await store.record({ ...setting({ scopeId: "other" }), lock: null });
    const history = await store.history("organization", "org", "files.maxUploadMegabytes");
    assert.deepEqual(history.map((change) => [change.value, change.version, change.changedBy, change.lock]), [["16", 1, "grace", "Policy"], [null, 2, "ada", null], ["64", 1, "ada", null]]);
  });

  test(`${name}: a sealed secret is kept by its id with its version`, async () => {
    const store = await make();
    assert.equal(await store.secret("s"), undefined);
    await store.putSecret("s", "sealed-1", 1, 1);
    await store.putSecret("s", "sealed-2", 2, 2);
    assert.deepEqual(await store.secret("s"), { sealed: "sealed-2", version: 2 });
  });

  test(`${name}: a change made atomically is kept whole or not at all`, async () => {
    const store = await make();
    await assert.rejects(store.atomically(async (inside) => {
      await inside.put(setting());
      await inside.record({ ...setting(), lock: null });
      await inside.putSecret("s", "sealed", 1, 1);
      await inside.putExceptionOrder({ workspaceId: "default", key: "files.maxUploadMegabytes", groupIds: ["g1"], updatedBy: "ada", updatedAt: 1, version: 1 });
      throw new Error("changed my mind");
    }), /changed my mind/);
    assert.equal(await store.get("organization", "org", "files.maxUploadMegabytes"), undefined);
    assert.deepEqual(await store.history("organization", "org", "files.maxUploadMegabytes"), []);
    assert.equal(await store.secret("s"), undefined);
    assert.equal(await store.exceptionOrder("default", "files.maxUploadMegabytes"), undefined);
  });

  test(`${name}: group exception orders are stored per organization and key`, async () => {
    const store = await make();
    assert.equal(await store.exceptionOrder("default", "copilot.dailyBudget"), undefined);
    await store.putExceptionOrder({ workspaceId: "default", key: "copilot.dailyBudget", groupIds: ["g1", "g2"], updatedBy: "ada", updatedAt: 10, version: 1 });
    assert.deepEqual(await store.exceptionOrder("default", "copilot.dailyBudget"), {
      workspaceId: "default", key: "copilot.dailyBudget", groupIds: ["g1", "g2"], updatedBy: "ada", updatedAt: 10, version: 1,
    });
    await store.putExceptionOrder({ workspaceId: "default", key: "copilot.dailyBudget", groupIds: ["g2", "g1"], updatedBy: "ada", updatedAt: 20, version: 2 });
    assert.deepEqual((await store.listExceptionOrders("default")).map((entry) => [entry.key, entry.groupIds, entry.version]), [
      ["copilot.dailyBudget", ["g2", "g1"], 2],
    ]);
  });
}
