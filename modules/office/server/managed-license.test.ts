import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { loadDeployment } from "@open-workspace/server-core/config/loader";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import { managedOfficeLicense, officeLicense, officeLicenseSetting } from "./managed-license.ts";

test("a validated license pair is staged sealed, rotates by version and yields to explicit host credentials", async () => {
  const definitions = [officeLicenseSetting], repository = memoryConfig();
  const configuration = createConfiguration({ definitions, deployment: loadDeployment(definitions, {}), repository, secrets: sealedSecrets(repository, Buffer.alloc(32)) });
  const context: ExecutionContext = { workspace: "acme", scopes: ["read", "write", "admin"], actor: { id: "zoe", kind: "person", name: "Zoe" }, channel: "page", requestId: "r" };
  const initial = { license: "fixture-host-license", licenseKey: "fixture-host-key", development: true };
  const pair = { license: "fixture-candidate-license", licenseKey: "fixture-candidate-key" };
  const applied: Array<{ pair: typeof pair; revision: number }> = [];
  const [status, save] = managedOfficeLicense({ configuration, roles: ["api"], running: () => ({ mode: "one", nodesLimit: 1, nodesStatus: "normal", licenseStatus: "valid", source: "development", revision: 0 }),
    check: async presented => { assert.deepEqual(presented, pair); return 3; },
    apply: async (presented, revision) => { applied.push({ pair: presented, revision }); return { applied: true, restartRequired: false }; } });
  assert.equal((await officeLicense(configuration, initial)).source, "development");
  assert.deepEqual(await save.run({ ...pair, expectedVersion: 0 }, context), { nodesLimit: 3, revision: 1, applied: true, restartRequired: false });
  assert.deepEqual(applied, [{ pair, revision: 1 }]);
  const current = await status.run({}, context) as { revision: number; machines: { running: { revision: number; mode: string } }[] };
  assert.equal(current.revision, 1);
  assert.deepEqual([current.machines[0].running.revision, current.machines[0].running.mode], [0, "one"]);
  const stored = await repository.get("installation", "office-server", officeLicenseSetting.key);
  assert.ok(stored?.value);
  const history = await repository.history("installation", "office-server", officeLicenseSetting.key);
  const encrypted = await repository.secret(JSON.parse(stored.value).slice("secret:".length));
  assert.ok(encrypted?.sealed);
  for (const view of [current, history, encrypted]) assert.ok(!JSON.stringify(view).includes("fixture-candidate"));
  assert.deepEqual(await officeLicense(configuration, initial), { pair, source: "admin", revision: 1 });
  const host = { ...initial, development: false };
  assert.deepEqual(await officeLicense(configuration, host), { pair: host, source: "host", revision: 0 });
  await assert.rejects(async () => save.run({ ...pair, expectedVersion: 0 }, context), { code: "conflict" });
  assert.deepEqual(await save.run({ ...pair, expectedVersion: 1 }, context), { nodesLimit: 3, revision: 2, applied: true, restartRequired: false });
  await assert.rejects(async () => save.authorizeCaller!({ ...context, actor: { ...context.actor, agent: { id: "s", name: "Secretary" } } }), { code: "forbidden" });
});
