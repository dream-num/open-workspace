import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { ClusterView } from "@open-workspace/core/cluster";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { startMediaAgent } from "@open-workspace/rtc-server/media-cluster";
import { createBusNetwork } from "@open-workspace/server-core/bus";
import { readNodeFile } from "@open-workspace/server-core/cluster/node-file";
import { joinCluster, runCluster } from "./cluster-cli.ts";
import { accountsServer, clusterBus, PAGE } from "./testing.ts";

async function controlAddress() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  await new Promise<void>(resolve => server.close(() => resolve()));
  return "127.0.0.1:" + address.port;
}

/** The native capacity drill and the routing tests use the same token, heartbeat and pinned mTLS path. */
export async function mediaClusterServer(t: TestContext, settings: Record<string, string>, twoApis = false) {
  const { startS3StandIn } = await import(new URL("../../../tests/support/s3-server.mjs", import.meta.url).href);
  const s3 = await startS3StandIn();
  const pg = await startTestPostgres();
  const data = mkdtempSync(join(tmpdir(), "rtc-cluster-"));
  const env = {
    WORKSPACE_DATA: data, WORKSPACE_URL: PAGE, WORKSPACE_AUTH: "oidc",
    WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database(),
    WORKSPACE_BUS: await clusterBus(t), WORKSPACE_STORAGE: "s3", WORKSPACE_S3_FORCE_PATH_STYLE: "true", WORKSPACE_S3_ENDPOINT: s3.url, WORKSPACE_S3_BUCKET: "workspace",
    WORKSPACE_S3_ACCESS_KEY_ID: "stand-in-key", WORKSPACE_S3_SECRET_ACCESS_KEY: "stand-in-secret",
  };
  const network = createBusNetwork();
  const rtc = { ...settings, WORKSPACE_RTC_MEDIA_CLUSTER: "true", WORKSPACE_RTC_MEDIA_URL: "" };
  const start = async () => {
    const terminal = { out() {}, err() {}, fetch };
    assert.equal(await runCluster(["init", "--address", await controlAddress(), "--name", "api"], env, terminal), 0);
    return accountsServer(t, { ...env, ...rtc }, undefined, { bus: network.connect() });
  };
  try {
    return await prepare();
  } finally {
    t.after(async () => {
      await pg.stop();
      await s3.close();
      rmSync(data, { recursive: true, force: true });
    });
  }
  async function prepare() {
    const app = await start();
    const address = await app.server.app.listen({ host: "127.0.0.1", port: 0 });
    await app.database.accounts.addAdministrator("operator@example.com", Date.now());
    const admin = await app.person("operator", "admin");
    await app.database.accounts.claimAdministrator("operator@example.com", "operator");
    const view = (await app.capability("workspace.cluster.get", {}, admin)).body as ClusterView;
    async function add(name: string, role: "media" | "api") {
      // An API-only join cannot run live models even when the fixture requests embedded workers.
      const roles: ("api" | "media" | "worker")[] = [role];
      if (role === "api" && settings.WORKSPACE_WORKER === "embedded") roles.push("worker");
      const issued = await app.capability("workspace.cluster.token.create", { roles }, admin);
      assert.equal(issued.status, 200);
      const directory = join(data, name);
      const joined = await joinCluster({ token: issued.body.token, url: address, roles, name, data: directory,
        address: await controlAddress(), version: view.version, features: view.features });
      return { joined, directory };
    }
    async function attach(name: string, local: string) {
      const { joined, directory } = await add(name, "media");
      assert.deepEqual(joined.given.environment, {});
      const agent = await startMediaAgent(readNodeFile(directory)!, local);
      t.after(() => agent.close());
      return joined.node;
    }
    const addresses = [address];
    if (twoApis) {
      const { directory } = await add("api-peer", "api");
      const peer = await accountsServer(t, { ...rtc, WORKSPACE_DATA: directory }, undefined, { bus: network.connect() });
      addresses.push(await peer.server.app.listen({ host: "127.0.0.1", port: 0 }));
    }
    return { app, admin, address, addresses, attach };
  }
}
