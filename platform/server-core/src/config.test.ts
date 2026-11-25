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

/* Where the bytes of files are kept (N1). */

test("bytes stay in the data directory unless an object store is chosen", () => {
  assert.deepEqual(readConfig({}).storage, { kind: "local" });
  assert.throws(() => readConfig({ WORKSPACE_STORAGE: "nas" }), /not one of local and s3/);
});

test("an object store needs its bucket, and takes its key pair whole", () => {
  assert.throws(() => readConfig({ WORKSPACE_STORAGE: "s3" }), /WORKSPACE_S3_BUCKET/);
  assert.throws(() => readConfig({ WORKSPACE_STORAGE: "s3", WORKSPACE_S3_BUCKET: "files", WORKSPACE_S3_ACCESS_KEY_ID: "id" }), /are a pair/);
  assert.deepEqual(readConfig({
    WORKSPACE_STORAGE: "s3", WORKSPACE_S3_BUCKET: "files", WORKSPACE_S3_ENDPOINT: "http://127.0.0.1:8333", WORKSPACE_S3_PREFIX: "/workspace/",
    WORKSPACE_S3_ACCESS_KEY_ID: "id", WORKSPACE_S3_SECRET_ACCESS_KEY: "secret",
  }).storage, {
    kind: "s3",
    s3: { endpoint: "http://127.0.0.1:8333", region: "us-east-1", bucket: "files", prefix: "workspace", pathStyle: true, accessKeyId: "id", secretAccessKey: "secret" },
  });
  // Amazon S3 itself: the bucket in the host name, the key pair found where AWS's tools look.
  const amazon = readConfig({ WORKSPACE_STORAGE: "s3", WORKSPACE_S3_BUCKET: "files", WORKSPACE_S3_REGION: "eu-central-1" }).storage;
  assert.deepEqual(amazon, { kind: "s3", s3: { endpoint: undefined, region: "eu-central-1", bucket: "files", prefix: undefined, pathStyle: false, accessKeyId: undefined, secretAccessKey: undefined } });
  assert.equal((readConfig({ WORKSPACE_STORAGE: "s3", WORKSPACE_S3_BUCKET: "b", WORKSPACE_S3_ENDPOINT: "http://x", WORKSPACE_S3_FORCE_PATH_STYLE: "false" }).storage as { s3: { pathStyle: boolean } }).s3.pathStyle, false);
});


test("invalid storage addressing is refused without printing endpoint credentials", () => {
  const base = { WORKSPACE_STORAGE: "s3", WORKSPACE_S3_BUCKET: "b" };
  assert.throws(() => readConfig({ ...base, WORKSPACE_S3_FORCE_PATH_STYLE: "typo" }), /switch/);
  for (const endpoint of ["ftp://h", "invalid", "https://user:private@h", "https://h?key=private", "https://h#private"]) {
    assert.throws(() => readConfig({ ...base, WORKSPACE_S3_ENDPOINT: endpoint }),
      (error: Error) => error.message.includes("WORKSPACE_S3_ENDPOINT") && !error.message.includes("private"));
  }
});

/* The bus between machines (N3). */

test("one machine keeps the bus in memory; machines that share one name its Valkey, and a wrong value never repeats the address", () => {
  assert.deepEqual(readConfig({}).bus, { kind: "memory" });
  assert.deepEqual(readConfig({ WORKSPACE_BUS: " memory " }).bus, { kind: "memory" });
  assert.deepEqual(readConfig({ WORKSPACE_BUS: "redis://valkey:6379" }).bus, { kind: "redis", urls: ["redis://valkey:6379"] });
  assert.deepEqual(readConfig({ WORKSPACE_BUS: "rediss://:pw@a:7000, rediss://:pw@b:7001" }).bus, { kind: "redis", urls: ["rediss://:pw@a:7000", "rediss://:pw@b:7001"] });
  for (const wrong of ["http://user:secret@valkey:6379", "valkey:6379 secret", "redis://"]) {
    assert.throws(() => readConfig({ WORKSPACE_BUS: wrong }), (error: unknown) => error instanceof Error && /WORKSPACE_BUS/.test(error.message) && !error.message.includes("secret"));
  }
});
