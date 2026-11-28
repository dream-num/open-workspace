import assert from "node:assert/strict";
import { copilotScenario } from "./copilot-testing.ts";
import { accountsServer } from "./testing.ts";

copilotScenario("SUT-05: a member may read their agent's limits but cannot change or preview the organization's rules", async (t, db) => {
  const { person, capability, app, mcp } = await accountsServer(t, { ...db, WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,admin,authorization,models,copilot" });
  const member = await person("grace", "member");
  const owner = await person("ada", "owner");
  const key = "copilot.agentProactive";
  assert.equal((await capability("admin.setting.change", { key, value: false, expectedVersion: 0, lock: "Pilot team" }, owner)).status, 200);
  assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, owner)).status, 200);
  for (const name of ["admin.setting.preview", "admin.setting.change"]) {
    assert.equal((await capability(name, { key, value: true, expectedVersion: 1 }, member)).status, 403);
  }
  assert.equal((await capability("copilot.policy.update", { key, value: true, expectedVersion: 0 }, member)).status, 403);
  const reader = await app("Grace's setup reader", member, "read");
  const result = (await mcp("tools/call", { name: "copilot_policy_get", arguments: {} }, reader.headers)).body.result;
  assert.ok(!result.isError);
  const rules = JSON.parse(result.content[0].text) as { key: string; value: boolean; locked?: { reason: string } }[];
  const rule = rules.find(entry => entry.key === key);
  assert.deepEqual([rule?.value, rule?.locked?.reason], [false, "Pilot team"]);
  const refused = (await mcp("tools/call", { name: "admin_setting_change", arguments: { key, value: true, expectedVersion: 1 } }, reader.headers)).body;
  assert.ok(refused.result?.isError || refused.error, JSON.stringify(refused));
  const kept = (await capability("copilot.policy.get", {}, member)).body.find((entry: { key: string }) => entry.key === key);
  assert.deepEqual([kept.value, kept.locked.reason], [false, "Pilot team"]);
});
