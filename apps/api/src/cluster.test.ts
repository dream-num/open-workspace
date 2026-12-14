import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import type { KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import { clusterRoutes, parseJoinToken, type ClusterView, type NodeView, type TokenView } from "@open-workspace/core/cluster";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { createBusNetwork } from "@open-workspace/server-core/bus";
import { makeJoinRequest } from "@open-workspace/server-core/cluster/join";
import { readNodeFile } from "@open-workspace/server-core/cluster/node-file";
import { joinCluster, runCluster } from "./cluster-cli.ts";
import { version } from "./server.ts";
import { accountsServer, clusterBus, type Headers } from "./testing.ts";

/*
 * The cluster through the composed server on both databases (N2): Admin's capabilities over HTTP and MCP, joining
 * over the server's own way in with each refusal said and audited (CL-02, CL-08), what a media machine and an api
 * machine are given (CL-03), and a second server joined as an `api` machine that serves the same data, is in the
 * roster at once, and is refused and stops serving once removed, at once since the bus the machines share tells it
 * (CL-04, CL-12's roster). Several machines are several
 * servers in this process, each with a data directory of its own. The service's own rules are in
 * platform/server-core/src/cluster/service.test.ts; machines over TLS in control.test.ts.
 */

const MODULES = "organization,authorization,admin";
const standInPath = fileURLToPath(new URL("../../../tests/support/s3-server.mjs", import.meta.url));
let standIn: { url: string; stop(): void } | undefined;
before(async () => {
  const child = spawn(process.execPath, [standInPath], { stdio: ["ignore", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout! });
  const line = await new Promise<string>((resolve, reject) => {
    lines.once("line", resolve);
    child.once("error", reject);
  });
  lines.close();
  standIn = { url: `http://127.0.0.1:${(JSON.parse(line) as { port: number }).port}`, stop: () => child.kill() };
});
after(() => standIn?.stop());

type Server = Awaited<ReturnType<typeof accountsServer>>;
/** A fetch that reaches a composed server without a socket, as `ows join` reaches the cluster's address. */
const fetchOf = (server: Server): typeof fetch => (async (url: string | URL, init?: RequestInit) => {
  const answer = await server.server.app.inject({ method: "POST", url: new URL(url).pathname, payload: init?.body as string, headers: { "content-type": "application/json", host: "127.0.0.1:4999" } });
  return new Response(answer.body, { status: answer.statusCode });
}) as typeof fetch;

for (const engine of ["sqlite", "postgres"] as const) {
  const start = async (t: test.TestContext, shared: boolean, modules = MODULES, database?: Awaited<ReturnType<typeof startTestPostgres>>) => {
    const pg = database ?? (engine === "postgres" ? await startTestPostgres() : undefined);
    if (pg && !database) t.after(() => pg.stop());
    const stores: Record<string, string> = pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {};
    const objects: Record<string, string> = shared ? {
      WORKSPACE_BUS: await clusterBus(t), WORKSPACE_STORAGE: "s3", WORKSPACE_S3_FORCE_PATH_STYLE: "true", WORKSPACE_S3_ENDPOINT: standIn!.url, WORKSPACE_S3_BUCKET: "workspace", WORKSPACE_S3_PREFIX: `n2-${Date.now()}`,
      WORKSPACE_S3_ACCESS_KEY_ID: "stand-in-key", WORKSPACE_S3_SECRET_ACCESS_KEY: "stand-in-secret",
    } : {};
    const app = await accountsServer(t, { WORKSPACE_MODULES: modules, WORKSPACE_TESTING: "1", ...stores, ...objects });
    const hedy = await app.person("hedy", "owner");
    await app.database.accounts.addAdministrator("olga@example.com", Date.now());
    const olga = await app.person("olga", "admin");
    await app.database.accounts.claimAdministrator("olga@example.com", "olga");
    const grace = await app.person("grace", "member");
    const http = async <T,>(id: string, input: object, who: Headers = olga): Promise<T> => {
      const answer = await app.capability(id, input, who);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const view = () => http<ClusterView>("workspace.cluster.get", {});
    const join = async (token: string, roles: NodeView["roles"], change: { name?: string; version?: string; features?: string[] } = {}) => {
      const cluster = await view();
      const made = makeJoinRequest(parseJoinToken(token)!, { name: change.name ?? `${roles.join("-")}-machine`, roles, address: "127.0.0.1:4100", version: change.version ?? cluster.version, features: change.features ?? cluster.features });
      return await app.call("POST", clusterRoutes.join, made.request);
    };
    const audit = async () => (await http<{ outcome: string; operation?: { cluster?: { refusal?: string } } }[]>("admin.audit.list", { capability: "workspace.cluster.join" }, hedy))
      .map((record) => [record.outcome, record.operation?.cluster?.refusal ?? null]);
    return { app, hedy, olga, grace, http, view, join, audit, stores, objects };
  };

  if (engine === "postgres") test("joined search nodes rank Drive passages and an API still enforces revocation (SRC-006)", {
    skip: !existsSync(new URL("../../../engines/search/search.node", import.meta.url)) && "Build the native search engine.",
  }, async parent => {
    const database = await startTestPostgres();
    parent.after(() => database.stop());
    await parent.test("page and revoke through the API", async t => {
      const modules = MODULES + ",files,drive,knowledge";
      const first = await start(t, true, modules, database);
      const terminal = { out: () => {}, err: () => {}, fetch: fetchOf(first.app) };
      const env = { WORKSPACE_DATA: first.app.data, WORKSPACE_URL: "http://127.0.0.1:4999", WORKSPACE_AUTH: "oidc", ...first.stores, ...first.objects };
      assert.equal(await runCluster(["init", "--address", "127.0.0.1:" + await freePort(), "--name", "first"], env, terminal), 0);
      const api = await accountsServer(t, { ...env, WORKSPACE_MODULES: modules, WORKSPACE_ROLES: "api,worker",
        WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_SEARCH_ENGINE: "replicas" });
      const { version, features } = await first.view();
      const { token } = await first.http<{ token: string }>("workspace.cluster.token.create", { roles: ["search"] });
      const data = mkdtempSync(join(tmpdir(), "search-member-"));
      parent.after(() => rmSync(data, { recursive: true, force: true }));
      const { node } = await joinCluster({ url: env.WORKSPACE_URL, token, roles: ["search"], name: "search", address: "127.0.0.1:" + await freePort(), data, version, features }, terminal);
      const replica = await accountsServer(t, { WORKSPACE_DATA: data, WORKSPACE_MODULES: modules });
      assert.deepEqual(replica.config.roles, ["search"]);
      assert.equal((await replica.call("GET", "/workspace-api/cluster/join")).status, 421);
      const subject = { kind: "user", id: "grace" };
      const ids: string[] = [];
      for (const name of ["Jasperite one", "Jasperite two"]) {
        const { id } = await first.http<{ id: string }>("drive.folder.create", { name }, first.hedy);
        ids.push(id);
        await first.http("drive.access.grant", { id, subject, role: "viewer" }, first.hedy);
      }
      const search = async (limit: number, cursor?: string) => {
        const result = await api.capability("knowledge.search", { query: "Jasperite", ranking: "keyword", module: "drive", limit, cursor }, first.grace);
        assert.equal(result.status, 200);
        return result.body as KnowledgeSearchPage;
      };
      const model = createHash("sha256").update(JSON.stringify([null, null, null, "replicas:tantivy:v1:" + node])).digest("hex");
      await t.waitFor(async () => {
        const { nextCursor } = await search(1);
        assert.ok(nextCursor);
        assert.equal(JSON.parse(Buffer.from(nextCursor.split(".")[0], "base64url").toString()).model, model);
      }, { timeout: 45_000, interval: 300 });
      const page = await search(1);
      assert.ok(page.nextCursor);
      const next = await search(1, page.nextCursor);
      assert.deepEqual([...page.passages, ...next.passages].map(p => p.resource.id).sort(), [...ids].sort());
      await first.http("drive.access.revoke", { id: ids[0], subject }, first.hedy);
      assert.deepEqual((await search(10)).passages.map(p => p.resource.id), [ids[1]]);
    });
  });

  test(`${engine}: Admin › Cluster's capabilities are the deployment's administrators', over HTTP and MCP where administration is opened`, async (t) => {
    const { app, hedy, olga, grace, http, view } = await start(t, false);
    const cluster = await view();
    assert.equal(cluster.version, version);
    assert.ok(cluster.features.includes("admin") && cluster.fingerprint.length === 43);
    assert.deepEqual([cluster.stores.database, cluster.stores.objects, cluster.stores.shared, cluster.nodes], [engine, "local", false, []]);
    assert.equal((await app.capability("workspace.cluster.get", {}, grace)).status, 403);
    assert.equal((await app.capability("workspace.cluster.get", {}, hedy)).status, 403, "an organization's owner does not administer the deployment");

    const made = await http<{ token: string; view: TokenView }>("workspace.cluster.token.create", { roles: ["media"], note: "The media machine" });
    assert.deepEqual(parseJoinToken(made.token)?.cluster, cluster.id);
    assert.deepEqual(parseJoinToken(made.token)?.fingerprint, cluster.fingerprint);
    assert.deepEqual([made.view.state, made.view.usesLeft, made.view.note], ["usable", 1, "The media machine"]);
    const refused = await app.capability("workspace.cluster.token.create", { roles: ["worker"] }, olga);
    assert.deepEqual([refused.status, /PostgreSQL/.test(refused.body.message)], [412, true], "a role that shares the stores needs stores that can be shared");
    const listed = await http<TokenView[]>("workspace.cluster.token.list", {});
    assert.deepEqual(listed.map((entry) => entry.id), [made.view.id]);
    assert.ok(!JSON.stringify(listed).includes(parseJoinToken(made.token)!.secret), "the token is shown once");
    assert.equal((await http<TokenView>("workspace.cluster.token.revoke", { id: made.view.id })).state, "revoked");
    const events = (await http<{ type: string }[]>("admin.event.list", { limit: 50 }, hedy)).map((event) => event.type).filter((type) => type.startsWith("workspace.cluster."));
    assert.deepEqual(events.sort(), ["workspace.cluster.token.created", "workspace.cluster.token.revoked"]);

    // Over MCP, administration reaches an app only where the organization opened it (decision 0024).
    const program = await app.app("Olga's console", olga, "read write administer");
    const tools = async () => {
      const found: string[] = [];
      let cursor: string | undefined;
      do {
        const { result } = (await app.mcp("tools/list", cursor ? { cursor } : {}, program.headers)).body;
        found.push(...(result.tools as { name: string }[]).map((tool) => tool.name));
        cursor = result.nextCursor;
      } while (cursor);
      return found;
    };
    assert.ok(!(await tools()).includes("workspace_cluster_get"));
    const own = ((await http<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, hedy)).find((entry) => entry.key === "workspace.mcpAdministration"))?.own;
    assert.equal((await app.capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: own?.version ?? 0 }, hedy)).status, 200);
    assert.ok((await tools()).includes("workspace_cluster_get"));
    const called = (await app.mcp("tools/call", { name: "workspace_cluster_get", arguments: {} }, program.headers)).body.result;
    assert.ok(!called.isError, JSON.stringify(called));
    assert.equal(JSON.parse(called.content[0].text).id, cluster.id);
  });

  test(`${engine}: CL-02 and CL-08: a token used twice, expired, for another role, of another cluster, or a machine of another version or features is refused with the reason, and audited`, async (t) => {
    const { http, join, audit } = await start(t, false);
    const once = (await http<{ token: string }>("workspace.cluster.token.create", { roles: ["media"] })).token;
    assert.equal((await join(once, ["media"], { name: "first" })).status, 200);
    const twice = await join(once, ["media"], { name: "second" });
    assert.deepEqual([twice.status, twice.body.refusal], [403, "token_used"]);
    assert.match(twice.body.message, /used already/);
    const narrow = (await http<{ token: string }>("workspace.cluster.token.create", { roles: ["media"], uses: 5 })).token;
    assert.deepEqual([(await join(narrow, ["media", "speech"])).body.refusal], ["role_not_allowed"]);
    const older = await join(narrow, ["media"], { version: "0.0.1" });
    assert.deepEqual([older.status, older.body.refusal, older.body.message.includes(version)], [409, "version_mismatch", true]);
    assert.equal((await join(narrow, ["media"], { features: ["drive"] })).body.refusal, "features_mismatch");
    const foreign = `owj_${"x".repeat(22)}.${parseJoinToken(narrow)!.secret}.${parseJoinToken(narrow)!.fingerprint}`;
    assert.equal((await join(foreign, ["media"])).body.refusal, "cluster_mismatch");
    assert.deepEqual(await audit(), [
      ["forbidden", "cluster_mismatch"], ["conflict", "features_mismatch"], ["conflict", "version_mismatch"], ["forbidden", "role_not_allowed"],
      ["forbidden", "token_used"], ["done", null],
    ]);
    const pair = (await http<{ token: string }>("workspace.cluster.token.create", { roles: ["media"], uses: 2 })).token;
    const attempts = await Promise.all([join(pair, ["media"], { name: "racing" }), join(pair, ["media"], { name: "racing" })]);
    assert.deepEqual(attempts.map(reply => reply.status).sort(), [200, 409]);
    assert.equal(attempts.find(reply => reply.status === 409)?.body.refusal, "name_taken");
    assert.equal((await join(pair, ["media"], { name: "spare" })).status, 200, "refusal preserves the unused admission");
    // A token that ran out, and a machine in the middle that cannot learn the secret: the service's tests show both
    // (platform/server-core/src/cluster/service.test.ts); here the reasons above reach the machine over HTTP.
  });

  test(`${engine}: CL-03, CL-04 and CL-12: a media machine gets no stores; an api machine gets them, serves the same data, is in the roster at once, and once removed is refused and stops`, async (t) => {
    const shared = engine === "postgres";
    const first = await start(t, shared);
    const directory = (name: string) => {
      const made = mkdtempSync(join(tmpdir(), `workspace-${name}-`));
      t.after(() => rmSync(made, { recursive: true, force: true }));
      return made;
    };
    const cluster = await first.view();

    // CL-03: the media machine's node file holds its certificate and where to send its heartbeat, and no store.
    const mediaToken = (await first.http<{ token: string }>("workspace.cluster.token.create", { roles: ["media"] })).token;
    const mediaData = directory("media");
    const media = await joinCluster({ url: "http://127.0.0.1:4999", token: mediaToken, roles: ["media"], name: "media-1", address: `127.0.0.1:${await freePort()}`, data: mediaData, version: cluster.version, features: cluster.features }, { fetch: fetchOf(first.app) });
    assert.deepEqual(media.given.environment, {});
    const mediaFile = readNodeFile(mediaData)!;
    assert.equal(mediaFile.node, media.node);
    assert.ok(!JSON.stringify(mediaFile).includes("WORKSPACE_DATABASE") && !JSON.stringify(mediaFile).includes("WORKSPACE_SECRET_KEY"));
    await assert.rejects(accountsServer(t, { WORKSPACE_DATA: mediaData, WORKSPACE_MODULES: MODULES }), /joined its cluster as media/, "the workspace server does not run a media machine");
    if (!shared) {
      const refused = await first.app.capability("workspace.cluster.token.create", { roles: ["api"] }, first.olga);
      assert.equal(refused.status, 412, "on one machine's stores, only the optional services join");
      return;
    }

    // The first machine becomes the cluster's first with `init`, as an operator does on it, and joins the roster.
    const output: string[] = [];
    const terminal = { out: (line: string) => output.push(line), err: (line: string) => output.push(line), fetch: fetchOf(first.app) };
    const firstAddress = `127.0.0.1:${await freePort()}`;
    const env = { WORKSPACE_DATA: first.app.data, WORKSPACE_URL: "http://127.0.0.1:4999", WORKSPACE_AUTH: "oidc", ...first.stores, ...first.objects };
    await assert.rejects(runCluster(["init", "--address", firstAddress], { ...env, WORKSPACE_BUS: "memory" }, terminal), /Redis/);
    assert.equal(readNodeFile(first.app.data), undefined);
    assert.equal(await runCluster(["init", "--address", firstAddress, "--name", "first"], env, terminal), 0);
    assert.match(output.join("\n"), new RegExp(`Cluster ${cluster.id}`));
    // Started again, it reads its node file: its control listener runs and its heartbeat keeps it in the roster. The
    // machines share a bus, which stands for Valkey.
    const network = createBusNetwork();
    const restarted = await accountsServer(t, { WORKSPACE_DATA: first.app.data, WORKSPACE_MODULES: MODULES, WORKSPACE_TESTING: "1", ...first.stores, ...first.objects }, undefined, { bus: network.connect() });
    assert.equal(restarted.config.node?.name, "first");

    // CL-03 and CL-12: an api machine joins while people work, is given the stores, and is in the roster at once.
    const apiToken = (await first.http<{ token: string }>("workspace.cluster.token.create", { roles: ["api", "worker"] })).token;
    const secondData = directory("second");
    const secondAddress = `127.0.0.1:${await freePort()}`;
    const joined = await joinCluster({ url: "http://127.0.0.1:4999", token: apiToken, roles: ["api", "worker"], name: "second", address: secondAddress, data: secondData, version: cluster.version, features: cluster.features }, { fetch: fetchOf(first.app) });
    assert.equal(joined.given.environment.WORKSPACE_DATABASE_URL, first.stores.WORKSPACE_DATABASE_URL);
    assert.equal(joined.given.environment.WORKSPACE_S3_BUCKET, "workspace");
    assert.ok(joined.given.environment.WORKSPACE_SECRET_KEY);
    assert.ok(!("WORKSPACE_DATA" in joined.given.environment), "where it keeps its own files is its own");
    await assert.rejects(accountsServer(t, { WORKSPACE_DATA: secondData, WORKSPACE_BUS: "memory", WORKSPACE_MODULES: MODULES }), /Redis/);
    const second = await accountsServer(t, { WORKSPACE_DATA: secondData, WORKSPACE_MODULES: MODULES, WORKSPACE_TESTING: "1" }, undefined, { bus: network.connect() });
    const roster = await first.view();
    assert.deepEqual(roster.nodes.map((node) => [node.name, node.state, node.reachable]), [["media-1", "active", true], ["first", "active", true], ["second", "active", true]]);
    // The same data through either: the person signed in on the first is signed in on the second, and a token made on
    // the first is opened by the second, which has the same secret key.
    const through = await second.capability("workspace.cluster.token.list", {}, first.olga);
    assert.equal(through.status, 200, JSON.stringify(through.body));
    const third = (await second.capability("workspace.cluster.token.create", { roles: ["speech"] }, first.olga)).body.token as string;
    const speech = await joinCluster({ url: "http://127.0.0.1:4999", token: third, roles: ["speech"], name: "speech-1", address: "127.0.0.1:4200", data: directory("speech"), version: cluster.version, features: cluster.features }, { fetch: fetchOf(first.app) });
    assert.ok(speech.node);

    // CL-04: removed while it runs, the second is refused at once by the first's control listener ...
    const { callNode } = await import("@open-workspace/server-core/cluster/control");
    const secondFile = readNodeFile(secondData)!;
    assert.equal((await callNode(secondFile, firstAddress, "/cluster/roster")).status, 200);
    // Removed through the first machine as it runs now, on the bus the second shares.
    const removal = await restarted.capability("workspace.cluster.node.remove", { id: joined.node }, first.olga);
    assert.equal(removal.status, 200, JSON.stringify(removal.body));
    assert.equal((removal.body as NodeView).state, "removed");
    assert.equal((await callNode(secondFile, firstAddress, "/cluster/roster")).status, 403);
    assert.ok(!(await first.view()).nodes.some((node) => node.name === "second" && node.reachable), "and given no more work");
    // ... and stops serving at once: the removal is told on the bus, well before its next heartbeat ten seconds away.
    let ready = 200;
    for (let waited = 0; waited < 30 && ready === 200; waited += 1) {
      ready = (await second.call("GET", "/workspace-api/health/ready")).status;
      if (ready === 200) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(ready, 503);
    assert.equal((await second.capability("workspace.cluster.get", {}, first.olga)).status, 503);
    const events = (await first.http<{ type: string }[]>("admin.event.list", { limit: 50 }, first.hedy)).map((event) => event.type).filter((type) => type.startsWith("workspace.cluster.node."));
    assert.deepEqual(events.sort(), ["workspace.cluster.node.joined", "workspace.cluster.node.joined", "workspace.cluster.node.joined", "workspace.cluster.node.removed"]);
  });
}

async function freePort() {
  const { createServer } = await import("node:net");
  return await new Promise<number>((resolve, reject) => {
    const server = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}
