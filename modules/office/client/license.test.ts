import assert from "node:assert/strict";
import { test } from "node:test";
import { selectEditorLicense } from "./license.ts";

test("shared editors use the ticket issuer's license when a build has its own license", () => {
  const server = { source: "development", license: "server-token" };
  assert.equal(selectEditorLicense(server, "build-token", true), "server-token");
  assert.equal(selectEditorLicense(server, "build-token", false), "build-token");
  assert.equal(selectEditorLicense(server, "", false), "server-token");
  const active = { source: "admin", license: "active-token" };
  assert.equal(selectEditorLicense(active, "build-token", false), "active-token");
  assert.equal(selectEditorLicense(undefined, "build-token", false), "build-token");
});
