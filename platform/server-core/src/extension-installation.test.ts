import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { changeExtension, extensionInstallations } from "./extension-installation.ts";

test("installation, disabled upgrades and uninstall commit complete generations without touching resources", async t => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-ext-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manifest = { apiVersion: 1 as const, id: "northstar", version: "1.0.0", name: { "en-US": "Review" } };
  assert.deepEqual(await extensionInstallations(directory), []);
  const competing = await Promise.allSettled([0, 1].map(() => changeExtension(directory, { operation: "install", manifest })));
  assert.equal(competing.filter(result => result.status === "fulfilled").length, 1);
  await assert.rejects(changeExtension(directory, { operation: "upgrade", expectedVersion: "2.0.0", manifest: { ...manifest, version: "3.0.0" } }), /current|before changing/);
  await changeExtension(directory, { operation: "disable", id: manifest.id, expectedVersion: manifest.version });
  const upgraded = await changeExtension(directory, { operation: "upgrade", expectedVersion: manifest.version, manifest: { ...manifest, version: "2.0.0" } });
  assert.equal(upgraded.state, "disabled");
  await assert.rejects(changeExtension(directory, { operation: "upgrade", expectedVersion: "2.0.0", manifest: { ...manifest, apiVersion: 2 as 1 } }), /API version 1/);
  assert.deepEqual(await extensionInstallations(directory), [upgraded]);
  await changeExtension(directory, { operation: "enable", id: manifest.id, expectedVersion: "2.0.0" });
  const removed = await changeExtension(directory, { operation: "uninstall", id: manifest.id, expectedVersion: "2.0.0" });
  assert.deepEqual(await extensionInstallations(directory), [removed]);
  assert.equal(removed.state, "uninstalled");
  assert.equal(removed.generation, 5);
});
