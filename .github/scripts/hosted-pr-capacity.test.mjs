import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const capacity = fileURLToPath(new URL("./hosted-pr-capacity.sh", import.meta.url));

test("only widen a hosted PR when current jobs and complete queue data leave room", t => {
  const cwd = mkdtempSync(join(tmpdir(), "hosted-pr-capacity-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "gh"), [
    "#!/bin/sh",
    'case "$2" in',
    '  *status=queued*) cat queued;;',
    '  *status=in_progress*) cat running;;',
    '  */jobs*) cat "$(basename "$(dirname "$2")")";;',
    '  *) exit 1;;',
    "esac",
  ].join("\n"), { mode: 0o755 });
  function fits(groups, queued = 0, count = groups.length + 1) {
    const save = (name, data) => writeFileSync(join(cwd, name), JSON.stringify(data));
    save("queued", { total_count: queued });
    const runs = [{ id: 1 }];
    for (const jobs of groups) {
      const id = runs.length + 1;
      runs.push({ id });
      save(String(id), { total_count: jobs.length, jobs });
    }
    save("running", { total_count: count, workflow_runs: runs });
    return spawnSync("bash", [capacity], { cwd, env: {
      ...process.env, GITHUB_REPOSITORY: "test/project", GITHUB_RUN_ID: "1", PATH: cwd + ":" + process.env.PATH,
    } }).status === 0;
  }

  const unit = { name: "unit (2)", status: "in_progress" };
  assert.equal(fits([]), true);
  assert.equal(fits([[unit, { ...unit, status: "completed" }], [unit, unit, unit]]), true);
  assert.equal(fits([[unit, unit], [unit, unit, unit]]), false);
  assert.equal(fits([], 1), false);
  assert.equal(fits([], 0, 6), false);
  assert.equal(fits([[{ ...unit, status: "queued" }]]), false);
  assert.equal(fits([[{ ...unit, name: "changes" }]]), false);
  assert.equal(fits([[{ ...unit, name: "e2e-build (dist)" }]]), false);
  assert.equal(fits([[]]), false);
});
