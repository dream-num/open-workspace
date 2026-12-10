import assert from "node:assert/strict";
import { test } from "node:test";
import { coversBrowserEnv, defaultBrowserCache, shouldStartCoversCompanion } from "./covers.mjs";

test("shouldStartCoversCompanion respects explicit URLs, minimal flags, roles and features", () => {
  assert.equal(shouldStartCoversCompanion({}), true);
  assert.equal(shouldStartCoversCompanion({ args: { minimal: true } }), false);
  assert.equal(shouldStartCoversCompanion({ args: { noCovers: true } }), false);
  assert.equal(shouldStartCoversCompanion({ env: { WORKSPACE_LOCAL_COMPANIONS: "off" } }), false);
  assert.equal(shouldStartCoversCompanion({ env: { WORKSPACE_COVERS_URL: "http://covers:3020" } }), false);
  assert.equal(shouldStartCoversCompanion({ envFile: { WORKSPACE_COVERS_URL: "http://covers:3020" } }), false);
  assert.equal(shouldStartCoversCompanion({ env: { WORKSPACE_ROLES: "collab" } }), false);
  assert.equal(shouldStartCoversCompanion({ env: { WORKSPACE_ROLES: "api" } }), true);
  assert.equal(shouldStartCoversCompanion({ env: { WORKSPACE_ROLES: "worker" } }), true);
  assert.equal(shouldStartCoversCompanion({ selectedFeatures: new Set(["identity", "chat"]) }), false);
  assert.equal(shouldStartCoversCompanion({ selectedFeatures: new Set(["identity", "drive"]) }), true);
});

test("coversBrowserEnv defaults UNIVER_RENDER_BROWSER_CACHE into .data/render-browser", () => {
  const defaulted = coversBrowserEnv("/tmp/ws", {});
  assert.equal(defaulted.UNIVER_RENDER_BROWSER_CACHE, defaultBrowserCache("/tmp/ws"));
  const custom = coversBrowserEnv("/tmp/ws", { UNIVER_RENDER_BROWSER_CACHE: "/opt/cache" });
  assert.equal(custom.UNIVER_RENDER_BROWSER_CACHE, "/opt/cache");
});
