import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { ChatMessage } from "../../modules/chat/contracts/index.ts";
import { CHAT_REPOSITORY, type ChatRepository } from "../../modules/chat/server/repository.ts";
import { installed } from "../../apps/api/src/modules.ts";
import { accountsServer, type Headers } from "../../apps/api/src/testing.ts";
import { openPostgres } from "../../platform/database/src/postgres/database.ts";
import { startTestPostgres } from "../../platform/database/src/testing/postgres.ts";
import { removeTestDirectory } from "../../platform/database/src/testing/directory.ts";
import { PLATFORM_API, type ServerModule } from "../../platform/server-core/src/module.ts";
import { SEARCH_REPLICAS, type SearchReplicas } from "../../platform/server-core/src/search-replicas.ts";
import { expectedIds, expectedImage, expectedText, explainSearchPlans, extendedSearchTerms, fixtureBytes, installTrigram, measureMessageLookup, readCandidateBatch, searchTerms, seedChatFixture } from "./fixture.ts";
import { startMetrics, writeLoad } from "./metrics.ts";
import { createChatIndexStore } from "./chat-index.ts";
import type { createTantivyCandidateStore } from "./tantivy.ts";

type Backend = "sql" | "pg_trgm" | "tantivy" | "chat";
type Fixture = Awaited<ReturnType<typeof seedChatFixture>>;
type Native = ReturnType<typeof createTantivyCandidateStore> | ReturnType<typeof createChatIndexStore>;
type Page = { results: ChatMessage[]; cursor?: string };
type Call = <T>(name: string, input: object) => Promise<T>;
const report = (record: object) => console.log(JSON.stringify(record));
const extended = process.env.CHAT_BENCH_EXTENDED === "1";
const replicas = process.env.CHAT_BENCH_REPLICAS === "1";
const useEditIndex = extended || process.env.CHAT_BENCH_EDIT_INDEX === "1";
const terms = extended ? extendedSearchTerms : searchTerms;
const editIndexSql = "CREATE INDEX chat_bench_edit_event ON chat_messages (workspace_id, edit_event) WHERE edit_event IS NOT NULL";
function option(name: string, fallback: number, min = 1) {
  const value = Number(process.env[name] ?? fallback);
  assert.ok(Number.isSafeInteger(value) && value >= min, name + " must be an integer >= " + min);
  return value;
}
const rooms = option("CHAT_BENCH_ROOMS", 100), perRoom = option("CHAT_BENCH_PER_ROOM", 200_000);
const samples = option("CHAT_BENCH_SAMPLES", extended || replicas ? 64 : 24), timeoutMs = option("CHAT_BENCH_TIMEOUT_MS", 600_000);
const levels = extended || (replicas && samples >= 32) ? [1, 4, 8, 16, 32] : [1, 4, 8];
const backendNames: Backend[] = extended ? ["pg_trgm", "tantivy", "chat"] : ["sql", "pg_trgm", "tantivy"];
// At 32 clients a ten-connection pool can queue three batches before its 10s acquisition timeout.
const budgetMs = option("CHAT_BENCH_CANDIDATE_MS", 2500);
assert.ok(samples >= Math.max(...levels), "each concurrency level needs at least one request per worker");
const selection = process.env.CHAT_BENCH_BACKEND;
const backends = backendNames.filter(backend => !selection || backend === selection);
assert.ok(backends.length, `Choose CHAT_BENCH_BACKEND from ${backendNames.join(", ")}`);
const scopeChoice = process.env.CHAT_BENCH_SCOPE;
const scopes = ["room", "all"].filter(scope => !scopeChoice || scope === scopeChoice);
assert.ok(scopes.length, "CHAT_BENCH_SCOPE must be room or all");
const privateTerm = "privatebenchmarkprobe";
const decimal = (value: number) => Number(value.toFixed(2));
function distribution(values: number[]) {
  assert.ok(values.length);
  const times = [...values].sort((left, right) => left - right);
  const percentile = (p: number) => decimal(times[Math.ceil(p * times.length) - 1]);
  return { p50Ms: percentile(.50), p95Ms: percentile(.95), p99Ms: percentile(.99), maxMs: decimal(times.at(-1)!) };
}

// The HTTP request deadline applies to both headers and body, including a slow query's first byte.
async function requestJson<T>(name: string, url: URL, method: "POST" | "PATCH", headers: Headers, payload: string | Buffer): Promise<T> {
  const start = performance.now();
  try {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const call = request(url, { method, headers, signal: AbortSignal.timeout(timeoutMs) }, resolve);
      call.on("error", reject);
      call.end(payload);
    });
    response.setEncoding("utf8");
    let body = "";
    for await (const chunk of response) body += chunk;
    assert.equal(response.statusCode, 200, body.slice(0, 250));
    return JSON.parse(body) as T;
  } catch (cause) {
    const elapsedMs = decimal(performance.now() - start);
    const code = cause && typeof cause === "object" && "code" in cause ? String(cause.code) : undefined;
    const detail = cause instanceof Error && cause.cause !== undefined ? String(cause.cause) : undefined;
    report({ event: "request_error", name, elapsedMs, timeoutMs, code, error: String(cause), detail });
    throw new Error(`${name} failed after ${elapsedMs} ms: ${String(cause)}`, { cause });
  }
}

async function sharedImage(address: string, owner: Headers, call: Call) {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQ90AAAAASUVORK5CYII=", "base64");
  const { url } = await call<{ url: string }>("drive.upload.start", { name: "chat-benchmark.png", mediaType: "image/png",
    size: png.length, sha256: createHash("sha256").update(png).digest("hex") });
  const { id } = await requestJson<{ id: string }>("upload benchmark image", new URL(url, address), "PATCH",
    { ...owner, "Upload-Offset": "0", "content-type": "application/offset+octet-stream" }, png);
  await call("drive.access.grant", { id, subject: { kind: "user", id: "reader" }, role: "viewer" });
  return id;
}

function expectedPage(fixture: Fixture, term: string, room: string | undefined, offset: number, limit: number) {
  const ids = expectedIds(fixture, term, room, offset, limit + 1);
  const rows = ids.slice(0, limit).map(id => ({ id, text: expectedText(fixture, id), image: expectedImage(fixture, id) }));
  return (page: Page) => {
    assert.deepEqual(page.results.map(row => row.id), rows.map(row => row.id));
    assert.equal(Boolean(page.cursor), ids.length > limit, "cursor must agree with the next permitted result");
    for (const [index, row] of page.results.entries()) {
      assert.equal(row.text, rows[index].text);
      assert.deepEqual(row.files.map(file => [file.id, file.state, file.mediaType]), rows[index].image ? [[fixture.imageId, "ok", "image/png"]] : []);
    }
  };
}

async function matrix(backend: Backend | "search-1" | "search-2", fixture: Fixture, read: Call, metrics: ReturnType<typeof startMetrics>, timeouts = () => 0) {
  let completed = 0, censored = 0;
  for (const scope of scopes) {
    const room = scope === "room" ? fixture.conversations[0] : undefined;
    for (const [kind, term] of Object.entries(terms)) {
      const input = { conversation: room, query: term, limit: 20 };
      const search = (cursor?: string) => read<Page>("chat.message.search", { ...input, cursor });
      const check = expectedPage(fixture, term, room, 0, 20);
      report({ event: "query_start", backend, scope, term: kind });
      // A two-character miss has no trigram. Attempt every concurrency, even if a full scan times out.
      const shortMiss = kind === "chineseTwoMiss";
      if (!shortMiss) {
        const first = await search();
        check(first);
        if (first.cursor) expectedPage(fixture, term, room, 20, 20)(await search(first.cursor));
      }
      if (!extended && kind === "chinese") continue;
      for (const concurrency of levels) {
        const cell = await metrics.begin();
        const initialTimeouts = timeouts();
        let issued = 0;
        const failures: unknown[] = [];
        const times: number[] = [];
        const start = performance.now();
        await Promise.all(Array.from({ length: Math.min(samples, concurrency) }, async () => {
          while (issued < samples && !failures.length) {
            issued++;
            const before = performance.now();
            try {
              const result = await search();
              const elapsed = performance.now() - before;
              check(result);
              times.push(elapsed);
            } catch (error) { failures.push(error); }
          }
        }));
        const elapsed = performance.now() - start;
        const dimensions = { event: "measurement", backend, scope, term: kind, query: term, concurrency, requests: times.length, issued };
        if (failures.length) {
          cell.discard();
          const expired = timeouts() - initialTimeouts;
          report({ ...dimensions, event: "incomplete", elapsedMs: decimal(elapsed), failed: failures.length, expired, budgetMs });
          if (!shortMiss || expired !== failures.length) throw failures[0];
          censored++;
          continue;
        }
        const counters = await cell.finish(times);
        completed++;
        const requestsPerSecond = Number((times.length * 1000 / elapsed).toPrecision(5));
        report({ ...dimensions, elapsedMs: decimal(elapsed), requestsPerSecond, ...distribution(times), ...counters });
      }
    }
  }
  return { completed, censored };
}

// Keep a known matching candidate in flight while membership or the original message changes.
async function staleCandidate(repository: ChatRepository, term: string, search: () => Promise<Page>, change: () => Promise<void>) {
  const original = repository.searchProviderEvents;
  const caught = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  repository.searchProviderEvents = async (...args) => {
    const hits = await original.apply(repository, args);
    if (args[2].includes(term)) {
      assert.ok(hits.length, "the candidate must exist before the concurrent change");
      caught.resolve();
      await release.promise;
    }
    return hits;
  };
  const pending = search();
  try {
    await Promise.race([caught.promise, pending.then(() => { throw new Error("The search finished before reaching its candidate query."); })]);
    await change();
  } finally {
    repository.searchProviderEvents = original;
    release.resolve();
    await pending.catch(() => undefined);
  }
  const page = await pending;
  assert.deepEqual(page.results, [], "a previously selected candidate lost access while the HTTP search was in flight");
}

async function liveChecks(backend: Backend, repository: ChatRepository, writer: Call, reader: Call, control: string, conversation: string,
  initialMessages: number, publish: () => Promise<void>) {
  const search = (query: string) => reader<Page>("chat.message.search", { conversation: control, query });
  const send = (room: string, text: string) => writer<ChatMessage>("chat.message.send", { conversation: room, text });
  const recalled = "recallprobe" + backend.replace("_", ""), revoked = "permissionprobe" + backend.replace("_", "");
  const toRecall = await send(control, recalled), toRevoke = await send(control, revoked);
  const oldText = "oldeditprobe" + backend.replace("_", "");
  const newText = "neweditprobe" + backend.replace("_", "");
  const toEdit = await send(control, oldText);
  const prefix = "visibility" + backend.replace("_", "") + "probe";
  const writes = 24, writeIntervalMs = 200, readerPollMs = 50, tailerPollMs = 200;
  type Observation = { start: number; ack?: number; id?: string; observed?: number; observedId?: string };
  const tracked = new Map<string, Observation>(), searchMs: number[] = [];
  let stopped = false, writerDone = false;
  async function write() {
    let next = performance.now();
    for (let i = 0; i < writes && !stopped; i++) {
      await wait(Math.max(0, next - performance.now()));
      const text = prefix + String(i).padStart(5, "0");
      const row: Observation = { start: performance.now() };
      tracked.set(text, row);
      next = row.start + writeIntervalMs;
      const message = await send(conversation, text);
      row.ack = performance.now();
      row.id = message.id;
      assert.deepEqual([message.text, message.conversation], [text, conversation]);
    }
    writerDone = true;
  }
  async function observe() {
    while (!stopped) {
      let cursor: string | undefined;
      do {
        const before = performance.now();
        const page = await reader<Page>("chat.message.search", { conversation, query: prefix, limit: 50, cursor });
        const now = performance.now();
        searchMs.push(now - before);
        for (const hit of page.results) {
          const row = tracked.get(hit.text);
          assert.ok(row, "the reader returned a message outside the write workload");
          assert.equal(hit.conversation, conversation);
          row.observed ??= now;
          row.observedId ??= hit.id;
          assert.equal(hit.id, row.observedId);
        }
        cursor = page.cursor;
      } while (cursor && !stopped);
      const outstanding = [...tracked.values()].filter(row => row.observed === undefined);
      if (writerDone && !outstanding.length) { stopped = true; return; }
      assert.ok(outstanding.every(row => row.ack === undefined || performance.now() - row.ack < timeoutMs), "timed out waiting for a committed chat message");
      await wait(readerPollMs);
    }
  }
  // The prototype reads new durable provider sequences independently of the sending client and commits each batch.
  async function tail() {
    while (!stopped) { await publish(); await wait(tailerPollMs); }
  }
  const jobs = [write, observe];
  if (backend === "tantivy" || backend === "chat") jobs.push(tail);
  const started = performance.now();
  const ended = await Promise.allSettled(jobs.map(async job => {
    try { await job(); } catch (error) { stopped = true; throw error; }
  }));
  for (const job of ended) if (job.status === "rejected") throw job.reason;
  assert.equal(tracked.size, writes);
  const responseMs: number[] = [], visibilityMs: number[] = [];
  for (const row of tracked.values()) {
    assert.ok(row.id && row.observed !== undefined && row.ack !== undefined);
    assert.equal(row.id, row.observedId);
    responseMs.push(row.ack - row.start);
    visibilityMs.push(row.observed - row.ack);
  }
  report({ event: "concurrent_write_search", backend, writes, conversation, initialMessages, writeIntervalMs, readerPollMs, tailerPollMs: backend === "tantivy" || backend === "chat" ? tailerPollMs : null,
    elapsedMs: decimal(performance.now() - started),
    writeResponse: distribution(responseMs), acknowledgedToFirstObserved: distribution(visibilityMs),
    observedBeforeAcknowledgement: visibilityMs.filter(ms => ms < 0).length, searchRequests: searchMs.length, concurrentSearch: distribution(searchMs) });

  // Both controls precede every observed write in provider sequence. Stop the tailer before testing stale candidates.
  for (const [term, id] of [[recalled, toRecall.id], [revoked, toRevoke.id]]) assert.deepEqual((await search(term)).results.map(row => row.id), [id]);
  await staleCandidate(repository, oldText, () => search(oldText), async () => {
    const edited = await writer<ChatMessage>("chat.message.edit", { conversation: control, message: toEdit.id, text: newText });
    assert.equal(edited.text, newText);
  });
  assert.deepEqual((await search(oldText)).results, []);
  await publish();
  const updated = (await search(newText)).results;
  assert.deepEqual(updated.map(row => [row.id, row.text]), [[toEdit.id, newText]]);
  await staleCandidate(repository, recalled, () => search(recalled), async () => {
    const result = await writer<{ mode: string; removed: boolean }>("chat.message.remove", { conversation: control, message: toRecall.id });
    assert.equal(result.mode, "recall"); assert.ok(result.removed);
  });
  assert.deepEqual((await search(recalled)).results, [], "recall must hide the message before any native deletion is published");
  await staleCandidate(repository, revoked, () => search(revoked), async () => {
    await writer("chat.member.remove", { conversation: control, user: "reader" });
  });
  assert.deepEqual((await reader<Page>("chat.message.search", { query: revoked })).results, []);
  report({ event: "authorization", backend, staleEdit: "hidden", publishedEdit: "visible", staleRecall: "hidden", staleRevocation: "hidden", afterRevocation: "hidden" });
}

test("compare authenticated Chat search against one PostgreSQL corpus", async t => {
  const save = process.env.CHAT_BENCH_SNAPSHOT_EXPORT, restore = process.env.CHAT_BENCH_SNAPSHOT_IMPORT;
  assert.ok(!(save && restore), "Choose a snapshot export or import");
  if (replicas) assert.ok(!save && !extended && !selection && !scopeChoice, "Replica comparisons run both scopes with the original three query classes");
  const pg = await startTestPostgres();
  const url = await pg.database().catch(async error => { await pg.stop(); throw error; });
  let repository!: ChatRepository;
  let remote: SearchReplicas | undefined;
  const adapter: ServerModule = { manifest: { id: "chatbench", version: "1.0.0", platform: PLATFORM_API, requires: [CHAT_REPOSITORY], optional: [SEARCH_REPLICAS], testing: true },
    start(_host, services) { repository = services.get(CHAT_REPOSITORY); remote = services.find(SEARCH_REPLICAS); return {}; } };
  let data: string | undefined, fixture: Fixture | undefined;
  let cluster: Awaited<ReturnType<typeof import("./replicas.ts").prepareCluster>> | undefined;
  let api: Awaited<ReturnType<typeof accountsServer>>;
  try {
    if (restore) {
      data = await mkdtemp(join(tmpdir(), "chat-search-restore-"));
      const { restoreSnapshot } = await import("./snapshot.ts");
      const start = performance.now();
      report({ event: "restore_start", rooms, perRoom });
      fixture = await restoreSnapshot(restore, url, data);
      assert.equal(fixture.conversations.length, rooms);
      assert.equal(fixture.perRoom, perRoom);
      report({ event: "restore_complete", rooms, perRoom, elapsedMs: decimal(performance.now() - start) });
    }
    if (replicas) {
      data ??= await mkdtemp(join(tmpdir(), "chat-search-cluster-"));
      const { prepareCluster } = await import("./replicas.ts");
      cluster = await prepareCluster(t, data, url, Boolean(restore));
    }
    const appUrl = new URL(url);
    if (extended && backends.includes("pg_trgm")) appUrl.searchParams.set("options", "-c statement_timeout=" + budgetMs);
    api = await accountsServer(t, { WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,chatbench", WORKSPACE_DATABASE: "postgres",
      WORKSPACE_DATABASE_URL: appUrl.toString(), WORKSPACE_TESTING: "1", ...(data && { WORKSPACE_DATA: data }), ...cluster?.settings }, [...installed, adapter]);
  } finally {
    if (data) { const directory = data; t.after(() => removeTestDirectory(directory)); }
    t.after(() => pg.stop());
  }
  const address = await api.server.app.listen({ host: "127.0.0.1", port: cluster ? api.config.port : 0 });
  const ownerSession = await api.person("owner", "owner", "default", 7 * 86400_000);
  function signedIn(headers: Headers): Call {
    return <T>(name: string, input: object) => requestJson<T>(name, new URL("/workspace-api/capabilities/" + name, address), "POST",
      { ...headers, "content-type": "application/json" }, JSON.stringify(input));
  }
  const owner = signedIn(ownerSession), reader = signedIn(await api.person("reader", "member", "default", 7 * 86400_000));
  const database = await openPostgres(url, []);
  const original = repository.searchProviderEvents;
  let native: Native | undefined, afterSeq = 0;
  async function publish(initial = false) {
    if (!native) return;
    let submitted = 0, nextProgress = 1_000_000;
    for (;;) {
      const batch = await readCandidateBatch(database.pool, afterSeq, 4096);
      if (!batch.length) break;
      if (initial) await native.append(batch);
      else await native.add(batch);
      afterSeq = batch.at(-1)!.seq;
      submitted += batch.length;
      if (initial && submitted >= nextProgress) {
        await native.commit();
        const { docs } = await native.stats("default");
        report({ event: "native_import", submitted, published: docs, afterSeq });
        nextProgress += 1_000_000;
      }
    }
    if (submitted) await native.commit();
  }
  try {
    report({ event: "configuration", rooms, perRoom, samples, timeoutMs, backends: replicas ? ["search-1", "search-2"] : backends, scopes, useEditIndex, extended, levels, budgetMs, node: process.version });
    await owner("chat.policy.update", { messageTakeBack: "recall" });
    if (!fixture) {
      const imageId = await sharedImage(address, ownerSession, owner);
      // Creating a space also calculates the owner's unread totals in every joined space.
      const privateSpace = await owner<{ id: string }>("chat.conversation.create", { kind: "space", name: "Private benchmark control", people: [] });
      await owner("chat.message.send", { conversation: privateSpace.id, text: [searchTerms.common, searchTerms.rare, privateTerm].join(" ") });
      const connection = await database.pool.connect();
      let progress = -1;
      fixture = await seedChatFixture(connection, owner, { rooms, perRoom, imageId, reader: "reader",
        onBatch(inserted, total) { const step = Math.floor(10 * inserted / total); if (step > progress) { progress = step; report({ event: "seed", inserted, total }); } },
        onIndex(built, total) { report({ event: "corpus_index", built, total }); },
      }).finally(() => connection.release());
    }
    report({ event: "corpus_verified", rooms: fixture.conversations.length, perRoom: fixture.perRoom, messages: rooms * perRoom });
    if (save) {
      const { saveSnapshot } = await import("./snapshot.ts");
      report({ event: "snapshot_start", messages: rooms * perRoom });
      await saveSnapshot(save, url, api.data, fixture);
      report({ event: "snapshot_saved", messages: rooms * perRoom });
      return;
    }
    const { rows: sample } = await database.pool.query<{ event_id: string }>(
      "SELECT event_id FROM chat_provider_events WHERE workspace_id='default' AND event_type='message' ORDER BY seq DESC LIMIT 51");
    const events = sample.map(row => row.event_id);
    report({ event: "message_lookup", editIndex: false, plan: await measureMessageLookup(database.pool, events) });
    if (useEditIndex) {
      const start = performance.now();
      await database.pool.query(editIndexSql);
      report({ event: "edit_index_ready", buildMs: decimal(performance.now() - start) });
    }

    if (cluster) {
      const corpus = fixture;
      let cells = 0;
      await cluster.run(api, address, repository, owner, reader, corpus, async backend => {
        assert.ok(remote);
        const metrics = startMetrics(repository, api.server.app.server, distribution, remote);
        try {
          const result = await matrix(backend, corpus, reader, metrics);
          cells += result.completed;
          assert.equal(result.censored, 0);
        } finally { metrics.close(); }
      }, distribution);
      const expected = 2 * scopes.length * 3 * levels.length;
      assert.equal(cells, expected);
      report({ event: "complete", cells, censored: 0, expected, samplesPerCell: samples });
      return;
    }
    let cells = 0, censored = 0;
    for (const backend of backends) {
      await native?.close();
      native = undefined;
      afterSeq = 0;
      const start = performance.now();
      if (backend === "pg_trgm") await installTrigram(database.pool);
      if (backend === "tantivy" || backend === "chat") {
        await database.pool.query("DROP INDEX IF EXISTS chat_bench_search_trgm");
        if (backend === "chat") {
          native = createChatIndexStore(join(api.data, "chat-native-index"));
        } else {
          const { createTantivyCandidateStore } = await import("./tantivy.ts");
          native = createTantivyCandidateStore(join(api.data, "chat-benchmark-index"), extended ? budgetMs : Infinity);
        }
        await publish(true);
      }
      let timeouts = 0;
      const search = native ? native.searchProviderEvents : original.bind(repository);
      repository.searchProviderEvents = async (...args) => {
        try { return await search(...args); }
        catch (error) {
          if (error instanceof Error && (error.message === "Chat candidate time budget exhausted" ||
            ("code" in error && error.code === "57014" && error.message.includes("statement timeout")))) timeouts++;
          throw error;
        }
      };
      const buildMs = decimal(performance.now() - start);
      report({ event: "backend", backend, buildMs, bytes: await fixtureBytes(database.pool), ...(native && { index: await native.stats("default") }) });
      if (!native) report({ event: "plans", backend, plans: await explainSearchPlans(database.pool, fixture) });
      const metrics = startMetrics(repository, api.server.app.server, distribution);
      try {
        const results = await matrix(backend, fixture, reader, metrics, () => timeouts);
        cells += results.completed;
        censored += results.censored;
      } finally { metrics.close(); }
      if (!scopes.includes("all")) continue;
      assert.deepEqual((await reader<Page>("chat.message.search", { query: privateTerm })).results, [], "a private space's unique term must be hidden");
      const writerId = "writer-" + backend.replace("_", "-");
      const writer = signedIn(await api.person(writerId, "member", "default", 7 * 86400_000));
      const { id: control } = await writer<{ id: string }>("chat.conversation.create", { kind: "space", name: "Search permissions " + backend, people: ["reader"] });
      const conversation = fixture.conversations.at(-1 - backendNames.indexOf(backend) % fixture.conversations.length)!;
      await owner("chat.member.add", { conversation, people: [writerId] });
      const { rows: [room] } = await database.pool.query("SELECT count(*) AS messages FROM chat_messages WHERE workspace_id='default' AND conversation_id=$1 AND notice IS NULL", [conversation]);
      await liveChecks(backend, repository, writer, reader, control, conversation, Number(room.messages), publish);
      if (extended) {
        // Keep both write rounds under the per-person send limit, independent of the visibility probes.
        const senderId = writerId + "-load";
        const sender = signedIn(await api.person(senderId, "member", "default", 7 * 86400_000));
        await owner("chat.member.add", { conversation, people: [senderId] });
        const load = await writeLoad({ conversation, writer: sender, reader, publish: native ? publish : undefined, distribution,
          terms: [searchTerms.common, searchTerms.rare, searchTerms.absent] });
        report({ event: "write_load", backend, ...load });
      }
    }
    // The baseline keeps the migrated schema through every timed request.
    if (!useEditIndex) await database.pool.query(editIndexSql);
    report({ event: "message_lookup", editIndex: true, plan: await measureMessageLookup(database.pool, events) });
    const expected = (extended ? Object.keys(terms).length : 3) * levels.length * scopes.length * backends.length;
    assert.equal(cells + censored, expected);
    report({ event: "complete", cells, censored, expected, samplesPerCell: samples });
  } catch (error) {
    report({ event: "failed", error: String(error) });
    throw error;
  } finally {
    repository.searchProviderEvents = original;
    try { await native?.close(); } finally { await database.close(); }
  }
});
