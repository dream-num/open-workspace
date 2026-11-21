import assert from "node:assert/strict";
import { test } from "node:test";
import { UNIVER_LICENSE as BROWSER_LICENSE } from "@open-workspace/core/license";
import { readConfig } from "./config.ts";
import { UNIVER_LICENSE, UNIVER_LICENSE_KEY } from "./license.ts";

/* Which Univer license the server runs with: the one that comes with the repository, or a deployment's own. */

test("the development license that comes with the repository is there", () => {
  // The form of a Univer license, so that a failed sync cannot leave something else in the files.
  const form = /^\d+-\d+-[A-Za-z0-9+/=]+-[A-Za-z0-9+/=]+-\d+$/;
  assert.match(BROWSER_LICENSE, form);
  assert.match(UNIVER_LICENSE, form);
  assert.match(UNIVER_LICENSE_KEY, /^[A-Za-z0-9+/=]+$/);
});

test("without settings the server uses the development license", () => {
  const config = readConfig({});
  assert.equal(config.browserLicense, BROWSER_LICENSE);
  assert.deepEqual(config.serverLicense, { license: UNIVER_LICENSE, licenseKey: UNIVER_LICENSE_KEY, development: true });
});

test("a deployment's own licenses replace it", () => {
  const config = readConfig({ VITE_UNIVER_LICENSE: " browser ", UNIVER_LICENSE: "license", UNIVER_LICENSE_KEY: " key " });
  assert.equal(config.browserLicense, "browser");
  assert.deepEqual(config.serverLicense, { license: "license", licenseKey: "key", development: false });
});

test("half a server pair stops the server instead of mixing two licenses", () => {
  assert.throws(() => readConfig({ UNIVER_LICENSE: "license" }), /are a pair/);
  assert.throws(() => readConfig({ UNIVER_LICENSE_KEY: "key" }), /are a pair/);
});
