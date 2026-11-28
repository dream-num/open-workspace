import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readConfig } from "@open-workspace/server-core/config";
import { initializeLanHttps } from "@open-workspace/server-core/tls/lan";
import { prepareLanListener } from "./lan-https.ts";

test("BP1-002: a single-machine TLS listener announces the enrolled IP and keeps the account backend private", async t => {
  const data = await mkdtemp(join(tmpdir(), "workspace-lan-listener-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const config = readConfig({ WORKSPACE_DATA: data, WORKSPACE_AUTH: "accounts", PORT: "3443" });
  await initializeLanHttps(data, "10.23.4.5");
  assert.equal((await prepareLanListener(config)).origin, "https://10.23.4.5:3443");
  await prepareLanListener(config, "https://10.23.4.5:3443/");
  await assert.rejects(prepareLanListener(config, "http://10.23.4.5:3443"), /WORKSPACE_URL/);
  await assert.rejects(prepareLanListener({ ...config, auth: "local" }), /accounts/);
  await assert.rejects(prepareLanListener({ ...config, host: "0.0.0.0" }), /loopback/);
  await assert.rejects(prepareLanListener({ ...config, worker: "only" }), /single machine/);
  await assert.rejects(prepareLanListener({ ...config, port: 0 }), /fixed TCP port/);
});
