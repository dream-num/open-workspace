import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import { openWorkspaceDatabase } from "@open-workspace/database/open";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";

/** Cut the connection to the real service, including any requests already in flight. */
async function searchProxy(endpoint: string) {
  const origin = new URL(endpoint);
  assert.ok(origin.protocol === "http:" && origin.href === origin.origin + "/", "Use the HTTP origin of a test OpenSearch service.");
  const created = new Set<string>();
  let online = true, searches = 0;
  const proxy = createServer((req, res) => {
    if (!online) { res.destroy(); return; }
    const path = req.url!;
    const upstream = request(origin, { method: req.method, path, headers: { ...req.headers, host: origin.host }, agent: false }, received => {
      if (received.statusCode! >= 200 && received.statusCode! < 300) {
        if (req.method === "PUT" && /^\/ows-knowledge-v\d+-[a-f0-9]{32}$/.test(path)) created.add(path);
        if (req.method === "POST" && path.endsWith("/_search")) received.once("end", () => { searches++; });
      }
      res.writeHead(received.statusCode!, received.headers);
      received.on("error", () => res.destroy()).pipe(res);
    });
    res.once("close", () => upstream.destroy());
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  return {
    url: "http://127.0.0.1:" + (proxy.address() as AddressInfo).port,
    get searches() { return searches; },
    online(value: boolean) { online = value; if (!online) proxy.closeAllConnections(); },
    async close() {
      proxy.closeAllConnections();
      await new Promise<void>(resolve => proxy.close(() => resolve()));
      // A supplied service may outlive this test. Never delete an index a different run created.
      for (const path of created) {
        const result = await fetch(origin.origin + path, { method: "DELETE", redirect: "error", signal: AbortSignal.timeout(10_000) });
        assert.ok(result.ok || result.status === 404, "Could not remove the test OpenSearch index.");
      }
    },
  };
}

async function freePort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  return port;
}

export async function startSearchCluster(t: TestContext, openSearchUrl: string) {
  const cleanup: (() => void | Promise<void>)[] = [];
  t.after(async () => {
    const errors = [];
    for (const close of cleanup.reverse()) try { await close(); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, "Closing the search cluster failed.");
  });
  const root = await mkdtemp(join(tmpdir(), "workspace-search-cluster-"));
  cleanup.push(() => removeTestDirectory(root));
  const pg = await startTestPostgres();
  cleanup.push(() => pg.stop());
  const databaseUrl = await pg.database();
  const database = await openWorkspaceDatabase("postgres", { directory: root, url: databaseUrl });
  cleanup.push(() => database.close());
  const proxy = await searchProxy(openSearchUrl);
  cleanup.push(() => proxy.close());
  const secret = randomBytes(32).toString("base64");
  const firstPort = await freePort(), origin = "http://127.0.0.1:" + firstPort;
  async function launch(port: number, name: string, roles: string) {
    const data = join(root, name), url = "http://127.0.0.1:" + port;
    const api = fork(new URL("./main.ts", import.meta.url), [], {
      execArgv: ["--experimental-strip-types"], windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"],
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
        HOST: "127.0.0.1", PORT: String(port), WORKSPACE_DATA: data, WORKSPACE_URL: origin,
        WORKSPACE_AUTH: "oidc", WORKSPACE_OIDC_ISSUER: "http://127.0.0.1:9", WORKSPACE_OIDC_CLIENT_ID: "workspace",
        WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: databaseUrl, WORKSPACE_SECRET_KEY: secret,
        WORKSPACE_MODULES: "organization,authorization,admin,region,files,drive,office,exchange,knowledge",
        WORKSPACE_ROLES: roles, WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", WORKSPACE_TESTING: "1" },
    });
    const exited = once(api, "exit");
    cleanup.push(async () => {
      if (api.exitCode !== null || api.signalCode) return;
      api.kill();
      const force = setTimeout(() => api.kill("SIGKILL"), 10_000).unref();
      try { await exited; } finally { clearTimeout(force); }
    });
    let log = "";
    api.stderr!.on("data", chunk => { log = (log + chunk.toString()).slice(-5000); });
    const ready = once(api, "message", { signal: AbortSignal.timeout(120_000) });
    const [message] = await Promise.race([ready, exited.then(() => { throw new Error(name + " exited during startup: " + log); })]);
    assert.equal(message, "ready");
    return { data, url, async capability(id: string, input: object, headers: Record<string, string>) {
      const response = await fetch(url + "/workspace-api/capabilities/" + id, { method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(input), signal: AbortSignal.timeout(30_000) });
      const text = await response.text();
      return { status: response.status, body: response.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : text };
    } };
  }
  const first = await launch(firstPort, "first", "api,worker");
  const second = await launch(await freePort(), "second", "api");
  async function person(id: string, role: WorkspaceRole, deploymentAdmin = false) {
    const now = Date.now(), email = id + "@example.com", token = randomBytes(16).toString("hex");
    await database.accounts.putUser({ id, name: id, email }, now, true);
    await database.organization.putMember("default", id, role, "active", "test", now);
    if (deploymentAdmin) {
      await database.accounts.addAdministrator(email, now);
      await database.accounts.claimAdministrator(email, id);
    }
    await database.accounts.putSession(createHash("sha256").update(token).digest("hex"), id, now, now + 600_000);
    return { cookie: "ow_session=" + token, origin };
  }
  return { first, second, proxy, person };
}
