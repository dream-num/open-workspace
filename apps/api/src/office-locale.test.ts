import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Office in every locale (G6), as the server puts it together: a document's own locale, CSV imported with a preview,
 * and the context an export keeps, each called over HTTP and over MCP by people whose languages, regions and time
 * zones differ, on SQLite and on PostgreSQL. GAT-19 to GAT-22; GLB-035 to GLB-042.
 */

type Server = Awaited<ReturnType<typeof accountsServer>>;

function scenario(title: string, exercise: (context: TestContext, variables: Record<string, string>) => Promise<void>) {
  for (const kind of ["sqlite", "postgres"] as const) {
    test(`${title} (${kind})`, async (context) => {
      const variables: Record<string, string> = { WORKSPACE_DATABASE: kind, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" };
      let postgres: TestPostgres | undefined;
      try {
        if (kind === "postgres") {
          postgres = await startTestPostgres();
          variables.WORKSPACE_DATABASE_URL = await postgres.database();
        }
        await exercise(context, variables);
      } finally {
        if (postgres) context.after(() => postgres!.stop());
      }
    });
  }
}

/** Two people in one organization: Ada reads Chinese with German formats in Tokyo, Grace English in New York. */
async function people(server: Server) {
  const { capability, person, app, mcp } = server;
  const ada = await person("ada", "owner");
  const grace = await person("grace", "member");
  const prefer = async (who: Headers, uiLocale: string, formatLocale: string, timeZone: string) => {
    const current = (await capability("localization.preferences.get", {}, who)).body.preferences;
    const change = (field: string, value: string) => ({ value, expectedVersion: current[field]?.version ?? 0 });
    const answer = await capability("localization.preferences.update", { changes: { uiLocale: change("uiLocale", uiLocale), formatLocale: change("formatLocale", formatLocale), timeZone: change("timeZone", timeZone) } }, who);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
  };
  await prefer(ada, "zh-CN", "de-DE", "Asia/Tokyo");
  await prefer(grace, "en-US", "en-US", "America/New_York");
  const assistant = await app("Grace's assistant", grace);
  /** A capability over HTTP as a person; a refusal fails the test with its reason. */
  const ok = async (id: string, input: object, who: Headers) => {
    const answer = await capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  /** The same capability as Grace's assistant calls it over MCP. */
  const tool = async (id: string, input: object) => {
    const result = (await mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, assistant.headers)).body.result as { isError?: boolean; content: { text: string }[] };
    const text = result.content[0].text;
    return { refused: Boolean(result.isError), output: (() => { try { return JSON.parse(text); } catch { return text; } })() };
  };
  return { ada, grace, ok, tool, prefer };
}

async function finished(server: Server, id: string, who: Headers) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const task = (await server.capability("workspace.task.get", { id }, who)).body;
    if (["done", "failed", "cancelled"].includes(task.state)) return task;
    assert.ok(Date.now() < deadline, `Task ${id} stayed ${task.state}`);
    await wait(40);
  }
}

scenario("one workbook keeps one calculation context for readers of every language, over HTTP and MCP (GAT-19, GAT-21)", async (context, variables) => {
  const server = await accountsServer(context, variables);
  const { ada, grace, ok, tool, prefer } = await people(server);
  const book = await ok("office.document.create", { kind: "sheet", name: "Budget", rows: [["Item", "Cost", "Due"], ["Paper", 1.5, "=DATE(2026,1,2)"], ["Ink", 2.25, "=B2+B3"]] }, ada);
  await ok("drive.access.grant", { id: book.id, subject: { kind: "user", id: "grace" }, role: "editor" }, ada);

  // Grace's assistant reads first; the settings are still the owner's, Ada's, not the first reader's.
  const read = await tool("office.document.locale.get", { id: book.id });
  assert.equal(read.refused, false, JSON.stringify(read.output));
  const settings = read.output;
  assert.deepEqual([settings.contentLanguage, settings.calculationLocale, settings.calculationTimeZone, settings.dateSystem, settings.version, settings.origin],
    ["zh-CN", "de-DE", "Asia/Tokyo", "1900", 1, "owner"]);
  // What the installed engine does not apply yet is said, never pretended.
  assert.deepEqual(settings.engine.map((limit: { field: string }) => limit.field), ["calculationTimeZone", "calculationLocale", "contentDirection"]);
  assert.match(settings.engine[0].reason, /NOW\(\) and TODAY\(\)/);
  assert.deepEqual(await ok("office.document.locale.get", { id: book.id }, ada), settings);

  // Both recalculate through their own way in and read the same values, whatever their language and zone.
  const written = await tool("office.sheet.write", { id: book.id, cell: "B4", rows: [["=SUM(B2:B3)"]] });
  assert.equal(written.refused, false, JSON.stringify(written.output));
  const byAda = await ok("office.sheet.read", { id: book.id }, ada);
  const byGrace = (await tool("office.sheet.read", { id: book.id })).output;
  assert.deepEqual(byAda.values, byGrace.values);
  assert.deepEqual(byAda.formulas, byGrace.formulas);
  assert.equal(byAda.values[3][1], 3.75);
  assert.equal(byAda.values[1][2], 46024);

  // Ada travels and switches her interface: the document's settings, values and formulas do not move (GLB-006).
  await prefer(ada, "en-US", "en-GB", "UTC");
  assert.deepEqual(await ok("office.document.locale.get", { id: book.id }, ada), settings);
  const after = await ok("office.sheet.read", { id: book.id }, ada);
  assert.deepEqual([after.values, after.formulas], [byAda.values, byAda.formulas]);

  // Changing them is a command on the document: with the version read, by an editor, with an event.
  const stale = await server.capability("office.document.locale.update", { id: book.id, expectedVersion: 7, contentLanguage: "en-US" }, ada);
  assert.deepEqual([stale.status, stale.body.code], [409, "conflict"]);
  const zone = await server.capability("office.document.locale.update", { id: book.id, expectedVersion: 1, calculationTimeZone: "UTC" }, ada);
  assert.deepEqual([zone.status, zone.body.code], [501, "unsupported"]);
  const changed = await tool("office.document.locale.update", { id: book.id, expectedVersion: 1, contentLanguage: "en-us", calculationLocale: "fr-FR" });
  assert.equal(changed.refused, false, JSON.stringify(changed.output));
  assert.deepEqual([changed.output.contentLanguage, changed.output.calculationLocale, changed.output.calculationTimeZone, changed.output.version], ["en-US", "fr-FR", "Asia/Tokyo", 2]);
  assert.match((await tool("office.document.locale.update", { id: book.id, expectedVersion: 2, contentLanguage: "not a tag!" })).output, /not a BCP 47 language tag/);
  // Nothing in the workbook was rewritten.
  assert.deepEqual((await ok("office.sheet.read", { id: book.id }, ada)).values, byAda.values);
  const events = await ok("admin.event.list", { limit: 50 }, ada) as { type: string; subject?: string; data: Record<string, unknown> }[];
  const told = events.filter((event) => event.type === "office.document.locale.changed");
  assert.deepEqual(told.map((event) => [event.subject, event.data.version, event.data.changed]), [[book.id, 2, ["contentLanguage", "calculationLocale"]]]);

  // A viewer reads the settings and cannot change them.
  const viewed = await ok("office.document.create", { kind: "doc", name: "Notes" }, ada);
  await ok("drive.access.grant", { id: viewed.id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada);
  const doc = await ok("office.document.locale.get", { id: viewed.id }, grace);
  assert.deepEqual([doc.dateSystem, doc.engine.map((limit: { field: string }) => limit.field)], [null, ["contentDirection"]]);
  const refused = await server.capability("office.document.locale.update", { id: viewed.id, expectedVersion: 1, contentLanguage: "de-DE" }, grace);
  assert.equal(refused.status, 403);
});

scenario("a CSV with ambiguous dates, decimal commas, leading zeros and another encoding is previewed, answered and kept typed (GAT-20)", async (context, variables) => {
  const server = await accountsServer(context, variables);
  const { ada, ok, tool } = await people(server);
  // Windows-1252 bytes, semicolons and decimal commas, a code with a leading zero, and dates that read both ways.
  const csv = Buffer.from("Kunde;Code;Betrag;Datum\nMüller;00123;1,5;01/02/2026\nZoë;04567;2,25;03/04/2026\n", "latin1").toString("base64");
  const preview = await ok("office.sheet.import.preview", { data: csv }, ada);
  assert.deepEqual([preview.choices.encoding.value, preview.choices.encoding.source], ["windows-1252", "region"]);
  assert.deepEqual([preview.choices.delimiter.value, preview.choices.delimiter.source], [";", "detected"]);
  assert.deepEqual([preview.choices.decimalSeparator.value, preview.choices.decimalSeparator.source], [",", "detected"]);
  assert.deepEqual(preview.questions.map((question: { field: string }) => question.field), ["dateOrder"]);
  assert.deepEqual(preview.questions[0].readings, { DMY: ["2026-02-01", "2026-04-03"], MDY: ["2026-01-02", "2026-03-04"] });
  assert.equal(preview.rows[0][0].value, "Müller");

  // Unanswered, the import is refused and says what to answer, on both ways in.
  const open = await server.capability("office.sheet.import", { data: csv, name: "Kunden" }, ada);
  assert.deepEqual([open.status, open.body.code, open.body.detail.fields], [400, "invalid_input", ["dateOrder"]]);
  assert.match((await tool("office.sheet.import", { data: csv, name: "Kunden" })).output, /day first or month first/);

  const imported = await tool("office.sheet.import", { data: csv, name: "Kunden", dateOrder: "DMY" });
  assert.equal(imported.refused, false, JSON.stringify(imported.output));
  const { file, imported: record } = imported.output;
  assert.deepEqual([file.kind, file.name], ["sheet", "Kunden"]);
  assert.deepEqual(record.columns.map((column: { name: string; type: string }) => [column.name, column.type]), [["Kunde", "text"], ["Code", "text"], ["Betrag", "number"], ["Datum", "date"]]);
  const sheet = (await tool("office.sheet.read", { id: file.id })).output;
  assert.deepEqual(sheet.values.slice(1), [["Müller", "00123", 1.5, 46054], ["Zoë", "04567", 2.25, 46115]]);
  assert.equal(sheet.formulas, undefined);

  // The choices are kept with the spreadsheet, each with where it came from.
  const settings = (await tool("office.document.locale.get", { id: file.id })).output;
  assert.deepEqual(settings.imported.choices, { encoding: "windows-1252", delimiter: ";", quote: "\"", decimalSeparator: ",", thousandsSeparator: ".", dateOrder: "DMY", leadingZeros: "text", header: true });
  assert.deepEqual([settings.imported.sources.dateOrder, settings.imported.sources.encoding, settings.imported.sources.decimalSeparator], ["given", "region", "detected"]);
  const events = await ok("admin.event.list", { limit: 50 }, ada) as { type: string; data: Record<string, unknown> }[];
  assert.deepEqual(events.filter((event) => event.type === "office.sheet.imported").map((event) => event.data), [{ id: file.id, rows: 2, encoding: "windows-1252", delimiter: ";" }]);
});

scenario("an export keeps the context it was made with, traceable from the file it made (GAT-22)", async (context, variables) => {
  const server = await accountsServer(context, variables);
  const { ada, grace, ok, tool } = await people(server);
  const book = await ok("office.document.create", { kind: "sheet", name: "Plan", rows: [["Due"], ["=DATE(2026,1,2)"]] }, ada);
  await ok("drive.access.grant", { id: book.id, subject: { kind: "user", id: "grace" }, role: "editor" }, ada);
  const exportAs = async (who: Headers) => {
    const task = await finished(server, (await ok("office.document.export", { id: book.id }, who)).id, who);
    assert.equal(task.state, "done", JSON.stringify(task.error));
    return task.output as { id: string };
  };
  const byAda = await exportAs(ada);
  const byGrace = await exportAs(grace);
  const adaContext = await ok("office.export.get", { id: byAda.id }, ada);
  assert.deepEqual([adaContext.source, adaContext.kind, adaContext.format, adaContext.file, adaContext.uiLocale, adaContext.formatLocale, adaContext.timeZone],
    [book.id, "sheet", "xlsx", byAda.id, "zh-CN", "de-DE", "Asia/Tokyo"]);
  assert.deepEqual([adaContext.contentLanguage, adaContext.calculationLocale, adaContext.calculationTimeZone, adaContext.dateSystem, adaContext.template],
    ["zh-CN", "de-DE", "Asia/Tokyo", "1900", null]);
  assert.deepEqual(adaContext.converter, { name: "@univerjs-pro/exchange-node", version: "1.7.0-insiders.20261213-e3d4541" });
  assert.deepEqual(adaContext.exportedBy, { id: "ada", name: "ada" });
  assert.ok(typeof adaContext.revision === "number" && typeof adaContext.task === "string" && !Number.isNaN(Date.parse(adaContext.askedAt)));
  // Grace's export of the same revision names her language and zone, and the document's own settings unchanged.
  const graceContext = (await tool("office.export.get", { id: byGrace.id })).output;
  assert.deepEqual([graceContext.uiLocale, graceContext.timeZone, graceContext.calculationTimeZone, graceContext.revision, graceContext.exportedBy.id],
    ["en-US", "America/New_York", "Asia/Tokyo", adaContext.revision, "grace"]);
  // A file no export made has no record.
  assert.equal((await server.capability("office.export.get", { id: book.id }, ada)).status, 404);
});
