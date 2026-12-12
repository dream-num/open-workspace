import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { ChatMessage } from "../../modules/chat/contracts/index.ts";
import { CHAT_REPOSITORY, type ChatRepository } from "../../modules/chat/server/repository.ts";
import { installed } from "../../apps/api/src/modules.ts";
import { accountsServer, type Headers } from "../../apps/api/src/testing.ts";
import { openPostgres } from "../../platform/database/src/postgres/database.ts";
import { startTestPostgres } from "../../platform/database/src/testing/postgres.ts";
import { PLATFORM_API, type ServerModule } from "../../platform/server-core/src/module.ts";
import { expectedIds, expectedImage, expectedText, explainSearchPlans, fixtureBytes, installTrigram, measureMessageLookup, readCandidateBatch, searchTerms, seedChatFixture } from "./fixture.ts";
import type { createTantivyCandidateStore } from "./tantivy.ts";

type Backend = "sql" | "pg_trgm" | "tantivy";
type Fixture = Awaited<ReturnType<typeof seedChatFixture>>;
type Native = ReturnType<typeof createTantivyCandidateStore>;
type Page = { results: ChatMessage[]; cursor?: string };
type Call = <T>(name: string, input: object) => Promise<T>;
const report = (record: object) => console.log(JSON.stringify(record));
function option(name: string, fallback: number, min = 1) {
  const value = Number(process.env[name] ?? fallback);
  assert.ok(Number.isSafeInteger(value) && value >= min, name + " must be an integer >= " + min);
  return value;
}
const rooms = option("CHAT_BENCH_ROOMS", 100), perRoom = option("CHAT_BENCH_PER_ROOM", 200_000);
const samples = option("CHAT_BENCH_SAMPLES", 24), timeoutMs = option("CHAT_BENCH_TIMEOUT_MS", 600_000);
const decimal = (value: number) => Number(value.toFixed(2));
function distribution(values: number[]) {
  assert.ok(values.length);
  const times = [...values].sort((left, right) => left - right);
  const percentile = (p: number) => decimal(times[Math.ceil(p * times.length) - 1]);
  return { p50Ms: percentile(.50), p95Ms: percentile(.95), p99Ms: percentile(.99), maxMs: decimal(times.at(-1)!) };
}

async function sharedImage(address: string, owner: Headers, call: Call) {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQ90AAAAASUVORK5CYII=", "base64");
  const { url } = await call<{ url: string }>("drive.upload.start", { name: "chat-benchmark.png", mediaType: "image/png",
    size: png.length, sha256: createHash("sha256").update(png).digest("hex") });
  const saved = await fetch(new URL(url, address), { method: "PATCH", headers: { ...owner, "Upload-Offset": "0", "content-type": "application/offset+octet-stream" },
    body: png, signal: AbortSignal.timeout(timeoutMs) });
  assert.equal(saved.status, 200, "upload benchmark image");
  const { id } = await saved.json() as { id: string };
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

async function matrix(backend: Backend, fixture: Fixture, read: Call) {
  for (const scope of ["room", "all"]) {
    const room = scope === "room" ? fixture.conversations[0] : undefined;
    for (const [kind, term] of Object.entries(searchTerms)) {
      const input = { conversation: room, query: term, limit: 20 };
      const search = (cursor?: string) => read<Page>("chat.message.search", { ...input, cursor });
      const check = expectedPage(fixture, term, room, 0, 20);
      const first = await search();
      check(first);
      if (first.cursor) expectedPage(fixture, term, room, 20, 20)(await search(first.cursor));
      // The bilingual result is a separate compatibility probe. The timed workload has three selectivities.
      if (kind === "chinese") continue;
      for (const concurrency of [1, 4, 8]) {
        let issued = 0, failure: unknown;
        const times: number[] = [];
        const start = performance.now();
        await Promise.all(Array.from({ length: Math.min(samples, concurrency) }, async () => {
          while (issued < samples && !failure) {
            issued++;
            const before = performance.now();
            try {
              const result = await search();
              const elapsed = performance.now() - before;
              check(result);
              times.push(elapsed);
            } catch (error) { failure = error; }
          }
        }));
        const elapsed = performance.now() - start;
        const dimensions = { event: "measurement", backend, scope, term: kind, query: term, concurrency, requests: times.length, issued };
        if (failure) {
          report({ ...dimensions, elapsedMs: decimal(elapsed), error: String(failure), timeoutMs });
          throw failure;
        }
        report({ ...dimensions, elapsedMs: decimal(elapsed), requestsPerSecond: decimal(times.length * 1000 / elapsed), ...distribution(times) });
      }
    }
  }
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

async function liveChecks(backend: Backend, repository: ChatRepository, writer: Call, reader: Call, conversation: string,
  initialMessages: number, publish: () => Promise<void>) {
  const { id: control } = await writer<{ id: string }>("chat.conversation.create", { kind: "space", name: "Search permissions " + backend, people: ["reader"] });
  const search = (query: string) => reader<Page>("chat.message.search", { conversation: control, query });
  const send = (room: string, text: string) => writer<ChatMessage>("chat.message.send", { conversation: room, text });
  const recalled = "recallprobe" + backend.replace("_", ""), revoked = "permissionprobe" + backend.replace("_", "");
  const toRecall = await send(control, recalled), toRevoke = await send(control, revoked);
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
  if (backend === "tantivy") jobs.push(tail);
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
  report({ event: "concurrent_write_search", backend, writes, conversation, initialMessages, writeIntervalMs, readerPollMs, tailerPollMs: backend === "tantivy" ? tailerPollMs : null,
    elapsedMs: decimal(performance.now() - started),
    writeResponse: distribution(responseMs), acknowledgedToFirstObserved: distribution(visibilityMs),
    observedBeforeAcknowledgement: visibilityMs.filter(ms => ms < 0).length, searchRequests: searchMs.length, concurrentSearch: distribution(searchMs) });

  // Both controls precede every observed write in provider sequence. Stop the tailer before testing stale candidates.
  for (const [term, id] of [[recalled, toRecall.id], [revoked, toRevoke.id]]) assert.deepEqual((await search(term)).results.map(row => row.id), [id]);
  await staleCandidate(repository, recalled, () => search(recalled), async () => {
    const result = await writer<{ mode: string; removed: boolean }>("chat.message.remove", { conversation: control, message: toRecall.id });
    assert.equal(result.mode, "recall"); assert.ok(result.removed);
  });
  assert.deepEqual((await search(recalled)).results, [], "recall must hide the message before any native deletion is published");
  await staleCandidate(repository, revoked, () => search(revoked), async () => {
    await writer("chat.member.remove", { conversation: control, user: "reader" });
  });
  assert.deepEqual((await reader<Page>("chat.message.search", { query: revoked })).results, []);
  report({ event: "authorization", backend, staleRecall: "hidden", staleRevocation: "hidden", afterRevocation: "hidden" });
}

test("compare authenticated Chat search against one PostgreSQL corpus", async t => {
  const pg = await startTestPostgres();
  const url = await pg.database().catch(async error => { await pg.stop(); throw error; });
  let repository!: ChatRepository;
  const adapter: ServerModule = { manifest: { id: "chatbench", version: "1.0.0", platform: PLATFORM_API, requires: [CHAT_REPOSITORY], testing: true },
    start(_host, services) { repository = services.get(CHAT_REPOSITORY); return {}; } };
  const api = await accountsServer(t, { WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,chatbench", WORKSPACE_DATABASE: "postgres",
    WORKSPACE_DATABASE_URL: url, WORKSPACE_TESTING: "1" }, [...installed, adapter]).finally(() => t.after(() => pg.stop()));
  const address = await api.server.app.listen({ host: "127.0.0.1", port: 0 });
  const ownerSession = await api.person("owner", "owner", "default", 7 * 86400_000);
  function signedIn(headers: Headers): Call {
    return async <T>(name: string, input: object) => {
      const response = await fetch(address + "/workspace-api/capabilities/" + name, { method: "POST",
        headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(input), signal: AbortSignal.timeout(timeoutMs) });
      const body = await response.text();
      assert.equal(response.status, 200, name + " " + body.slice(0, 250));
      return JSON.parse(body) as T;
    };
  }
  const owner = signedIn(ownerSession), reader = signedIn(await api.person("reader", "member", "default", 7 * 86400_000));
  const database = await openPostgres(url, []);
  const original = repository.searchProviderEvents;
  let native: Native | undefined, afterSeq = 0;
  async function publish(initial = false) {
    if (!native) return;
    for (;;) {
      const batch = await readCandidateBatch(database.pool, afterSeq, 4096);
      if (!batch.length) break;
      if (initial) await native.append(batch);
      else await native.add(batch);
      afterSeq = batch.at(-1)!.seq;
    }
    await native.commit();
  }
  try {
    report({ event: "configuration", rooms, perRoom, samples, timeoutMs, node: process.version });
    await owner("chat.policy.update", { messageTakeBack: "recall" });
    const imageId = await sharedImage(address, ownerSession, owner);
    const connection = await database.pool.connect();
    let progress = -1;
    const fixture = await seedChatFixture(connection, owner, { rooms, perRoom, imageId, reader: "reader",
      onBatch(inserted, total) { const step = Math.floor(10 * inserted / total); if (step > progress) { progress = step; report({ event: "seed", inserted, total }); } },
    }).finally(() => connection.release());
    const privateSpace = await owner<{ id: string }>("chat.conversation.create", { kind: "space", name: "Private benchmark control", people: [] });
    await owner("chat.message.send", { conversation: privateSpace.id, text: searchTerms.common + " " + searchTerms.rare });
    const { rows: sample } = await database.pool.query<{ event_id: string }>(
      "SELECT event_id FROM chat_provider_events WHERE workspace_id='default' AND event_type='message' ORDER BY seq DESC LIMIT 51");
    const events = sample.map(row => row.event_id);
    report({ event: "message_lookup", editIndex: false, plan: await measureMessageLookup(database.pool, events) });

    const backends = ["sql", "pg_trgm", "tantivy"] as const;
    for (const backend of backends) {
      const start = performance.now();
      if (backend === "pg_trgm") await installTrigram(database.pool);
      if (backend === "tantivy") {
        await database.pool.query("DROP INDEX chat_bench_search_trgm");
        const { createTantivyCandidateStore } = await import("./tantivy.ts");
        native = createTantivyCandidateStore(join(api.data, "chat-benchmark-index"));
        await publish(true);
        const search = native.searchProviderEvents;
        repository.searchProviderEvents = async (...args) => {
          try { return await search(...args); }
          catch (error) {
            report({ event: "candidate_error", backend, rooms: args[1].length, tokens: args[2], beforeSeq: args[3], error: String(error) });
            throw error;
          }
        };
      }
      const buildMs = decimal(performance.now() - start);
      report({ event: "backend", backend, buildMs, bytes: await fixtureBytes(database.pool), ...(native && { index: await native.stats("default") }) });
      if (!native) report({ event: "plans", backend, plans: await explainSearchPlans(database.pool, fixture) });
      await matrix(backend, fixture, reader);
      const writerId = "writer-" + backend.replace("_", "-");
      const writer = signedIn(await api.person(writerId, "member", "default", 7 * 86400_000));
      const conversation = fixture.conversations.at(-1 - backends.indexOf(backend) % fixture.conversations.length)!;
      await owner("chat.member.add", { conversation, people: [writerId] });
      const { rows: [room] } = await database.pool.query("SELECT count(*) AS messages FROM chat_messages WHERE workspace_id='default' AND conversation_id=$1 AND notice IS NULL", [conversation]);
      await liveChecks(backend, repository, writer, reader, conversation, Number(room.messages), publish);
    }
    // This experiment runs only after every timed HTTP request and touches only the disposable database.
    await database.pool.query("CREATE INDEX chat_bench_edit_event ON chat_messages (workspace_id, edit_event) WHERE edit_event IS NOT NULL");
    report({ event: "message_lookup", editIndex: true, plan: await measureMessageLookup(database.pool, events) });
    report({ event: "complete", cells: 54, samplesPerCell: samples });
  } catch (error) {
    report({ event: "failed", error: String(error) });
    throw error;
  } finally {
    repository.searchProviderEvents = original;
    try { await native?.close(); } finally { await database.close(); }
  }
});
