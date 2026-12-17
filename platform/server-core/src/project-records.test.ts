import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DECISION_EVIDENCE_PORT,
  DECISION_RIGHTS_PORT,
  DECISION_SOURCE_PORT,
  PROJECT_RECORDS_PORT,
} from "./projects.ts";

test("server-core decision ports expose distinct on-use tokens for decoupled module wiring", () => {
  const tokens = [
    DECISION_SOURCE_PORT,
    PROJECT_RECORDS_PORT,
    DECISION_EVIDENCE_PORT,
    DECISION_RIGHTS_PORT,
  ];
  const keys = tokens.map((entry) => entry.key);
  assert.equal(new Set(keys).size, 4);
  for (const entry of tokens) {
    assert.equal(entry.lookup, "on-use", entry.key);
    assert.ok(entry.description.length > 10, entry.key);
  }
});
