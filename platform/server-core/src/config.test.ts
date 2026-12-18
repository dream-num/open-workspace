import assert from "node:assert/strict";
import { test } from "node:test";
import { UNIVER_LICENSE as BROWSER_LICENSE } from "@open-workspace/core/license";
import { readConfig, serviceLanHttps } from "./config.ts";
import { UNIVER_LICENSE, UNIVER_LICENSE_KEY } from "./license.ts";

/* Which Univer license the server runs with: the one that comes with the repository, or a deployment's own. */

test("RT1: request owners and direct delivery are explicit deployment options", () => {
  assert.equal(readConfig({}).chatBatchReads, false);
  assert.equal(readConfig({ WORKSPACE_CHAT_BATCH_READS: "1" }).chatBatchReads, true);
  assert.equal(readConfig({}).chatWriters, undefined);
  assert.equal(readConfig({ WORKSPACE_CHAT_WRITER_NODE: " " }).chatWriters, undefined);
  const preferred = readConfig({ WORKSPACE_CHAT_WRITER_NODE: " near " });
  assert.equal(preferred.chatWriterNode, "near");
  assert.equal(preferred.chatWriters, 1);
  assert.equal(readConfig({ WORKSPACE_CHAT_WRITER_NODE: "near", WORKSPACE_CHAT_WRITERS: "2" }).chatWriters, 2);
  assert.equal(readConfig({}).liveDirect, false);
  assert.equal(readConfig({}).liveDedicated, false);
  assert.equal(readConfig({ WORKSPACE_LIVE_DEDICATED: "1" }).liveDedicated, true);
  assert.throws(() => readConfig({ WORKSPACE_LIVE_DEDICATED: "maybe" }));
  const options = readConfig({ WORKSPACE_CHAT_WRITERS: "2", WORKSPACE_LIVE_DIRECT: "1" });
  assert.equal(options.chatWriters, 2);
  assert.equal(options.liveDirect, true);
  assert.throws(() => readConfig({ WORKSPACE_CHAT_WRITERS: "0" }));
  assert.throws(() => readConfig({ WORKSPACE_LIVE_DIRECT: "maybe" }));
});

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

  const serverOnly = readConfig({ UNIVER_LICENSE: "server-license", UNIVER_LICENSE_KEY: "server-key" });
  assert.equal(serverOnly.browserLicense, "server-license");
  assert.deepEqual(serverOnly.serverLicense, { license: "server-license", licenseKey: "server-key", development: false });
});

test("half a server pair stops the server instead of mixing two licenses", () => {
  assert.throws(() => readConfig({ UNIVER_LICENSE: "license" }), /are a pair/);
  assert.throws(() => readConfig({ UNIVER_LICENSE_KEY: "key" }), /are a pair/);
});

test("local keyword search defaults to Tantivy and accepts only a known engine", () => {
  assert.equal(readConfig({}).searchEngine, "tantivy");
  assert.equal(readConfig({ WORKSPACE_SEARCH_ENGINE: " database " }).searchEngine, "database");
  assert.throws(() => readConfig({ WORKSPACE_SEARCH_ENGINE: "other" }), /WORKSPACE_SEARCH_ENGINE/);
});

test("local OCR requires a deployment port and cannot be pointed at a remote host", () => {
  assert.equal(readConfig({}).localOcr, undefined);
  assert.deepEqual(readConfig({ WORKSPACE_OCR_PORT: " 8081 ", WORKSPACE_OCR_REGION: "here" }).localOcr,
    { port: 8081, region: "here" });
  for (const port of ["0", "65536", "8080/path", "https://example.org"]) {
    assert.throws(() => readConfig({ WORKSPACE_OCR_PORT: port }), /WORKSPACE_OCR_PORT/);
  }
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

test("the portable subscription index is opt-in and ignores a blank path", () => {
  assert.equal(readConfig({}).liveRouter, undefined);
  assert.equal(readConfig({ WORKSPACE_LIVE_ROUTER: "  " }).liveRouter, undefined);
  assert.equal(readConfig({ WORKSPACE_LIVE_ROUTER: "  /opt/ows_live.wasm  " }).liveRouter, "/opt/ows_live.wasm");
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

/* The roles of a process (N5): one process each, or several together, of those the machine joined for. */

test("a process runs api, collab and worker unless told otherwise, and the roles say whether the worker runs beside them", () => {
  assert.deepEqual([readConfig({}).roles, readConfig({}).worker], [["api", "collab", "worker"], "embedded"]);
  assert.deepEqual([readConfig({ WORKSPACE_ROLES: "worker" }).roles, readConfig({ WORKSPACE_ROLES: "worker" }).worker], [["worker"], "only"]);
  assert.deepEqual([readConfig({ WORKSPACE_ROLES: " collab, api " }).roles, readConfig({ WORKSPACE_ROLES: "collab,api" }).worker], [["api", "collab"], "off"]);
  assert.deepEqual(readConfig({ WORKSPACE_ROLES: "collab" }).roles, ["collab"]);
  // The older setting still chooses, and only where it says the opposite of the roles is it refused.
  assert.deepEqual(readConfig({ WORKSPACE_WORKER: "only" }).roles, ["worker"]);
  assert.deepEqual(readConfig({ WORKSPACE_WORKER: "off" }).roles, ["api", "collab"]);
  assert.equal(readConfig({ WORKSPACE_ROLES: "worker", WORKSPACE_WORKER: "only" }).worker, "only");
  assert.throws(() => readConfig({ WORKSPACE_ROLES: "api,worker", WORKSPACE_WORKER: "off" }), /says otherwise than WORKSPACE_ROLES/);
  assert.throws(() => readConfig({ WORKSPACE_ROLES: "api,media" }), /names media/);
  assert.throws(() => readConfig({ WORKSPACE_ROLES: "gateway,api" }), /process of its own/);
  assert.deepEqual([readConfig({ WORKSPACE_ROLES: "gateway" }).roles, readConfig({ WORKSPACE_ROLES: "gateway" }).worker], [["gateway"], "off"]);
});

test("a process asked to stop has 30 seconds by default, and the gateway's TLS is a pair of files", () => {
  assert.equal(readConfig({}).drainMs, 30_000);
  assert.equal(readConfig({ WORKSPACE_DRAIN_SECONDS: "5" }).drainMs, 5_000);
  assert.equal(readConfig({}).gatewayTls, undefined);
  assert.throws(() => readConfig({ WORKSPACE_GATEWAY_TLS_CERT: "cert.pem" }), /are a pair/);
  assert.match(readConfig({ WORKSPACE_GATEWAY_TLS_CERT: "cert.pem", WORKSPACE_GATEWAY_TLS_KEY: "key.pem" }).gatewayTls!.key, /key\.pem$/);
});

test("a machine that joined runs the roles it joined for, and only those", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { writeNodeFile } = await import("./cluster/node-file.ts");
  const data = mkdtempSync(join(tmpdir(), "workspace-roles-"));
  try {
    const node = (roles: string[], environment: Record<string, string> = {}) => writeNodeFile(data, {
      cluster: "c", node: "n", name: "m", roles: roles as never, address: "10.0.0.2:3011", certificate: "", privateKey: "", authority: "", control: ["10.0.0.1:3011"], url: "https://work.example.com", environment, joinedAt: "",
    });
    node(["api"], {
      WORKSPACE_BUS: "redis://one,redis://two", WORKSPACE_STORAGE: "s3",
      WORKSPACE_S3_BUCKET: "files", WORKSPACE_S3_PREFIX: "prod",
    });
    const rotated = readConfig({ WORKSPACE_DATA: data, WORKSPACE_BUS: "redis://:changed@two,redis://one", WORKSPACE_S3_PREFIX: "/prod/" });
    assert.equal(rotated.bus.kind, "redis");
    assert.throws(() => readConfig({ WORKSPACE_DATA: data, WORKSPACE_BUS: "redis://:hidden@elsewhere" }),
      (e: unknown) => e instanceof Error && e.message.includes("Redis") && !e.message.includes("hidden"));
    for (const name of ["WORKSPACE_S3_PREFIX", "WORKSPACE_S3_BUCKET", "WORKSPACE_S3_REGION", "WORKSPACE_S3_ENDPOINT"]) {
      assert.throws(() => readConfig({ WORKSPACE_DATA: data, [name]: "https://elsewhere.example" }), /S3 location/);
    }
    node(["api", "worker"]);
    assert.deepEqual(readConfig({ WORKSPACE_DATA: data }).roles, ["api", "worker"]);
    assert.deepEqual(readConfig({ WORKSPACE_DATA: data, WORKSPACE_ROLES: "worker" }).roles, ["worker"]);
    assert.deepEqual(readConfig({ WORKSPACE_DATA: data, WORKSPACE_WORKER: "off" }).roles, ["api"]);
    assert.throws(() => readConfig({ WORKSPACE_DATA: data, WORKSPACE_ROLES: "collab" }), /joined its cluster for api, worker, not collab/);
    node(["live"]);
    assert.deepEqual(readConfig({ WORKSPACE_DATA: data }).roles, ["live"]);
    assert.equal(readConfig({ WORKSPACE_DATA: data }).worker, "off");
    assert.throws(() => readConfig({ WORKSPACE_ROLES: "live,api" }), /dedicated process/);
    assert.throws(() => readConfig({ WORKSPACE_DATA: data, WORKSPACE_ROLES: "api" }), /joined/);
    node(["search"]);
    assert.deepEqual(readConfig({ WORKSPACE_DATA: data }).roles, ["search"]);
    assert.equal(readConfig({ WORKSPACE_DATA: data }).worker, "off");
    assert.throws(() => readConfig({ WORKSPACE_DATA: data, WORKSPACE_ROLES: "api" }), /joined/);
    assert.throws(() => readConfig({ WORKSPACE_ROLES: "search" }), /dedicated/);
    assert.equal(readConfig({ WORKSPACE_SEARCH_ENGINE: "replicas" }).searchEngine, "replicas");
    node(["gateway"]);
    assert.deepEqual(readConfig({ WORKSPACE_DATA: data }).roles, ["gateway"]);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("the log is text at info unless told, and metrics are off unless given a listener of their own", () => {
  assert.deepEqual(readConfig({}).log, { format: "text", level: "info" });
  assert.deepEqual(readConfig({ WORKSPACE_LOG: "json", WORKSPACE_LOG_LEVEL: "debug" }).log, { format: "json", level: "debug" });
  assert.throws(() => readConfig({ WORKSPACE_LOG: "xml" }), /not one of text and json/);
  assert.throws(() => readConfig({ WORKSPACE_LOG_LEVEL: "loud" }), /not one of error, warn, info and debug/);
  assert.equal(readConfig({}).metrics, undefined);
  assert.equal(readConfig({ WORKSPACE_METRICS: "off" }).metrics, undefined);
  assert.deepEqual(readConfig({ WORKSPACE_METRICS: "9464" }).metrics, { host: "127.0.0.1", port: 9464 });
  assert.deepEqual(readConfig({ WORKSPACE_METRICS: "10.0.0.5:9464", WORKSPACE_METRICS_TOKEN: " scrape " }).metrics, { host: "10.0.0.5", port: 9464, token: "scrape" });
  assert.deepEqual(readConfig({ WORKSPACE_METRICS: "[::1]:9464" }).metrics, { host: "::1", port: 9464 });
  assert.throws(() => readConfig({ WORKSPACE_METRICS: "on" }), /is not host:port/);
  assert.throws(() => readConfig({ WORKSPACE_METRICS: "127.0.0.1:99999" }), /is not host:port/);
});

test("service LAN HTTPS requires an explicit valid opt-in", () => {
  assert.equal(serviceLanHttps({}), false);
  assert.equal(serviceLanHttps({ WORKSPACE_SERVICE_LAN_HTTPS: "false" }), false);
  assert.equal(serviceLanHttps({ WORKSPACE_SERVICE_LAN_HTTPS: "true" }), true);
  const file = { "workspace.service.lanHttps": true };
  assert.equal(serviceLanHttps({}, file), true);
  assert.equal(serviceLanHttps({ WORKSPACE_SERVICE_LAN_HTTPS: "off" }, file), false);
  assert.throws(() => serviceLanHttps({ WORKSPACE_SERVICE_LAN_HTTPS: "enabled" }), /write true or false/u);
  assert.throws(() => serviceLanHttps({}, { "workspace.service.lanHttps": "true" }), /true or false/u);
});
