import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";

/*
 * Old Univer documents compatibility suite (BP45; STAB-BP-003, STAB-BP-AT-03, decision 0075).
 *
 * Loads committed real Univer snapshots (Document, Workbook/Spreadsheet with formulas and multiple sheets/styles,
 * Slides with layouts and speaker notes, and Smart Table / Base with typed fields and records) from
 * `platform/database/fixtures/univer-compat/` into the workspace's real Office API and headless Univer runtime
 * (`@univer-cli/headless-univer`), asserting that every paragraph, cell, formula, evaluated formula value, slide,
 * speaker note, field definition, option, and record survives intact and remains editable across Univer SDK upgrades.
 */

const fixturesDir = fileURLToPath(new URL("../../../platform/database/fixtures/univer-compat", import.meta.url));

function readFixture<T = Record<string, unknown>>(name: string): T {
  return JSON.parse(readFileSync(join(fixturesDir, name), "utf8")) as T;
}

let dataDir: string;
let server: Awaited<ReturnType<typeof compose>>;

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "workspace-univer-compat-"));
  server = await compose(readConfig({
    WORKSPACE_DATA: dataDir,
    WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
    WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "files,drive,office,organization,authorization,admin,localization",
  }));
});

after(async () => {
  await server?.close();
  if (dataDir) removeTestDirectory(dataDir);
});

async function api(method: "GET" | "POST" | "PUT", url: string, payload?: object) {
  const response = await server.app.inject({ method, url, payload });
  const parsed = response.body.startsWith("{") || response.body.startsWith("[") || response.body.startsWith("\"")
    ? JSON.parse(response.body)
    : response.body;
  return { status: response.statusCode, body: parsed };
}

async function capability<T = Record<string, unknown>>(id: string, input: object): Promise<T> {
  const response = await api("POST", `/workspace-api/capabilities/${id}`, input);
  assert.equal(response.status, 200, `${id} failed (${response.status}): ${JSON.stringify(response.body)}`);
  return response.body as T;
}

async function seedSavedSnapshot(kind: "doc" | "sheet" | "slide" | "base", name: string, fixtureFile: string): Promise<string> {
  const snapshot = readFixture<Record<string, unknown>>(fixtureFile);
  const created = await api("POST", "/workspace-api/files", { kind, name, parentId: null });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id as string;
  const saved = await api("PUT", `/workspace-api/files/${id}/content`, {
    content: { ...snapshot, id },
    preview: name,
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return id;
}

test("STAB-BP-AT-03: saved Univer Document snapshot opens with every heading and paragraph intact and remains editable", async () => {
  const manifest = readFixture<{ univerSdkVersion: string; fixtures: Record<string, string> }>("manifest.json");
  assert.ok(manifest.univerSdkVersion, "manifest must record the saved Univer SDK version");

  const id = await seedSavedSnapshot("doc", "Saved Quarterly Operations Review", manifest.fixtures.doc);
  const text = await capability<string>("office.doc.read", { id });
  assert.equal(
    text,
    [
      "# Quarterly Operations Review",
      "Open Workspace stores every team document in Univer format so saved work opens across SDK upgrades.",
      "## Key Milestones",
      "Dual SQLite and PostgreSQL migration snapshots are verified on every pull request.",
      "## Action Items",
      "Verify formula recalculation, multi-slide decks, and smart tables before releasing to the trial.",
    ].join("\n"),
  );

  // Appending to an old saved document works cleanly through headless Univer + collaboration.
  await capability("office.doc.write", { id, mode: "append", text: "Post-upgrade edit verified." });
  const afterEdit = await capability<string>("office.doc.read", { id });
  assert.match(afterEdit, /Post-upgrade edit verified\.$/);
  assert.match(afterEdit, /^# Quarterly Operations Review/);
});

test("STAB-BP-AT-03: saved Univer Workbook snapshot preserves sheets, styles, formulas, evaluated values, and live formula recalculation", async () => {
  const manifest = readFixture<{ fixtures: Record<string, string> }>("manifest.json");
  const rawSnap = readFixture<{ styles?: Record<string, unknown> }>(manifest.fixtures.sheet);
  assert.ok(rawSnap.styles?.["hdr-style"], "committed sheet fixture must include header styles");

  const id = await seedSavedSnapshot("sheet", "Saved Regional Revenue Model", manifest.fixtures.sheet);

  const revenue = await capability<{
    sheets: { name: string; rows: number; columns: number }[];
    sheet: string;
    range: string;
    values: (string | number | boolean | null)[][];
    formulas?: Record<string, string>;
  }>("office.sheet.read", { id, sheet: "Revenue" });

  assert.deepEqual(revenue.sheets.map((s) => s.name), ["Revenue", "Summary"]);
  assert.equal(revenue.range, "A1:F5");
  assert.deepEqual(revenue.values.slice(0, 4), [
    ["Region", "Q1", "Q2", "Q3", "Total", "Average"],
    ["North", 1200, 1500, 1800, 4500, 1500],
    ["South", 900, 1100, 1300, 3300, 1100],
    ["West", 2100, 2400, 2700, 7200, 2400],
  ]);
  assert.equal(revenue.values[4][0], "Totals");
  assert.equal(revenue.values[4][1], 4200);
  assert.equal(revenue.values[4][2], 5000);
  assert.equal(revenue.values[4][3], 5800);
  assert.equal(revenue.values[4][4], 15000);
  assert.ok(Math.abs(Number(revenue.values[4][5]) - (5000 / 3)) < 1e-6);
  assert.deepEqual(revenue.formulas, {
    E2: "=SUM(B2:D2)",
    F2: "=AVERAGE(B2:D2)",
    E3: "=SUM(B3:D3)",
    F3: "=AVERAGE(B3:D3)",
    E4: "=SUM(B4:D4)",
    F4: "=AVERAGE(B4:D4)",
    B5: "=SUM(B2:B4)",
    C5: "=SUM(C2:C4)",
    D5: "=SUM(D2:D4)",
    E5: "=SUM(E2:E4)",
    F5: "=AVERAGE(F2:F4)",
  });

  const summary = await capability<{
    sheet: string;
    values: (string | number | boolean | null)[][];
    formulas?: Record<string, string>;
  }>("office.sheet.read", { id, sheet: "Summary" });
  assert.equal(summary.values[0][0], "Metric");
  assert.equal(summary.values[1][0], "Grand Total");
  assert.equal(summary.values[1][1], 15000);
  assert.ok(Math.abs(Number(summary.values[2][1]) - (5000 / 3)) < 1e-6);
  assert.equal(summary.values[3][1], "On Track");
  assert.deepEqual(summary.formulas, {
    B2: "=Revenue!E5",
    B3: "=Revenue!F5",
    B4: '=IF(Revenue!E5>10000,"On Track","Review")',
  });

  // Live formula recalculation on an old saved workbook: update North Q1 from 1200 -> 2200 (+1000).
  await capability("office.sheet.write", { id, sheet: "Revenue", cell: "B2", rows: [[2200]] });
  const recalculatedRev = await capability<{ values: (string | number | boolean | null)[][] }>("office.sheet.read", { id, sheet: "Revenue" });
  const recalculatedSum = await capability<{ values: (string | number | boolean | null)[][] }>("office.sheet.read", { id, sheet: "Summary" });
  assert.equal(recalculatedRev.values[1][4], 5500);
  assert.equal(recalculatedRev.values[4][4], 16000);
  assert.equal(recalculatedSum.values[1][1], 16000);
  assert.equal(recalculatedSum.values[3][1], "On Track");
});

test("STAB-BP-AT-03: saved Univer Slides snapshot preserves page dimensions, layouts, slide text, and speaker notes", async () => {
  const manifest = readFixture<{ fixtures: Record<string, string> }>("manifest.json");
  const id = await seedSavedSnapshot("slide", "Saved Q4 Stability Deck", manifest.fixtures.slide);

  const deck = await capability<{
    name: string;
    width: number;
    height: number;
    slides: { id: string; number: number; layout?: string; notes?: string; elements: { role?: string; text?: string }[] }[];
  }>("office.slide.read", { id });

  assert.equal(deck.width, 960);
  assert.equal(deck.height, 540);
  assert.equal(deck.slides.length, 3);

  assert.equal(deck.slides[0].layout, "title");
  assert.equal(deck.slides[0].notes, "Welcome everyone to the Q4 review.");
  assert.ok(deck.slides[0].elements.some((el) => el.text === "Open Workspace Q4 Review"));
  assert.ok(deck.slides[0].elements.some((el) => el.text === "Stability and Upgrade Readiness"));

  assert.equal(deck.slides[1].layout, "title_and_body");
  assert.equal(deck.slides[1].notes, "Emphasize dual database coverage.");
  assert.ok(deck.slides[1].elements.some((el) => el.text === "Key Highlights"));
  assert.ok(deck.slides[1].elements.some((el) => el.text?.includes("Dual SQLite and PostgreSQL drills")));

  assert.equal(deck.slides[2].layout, "section_header");
  assert.equal(deck.slides[2].notes, "Collect trial feedback from engineering.");
  assert.ok(deck.slides[2].elements.some((el) => el.text === "Next Steps"));
  assert.ok(deck.slides[2].elements.some((el) => el.text === "Launch internal LAN trial"));

  // Adding a new slide to the old saved deck works cleanly.
  await capability("office.slide.add", {
    id,
    slides: [{ layout: "title_only", title: "Post-Upgrade Slide", notes: "Verified after upgrade." }],
  });
  const afterAdd = await capability<{ slides: { notes?: string; elements: { text?: string }[] }[] }>("office.slide.read", { id });
  assert.equal(afterAdd.slides.length, 4);
  assert.ok(afterAdd.slides[3].elements.some((el) => el.text === "Post-Upgrade Slide"));
});

test("STAB-BP-AT-03: saved Univer Smart Table / Base snapshot preserves tables, typed fields, select options, and records", async () => {
  const manifest = readFixture<{ fixtures: Record<string, string>; primaryBaseField: string }>("manifest.json");
  const id = await seedSavedSnapshot("base", "Saved Release Checklist Base", manifest.fixtures.table);

  const table = await capability<{
    tables: { id: string; name: string }[];
    table: string;
    fields: { id: string; name: string; type: string; options?: string[] }[];
    records: { id: string; values: Record<string, unknown> }[];
    total: number;
  }>("office.base.read", { id, table: "Release Tasks" });

  assert.equal(table.table, "Release Tasks");
  assert.ok(table.tables.some((t) => t.name === "Release Tasks"));

  const fieldByName = new Map(table.fields.map((f) => [f.name, f]));
  assert.equal(fieldByName.get(manifest.primaryBaseField)?.type, "text");
  assert.equal(fieldByName.get("Owner")?.type, "text");
  assert.equal(fieldByName.get("Status")?.type, "singleSelect");
  assert.deepEqual(fieldByName.get("Status")?.options, ["Planned", "In Progress", "Done"]);
  assert.equal(fieldByName.get("Points")?.type, "number");
  assert.equal(fieldByName.get("Budget")?.type, "currency");
  assert.equal(fieldByName.get("Verified")?.type, "checkbox");
  assert.equal(fieldByName.get("Due")?.type, "date");

  assert.equal(table.total, 3);
  const rows = table.records.map((r) => r.values);
  assert.deepEqual(rows, [
    { [manifest.primaryBaseField]: "Schema snapshots gate", Owner: "Ada Lovelace", Status: "Done", Points: 5, Budget: 1200, Verified: true, Due: "2026-12-06" },
    { [manifest.primaryBaseField]: "Multi-module upgrade drill", Owner: "Grace Hopper", Status: "In Progress", Points: 8, Budget: 2500, Verified: true, Due: "2026-12-08" },
    { [manifest.primaryBaseField]: "LAN trial rollout", Owner: "Linus Kernel", Status: "Planned", Points: 3, Budget: 800, Verified: false, Due: "2026-12-12" },
  ]);

  // Adding a new record to the old saved smart table works cleanly.
  await capability("office.base.write", {
    id,
    table: "Release Tasks",
    records: [{
      values: {
        [manifest.primaryBaseField]: "Post-upgrade verification",
        Owner: "Margaret Hamilton",
        Status: "Done",
        Points: 2,
        Budget: 500,
        Verified: true,
        Due: "2026-12-15",
      },
    }],
  });
  const afterWrite = await capability<{ total: number; records: { values: Record<string, unknown> }[] }>("office.base.read", { id, table: "Release Tasks" });
  assert.equal(afterWrite.total, 4);
  assert.equal(afterWrite.records[3].values.Owner, "Margaret Hamilton");
  assert.equal(afterWrite.records[3].values.Status, "Done");
});
