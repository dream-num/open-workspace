import assert from "node:assert/strict";
import { test } from "node:test";
import { UniverInstanceType } from "@univerjs/core";
import { readConfig } from "@open-workspace/server-core/config";
import { withUnitTurn, withUniver } from "./headless.ts";

const license = readConfig({ WORKSPACE_DATA: "/tmp/workspace-unused" }).browserLicense;
const sheet = (id: string) => ({ id, type: UniverInstanceType.UNIVER_SHEET });

test("a pending commit holds its own document through failure but releases the editor for other files", { timeout: 30_000 }, async () => {
  const order: string[] = [];
  let release!: () => void;
  const commit = new Promise<void>(resolve => { release = resolve; });
  const first = withUnitTurn("form", async open => {
    await open(license, sheet("form"), () => { order.push("prepared"); });
    await commit;
    throw new Error("Write refused");
  });
  const refused = assert.rejects(first, /Write refused/);
  const second = withUniver(license, sheet("form"), () => { order.push("next"); });
  const third = withUnitTurn("form", async () => { order.push("last"); });
  try {
    await withUniver(license, sheet("report"), () => { order.push("report"); });
    assert.deepEqual(order, ["prepared", "report"]);
  } finally { release(); }
  await Promise.all([refused, second, third]);
  assert.deepEqual(order, ["prepared", "report", "next", "last"]);
});
