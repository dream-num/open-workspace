import assert from "node:assert/strict";
import { test } from "node:test";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { actedResource, inverseCall, reversibleAct } from "./undo.ts";

/* Undoing a recorded act by the capability its own declares (undo.ts; AGP-024, AGP-042). */

const inverse = (overrides: Partial<CapabilityDefinition> = {}): CapabilityDefinition => ({
  id: "notes.note.trash", version: 1, module: "notes", kind: "command", description: "Moves a note to the trash.",
  input: { type: "object", required: ["id"], properties: { id: { type: "string" } } }, output: { type: "object" },
  channels: ["http"], acts: [{ act: "trash", resource: "notes.note", target: "id" }], requires: { scopes: ["write"] }, effect: "write", execution: "inline", idempotent: true,
  ...overrides,
});
const made = { workspace: "default", type: "notes.note", id: "n1" };

test("an act that made something is undone on what its result named", () => {
  const act = { act: "create", resource: "notes.note", undo: "notes.note.trash" };
  assert.deepEqual(actedResource(act, { text: "x" }, { id: "n1" }, "default"), made);
  assert.deepEqual(inverseCall(act, inverse(), made), { inverse: { capability: "notes.note.trash", input: { id: "n1" } } });
});

test("an act in place names its resource by its target, and its inverse by the one input it requires", () => {
  const act = { act: "trash", resource: "notes.note", target: "note", undo: "notes.note.restore" };
  assert.deepEqual(actedResource(act, { note: "n1" }, { ok: true }, "default"), made);
  const restore = inverse({ id: "notes.note.restore", input: { type: "object", required: ["note"], properties: { note: { type: "string" } } }, acts: [{ act: "restore", resource: "notes.note" }] });
  assert.deepEqual(inverseCall(act, restore, made), { inverse: { capability: "notes.note.restore", input: { note: "n1" } } });
});

test("no undo is offered where none is declared, the record names nothing, or the inverse needs more than the resource", () => {
  const create = { act: "create", resource: "notes.note", undo: "notes.note.trash" };
  assert.ok("reason" in inverseCall({ act: "create" }, inverse(), made));
  assert.ok("reason" in inverseCall(create, undefined, made), "the inverse is not installed");
  assert.ok("reason" in inverseCall(create, inverse({ kind: "query", effect: "none" }), made));
  assert.ok("reason" in inverseCall(create, inverse(), undefined));
  assert.ok("reason" in inverseCall({ act: "edit", undo: "notes.note.trash" }, inverse(), made), "an edit's old values are in no record");
  assert.ok("reason" in inverseCall(create, inverse({ input: { type: "object", required: ["id", "reason"], properties: {} } }), made));
  assert.ok("reason" in inverseCall(create, inverse({ input: { type: "object", required: ["folder"], properties: {} } }), made), "the required input is not the inverse's target");
  assert.equal(actedResource(create, {}, { ok: true }, "default"), undefined);
});

test("a call that is two reversible acts is not undone in one step", () => {
  assert.equal(reversibleAct([{ undo: "a.b.c" }, { undo: "a.b.d" }]), undefined);
  assert.deepEqual(reversibleAct([{ undo: "a.b.c" }, {}]), { undo: "a.b.c" });
});
