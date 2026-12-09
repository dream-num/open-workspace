import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { performance } from "node:perf_hooks";
import { parseBpmn2Xml } from "./process-standards-bpmn.ts";
import { deriveCasesAndStepsFromOcel2, parseOcel2Json, parseOcel2SqliteBuffer } from "./process-standards-ocel.ts";
import { parseXesXml } from "./process-standards-xes.ts";

function buildSqliteBuffer(setup: (db: DatabaseSync) => void): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "bp80-sec-"));
  const file = join(dir, "payload.sqlite");
  try {
    const db = new DatabaseSync(file);
    try {
      setup(db);
    } finally {
      db.close();
    }
    return readFileSync(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("BPMN 2.0 parser rejects 30k unclosed <lane> and 30k unclosed <!-- in < 50 ms (linear O(N), zero ReDoS)", () => {
  const unclosedLanes =
    `<?xml version="1.0"?><bpmn:definitions><bpmn:process id="p1" name="Evil">`
    + `<bpmn:lane id="l" name="L">`.repeat(30_000)
    + `</bpmn:process></bpmn:definitions>`;
  const t0 = performance.now();
  assert.throws(() => parseBpmn2Xml(unclosedLanes), /depth|exceed/i);
  const elapsedLanes = performance.now() - t0;
  assert.ok(elapsedLanes < 50, `Expected unclosed <lane> rejection in <50 ms, took ${elapsedLanes.toFixed(1)} ms`);

  const unclosedComments =
    `<?xml version="1.0"?><bpmn:definitions>`
    + `<!-- `.repeat(30_000)
    + `<bpmn:process id="p1"></bpmn:process></bpmn:definitions>`;
  const t1 = performance.now();
  assert.throws(() => parseBpmn2Xml(unclosedComments), /unclosed comment/i);
  const elapsedComments = performance.now() - t1;
  assert.ok(elapsedComments < 50, `Expected unclosed <!-- rejection in <50 ms, took ${elapsedComments.toFixed(1)} ms`);
});

test("XES parser rejects 30k unclosed <!-- in < 50 ms, deep nesting, nested <trace>, and __proto__/constructor keys", () => {
  const unclosedComments = `<?xml version="1.0"?><log>` + `<!-- `.repeat(30_000) + `</log>`;
  const t0 = performance.now();
  assert.throws(() => parseXesXml(unclosedComments), /unclosed comment/i);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 50, `Expected XES unclosed <!-- rejection in <50 ms, took ${elapsed.toFixed(1)} ms`);

  const nestedTrace = `<log><trace><trace><string key="concept:name" value="bad"/></trace></trace></log>`;
  assert.throws(() => parseXesXml(nestedTrace), /Nested <trace>/i);

  const deepList = `<log><trace>` + `<list key="a">`.repeat(80) + `</list>`.repeat(80) + `</trace></log>`;
  assert.throws(() => parseXesXml(deepList), /depth/i);

  const protoKey = `<log><trace><string key="__proto__" value="polluted"/></trace></log>`;
  assert.throws(() => parseXesXml(protoKey), /Forbidden/i);

  const ctorKey = `<log><trace><string key="constructor" value="polluted"/></trace></log>`;
  assert.throws(() => parseXesXml(ctorKey), /Forbidden/i);
});

test("XES org:role vs org:resource never leaks person full names into step.role", () => {
  const xes = `<?xml version="1.0" encoding="UTF-8"?>
<log xes.version="1849-2023">
  <string key="concept:name" value="Audit Process"/>
  <trace>
    <string key="concept:name" value="audit-1"/>
    <string key="ow:outcome_status" value="completed_in_business_terms"/>
    <event>
      <string key="concept:name" value="Initial Audit"/>
      <date key="time:timestamp" value="2026-11-01T10:00:00.000Z"/>
      <string key="org:resource" value="Jane Secretname"/>
      <string key="org:role" value="Compliance Auditor"/>
    </event>
    <event>
      <string key="concept:name" value="Final Signoff"/>
      <date key="time:timestamp" value="2026-11-01T12:00:00.000Z"/>
      <string key="org:resource" value="John Privateperson"/>
    </event>
  </trace>
</log>`;
  const parsed = parseXesXml(xes);
  assert.equal(parsed.steps[0]!.role, "Compliance Auditor");
  assert.equal(parsed.steps[1]!.role, undefined);
  assert.ok(!parsed.cases[0]!.actors.includes("Jane Secretname"));
  assert.ok(!parsed.cases[0]!.actors.includes("John Privateperson"));
  assert.deepEqual(parsed.cases[0]!.actors, ["Compliance Auditor"]);
});

test("OCEL 2.0 Y.9 strict outcome inference: decision.decided without confirmed business outcome stays unknown", () => {
  const { log } = parseOcel2Json(JSON.stringify({
    objectTypes: [{ name: "Case", attributes: [] }],
    eventTypes: [{ name: "decision.decided", attributes: [] }, { name: "Approve Invoice", attributes: [] }],
    objects: [{ id: "case:unconfirmed", type: "Case", attributes: [{ name: "outcome_status", time: "2026-11-01T00:00:00Z", value: "approved" }] }],
    events: [
      { id: "e1", type: "decision.decided", time: "2026-11-01T09:00:00Z", relationships: [{ objectId: "case:unconfirmed", qualifier: "belongs_to_case" }] },
      { id: "e2", type: "Approve Invoice", time: "2026-11-01T10:00:00Z", attributes: [{ name: "status", value: "decided" }], relationships: [{ objectId: "case:unconfirmed", qualifier: "belongs_to_case" }] },
    ],
  }));
  const derived = deriveCasesAndStepsFromOcel2(log);
  assert.equal(derived.cases.length, 1);
  assert.equal(derived.cases[0]!.outcomeStatus, "unknown");
});

test("OCEL 2.0 SQLite import hardens against duplicate map_type amplification, views, virtual tables, triggers, missing columns, and cumulative row overflow", () => {
  // 1. Duplicate event_map_type entries pointing to the same physical table -> deduped with warning, zero amplification
  const dupBuf = buildSqliteBuffer((db) => {
    db.exec(`
      CREATE TABLE event (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
      CREATE TABLE object (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
      CREATE TABLE event_map_type (ocel_type TEXT, ocel_type_map TEXT);
      CREATE TABLE object_map_type (ocel_type TEXT, ocel_type_map TEXT);
      CREATE TABLE event_object (ocel_event_id TEXT, ocel_object_id TEXT, ocel_qualifier TEXT);
      CREATE TABLE object_object (ocel_source_id TEXT, ocel_target_id TEXT, ocel_qualifier TEXT);
      CREATE TABLE event_submit (ocel_id TEXT PRIMARY KEY, ocel_time TEXT);
      INSERT INTO event VALUES ('e1', 'SubmitA');
      INSERT INTO event_map_type VALUES ('SubmitA', 'submit'), ('SubmitB', 'submit'), ('SubmitC', 'submit');
      INSERT INTO event_submit VALUES ('e1', '2026-11-01T09:00:00.000Z');
    `);
  });
  const dupParsed = parseOcel2SqliteBuffer(dupBuf);
  assert.equal(dupParsed.log.events.length, 1);
  assert.ok(dupParsed.warnings.some((w) => /duplicate event_map_type/i.test(w)));

  // 2. View / trigger / virtual table rejected cleanly as invalid_input
  const viewBuf = buildSqliteBuffer((db) => {
    db.exec(`
      CREATE TABLE event (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
      CREATE TABLE object (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
      CREATE TABLE event_map_type (ocel_type TEXT, ocel_type_map TEXT);
      CREATE TABLE object_map_type (ocel_type TEXT, ocel_type_map TEXT);
      CREATE TABLE event_object (ocel_event_id TEXT, ocel_object_id TEXT, ocel_qualifier TEXT);
      CREATE TABLE object_object (ocel_source_id TEXT, ocel_target_id TEXT, ocel_qualifier TEXT);
      CREATE VIEW evil_view AS SELECT 1 AS x;
    `);
  });
  assert.throws(() => parseOcel2SqliteBuffer(viewBuf), /view .* forbidden/i);

  const triggerBuf = buildSqliteBuffer((db) => {
    db.exec(`
      CREATE TABLE event (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
      CREATE TABLE object (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
      CREATE TABLE event_map_type (ocel_type TEXT, ocel_type_map TEXT);
      CREATE TABLE object_map_type (ocel_type TEXT, ocel_type_map TEXT);
      CREATE TABLE event_object (ocel_event_id TEXT, ocel_object_id TEXT, ocel_qualifier TEXT);
      CREATE TABLE object_object (ocel_source_id TEXT, ocel_target_id TEXT, ocel_qualifier TEXT);
      CREATE TRIGGER evil_trig AFTER INSERT ON event BEGIN SELECT 1; END;
    `);
  });
  assert.throws(() => parseOcel2SqliteBuffer(triggerBuf), /trigger .* forbidden/i);

  const vtabBuf = buildSqliteBuffer((db) => {
    db.exec(`
      CREATE TABLE event (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
      CREATE TABLE object (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
      CREATE TABLE event_map_type (ocel_type TEXT, ocel_type_map TEXT);
      CREATE TABLE object_map_type (ocel_type TEXT, ocel_type_map TEXT);
      CREATE TABLE event_object (ocel_event_id TEXT, ocel_object_id TEXT, ocel_qualifier TEXT);
      CREATE TABLE object_object (ocel_source_id TEXT, ocel_target_id TEXT, ocel_qualifier TEXT);
      CREATE VIRTUAL TABLE evil_fts USING fts5(content);
    `);
  });
  assert.throws(() => parseOcel2SqliteBuffer(vtabBuf), /virtual table .* forbidden/i);

  // 3. Missing required column returns invalid_input (never unhandled SQLite crash)
  const missingColBuf = buildSqliteBuffer((db) => {
    db.exec(`
      CREATE TABLE event (ocel_id TEXT PRIMARY KEY);
      CREATE TABLE object (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
      CREATE TABLE event_map_type (ocel_type TEXT, ocel_type_map TEXT);
      CREATE TABLE object_map_type (ocel_type TEXT, ocel_type_map TEXT);
      CREATE TABLE event_object (ocel_event_id TEXT, ocel_object_id TEXT, ocel_qualifier TEXT);
      CREATE TABLE object_object (ocel_source_id TEXT, ocel_target_id TEXT, ocel_qualifier TEXT);
    `);
  });
  assert.throws(() => parseOcel2SqliteBuffer(missingColBuf), /Malformed OCEL 2\.0 SQLite/i);

  // 4. >200 event_map_type rows rejected cleanly
  const tooManyTypesBuf = buildSqliteBuffer((db) => {
    db.exec(`
      CREATE TABLE event (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
      CREATE TABLE object (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
      CREATE TABLE event_map_type (ocel_type TEXT, ocel_type_map TEXT);
      CREATE TABLE object_map_type (ocel_type TEXT, ocel_type_map TEXT);
      CREATE TABLE event_object (ocel_event_id TEXT, ocel_object_id TEXT, ocel_qualifier TEXT);
      CREATE TABLE object_object (ocel_source_id TEXT, ocel_target_id TEXT, ocel_qualifier TEXT);
    `);
    const ins = db.prepare("INSERT INTO event_map_type VALUES (?, ?)");
    db.exec("BEGIN");
    for (let i = 0; i < 205; i++) ins.run(`T${i}`, `t${i}`);
    db.exec("COMMIT");
  });
  assert.throws(() => parseOcel2SqliteBuffer(tooManyTypesBuf), /event_map_type exceeds maximum/i);

  // 5. Cumulative row overflow across two event_<t> tables (> 50,000 rows total) rejected cleanly
  const overflowBuf = buildSqliteBuffer((db) => {
    db.exec(`
      CREATE TABLE event (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
      CREATE TABLE object (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
      CREATE TABLE event_map_type (ocel_type TEXT, ocel_type_map TEXT);
      CREATE TABLE object_map_type (ocel_type TEXT, ocel_type_map TEXT);
      CREATE TABLE event_object (ocel_event_id TEXT, ocel_object_id TEXT, ocel_qualifier TEXT);
      CREATE TABLE object_object (ocel_source_id TEXT, ocel_target_id TEXT, ocel_qualifier TEXT);
      CREATE TABLE event_a (ocel_id TEXT, ocel_time TEXT);
      CREATE TABLE event_b (ocel_id TEXT, ocel_time TEXT);
      INSERT INTO event_map_type VALUES ('A', 'a'), ('B', 'b');
    `);
    const insA = db.prepare("INSERT INTO event_a VALUES (?, '2026-11-01T00:00:00Z')");
    const insB = db.prepare("INSERT INTO event_b VALUES (?, '2026-11-01T00:00:00Z')");
    db.exec("BEGIN");
    for (let i = 0; i < 26_000; i++) insA.run(`ea-${i}`);
    for (let i = 0; i < 26_000; i++) insB.run(`eb-${i}`);
    db.exec("COMMIT");
  });
  assert.throws(() => parseOcel2SqliteBuffer(overflowBuf), /exceed cumulative maximum/i);
});
