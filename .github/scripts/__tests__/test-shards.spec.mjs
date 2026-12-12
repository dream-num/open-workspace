import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unitTestPatterns } from "../../../scripts/unit-tests.ts";
import { discover, split } from "../test-shards.mjs";

test("the unit shards and dedicated drills cover exactly the pnpm test:unit files", () => {
  const expected = globSync(unitTestPatterns, { exclude: ["**/node_modules/**"] }).map(file => file.replaceAll(sep, "/"));
  const drills = ["backup-restore-drill", "upgrade-drill", "univer-compat"].map(name => `apps/api/src/${name}.test.ts`);
  for (const count of [2, 8, 16]) {
    const files = split(discover("unit"), count, [159, 93]).flatMap(shard => shard.files);
    assert.deepEqual([...files, ...drills].sort(), expected.toSorted());
  }
});

test("the longest files start first, with room for serial work and newly added tests", () => {
  const files = ["new", "long", "medium"];
  const estimate = file => ({ long: 240, medium: 180 })[file] ?? 9;
  const shards = split(files, 2, [100], estimate);
  assert.deepEqual(shards, split(files.toReversed(), 2, [100], estimate));
  assert.deepEqual(shards[0].files, ["medium"]);
  assert.deepEqual(shards[1].files, ["long", "new"]);
});

test("the workflow entry point propagates test failures and writes exact Playwright paths", t => {
  const cwd = mkdtempSync(join(tmpdir(), "test-shards-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../test-shards.mjs", import.meta.url));
  const unit = fileURLToPath(new URL("../../../scripts/unit-tests.ts", import.meta.url));
  // Start a top-level test runner just as Actions does, outside the parent test process.
  const run = (...args) => spawnSync(process.execPath, args, {
    cwd, encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
  const invoke = (...args) => run(script, ...args);
  mkdirSync(join(cwd, "scripts"));
  const file = join(cwd, "scripts", "sample.test.mjs");
  writeFileSync(file, 'import { test } from "node:test"; test("sentinel", () => {});');
  assert.equal(invoke("unit", "1", "1", "1").status, 0);
  writeFileSync(file, 'import { test } from "node:test"; test("sentinel", () => { throw Error("failed"); });');
  assert.equal(run(unit).status, 1);
  assert.equal(invoke("unit", "1", "1", "1").status, 1);
  rmSync(file);

  // A rerun can land on a different machine. Even then every input must execute exactly once.
  const names = [
    ...Array.from({ length: 10 }, (_, i) => `apps/api/src/sample-${i}.test.ts`),
    "modules/mail/server/__tests__/copy.spec.ts",
    "protocols/http/__tests__/api.spec.ts",
    "connectors/storage/__tests__/move.spec.ts",
    "scripts/__tests__/sbom.spec.mjs",
  ];
  for (const name of names) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name),
      `import { appendFileSync } from "node:fs"; appendFileSync("seen", "${name}\\n");`);
  }
  const local = run(unit);
  assert.equal(local.status, 0, local.stderr || local.stdout);
  assert.deepEqual(readFileSync(join(cwd, "seen"), "utf8").trim().split("\n").sort(), names.toSorted());
  rmSync(join(cwd, "seen"));
  assert.equal(invoke("unit", "1", "2", "1").status, 0);
  assert.equal(invoke("unit", "2", "2", "3").status, 0);
  assert.deepEqual(readFileSync(join(cwd, "seen"), "utf8").trim().split("\n").sort(), names.toSorted());

  mkdirSync(join(cwd, "tests", "nested"), { recursive: true });
  writeFileSync(join(cwd, "tests", "nested", "new.spec.ts"), "");
  assert.equal(invoke("browser", "1", "1", "list").status, 0);
  assert.equal(readFileSync(join(cwd, "list"), "utf8"), "nested/new.spec.ts\n");
});
