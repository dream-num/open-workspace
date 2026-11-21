import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/* scripts/new-module.mjs: the place of a module, made in a copy of the modules folder. */

const script = fileURLToPath(new URL("new-module.mjs", import.meta.url));
const run = (root, ...args) => execFileSync(process.execPath, [script, ...args, "--root", root], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

test("a planned module gets both sides, keeps its plan, and says so on its Today line", (context) => {
  const root = mkdtempSync(join(tmpdir(), "new-module-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "modules/tasks"), { recursive: true });
  const plan = "# Tasks\n\nLists of things to do, with owners and dates.\n\n| | |\n| --- | --- |\n| Today | Nothing. Lists live in documents. |\n";
  writeFileSync(join(root, "modules/tasks/README.md"), plan);

  run(root, "tasks", "--server", "--planned", "--order", "120");
  const server = readFileSync(join(root, "modules/tasks/server/index.ts"), "utf8");
  assert.match(server, /state: "planned"/);
  assert.match(server, /Lists of things to do, with owners and dates\./);
  const descriptor = JSON.parse(readFileSync(join(root, "modules/tasks/server/package.json"), "utf8"));
  assert.deepEqual(descriptor.openWorkspace, { server: [{ export: "tasks", order: 120 }] });
  assert.match(readFileSync(join(root, "modules/tasks/README.md"), "utf8"),
    /^\| Today \| Its place only \(`pnpm new:module`\): `server\/`, listed by the server and not started\. Lists live in documents\. \|$/m);
  // The module is a feature to choose at install.
  assert.deepEqual(JSON.parse(readFileSync(join(root, "modules/tasks/module.json"), "utf8")), { name: "Tasks", description: "Lists of things to do, with owners and dates.", order: 120 });
  // The plan that was there is the module's: only the Today line changed, and the design and steps were made.
  assert.ok(existsSync(join(root, "modules/tasks/DESIGN.md")) && existsSync(join(root, "modules/tasks/PLAN.md")));

  run(root, "tasks", "--client", "Tasks", "--planned", "--icon", "ListChecks", "--zh-name", "任务", "--zh-description", "待办事项。");
  const manifest = readFileSync(join(root, "modules/tasks/client/manifest.tsx"), "utf8");
  assert.match(manifest, /Page: PlannedApp/);
  assert.match(manifest, /description: "Lists of things to do, with owners and dates\."/);
  assert.match(readFileSync(join(root, "modules/tasks/client/messages.zh-CN.ts"), "utf8"), /"tasks\.app\.tasks\.name": "任务"/);
  const today = /^\| Today \| (.*) \|$/m.exec(readFileSync(join(root, "modules/tasks/README.md"), "utf8"))[1];
  assert.equal(today, "Its place only (`pnpm new:module`): `server/`, listed by the server and not started; `client/`, greyed in the launcher with a page that says what is coming. Lists live in documents.");

  // A second run changes nothing that is there.
  const before = readFileSync(join(root, "modules/tasks/server/index.ts"), "utf8");
  assert.match(run(root, "tasks", "--server"), /has every part already/);
  assert.equal(readFileSync(join(root, "modules/tasks/server/index.ts"), "utf8"), before);
});

test("an id that is not lowercase letters and digits is refused", () => {
  assert.throws(() => run(tmpdir(), "Bad-Id", "--server"), /lowercase letters and digits/);
});
