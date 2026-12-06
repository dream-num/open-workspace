import assert from "node:assert/strict";
import { test } from "node:test";
import { changesetTouchesLockedBaseRecords } from "./collaboration.ts";

/*
 * Structural JSON1 lock-guard tests for Univer Bases collaboration changesets (BP56 C.3).
 * Verifies table-scoped structural enforcement without 6-char ID substring false positives.
 */

const locks = new Map<string, Set<string>>([["table-1", new Set(["B_U2Ry"])]]);

const json1Mutation = (op: unknown) => ({
  id: "base.mutation.apply-base-json1",
  data: JSON.stringify({ unitId: "u1", op }),
});

test("changesetTouchesLockedBaseRecords blocks deleting empty fields, changing fields, deleting locked tables, raw cellData edits, and editing/deleting locked records", () => {
  // Deleting an empty field on a table with locked records (does NOT mention locked record ID!).
  assert.equal(
    changesetTouchesLockedBaseRecords([
      json1Mutation([
        "tables",
        "table-1",
        ["fieldOrder", 3, { r: "5-BDJs" }],
        ["fields", "5-BDJs", { r: { id: "5-BDJs", name: "EmptyCol", type: "text", config: {} } }],
        ["views", "3mDR9X", "fieldOrder", 3, { r: "5-BDJs" }],
      ]),
    ], locks),
    true,
  );

  // Modifying an existing field (e.g. renaming or changing type) on a table with locked records.
  assert.equal(
    changesetTouchesLockedBaseRecords([
      json1Mutation(["tables", "table-1", "fields", "DYGiJK", "name", { r: "Notes", i: "Tampered" }]),
    ], locks),
    true,
  );

  // Deleting a locked table via tableOrder / tables.
  assert.equal(
    changesetTouchesLockedBaseRecords([
      json1Mutation([["tableOrder", 0, { r: "table-1" }], ["tables", "table-1", { r: { id: "table-1" } }]]),
    ], locks),
    true,
  );

  // Editing a locked record.
  assert.equal(
    changesetTouchesLockedBaseRecords([
      json1Mutation([
        "tables",
        "table-1",
        ["cellData", "0", "2", { i: { v: "Tampered", t: 1 }, r: { v: "Hello", t: 1 } }],
        ["records", "B_U2Ry", ["values", "xtKSrP", { i: "Tampered", r: "Hello" }]],
      ]),
    ], locks),
    true,
  );

  // Deleting a locked record via recordOrder.
  assert.equal(
    changesetTouchesLockedBaseRecords([
      json1Mutation(["tables", "table-1", ["recordOrder", 0, { r: "B_U2Ry" }], ["records", "B_U2Ry", { r: { id: "B_U2Ry" } }]]),
    ], locks),
    true,
  );

  // Raw cellData edit without any accompanying unlocked record mutation.
  assert.equal(
    changesetTouchesLockedBaseRecords([
      json1Mutation(["tables", "table-1", "cellData", "0", "2", { i: { v: "Bypass", t: 1 } }]),
    ], locks),
    true,
  );

  // Fail closed on unparseable JSON payload or unknown edit mutation ID.
  assert.equal(
    changesetTouchesLockedBaseRecords([{ id: "base.mutation.apply-base-json1", data: "{not-json" }], locks),
    true,
  );
  assert.equal(
    changesetTouchesLockedBaseRecords([{ id: "base.mutation.unknown-edit", data: "{}" }], locks),
    true,
  );
});

test("changesetTouchesLockedBaseRecords allows inserting/editing unlocked records even when cell text contains a locked record's 6-char ID, and allows editing unlocked tables", () => {
  // Inserting a new unlocked record whose text literally contains locked record ID "B_U2Ry".
  assert.equal(
    changesetTouchesLockedBaseRecords([
      json1Mutation([
        "tables",
        "table-1",
        ["recordOrder", 1, { i: "ZePgdn" }],
        ["records", "ZePgdn", { i: { id: "ZePgdn", values: { xpJszs: "Mentions B_U2Ry", xtKSrP: "Ref B_U2Ry" } } }],
      ]),
    ], locks),
    false,
  );

  // Editing an unlocked record whose cellData + values text literally contains locked record ID "B_U2Ry".
  assert.equal(
    changesetTouchesLockedBaseRecords([
      json1Mutation([
        "tables",
        "table-1",
        ["cellData", "1", "2", { i: { v: "Updated B_U2Ry", t: 1 }, r: { v: "Ref B_U2Ry", t: 1 } }],
        ["records", "ZePgdn", ["updatedAt", { r: 1, i: 2 }], ["values", "xtKSrP", { i: "Updated B_U2Ry", r: "Ref B_U2Ry" }]],
      ]),
    ], locks),
    false,
  );

  // Deleting an unlocked record on the same table is allowed.
  assert.equal(
    changesetTouchesLockedBaseRecords([
      json1Mutation(["tables", "table-1", ["recordOrder", 1, { r: "ZePgdn" }], ["records", "ZePgdn", { r: { id: "ZePgdn" } }]]),
    ], locks),
    false,
  );

  // Deleting a different table without locked records is allowed.
  assert.equal(
    changesetTouchesLockedBaseRecords([
      json1Mutation([["tableOrder", 1, { r: "table-unlocked" }], ["tables", "table-unlocked", { r: { id: "table-unlocked" } }]]),
    ], locks),
    false,
  );

  // Permission mutations remain allowed.
  assert.equal(
    changesetTouchesLockedBaseRecords([
      { id: "base.mutation.set-permission-rule", data: JSON.stringify({ objectId: "B_U2Ry" }) },
    ], locks),
    false,
  );
});
