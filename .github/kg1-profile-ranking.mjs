import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import pg from "pg";
import { rankedPassages } from "../platform/database/src/knowledge.ts";
import { indexWords } from "../modules/knowledge/server/service.ts";

const root = process.env.KG_RESULT_DIR;
const client = new pg.Client({ connectionString: await readFile(process.env.KG_CONNECTION, "utf8") });
await client.connect();
const cases = ["renewal terms", "indemnification", "合同", "契約", "sealedmemorandum", "nomatchinginvoice"];
const path = name => root + "/" + name + ".json";
const save = (name, data) => writeFile(path(name), JSON.stringify(data, null, 2) + "\n");
const load = async name => JSON.parse(await readFile(path(name), "utf8"));
const digest = rows => createHash("sha256").update(JSON.stringify(rows)).digest("hex");
const size = async () => (await client.query("SELECT pg_relation_size('knowledge_passages') AS heap, pg_indexes_size('knowledge_passages') AS indexes, pg_total_relation_size('knowledge_passages') AS total, pg_database_size(current_database()) AS database")).rows[0];

try {
  const mode = process.env.KG_RANK_MODE;
  if (mode === "prepare") {
    const statements = [];
    for (const query of cases) {
      let captured;
      const adapter = { async rows(statement, values) {
        const result = await client.query(statement, values);
        captured = { statement, values, expectedRows: result.rows.length, expectedDigest: digest(result.rows) };
        return result.rows;
      } };
      await rankedPassages(adapter, { workspace: "default", words: indexWords(query, "und"), limit: 100 }, "postgres");
      statements.push({ query, ...captured });
    }
    await save("canonical-statements", statements);
    const before = await size();
    const start = performance.now();
    await client.query("ALTER TABLE knowledge_passages ADD COLUMN profile_lexemes tsvector GENERATED ALWAYS AS (to_tsvector('simple'::regconfig,words)) STORED");
    const elapsedMs = performance.now() - start;
    await client.query("VACUUM (ANALYZE) knowledge_passages");
    await save("storage", {before, after: await size(), migrationMs: elapsedMs});
  } else {
    assert.ok(["fresh", "stored"].includes(mode));
    const results = [];
    const plans = [];
    const statements = await load("canonical-statements");
    for (let repeat = 0; repeat < 5; repeat++) {
      for (const {query, statement, values, expectedRows, expectedDigest} of statements) {
        const canonicalRank = "ts_rank_cd(to_tsvector('simple',p.words),q.words,32)";
        assert.equal(statement.split(canonicalRank).length, 2);
        const sql = mode === "fresh" ? statement : statement.replace(canonicalRank, "ts_rank_cd(p.profile_lexemes,q.words,32)");
        const start = performance.now();
        const r = await client.query(sql, values);
        const elapsedMs = performance.now() - start;
        assert.equal(r.rows.length, expectedRows);
        assert.equal(digest(r.rows), expectedDigest, query);
        results.push({ query, repeat, elapsedMs, rows: r.rows.length });
      }
      await save(mode+"-samples", results);
    }
    for (const {query, statement, values} of statements) {
      const sql = mode === "fresh" ? statement : statement.replace("ts_rank_cd(to_tsvector('simple',p.words),q.words,32)", "ts_rank_cd(p.profile_lexemes,q.words,32)");
      const r = await client.query("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+sql, values);
      plans.push({ query, plan: r.rows[0]["QUERY PLAN"][0] });
    }
    await save(mode+"-plans", plans);
  }
} finally {
  await client.end();
}
