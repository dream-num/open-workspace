import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { removeTestDirectory } from "./directory.ts";

test("an unlocked test directory is removed immediately, including its files", () => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-cleanup-"));
  writeFileSync(join(directory, "fixture"), "");
  removeTestDirectory(directory);
  assert.equal(existsSync(directory), false);
});

test("only EPERM and EBUSY on Windows hand the directory to the detached cleaner", () => {
  for (const platform of ["linux", "darwin", "win32"] as const) {
    for (const code of ["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]) {
      const error = Object.assign(Error("removing the fixture"), { code });
      const deferred: string[] = [];
      const cleanup = () => removeTestDirectory("fixture", {
        platform, remove: () => { throw error; }, defer: (path) => deferred.push(path),
      });
      if (platform === "win32" && (code === "EPERM" || code === "EBUSY")) {
        cleanup();
        assert.deepEqual(deferred, ["fixture"]);
      } else {
        assert.throws(cleanup, (caught) => caught === error);
        assert.deepEqual(deferred, []);
      }
    }
  }
});

test("the detached cleaner removes the directories handed to it when their owner exits", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "workspace-cleanup-"));
  context.after(() => removeTestDirectory(root));
  const directories = ["first-", "second-"].map((prefix) => mkdtempSync(join(root, prefix)));
  // Inject the Windows removal error so the real parent/child handoff runs on every system.
  execFileSync(process.execPath, ["--input-type=module", "--eval", `
    import { removeTestDirectory } from ${JSON.stringify(import.meta.resolve("./directory.ts"))};
    const remove = () => { throw Object.assign(Error("fixture is busy"), { code: "EBUSY" }); };
    for (const directory of process.argv.slice(1)) removeTestDirectory(directory, { platform: "win32", remove });
  `, ...directories]);
  await context.waitFor(() => assert.ok(directories.every((path) => !existsSync(path))), { timeout: 10_000 });
});
