import assert from "node:assert/strict";
import { test } from "node:test";
import { grantVocabularyProblems } from "./grant.ts";
import {
  RETENTION_ID, RETENTION_RESOURCE, legalHoldStates, normalizeRetentionScope, normalizeTargetList,
  retentionActions, retentionApps, retentionCapabilities, retentionCheckApps, retentionEvents,
} from "./retention.ts";

test("retention contracts define flat capability schemas, grant vocabulary and events", () => {
  assert.equal(RETENTION_RESOURCE, "admin.retention");
  assert.deepEqual(retentionApps, ["chat", "mail", "drive", "calendar", "meet", "approvals", "forms", "decisions", "all"]);
  assert.deepEqual(retentionCheckApps, ["chat", "mail", "drive", "calendar", "meet", "approvals", "forms", "decisions"]);
  assert.deepEqual(retentionActions, ["expire", "keep"]);
  assert.deepEqual(legalHoldStates, ["active", "released"]);
  assert.ok(RETENTION_ID.test("rule_1-abc"));
  assert.equal(RETENTION_ID.test("../bad"), false);

  const ids = Object.values(retentionCapabilities).map((definition) => definition.id);
  assert.deepEqual(ids, [
    "admin.retention.rule.list",
    "admin.retention.rule.save",
    "admin.retention.rule.delete",
    "admin.retention.hold.list",
    "admin.retention.hold.create",
    "admin.retention.hold.release",
    "admin.retention.check",
  ]);

  for (const definition of Object.values(retentionCapabilities)) {
    for (const forbidden of ["oneOf", "anyOf", "allOf"]) {
      assert.equal(Object.hasOwn(definition.input, forbidden), false, `${definition.id} must not use top-level ${forbidden}`);
    }
    assert.equal(definition.administrative, true);
    assert.deepEqual(grantVocabularyProblems(definition.acts), [], `${definition.id} grant vocabulary`);
    assert.ok(definition.description.length >= 80, `${definition.id} description length`);
  }

  assert.deepEqual(Object.values(retentionEvents).map((entry) => entry.type), [
    "admin.retention.rule.changed",
    "admin.retention.hold.changed",
    "admin.retention.deleted",
  ]);
});

test("retention normalization helpers trim, deduplicate and drop blanks", () => {
  assert.equal(normalizeRetentionScope(undefined), undefined);
  assert.equal(normalizeRetentionScope("   "), undefined);
  assert.equal(normalizeRetentionScope("  space-1  "), "space-1");

  assert.equal(normalizeTargetList(undefined), undefined);
  assert.equal(normalizeTargetList(["", "  "]), undefined);
  assert.deepEqual(normalizeTargetList([" u-1 ", "u-2", "u-1", " "]), ["u-1", "u-2"]);
});
