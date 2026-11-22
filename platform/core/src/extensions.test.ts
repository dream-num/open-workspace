import assert from "node:assert/strict";
import { test } from "node:test";
import { defineExtension, extensionText, parseExtension } from "./extensions.ts";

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
