import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { defineExtension, extensionText, parseExtension } from "../extensions.ts";

const label = { "en-US": "Review copy", "zh-CN": "审阅副本" };
const action = { id: "northstar.review.copy", operation: "copy" as const, label, description: "Copies an eligible document for review.",
  allowedKinds: ["doc", "sheet"], copyNamePrefix: label };
const extension = { apiVersion: 1 as const, id: "northstar", version: "1.0.0", name: label,
  navigation: [{ label, href: "#/files" }, { label, href: "https://company.example/review" }], fileActions: [action] };

test("an independent extension declares a namespaced action, navigation and a company file-kind rule", () => {
  assert.deepEqual(defineExtension(extension), extension);
  assert.equal(extensionText(label, ["zh-CN", "en-US"]), "审阅副本");
  for (const chain of [["fr-FR", "en-US"], ["zh-TW", "en-US"], ["zh-HK", "zh-TW", "en-US"], ["zh-Hant", "zh-TW", "en-US"]]) {
    assert.equal(extensionText(label, chain), "Review copy");
  }
});

test("an incompatible or executable manifest is refused before installation", () => {
  for (const input of [
    { ...extension, apiVersion: 2 }, { ...extension, version: "1" }, { ...extension, script: "plugin.js" },
    { ...extension, fileActions: [{ ...action, id: "drive.file.read" }] },
    { ...extension, fileActions: [{ ...action, allowedKinds: [] }] },
    { ...extension, fileActions: [action, action] },
    { ...extension, navigation: [{ label, href: "javascript:void(0)" }] },
    { ...extension, navigation: [{ label, href: "https://user@company.example/" }] },
  ]) assert.throws(() => parseExtension(input));
});

test("a package outside the workspace builds its manifest using only the packed public SDK (AT-26)", t => {
  const root = fileURLToPath(new URL("../../../..", import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), "outside-extension-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sdk = join(root, "apps/sdk");
  const example = join(directory, "company-repository");
  cpSync(join(sdk, "example"), example, { recursive: true });
  const windows = process.platform === "win32";
  const npm = windows ? process.execPath : "npm";
  const cli = windows ? [join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")] : [];
  execFileSync(npm, [...cli, "run", "build"], { cwd: sdk });
  const pack = JSON.parse(execFileSync(npm, [...cli, "pack", "--json", "--ignore-scripts", "--offline", "--pack-destination", directory], { cwd: sdk, encoding: "utf8" }))[0];
  execFileSync(npm, [...cli, "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=false", join(directory, pack.filename)], { cwd: example });
  execFileSync(process.execPath, ["extension.mjs"], { cwd: example });
  const manifest = parseExtension(JSON.parse(readFileSync(join(example, "workspace-extension.json"), "utf8")));
  assert.equal(manifest.id, "northstar");
  assert.equal(manifest.fileActions?.[0].id, "northstar.review.copy");
  assert.deepEqual(manifest.fileActions?.[0].allowedKinds, ["doc", "sheet"]);
});
