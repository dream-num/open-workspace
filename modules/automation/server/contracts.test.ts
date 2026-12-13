import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkFlowCreate, checkFlowRun, checkFlowUpdate, flowDslVersion, flowEvents, flowFunctionName, flowOperations, type FlowView,
} from "@open-workspace/automation-contracts";
import { contextFor, createRegistry } from "@open-workspace/server-core/capabilities";
import { inputValidators } from "./schema.ts";

test("Flow input validators reuse identical schemas, distinguish changed definitions and evict old entries", () => {
  const inputs = inputValidators();
  const schema = { $id: "https://example.org/inputs", type: "integer" };
  const first = inputs.validator(schema);
  assert.equal(inputs.validator({ ...schema }), first);
  assert.equal(first(1), true);
  assert.equal(inputs.validator({ ...schema, type: "string" })(1), false);
  for (let i = 0; i < 500; i++) inputs.validator({ const: i });
  assert.notEqual(inputs.validator(schema), first);
  assert.equal(inputs.validator(schema)("1"), false);
});

test("Flows use versioned default catalog calls and object inputs for MCP", () => {
  assert.equal(flowFunctionName({ id: "office.document.create", version: 2 }), "office.document.create:2@default");
  for (const { id, input } of Object.values(flowOperations)) {
    assert.equal(input.type, "object", id);
    assert.equal(input.additionalProperties, false, id);
    for (const keyword of ["oneOf", "anyOf", "allOf"]) assert.equal(Object.hasOwn(input, keyword), false, id);
  }
});

test("Flows schemas accept W7 callers and require a revision for draft writes and tests", async () => {
  const starter = { event: "files.file.created", where: { kind: "sheet" } };
  const step = { capability: "office.document.create", input: { name: "{{event.data.name}}" } };
  const owner = { id: "ada", name: "Ada" };
  const kept = { id: "w7", name: "Notes", owner, createdAt: 100, starter, steps: [step], enabled: true };
  const draft: FlowView = {
    id: "f1", name: "Notes", owner, createdAt: 120, enabled: false, draftRevision: 120,
    definition: {
      document: { dsl: flowDslVersion, namespace: "default", name: "notes", version: "1.0.0" },
      schedule: { on: { one: { with: { type: starter.event, data: starter.where } } } },
      do: [{ makeNotes: { call: flowFunctionName({ id: step.capability, version: 1 }), with: { name: "${ $workflow.input[0].data.name }" } } }],
    },
  };
  const run = { run: "run1", task: "task1", state: "queued" };
  const registry = createRegistry({ checkOutputs: true });
  registry.register(Object.values(flowOperations).map((operation) => ({
    definition: {
      acts: [{ act: "edit", resource: "automation.flow" }], description: operation.id, ...operation, module: "automation", version: 1,
      kind: "command", effect: "write", execution: "inline", openWorld: false,
      channels: ["http", "mcp", "cli"], requires: { scopes: ["write"] }, idempotent: false,
    },
    run(input) {
      if (operation.id === flowOperations.run.id) {
        checkFlowRun(input);
        return run;
      }
      if (operation.id === flowOperations.delete.id) return { deleted: input.id };
      if (operation.id === flowOperations.create.id) checkFlowCreate(input);
      if (operation.id === flowOperations.update.id) checkFlowUpdate(input);
      return input.definition ? draft : kept;
    },
  })));
  const context = contextFor({
    user: owner, kind: "person", scopes: ["write"],
    workspace: { id: "default", name: "Test", role: "member" },
  }, "mcp");
  const call = (id: string, input: unknown) => registry.execute(id, input, context);
  const legacyCreate = { name: kept.name, starter, step };

  assert.deepEqual(await call(flowOperations.create.id, legacyCreate), kept);
  assert.deepEqual(await call(flowOperations.update.id, { id: kept.id, enabled: false }), kept);
  assert.deepEqual(await call(flowOperations.create.id, { definition: draft.definition }), draft);
  assert.deepEqual(await call(flowOperations.update.id, {
    id: draft.id, definition: draft.definition, expectedRevision: draft.draftRevision,
  }), draft);
  assert.deepEqual(await call(flowOperations.delete.id, { id: kept.id }), { deleted: kept.id });
  assert.equal(flowEvents.deleted.type, "automation.flow.deleted");
  assert.deepEqual(flowEvents.deleted.data.required, ["id"]);
  await assert.rejects(call(flowOperations.create.id, { name: kept.name, starter }), { code: "invalid_input" });
  await assert.rejects(call(flowOperations.create.id, { ...legacyCreate, definition: draft.definition }), { code: "invalid_input" });
  await assert.rejects(call(flowOperations.update.id, { id: draft.id, definition: draft.definition }), { code: "invalid_input" });
  await assert.rejects(call(flowOperations.update.id, {
    id: draft.id, enabled: false, definition: draft.definition, expectedRevision: draft.draftRevision,
  }), { code: "invalid_input" });
  await assert.rejects(call(flowOperations.update.id, {
    id: "", definition: draft.definition, expectedRevision: draft.draftRevision,
  }), { code: "invalid_input" });

  assert.deepEqual(await call(flowOperations.run.id, { id: draft.id, mode: "live" }), run);
  assert.deepEqual(await call(flowOperations.run.id, { id: draft.id, mode: "test", revision: 0, confirmedTasks: ["/do/0/makeNotes"] }), run);
  await assert.rejects(call(flowOperations.run.id, { id: draft.id, mode: "test" }), { code: "invalid_input" });
  await assert.rejects(call(flowOperations.run.id, { id: draft.id, mode: "live", revision: 0 }), { code: "invalid_input" });
  await assert.rejects(call(flowOperations.run.id, { id: draft.id, mode: "live", confirmedTasks: ["/do/0/makeNotes"] }), { code: "invalid_input" });
});
