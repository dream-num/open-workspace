import assert from "node:assert/strict";
import { test } from "node:test";
import { coversBrowserEnv, defaultBrowserCache, shouldStartCoversCompanion, startLocalCoversCompanion } from "./covers.mjs";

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
  assert.equal(shouldStartCoversCompanion({ selectedFeatures: new Set(["identity", "forms"]) }), true);
  assert.equal(shouldStartCoversCompanion({ selectedFeatures: new Set(["identity", "drive"]) }), true);
});

test("coversBrowserEnv defaults UNIVER_RENDER_BROWSER_CACHE into .data/render-browser", () => {
  const defaulted = coversBrowserEnv("/tmp/ws", {});
  assert.equal(defaulted.UNIVER_RENDER_BROWSER_CACHE, defaultBrowserCache("/tmp/ws"));
  const custom = coversBrowserEnv("/tmp/ws", { UNIVER_RENDER_BROWSER_CACHE: "/opt/cache" });
  assert.equal(custom.UNIVER_RENDER_BROWSER_CACHE, "/opt/cache");
});

test("the local companion serves Forms when the Office render page is missing", async context => {
  const root = new URL("../", import.meta.url);
  const { existsSync } = await import("node:fs");
  if (!existsSync(new URL("services/covers/node_modules/@napi-rs/canvas", root))) {
    context.skip("The optional covers service is not installed");
    return;
  }
  const { fileURLToPath } = await import("node:url");
  const companion = await startLocalCoversCompanion({
    root: fileURLToPath(root), env: { ...process.env, WORKSPACE_RENDER_PAGE: "/missing/office-page" },
    autoInstallBrowser: false,
  });
  context.after(() => companion.stop());
  assert.equal(companion.managed, true);
  assert.equal(companion.ready, false);
  const drawn = await fetch(companion.url + "/cover/form", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Survey", accentColor: "#673ab7", backgroundColor: "#ffffff", questions: [] }),
  });
  assert.equal(drawn.status, 200);
  assert.equal(drawn.headers.get("content-type"), "image/webp");
  await drawn.arrayBuffer();
});
