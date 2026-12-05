import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isValidIsoDate, normalizeCreationKinds, validateLabelFields, validateLabelFieldValues,
} from "./document-management.ts";

test("normalizeCreationKinds validates and deduplicates kinds", () => {
  assert.deepEqual(normalizeCreationKinds(["doc", "sheet", "doc", " upload "]), ["doc", "sheet", "upload"]);
  assert.deepEqual(normalizeCreationKinds([]), []);
  assert.throws(() => normalizeCreationKinds(["doc", "unknown"]), /Unknown creation kind/);
});

test("validateLabelFields validates typed fields and options", () => {
  const fields = validateLabelFields([
    { name: "Classification", type: "selection", required: true, options: [{ label: "Public", color: "green" }, { label: "Confidential", color: "red" }] },
    { name: "Owner Note", type: "text" },
    { name: "Retention Years", type: "integer" },
    { name: "Review Date", type: "date" },
    { name: "External Approved", type: "boolean" },
  ]);
  assert.equal(fields.length, 5);
  assert.equal(fields[0].id, "classification");
  assert.deepEqual(fields[0].options?.map((o) => o.id), ["public", "confidential"]);

  assert.throws(() => validateLabelFields([{ name: "Empty select", type: "selection", options: [] }]), /at least one option/);
  assert.throws(() => validateLabelFields([{ name: "Bad text", type: "text", options: [{ id: "a", label: "A" }] }]), /does not accept options/);
  assert.throws(() => validateLabelFields([{ id: "dup", name: "A", type: "text" }, { id: "dup", name: "B", type: "text" }]), /Duplicate field id/);
});

test("validateLabelFieldValues checks required fields and every field type", () => {
  const fields = validateLabelFields([
    { id: "tier", name: "Tier", type: "selection", required: true, options: [{ id: "public", label: "Public" }, { id: "secret", label: "Secret" }] },
    { id: "note", name: "Note", type: "text" },
    { id: "days", name: "Days", type: "integer" },
    { id: "due", name: "Due", type: "date" },
    { id: "approved", name: "Approved", type: "boolean" },
  ]);
  const definition = { name: "Sensitivity", fields };
  const valid = validateLabelFieldValues(definition, { tier: "secret", note: "  Q4  ", days: 30, due: "2026-12-31", approved: true });
  assert.deepEqual(valid, { tier: "secret", note: "Q4", days: 30, due: "2026-12-31", approved: true });

  assert.throws(() => validateLabelFieldValues(definition, {}), /Required field "Tier"/);
  assert.throws(() => validateLabelFieldValues(definition, { tier: "invalid" }), /must be one of/);
  assert.throws(() => validateLabelFieldValues(definition, { tier: "public", days: 1.5 }), /must be an integer/);
  assert.throws(() => validateLabelFieldValues(definition, { tier: "public", due: "2026-02-30" }), /ISO date/);
  assert.throws(() => validateLabelFieldValues(definition, { tier: "public", approved: "yes" }), /must be true or false/);
  assert.throws(() => validateLabelFieldValues(definition, { tier: "public", extra: "x" }), /Unknown field/);

  assert.equal(isValidIsoDate("2024-02-29"), true);
  assert.equal(isValidIsoDate("2026-02-29"), false);
});
