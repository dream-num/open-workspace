import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { availableParallelism, arch, cpus, platform, release, totalmem } from "node:os";
import { test } from "node:test";
import pg from "pg";
import { accountsServer, PAGE } from "../apps/api/src/testing.ts";
import { fileRef } from "../platform/core/src/files.ts";
import { resourceKey } from "../platform/database/src/knowledge.ts";
import { sourceTermCounts } from "../platform/database/src/knowledge-terms.ts";
import { startTestPostgres } from "../platform/database/src/testing/postgres.ts";
import { filesAccess } from "../modules/drive/server/access.ts";
import { drivePassages } from "../modules/drive/server/knowledge.ts";
import { indexWords } from "../modules/knowledge/server/service.ts";
import { officePassages } from "../modules/office/server/knowledge.ts";

const reference = process.env.KNO_PROFILE === "reference";
const documents = reference ? 10_000 : 120;
const passagesPerDocument = reference ? 1000 : 100;
const concurrency = 4;
const cycles = reference ? 20 : 4;
const limit = 10;
const workspace = "default";
const readers = ["reader", "contracts-reader", "audit-reader", "private-owner"];
const groups = 12;
const owner = group => group % 4 === 0 ? "private-owner" : readers[group % 3];
const documentId = number => "reference-doc-" + number;
const digest = value => createHash("sha256").update(value).digest("hex");

const host = { platform: platform(), release: release(), architecture: arch(), cpu: cpus()[0]?.model,
  availableCpus: availableParallelism(), totalMemoryBytes: totalmem(), node: process.version };
const progress = { profile: reference ? "reference" : "smoke",
  commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  host, requestedPassages: documents * passagesPerDocument, seededPassages: 0, phase: "setup" };

async function checkpoint(phase, fields = {}) {
  Object.assign(progress, fields, { phase, updatedAt: new Date().toISOString() });
  if (!process.env.KNO_REPORT) return;
  const file = process.env.KNO_REPORT + ".progress.json";
  await writeFile(file + ".tmp", JSON.stringify(progress, null, 2) + "\n");
  await rename(file + ".tmp", file);
}

function paragraph(group, number) {
  if (number === 0 && group === 0) return "Sealedmemorandum records the confidential acquisition decision.";
  if (number % 16 === 1) return "Renewal terms cover the upcoming vendor agreement.";
  if (number % 89 === 2) return "Indemnification applies to the component supplier.";
  if (number % 37 === 3 && group % 3 === 1) return "合同 到期后需要审查供应商的报价。";
  if (number % 43 === 4 && group % 3 === 2) return "契約 更新前に価格と条件を確認します。";
  if (number % 4 === 0 && owner(group) === "private-owner") return "Restricted ledger reconciles the confidential balances for account " + group + " entry " + number + ".";
  return "The operations team reviewed shipment " + number + " for account " + group + ".";
}

const queries = [
  { name: "common two-term", query: "renewal terms", word: "renewal", user: "reader" },
  { name: "selective English", query: "indemnification", word: "indemnification", user: "audit-reader", module: "drive" },
  { name: "Chinese", query: "合同", word: "合同", user: "contracts-reader" },
  { name: "private owner", query: "sealedmemorandum", word: "sealedmemorandum", user: "private-owner" },
  { name: "Japanese", query: "契約", word: "契約", user: "audit-reader" },
  { name: "private non-owner", query: "sealedmemorandum records", word: "sealedmemorandum", user: "reader", empty: true },
  { name: "absent", query: "nomatchinginvoice", word: "nomatchinginvoice", user: "reader", empty: true },
  { name: "high-frequency English", query: "shipment", word: "shipment", user: "reader" },
  { name: "high-frequency disjunction", query: "operations team reviewed", word: "shipment", user: "reader" },
  { name: "denied high fanout", query: "restricted ledger", word: "restricted", user: "reader", empty: true },
  { name: "high-fanout owner", query: "reconciles balances", word: "restricted", user: "private-owner" },
  ...["upcoming", "vendor agreement", "terms cover", "renewal upcoming agreement", "cover vendor", "agreement terms"].map((query, i) =>
    ({ name: query, query, word: "renewal", user: readers[i % readers.length] })),
  ...["supplier", "component supplier", "indemnification applies", "component applies supplier"].map((query, i) =>
    ({ name: query, query, word: "indemnification", user: readers[i] })),
  ...["reviewed", "operations shipment", "team reviewed", "operations team shipment"].map((query, i) =>
    ({ name: query, query, word: "shipment", user: readers[i] })),
];

function file(number) {
  const group = number % groups;
  return { id: documentId(number), kind: "doc", name: "Reference agreement " + group, parentId: null, createdAt: 1, modifiedAt: 1 };
}

// Keep the underlying documents as well as their search rows. Each repeated template represents a
// different real Drive object, with its own owner, passage IDs and resolvable paragraph positions.
async function seed(database, client) {
  const source = drivePassages(database.files, filesAccess(database.files), { project: officePassages });
  const templates = [];
  await client.query("CREATE TEMP TABLE load_templates (group_id integer, position integer, key text, anchor jsonb, text text, language text, words text)");
  await client.query("CREATE TEMP TABLE load_documents (seq integer, group_id integer, id text, resource_key text, ref jsonb, revision text)");
  for (let group = 0; group < groups; group++) {
    const snapshot = { locale: ["enUS", "zhCN", "jaJP"][group % 3], body: {
      dataStream: Array.from({ length: passagesPerDocument - 1 }, (_, n) => paragraph(group, n)).join("\r") + "\r\n",
    } };
    const first = file(group);
    const content = id => ({ kind: "snapshot", body: JSON.stringify({ id, ...snapshot }) });
    await database.files.put(workspace, owner(group), first);
    await database.files.putContent(workspace, first.id, content(first.id));
    const indexed = await source.read(fileRef(workspace, first.id));
    assert.equal(indexed.passages.length, passagesPerDocument);
    const lines = indexed.passages.map((p, position) => ({ ...p, position, words: indexWords(p.text, p.language).join(" ") }));
    await client.query(`INSERT INTO load_templates SELECT $1,position,key,anchor,text,language,words
      FROM jsonb_to_recordset($2::jsonb) AS p(position integer,key text,anchor jsonb,text text,language text,words text)`, [group, JSON.stringify(lines)]);
    templates.push({ revision: indexed.revision, lines, content });
  }
  for (let start = 0; start < documents; start += 100) {
    const rows = [];
    await database.files.atomically(async files => {
      for (let seq = start; seq < Math.min(start + 100, documents); seq++) {
        const group = seq % groups, template = templates[group], entry = file(seq);
        if (seq >= groups) {
          await files.put(workspace, owner(group), entry);
          await files.putContent(workspace, entry.id, template.content(entry.id));
        }
        const ref = fileRef(workspace, entry.id);
        rows.push({ seq, group_id: group, id: entry.id, ref, resource_key: resourceKey(ref), revision: template.revision });
      }
    });
    await client.query(`INSERT INTO load_documents SELECT * FROM jsonb_to_recordset($1::jsonb) AS
      d(seq integer,group_id integer,id text,resource_key text,ref jsonb,revision text)`, [JSON.stringify(rows)]);
  }
  const sourceTerms = templates.map(template => sourceTermCounts(template.lines.map(line => line.words.split(" "))));
  await client.query(`INSERT INTO knowledge_resources(workspace_id,resource_key,generation,module,passage_revision,passage_updated_at,term_counts)
    SELECT $1,resource_key,1,'drive',revision,1,$2::jsonb->>group_id FROM load_documents`, [workspace, JSON.stringify(sourceTerms)]);
  // Use the installed schema and its normal GIN index. The bulk insert avoids timing projections,
  // queue throughput and millions of client round trips as if they were part of a search request.
  for (let start = 0; start < documents; start += 100) {
    await client.query(`INSERT INTO knowledge_passages(workspace_id,resource_key,id,module,resource_type,passage,words)
      SELECT $1,d.resource_key,p.id,'drive','drive.file',jsonb_build_object('id',p.id,'resource',d.ref,'revision',d.revision,
        'anchor',t.anchor,'text',t.text,'language',t.language,'updatedAt',1)::text,t.words
      FROM load_documents d JOIN load_templates t USING (group_id)
      CROSS JOIN LATERAL (SELECT encode(sha256(convert_to('["default","drive.file",'||to_json(d.id)::text||',null,null,'||to_json(t.key)::text||']','UTF8')),'hex') AS id) p
      WHERE d.seq >= $2 AND d.seq < $3`, [workspace, start, start + 100]);
    const have = Math.min(documents, start + 100);
    if (have % 1000 === 0 || have === documents) {
      await checkpoint("seeding", { seededPassages: have * passagesPerDocument });
      console.log("Seeded documents", have);
    }
  }
  await checkpoint("vacuum and analyze");
  await client.query("VACUUM (ANALYZE) knowledge_passages");
  await client.query("ANALYZE knowledge_lexical_groups");
  await client.query("ANALYZE knowledge_resources");
  return templates;
}

// Production uses the same SHA-256 IDs and binary lexical tie break. Every passage containing
// a query word has the same occurrences and spacing as the others for that query.
function expected(templates) {
  const answers = queries.map(() => []);
  const representatives = new Map();
  queries.forEach((q, i) => { const key = JSON.stringify([q.user, q.word]); if (!representatives.has(key)) representatives.set(key, i); });
  for (let group = 0; group < groups; group++) {
    for (const i of representatives.values()) {
      const q = queries[i];
      if (owner(group) !== q.user) continue;
      const matches = templates[group].lines.filter(line => line.words.split(" ").includes(q.word));
      const top = answers[i];
      for (let seq = group; seq < documents; seq += groups) for (const line of matches) {
        const id = digest(JSON.stringify([workspace, "drive.file", documentId(seq), null, null, line.key]));
        if (top.length === limit && id >= top[limit - 1].id) continue;
        top.push({ id, resource: documentId(seq), anchor: line.anchor, text: line.text });
        top.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        if (top.length > limit) top.pop();
      }
    }
  }
  queries.forEach((q, i) => { answers[i] = answers[representatives.get(JSON.stringify([q.user, q.word]))]; });
  queries.forEach((q, i) => assert.equal(answers[i].length > 0, !q.empty, q.name));
  return answers;
}

function latency(values) {
  const times = [...values].sort((a, b) => a - b);
  const percentile = p => Number(times[Math.ceil(times.length * p / 100) - 1].toFixed(2));
  return { samples: times.length, p50Ms: percentile(50), p95Ms: percentile(95), p99Ms: percentile(99), maxMs: percentile(100) };
}

test("KNO-050 PostgreSQL full-text search through the signed-in HTTP capability", async t => {
  assert.ok(!process.env.KNO_PROFILE || ["smoke", "reference"].includes(process.env.KNO_PROFILE));
  await checkpoint("setup");
  const pgServer = await startTestPostgres();
  const cleanups = [() => pgServer.stop()];
  t.after(async () => { for (const close of cleanups.reverse()) await close(); });
  const url = await pgServer.database();
  const { server, database, person } = await accountsServer({ after: close => cleanups.push(close) }, { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: url,
    WORKSPACE_MODULES: "organization,authorization,files,drive,office,exchange,knowledge", WORKSPACE_WORKER: "off" });
  for (const user of readers) await person(user, "member");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  cleanups.push(() => client.end());
  const started = performance.now();
  await checkpoint("seeding", { databaseVersion: (await client.query("SELECT version() AS version")).rows[0].version });
  const templates = await seed(database, client).catch(async error => {
    await checkpoint("preparation failed", { operation: progress.phase, error: String(error.message ?? error).slice(0, 800) });
    throw error;
  });
  const seedSeconds = Math.round((performance.now() - started) / 1000);
  const answers = expected(templates);
  const { rows: [db] } = await client.query(`SELECT version() AS version,current_setting('shared_buffers') AS shared_buffers,
    current_setting('work_mem') AS work_mem,(SELECT count(*)::int FROM knowledge_passages) AS passages,
    pg_database_size(current_database())::bigint AS database_bytes,pg_total_relation_size('knowledge_passages')::bigint AS passage_table_and_indexes_bytes,
    pg_indexes_size('knowledge_passages')::bigint AS passage_indexes_bytes,
    (SELECT count(*)::int FROM knowledge_lexical_groups) AS distinct_term_sequences,
    (SELECT count(*)::int FROM knowledge_resources WHERE term_counts IS NOT NULL) AS indexed_source_vocabularies,
    pg_total_relation_size('knowledge_resources')::bigint AS resource_table_and_indexes_bytes,
    pg_total_relation_size('knowledge_lexical_groups')::bigint AS lexical_groups_and_indexes_bytes`);
  assert.equal(db.passages, documents * passagesPerDocument);
  assert.equal(db.indexed_source_vocabularies, documents);
  const { rows: indexes } = await client.query("SELECT indexname,indexdef FROM pg_indexes WHERE tablename IN ('knowledge_passages','knowledge_lexical_groups','knowledge_resources') ORDER BY indexname");
  assert.ok(indexes.some(i => i.indexname === "knowledge_text_search" && /USING gin/i.test(i.indexdef)));
  const base = await server.app.listen({ port: 0, host: "127.0.0.1" });
  const headers = new Map();
  for (const user of readers) {
    const value = randomBytes(24).toString("hex"), now = Date.now();
    await database.accounts.putSession(digest(value), user, now, now + 3_600_000);
    headers.set(user, { origin: PAGE, cookie: "ow_session=" + value, "content-type": "application/json" });
  }
  const first = queries.map(() => []), samples = queries.map(() => []);
  async function search(i, series) {
    const q = queries[i];
    const before = performance.now();
    const response = await fetch(base + "/workspace-api/capabilities/knowledge.search", { method: "POST",
      headers: headers.get(q.user), body: JSON.stringify({ query: q.query, ranking: "keyword", limit, ...(q.module && { module: q.module }) }),
      signal: AbortSignal.timeout(120_000) });
    const body = await response.json();
    const ms = performance.now() - before;
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.deepEqual(body.passages.map(p => ({ id: p.id, resource: p.resource.id, anchor: p.anchor, text: p.text })), answers[i], q.name);
    series[i].push(ms);
  }
  await checkpoint("distinct first queries", { database: db, indexes, seedSeconds });
  let failure;
  async function checkedSearch(i, measured) {
    const start = performance.now();
    try { await search(i, measured); }
    catch (error) {
      failure ??= { query: queries[i].name, elapsedMs: Math.round(performance.now() - start),
        error: String(error.message ?? error).slice(0, 800) };
      throw error;
    }
  }
  try {
    let next = 0;
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (!failure && next < queries.length) await checkedSearch(next++, first);
    }));
  } catch (error) {
    await checkpoint("first search failed", { failure });
    throw error;
  }
  await checkpoint("measuring");
  let next = 0;
  const window = performance.now();
  const settled = await Promise.allSettled(Array.from({ length: concurrency }, async () => {
    while (!failure && next < queries.length * cycles) await checkedSearch(next++ % queries.length, samples);
  }));
  const rejected = settled.find(result => result.status === "rejected");
  if (rejected) {
    await checkpoint("measurement failed", { failure, completed: samples.map((values, i) => ({
      query: queries[i].name, ...(values.length ? latency(values) : { samples: 0 }),
    })) });
    throw rejected.reason;
  }
  const seconds = (performance.now() - window) / 1000, overall = latency(samples.flat());
  const denied = templates.reduce((counts, template, group) => {
    if (owner(group) !== "private-owner") return counts;
    const count = template.lines.filter(line => line.words.split(" ").includes("restricted")).length;
    const docs = Math.floor((documents - 1 - group) / groups) + 1;
    return { documents: counts.documents + (count ? docs : 0), passages: counts.passages + docs * count };
  }, { documents: 0, passages: 0 });
  const firstLatency = latency(first.flat());
  assert.equal(new Set(queries.map(entry => indexWords(entry.query, "und").sort().join(" "))).size, queries.length);
  assert.equal(new Set(queries.slice(0, concurrency).map(entry => entry.user)).size, concurrency);
  const report = { profile: progress.profile, commit: progress.commit, date: new Date().toISOString(), host,
    deployment: { backend: "PostgreSQL lexical search, no embedding provider", network: "loopback HTTP", databases: db, indexes },
    corpus: { documents, passagesPerDocument, passages: db.passages, templates: groups, deniedHighFanout: denied, seedSeconds },
    workload: { limit, concurrency, signedInReaders: headers.size, cycles, distinctFirstQueries: queries.length, requestsPerSecond: Number((overall.samples / seconds).toFixed(2)) },
    first: firstLatency, overall, byQuery: queries.map((q, i) => ({ query: q.query, name: q.name, actor: q.user, firstMs: Number(first[i][0].toFixed(2)), expectedHitsOnPage: answers[i].length, ...latency(samples[i]) })),
    referenceP95UnderOneSecond: reference ? firstLatency.p95Ms < 1000 && overall.p95Ms < 1000 : null };
  console.log(JSON.stringify(report));
  if (process.env.KNO_REPORT) await writeFile(process.env.KNO_REPORT, JSON.stringify(report, null, 2) + "\n");
  await checkpoint("completed", { overall, referenceP95UnderOneSecond: report.referenceP95UnderOneSecond });
  if (reference) {
    assert.ok(report.referenceP95UnderOneSecond, `KNO-050 first-query p95 ${firstLatency.p95Ms} ms, repeated p95 ${overall.p95Ms} ms (each target <1000 ms)`);
    assert.equal(denied.documents, 2500);
    assert.ok(denied.passages > 600_000);
    assert.ok(report.byQuery.find(row => row.name === "denied high fanout").firstMs < 1000, "The high-fanout denied first request exceeded one second");
  }
});
