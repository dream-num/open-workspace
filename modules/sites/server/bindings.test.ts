import assert from "node:assert/strict";
import { test } from "node:test";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { WorkspaceFile } from "@open-workspace/core/files";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Documents } from "@open-workspace/server-core/documents";
import type { SiteAccessService } from "./access.ts";
import { bindingCapabilities } from "./binding.capabilities.ts";
import { bindings as makeBindings } from "./bindings.ts";
import { drafts as makeDrafts } from "./drafts.ts";
import { memorySites } from "./memory.ts";

/*
 * The rules of bound data on their own (bindings.ts), with a spreadsheet that is a table in memory behind the three
 * capabilities the module calls: whose permission is asked, what a request may name, what a record may set, and what
 * a download holds. With the real spreadsheet and both databases they are tested in apps/api/src/sites-bindings.test.ts.
 */

const person = (id: string): ExecutionContext => ({ workspace: "acme", actor: { id, name: id, kind: "person" }, channel: "http", requestId: `r-${id}`, scopes: ["read", "write"] });
const refusal = (code: string, message?: RegExp) => (error: unknown) => error instanceof WorkspaceError && error.code === code && (!message || message.test(error.message));

function world() {
  const sheet = { headers: ["Item", "Stock", "Since", "Sold out", "Cost"], rows: [["Pens", 40, 46000, false, 2], ["=cmd|' /C calc'!A0", 3, "2026-11-01", true, 9], ["Paper", 12, null, false, 4], [null, null, null, null, null]] as unknown[][] };
  let missing: string | undefined;
  /** What each person may do to the workbook, as Drive would answer. */
  const roles: Record<string, string[]> = { ada: ["read", "edit", "export"], eve: ["read", "edit", "export"], grace: ["read"], alan: [] };
  const calls: { id: string; input: Record<string, unknown>; actor: string; key?: string }[] = [];
  const kept = new Map<string, unknown>();
  const registry = {
    definitions: () => ["office.range.read", "office.range.append", "office.range.name", "office.sheet.read"].map((id) => ({ id }) as CapabilityDefinition),
    async execute(id: string, input: Record<string, unknown>, context: ExecutionContext) {
      calls.push({ id, input, actor: context.actor.id, ...(context.idempotencyKey ? { key: context.idempotencyKey } : {}) });
      // The spreadsheet's own tools ask again, as the caller they are given.
      const needed = id === "office.range.read" || id === "office.sheet.read" ? "read" : "edit";
      if (!roles[context.actor.id]?.includes(needed)) throw new WorkspaceError("not_found", "There is no file with that id.");
      if (id === "office.sheet.read") return { values: [sheet.headers] };
      if (id === "office.range.name") return { sheet: { id: "s1", name: "Stock" }, name: { id: "n1", name: "Bound_range_1" }, range: "A1:E5" };
      if (missing) return { state: "missing", missing };
      if (id === "office.range.read") return { state: "found", sheet: { id: "s1", name: "Stock" }, range: "A1:E5", headers: sheet.headers, rows: sheet.rows };
      const key = `${context.actor.id}:${context.idempotencyKey}`;
      if (kept.has(key)) return kept.get(key);
      const record = Object.fromEntries(sheet.headers.map((header) => [header, (input.stamp as string[] | undefined)?.includes(header) ? "2026-11-24T10:00:00.000Z" : (input.record as Record<string, unknown>)[header] ?? null]));
      sheet.rows.push(sheet.headers.map((header) => record[header]));
      const answer = { state: "appended", row: sheet.rows.length + 1, record };
      kept.set(key, answer);
      return answer;
    },
  } as unknown as CapabilityRegistry;
  const book = { id: "book", kind: "sheet", name: "Stock" } as WorkspaceFile;
  const documents = {
    find: async (caller: { user: string }, id: string) => id === "book" && roles[caller.user]?.includes("read") ? book : undefined,
    allowed: async (caller: { user: string }, id: string, action: string) => id === "book" && Boolean(roles[caller.user]?.includes(action)),
    entry: async (_workspace: string, id: string) => id === "book" ? book : undefined,
  } as unknown as Documents;
  // Everyone here sees the Site and may preview and edit its draft: what is tested is the workbook's side.
  const access = { view: async () => undefined, preview: async () => undefined, edit: async () => undefined } as unknown as SiteAccessService;
  const repository = memorySites();
  const drafts = makeDrafts({ repository });
  const bindings = makeBindings({ repository, drafts, access, documents, registry, limits: async () => ({ bytes: 1 << 20, files: 10 }) });
  return { bindings, drafts, repository, sheet, roles, calls, lose: (what: string | undefined) => { missing = what; } };
}

async function boundSite() {
  const made = world();
  const ada = person("ada");
  await made.drafts.change(ada, "site", 0, { files: [{ path: "index.html", content: "<h1>Stock</h1>" }] }, { bytes: 1024, files: 5 });
  const { binding, version } = await made.bindings.create(ada, "site", 1, {
    name: "stock", source: "book", target: { range: "A1:E5" }, operations: ["list", "append"], allow: { download: true },
    fields: [{ header: "Item", required: true }, { header: "Stock", type: "number" }, { header: "Since", type: "date", writable: false }, { header: "Sold out", type: "boolean" }, { header: "Cost", visible: false, writable: false }],
  });
  return { ...made, binding, version, ada };
}

test("a binding is kept by ids, made as the binder who may read the workbook, and never by a page's settings", async () => {
  const { bindings, drafts, binding, version, calls, ada, repository } = await boundSite();
  assert.deepEqual([binding.source, binding.sheet, binding.target], [{ workspace: "acme", type: "drive.file", id: "book" }, { id: "s1" }, { name: { id: "n1" } }]);
  assert.deepEqual(calls.map((call) => [call.id, call.actor]), [["office.sheet.read", "ada"], ["office.range.name", "ada"]], "the picked range is read first and named last, as the binder");
  // Whoever cannot read the workbook cannot bind it; whoever can only read it cannot bind it for writing; a refusal names nothing in the workbook.
  await assert.rejects(bindings.create(person("alan"), "site", version, { name: "mine", source: "book", sheet: "s1", target: { name: "n1" } }), refusal("forbidden", /needs permission to read/));
  await assert.rejects(bindings.create(person("grace"), "site", version, { name: "mine", source: "book", sheet: "s1", target: { name: "n1" }, operations: ["append"] }), refusal("forbidden", /only view it/));
  await assert.rejects(bindings.update(person("alan"), "site", version, "stock", { fields: [{ header: "Cost" }] }), refusal("forbidden"), "a binding is not widened without the workbook");
  assert.equal(calls.filter((call) => call.id === "office.range.name").length, 1, "a binding that is refused names nothing");
  for (const wrong of [{ fields: "all" }, { operations: "list" }, { target: { name: 7 } }, { name: 3 }, { fields: [null] }]) {
    await assert.rejects(bindings.create(ada, "site", version, { name: "other", source: "book", sheet: "s1", target: { name: "n1" }, ...wrong } as never), refusal("invalid_input"), JSON.stringify(wrong));
  }
  await assert.rejects(bindings.create(ada, "site", version, { name: "other", source: "book", sheet: "s1", target: { name: "n1" }, fields: [{ header: "Item", filledBy: "time", writable: true }], operations: ["append"] }), refusal("invalid_input", /filled by the server/));
  // The draft's own settings never carry bindings, whatever a caller puts there; a change of the page keeps them.
  const next = await drafts.change(ada, "site", version, { settings: { bindings: [], logo: null } as never, put: [{ path: "about.html", content: "x" }] }, { bytes: 1024, files: 5 });
  assert.deepEqual(next.settings.bindings?.map((kept) => kept.name), ["stock"]);
  assert.deepEqual((await repository.version("acme", "site", 1))?.settings.bindings, undefined, "a version before the binding has none");
});

test("a list answers the caller's own reading: visible fields only, typed, filtered, sorted and paged, and never past the binding", async () => {
  const { bindings, calls, lose } = await boundSite();
  const eve = person("eve");
  const all = await bindings.query(eve, "site", "stock", {}, 2);
  assert.deepEqual(all.fields.map((field) => field.header), ["Item", "Stock", "Since", "Sold out"]);
  assert.deepEqual(all.records, [
    { Item: "Pens", Stock: 40, Since: "2025-12-09", "Sold out": false }, { Item: "=cmd|' /C calc'!A0", Stock: 3, Since: "2026-11-01", "Sold out": true }, { Item: "Paper", Stock: 12, Since: null, "Sold out": false },
  ], "empty rows are left out, a date kept as a number is shown as its date, and the hidden column is not there");
  assert.deepEqual(calls.at(-1), { id: "office.range.read", input: { id: "book", sheet: "s1", name: "n1" }, actor: "eve" }, "the spreadsheet is asked as the visitor, by ids");
  const paged = await bindings.query(eve, "site", "stock", { fields: ["Item"], sort: { field: "Stock", direction: "descending" }, filters: [{ field: "Stock", operator: "below", value: 40 }], page: 2, pageSize: 1 }, 2);
  assert.deepEqual([paged.records, paged.total, paged.page], [[{ Item: "=cmd|' /C calc'!A0" }], 2, 2]);
  assert.deepEqual((await bindings.query(eve, "site", "stock", { filters: [{ field: "Item", operator: "contains", value: "PA" }, { field: "Sold out", operator: "equals", value: false }] }, 2)).records.map((record) => record.Item), ["Paper"]);
  // A field the binding does not show is refused before the sheet is read, wherever the request names it.
  const before = calls.length;
  for (const outside of [{ fields: ["Cost"] }, { sort: { field: "Cost" } }, { filters: [{ field: "Cost", operator: "above" as const, value: 1 }] }, { fields: ["Nowhere"] }]) {
    await assert.rejects(bindings.query(eve, "site", "stock", outside, 2), refusal("forbidden", /not a field this binding shows/));
  }
  assert.equal(calls.length, before, "nothing was read for them");
  // Someone without the workbook gets the same refusal whether Drive or the spreadsheet says no, and it names no file.
  await assert.rejects(bindings.query(person("alan"), "site", "stock", {}, 2), (error: unknown) => refusal("forbidden", /has not been shared with you/)(error) && !/book|Stock/.test((error as Error).message));
  assert.equal(calls.length, before, "and the spreadsheet is not asked on their behalf");
  // What it points at is gone: a refusal that says so, never rows.
  lose("name");
  await assert.rejects(bindings.query(eve, "site", "stock", {}, 2), refusal("precondition_failed", /unavailable/));
  assert.deepEqual((await bindings.validate(eve, "site", 2)).bindings.map((state) => [state.state, state.problem]), [["repair", "name"]]);
  assert.deepEqual((await bindings.validate(person("alan"), "site", 2)).bindings.map((state) => state.state), ["unknown"], "someone who cannot read the workbook is not told how it stands");
  lose(undefined);
  assert.deepEqual((await bindings.views(person("grace"), "site", 2))[0].access, { read: true, append: false, download: false, reasons: {
    append: "Adding a record here needs permission to edit the sheet it is kept in, which you have not been given. Ask the sheet's owner to let you edit it. Access to this one form alone cannot be given yet.",
    download: "The owner of the sheet does not allow copies of it to be taken.",
  } });
});

test("a form adds one record under its submission's key, with only what a form may set", async () => {
  const { bindings, sheet, calls, roles } = await boundSite();
  const eve = person("eve");
  const rows = sheet.rows.length;
  const saved = await bindings.append(eve, "site", "stock", { Item: "Ink", Stock: "7", "Sold out": "false" }, "submission-1", 2);
  assert.deepEqual(saved, { binding: saved.binding, submission: "submission-1", state: "saved", record: { Item: "Ink", Stock: 7, Since: null, "Sold out": false } });
  assert.deepEqual(calls.at(-1), {
    id: "office.range.append", actor: "eve", key: `sites.binding:site:${saved.binding}:submission-1`, input: { id: "book", sheet: "s1", name: "n1", record: { Item: "Ink", Stock: 7, "Sold out": false } },
  });
  assert.deepEqual(await bindings.append(eve, "site", "stock", { Item: "Ink", Stock: "7", "Sold out": "false" }, "submission-1", 2), saved);
  assert.equal(sheet.rows.length, rows + 1, "sent twice, added once");
  const before = calls.length;
  for (const [values, code, message] of [
    [{ Stock: 1 }, "invalid_input", /Item is required/], [{ Item: "x", Cost: 1 }, "forbidden", /Cost is not a field a form may set/], [{ Item: "x", Since: "2026-01-01" }, "forbidden", /Since is not a field a form may set/],
    [{ Item: "x", Elsewhere: 1 }, "forbidden", /not a field of this binding/], [{ Item: "x", Stock: "plenty" }, "invalid_input", /Stock is a number/], [{ Item: 5 }, "invalid_input", /Item is text/],
    [{ Item: "x", "Sold out": "perhaps" }, "invalid_input", /true or false/],
  ] as const) {
    await assert.rejects(bindings.append(eve, "site", "stock", values, "submission-2", 2), refusal(code, message), JSON.stringify(values));
  }
  await assert.rejects(bindings.append(eve, "site", "stock", { Item: "x" }, "no", 2), refusal("invalid_input", /submission/));
  await assert.rejects(bindings.append(person("grace"), "site", "stock", { Item: "x" }, "submission-3", 2), refusal("forbidden", /needs permission to edit the sheet/));
  await assert.rejects(bindings.append(person("alan"), "site", "stock", { Item: "x" }, "submission-4", 2), refusal("forbidden", /has not been shared with you/));
  // Permission is asked before the key is looked at: the record once answered is not answered to someone who may no longer edit.
  roles.eve = ["read"];
  await assert.rejects(bindings.append(eve, "site", "stock", { Item: "Ink", Stock: "7", "Sold out": "false" }, "submission-1", 2), refusal("forbidden"));
  assert.equal(calls.length, before, "nothing refused reached the spreadsheet");
  assert.equal(sheet.rows.length, rows + 1);
});

test("a download is checked apart from viewing, and holds the visible fields as text a spreadsheet will not run", async () => {
  const { bindings, roles, ada, version } = await boundSite();
  const download = bindingCapabilities({ bindings }).find(({ definition }) => definition.id === "sites.binding.export");
  assert.equal(download?.definition.kind, "query");
  assert.deepEqual(download.definition.acts, [{ act: "export", resource: "sites.binding" }]);
  const file = await bindings.exported(person("eve"), "site", "stock", { filters: [{ field: "Stock", operator: "below", value: 40 }] }, 2);
  assert.deepEqual([file.filename, file.scope, file.records, file.fields], ["stock.csv", "filtered", 2, ["Item", "Stock", "Since", "Sold out"]]);
  assert.equal(file.content, "Item,Stock,Since,Sold out\r\n'=cmd|' /C calc'!A0,3,2026-11-01,true\r\nPaper,12,,false\r\n");
  assert.equal((await bindings.exported(person("eve"), "site", "stock", {}, 2)).scope, "all");
  await assert.rejects(bindings.exported(person("eve"), "site", "stock", { fields: ["Cost"] }, 2), refusal("forbidden"));
  await assert.rejects(bindings.exported(person("grace"), "site", "stock", {}, 2), refusal("forbidden", /does not allow copies/), "reading is not taking a copy");
  await assert.rejects(bindings.exported(person("alan"), "site", "stock", {}, 2), refusal("forbidden", /has not been shared/));
  roles.grace = ["read", "export"];
  assert.equal((await bindings.exported(person("grace"), "site", "stock", {}, 2)).records, 3);
  const closed = await bindings.update(ada, "site", version, "stock", { allow: { download: false } });
  await assert.rejects(bindings.exported(ada, "site", "stock", {}, closed.version), refusal("forbidden", /not offered/), "a binding that offers no download offers none to its owner either");
});
