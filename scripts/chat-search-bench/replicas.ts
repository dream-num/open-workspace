import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { joinCluster, runCluster } from "../../apps/api/src/cluster-cli.ts";
import { PAGE, type accountsServer } from "../../apps/api/src/testing.ts";
import { openBlobStores } from "../../connectors/storage/index.ts";
import type { ChatMessage } from "../../modules/chat/contracts/index.ts";
import type { ChatRepository } from "../../modules/chat/server/repository.ts";
import { HEARTBEAT_MS, type ClusterView } from "../../platform/core/src/cluster.ts";
import { readConfig } from "../../platform/server-core/src/config.ts";
import { writeLoad } from "./metrics.ts";
import { expectedIds, searchTerms, type ChatFixture } from "./fixture.ts";

type Call = <T>(name: string, input: object) => Promise<T>;
type Api = Awaited<ReturnType<typeof accountsServer>>;
const report = (record: object) => console.log(JSON.stringify(record));
const main = fileURLToPath(new URL("../../apps/api/src/main.ts", import.meta.url));
const elapsed = (start: number) => Math.round(performance.now() - start);

function freePort() {
  return new Promise<number>((resolve, reject) => {
    const server = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

// The cluster requires a shared object store. Copy the snapshot's one validated PNG into the usual test store.
export async function prepareCluster(t: TestContext, data: string, url: string, restored: boolean) {
  const { startS3StandIn, STAND_IN_KEY } = await import(new URL("../../tests/support/s3-server.mjs", import.meta.url).href);
  const objects = await startS3StandIn();
  t.after(() => objects.close());
  const settings = {
    WORKSPACE_STORAGE: "s3", WORKSPACE_S3_FORCE_PATH_STYLE: "true", WORKSPACE_S3_ENDPOINT: String(objects.url), WORKSPACE_S3_BUCKET: "workspace",
    WORKSPACE_S3_ACCESS_KEY_ID: String(STAND_IN_KEY.accessKeyId), WORKSPACE_S3_SECRET_ACCESS_KEY: String(STAND_IN_KEY.secretAccessKey),
    WORKSPACE_ROLES: "api", WORKSPACE_SEARCH_ENGINE: "replicas", PORT: String(await freePort()),
  };
  const env = { ...settings, WORKSPACE_DATA: data, WORKSPACE_URL: PAGE, WORKSPACE_AUTH: "oidc", WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: url };
  if (restored) {
    const { stores } = openBlobStores(readConfig(env).storage, data);
    try {
      const keys = await readdir(join(data, "blobs"));
      assert.equal(keys.length, 1);
      const blob = await stores.area("blobs").begin(keys[0]);
      await blob.write([await readFile(join(data, "blobs", keys[0]))], { final: true });
      await blob.commit();
    } finally { await stores.close(); }
  }
  const terminal = { out: () => {}, err: () => {}, fetch };
  assert.equal(await runCluster(["init", "--address", "127.0.0.1:" + await freePort(), "--name", "api"], env, terminal), 0);
  return { settings, run };
}

async function run(api: Api, address: string, repository: ChatRepository, owner: Call, reader: Call, fixture: ChatFixture,
  measure: (backend: "search-1" | "search-2") => Promise<void>, distribution: Parameters<typeof writeLoad>[0]["distribution"]) {
  await api.database.accounts.addAdministrator("operator@example.com", Date.now());
  const admin = await api.person("operator", "admin", "default", 7 * 86400_000);
  await api.database.accounts.claimAdministrator("operator@example.com", "operator");
  const capability = async <T>(id: string, input: object) => {
    const reply = await api.capability(id, input, admin);
    assert.equal(reply.status, 200, id);
    return reply.body as T;
  };
  const { version, features } = await capability<ClusterView>("workspace.cluster.get", {});
  const children = new Set<ChildProcess>();
  async function stop(child: ChildProcess) {
    if (child.exitCode !== null || child.signalCode) return;
    const done = once(child, "exit");
    child.kill("SIGKILL");
    await done;
  }
  async function enroll(name: string) {
    const data = join(api.data, name);
    const { token } = await capability<{ token: string }>("workspace.cluster.token.create", { roles: ["search"] });
    const { node } = await joinCluster({ name, url: address, token, roles: ["search"], address: "127.0.0.1:" + await freePort(), data, version, features });
    const record = () => api.database.cluster.node(node);
    async function fresh(since: number, child: ChildProcess) {
      let next = 30_000;
      for (;;) {
        const row = await record();
        assert.ok(row && row.state === "active" && children.has(child), name + " stopped");
        const { chatReady, chatIndexed, chatPending } = row.load;
        if ((row.heartbeatAt ?? 0) > since && row.load.searchQueries != null) assert.ok(chatIndexed != null, "Chat indexing metrics must be published");
        if ((row.heartbeatAt ?? 0) > since && chatReady && chatPending === 0 && (chatIndexed ?? 0) >= fixture.perRoom * fixture.conversations.length) return row.load;
        const ms = Date.now() - since;
        if (ms >= next) { report({ event: "indexing", name, ms, chatIndexed, chatPending }); next += 30_000; }
        assert.ok(ms < 90 * 60_000, name + " failed to catch up");
        await wait(250);
      }
    }
    return async () => {
      const since = Date.now();
      const child = spawn(process.execPath, [main], { env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WORKSPACE_DATA: data, WORKSPACE_ROLES: "search",
        WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat", HOST: "127.0.0.1", PORT: String(await freePort()),
      }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
      children.add(child);
      child.once("exit", () => children.delete(child));
      const ready = once(child, "message", { signal: AbortSignal.timeout(90_000) });
      const exited = once(child, "exit").then(() => { throw new Error(name + " exited at startup"); });
      assert.equal((await Promise.race([ready, exited]))[0], "ready");
      const load = await fresh(since, child);
      report({ event: "replica_ready", name, elapsedMs: Date.now() - since, load });
      return { stop: () => stop(child), refresh: (at: number) => fresh(at, child) };
    };
  }
  let sql = 0;
  const original = repository.searchProviderEvents;
  repository.searchProviderEvents = (...args) => { sql++; return original.apply(repository, args); };
  const search = async (query: string, conversation?: string) =>
    (await reader<{ results: ChatMessage[] }>("chat.message.search", { query, conversation, limit: 20 })).results.map(row => row.id);
  const common = expectedIds(fixture, searchTerms.common);
  // A very fast restart may finish before the API's failed-peer cooldown expires.
  async function untilRemote() {
    const deadline = performance.now() + 2 * HEARTBEAT_MS;
    for (;;) {
      const fallback = sql;
      assert.deepEqual(await search(searchTerms.common), common);
      if (sql === fallback) return;
      assert.ok(performance.now() < deadline, "the API must resume remote queries");
      await wait(250);
    }
  }
  try {
    const launchA = await enroll("search-a");
    const a = await launchA();
    await measure("search-1");
    const before = await a.refresh(Date.now());
    assert.ok(before.searchQueries && sql === 0, "single-node measurements must use the search node");
    const launchB = await enroll("search-b");
    const b = await launchB();
    await measure("search-2");
    const at = Date.now();
    const [first, second] = await Promise.all([a.refresh(at), b.refresh(at)]);
    const queries = [(first.searchQueries ?? 0) - before.searchQueries, second.searchQueries ?? 0];
    report({ event: "routing", single: before.searchQueries, pair: queries, sql });
    assert.ok(queries.every(n => n > 0) && sql === 0, "both nodes must serve queries with no database fallback");

    const { id: control } = await owner<{ id: string }>("chat.conversation.create", { kind: "space", name: "Failover probes", people: ["reader"] });
    if (process.env.CHAT_BENCH_REPLICA_WRITES === "1") {
      // Measure the cost of the freshness check separately from the read-only matrix.
      const baseline = Date.now();
      await Promise.all([a.refresh(baseline), b.refresh(baseline)]);
      const beforeWrites = sql;
      const load = await writeLoad({ conversation: control, writer: owner, reader, distribution,
        terms: [searchTerms.common, searchTerms.rare, searchTerms.absent] });
      report({ event: "replica_writes", fallbackCalls: sql - beforeWrites, ...load });
    }
    const send = (text: string) => owner<ChatMessage>("chat.message.send", { conversation: control, text });
    const recalled = await send("recallsearchprobe"), revoked = await send("revokesearchprobe");
    const written = Date.now();
    await Promise.all([a.refresh(written), b.refresh(written)]);
    assert.deepEqual(await search(recalled.text), [recalled.id]);
    assert.deepEqual(await search(revoked.text), [revoked.id]);
    const killed = performance.now();
    const initial = sql;
    await a.stop();
    const firstSuccess = await search(searchTerms.common);
    assert.deepEqual(firstSuccess, common);
    const firstSuccessMs = elapsed(killed);
    await Promise.all(Array.from({ length: 8 }, async () => assert.deepEqual(await search(searchTerms.common), common)));
    report({ event: "failover", firstSuccessMs, nineRequestsMs: elapsed(killed), sql: sql - initial });
    assert.equal(sql, initial, "the remaining replica must answer after SIGKILL");

    await owner("chat.message.remove", { conversation: control, message: recalled.id });
    assert.deepEqual(await search(recalled.text), []);
    await owner("chat.member.remove", { conversation: control, user: "reader" });
    assert.deepEqual(await search(revoked.text), []);
    const added = await owner<ChatMessage>("chat.message.send", { conversation: fixture.conversations[0], text: "searchcatchupprobe" });
    const restart = performance.now();
    const recovered = await launchA();
    await b.stop();
    await untilRemote();
    const after = sql;
    assert.deepEqual(await search(added.text), [added.id]);
    assert.deepEqual(await search(recalled.text), []);
    assert.deepEqual(await search(revoked.text), []);
    assert.equal(sql, after, "the recovered node must serve the missed writes itself");
    report({ event: "recovered", restartToVerifiedMs: elapsed(restart), catchup: true, recalled: "hidden", revoked: "hidden" });

    await recovered.stop();
    const outage = performance.now();
    assert.deepEqual(await search(searchTerms.common), common);
    assert.ok(sql > after, "without replicas the API must fall back to SQL");
    report({ event: "all_down", databaseMs: elapsed(outage), fallbackCalls: sql - after });
    await launchB();
    await untilRemote();
    assert.deepEqual(await search(added.text), [added.id]);
    report({ event: "service_restored", elapsedMs: elapsed(outage) });
  } finally {
    repository.searchProviderEvents = original;
    await Promise.all(Array.from(children, stop));
  }
}
