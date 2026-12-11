import assert from "node:assert/strict";
import { test } from "node:test";
import { SetBasePermissionRulesMutation } from "@univerjs-pro/bases";
import { UniverType } from "@univerjs/protocol";
import type { ExecutionContext } from "@open-workspace/core/context";
import { guardParts, type GuardedChange, type GuardPorts } from "./parts-guard.ts";
import { BASE_PERMISSION_RESOURCE, reportingRecordRule } from "./reporting-lock.ts";

test("only an admitted reporting lock for the specified Base record can precede its PP1 part", async () => {
  const context: ExecutionContext = { workspace: "workspace", actor: { id: "reporter", kind: "person", name: "Reporter" }, scopes: [], channel: "page", requestId: "sync" };
  const rule = reportingRecordRule("t", "r");
  const snapshot = (rules: unknown[]) => ({ tables: { t: { records: { r: {} } } }, resources: [{ name: BASE_PERMISSION_RESOURCE, data: JSON.stringify(rules) }] });
  const change: GuardedChange = {
    context, trustedReportingSync: true, type: UniverType.UNIVER_BASE, unitID: "base", required: [],
    mutations: [{ id: SetBasePermissionRulesMutation.id, params: { unitId: "base", rules: [{ objectId: rule.objectId, objectType: rule.objectType, rule }] } }],
    before: async () => snapshot([]), after: async () => snapshot([rule]),
  };
  const ports: GuardPorts = { unpassed: async () => [], parts: async () => [], decide: async () => new Map(), mayProtect: async () => true };
  assert.deepEqual(await guardParts(change, ports), { bound: [], removed: [], managed: [], settles: true });
  await assert.rejects(guardParts({ ...change, trustedReportingSync: false }, ports), /not made for this document/);
  await assert.rejects(guardParts({ ...change, unitID: "another-base" }, ports), /not made for this document/);
  await assert.rejects(guardParts(change, { ...ports, mayProtect: async () => false }), /editor's access/);

  const ordinary = { ...rule, objectId: "record/t/other", permissionId: "a-pp1-protection" };
  await assert.rejects(guardParts({ ...change, after: async () => snapshot([rule, ordinary]) }, ports), /not made for this document/);
  await assert.rejects(guardParts({ ...change, after: async () => snapshot([{ ...rule, description: "another rule" }]) }, ports), /not made for this document/);
  await assert.rejects(guardParts({ ...change, after: async () => ({ ...snapshot([rule]), tables: {} }) }, ports), /not made for this document/);
});
