import assert from "node:assert/strict";
import { test } from "node:test";
import { ancestry, isTrashed, type WorkspaceFile } from "./files.ts";

const folder = (id: string, parentId: string | null): WorkspaceFile => ({ id, parentId, kind: "folder", name: id, createdAt: 1, modifiedAt: 1 });

test("root ancestry stops before scanning for a null parent", () => {
  const root = folder("root", null), child = folder("child", "root");
  let inspections = 0;
  const unrelated = { ...folder("other", null), get id() { inspections++; return "other"; } };
  const files = [root, child, unrelated];
  assert.deepEqual(ancestry(files, root), []);
  assert.deepEqual(ancestry(files, child), [root]);
  assert.equal(inspections, 0);
});

test("ancestor order and trash propagation hold with missing parents or cycles", () => {
  const top = { ...folder("top", "missing"), trashedAt: 1 };
  const middle = folder("middle", "top"), leaf = folder("leaf", "middle");
  const files = [leaf, middle, top];
  assert.deepEqual(ancestry(files, leaf), [top, middle]);
  assert.equal(isTrashed(files, leaf), true);
  top.parentId = "leaf";
  assert.deepEqual(ancestry(files, leaf), [top, middle]);
  assert.equal(isTrashed(files, leaf), true);
});
