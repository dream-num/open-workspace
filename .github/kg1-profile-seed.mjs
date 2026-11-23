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
import { startTestPostgres } from "../platform/database/src/testing/postgres.ts";
import { filesAccess } from "../modules/drive/server/access.ts";
import { drivePassages } from "../modules/drive/server/knowledge.ts";
import { indexWords } from "../modules/knowledge/server/service.ts";
import { officePassages } from "../modules/office/server/knowledge.ts";

const reference = process.env.KNO_PROFILE === "reference";
const documents = 10_000;
const passagesPerDocument = 30;
const concurrency = 4;
const cycles = reference ? 20 : 4;
const limit = 10;
const workspace = "default";
const readers = ["reader", "private-owner"];
const groups = 12;
const owner = group => group % 4 === 0 ? "private-owner" : "reader";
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
  return "The operations team reviewed shipment " + number + " for account " + group + ".";
}

const queries = [
  { name: "common two-term", query: "renewal terms", word: "renewal", user: "reader" },
  { name: "selective English", query: "indemnification", word: "indemnification", user: "reader", module: "drive" },
  { name: "Chinese", query: "合同", word: "合同", user: "reader" },
  { name: "Japanese", query: "契約", word: "契約", user: "reader" },
  { name: "private owner", query: "sealedmemorandum", word: "sealedmemorandum", user: "private-owner" },
  { name: "private non-owner", query: "sealedmemorandum", word: "sealedmemorandum", user: "reader", empty: true },
  { name: "absent", query: "nomatchinginvoice", word: "nomatchinginvoice", user: "reader", empty: true },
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
  await client.query("INSERT INTO knowledge_resources(workspace_id,resource_key,generation,module) SELECT $1,resource_key,1,'drive' FROM load_documents", [workspace]);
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
  return templates;
}

// Production uses the same SHA-256 IDs and binary lexical tie break. Every passage containing
// a query word has the same occurrences and spacing as the others for that query.
function expected(templates) {
  const answers = queries.map(() => []);
  for (let group = 0; group < groups; group++) {
    for (const [i, q] of queries.entries()) {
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
  const cleanups = [];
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

  await writeFile(process.env.KG_RESULT_DIR+"/oracle.json",JSON.stringify([4,5,6].map(i=>[queries[i].name,queries[i].query,queries[i].user,answers[i]])));
  await writeFile(process.env.KG_CONNECTION, url, {mode: 0o600});
});
