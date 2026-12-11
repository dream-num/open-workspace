import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parseExtension } from "../platform/core/src/extensions.ts";

test("a package outside the workspace builds its manifest using only the packed public SDK (AT-26)", t => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), "outside-extension-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sdk = join(directory, "sdk");
  const example = join(directory, "company-repository");
  mkdirSync(sdk);
  cpSync(join(root, "apps/sdk/package.json"), join(sdk, "package.json"));
  cpSync(join(root, "apps/sdk/README.md"), join(sdk, "README.md"));
  cpSync(join(root, "apps/sdk/example"), example, { recursive: true });
  execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), join(root, "platform/core/src/extensions.ts"),
    "--skipLibCheck", "--target", "ES2022", "--module", "ES2022", "--declaration", "--outDir", join(sdk, "dist")], { cwd: directory });
  const windows = process.platform === "win32";
  const npm = windows ? process.execPath : "npm";
  const cli = windows ? [join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")] : [];
  const pack = JSON.parse(execFileSync(npm, [...cli, "pack", "--json", "--ignore-scripts", "--offline"], { cwd: sdk, encoding: "utf8" }))[0];
  execFileSync(npm, [...cli, "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=false", join(sdk, pack.filename)], { cwd: example });
  execFileSync(process.execPath, ["extension.mjs"], { cwd: example });
  const manifest = parseExtension(JSON.parse(readFileSync(join(example, "workspace-extension.json"), "utf8")));
  assert.equal(manifest.id, "northstar");
  assert.equal(manifest.fileActions[0].id, "northstar.review.copy");
  assert.deepEqual(manifest.fileActions[0].allowedKinds, ["doc", "sheet"]);
});
