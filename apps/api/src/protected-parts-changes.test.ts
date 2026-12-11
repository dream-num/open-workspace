import assert from "node:assert/strict";
import { test } from "node:test";
import { RevertRevisionMutation } from "@univerjs-pro/collaboration";
import { UniverType } from "@univerjs/protocol";
import { routes } from "@open-workspace/core/api";
import { world } from "./protected-parts.testing.ts";
import type { Headers } from "./testing.ts";

/*
 * The collaboration service refuses a change that touches a protected part of a document for someone without the grant
 * (PP1, decision 0095), whatever change it is and however it was made: each is submitted here as an editor's page
 * submits it, without the page that would not offer it. What an editor does around a part goes on.
 */

const SHEET = UniverType.UNIVER_SHEET;
const rows = (startRow: number, endRow: number) => ({ startRow, endRow, startColumn: 0, endColumn: 19, rangeType: 1 });

for (const engine of ["sqlite", "postgres"] as const) {
  test(`PP1 on ${engine}: no change of a workbook gets around a protected range, and work around it goes on`, async (context) => {
    const { capability, call, submit, tool, app, ada, bob, cleo, sheet } = await world(context, engine);
    const id = sheet.id;
    assert.equal((await capability("office.sheet.write", { id, cell: "A5", rows: [[1, "=A20+1"], [2, 3]] }, ada)).status, 200);
    assert.equal((await capability("office.sheet.write", { id, cell: "A20", rows: [[9]] }, ada)).status, 200);
    const beside = await capability("office.sheet.reshape", { id, change: "add_sheet", name: "Notes" }, ada);
    assert.equal(beside.status, 200, JSON.stringify(beside.body));
    const unprotected = (await call("POST", `/workspace-api/files/${id}/unit`, {}, ada)).body.revision as number;
    const made = await capability("office.part.protect", { file: id, sheet: "Sheet1", range: "A5:B6", name: "Totals" }, ada);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const part = made.body.id as string;
    const where = async () => (await capability("office.part.list", { file: id }, ada)).body.parts.map((entry: { where?: { ranges: string[] } }) => entry.where?.ranges).flat();
    const s1 = "sheet-1";
    const on = { unitId: id, subUnitId: s1 };
    const block = (startRow: number, endRow: number) => ({ startRow, endRow, startColumn: 0, endColumn: 1, rangeType: 0 });
    /** The rule as the document holds it, which every editor of the page reads. */
    const ruleOf = async () => {
      const { snapshot } = (await call("GET", `/workspace-api/files/${id}/content`, undefined, ada)).body.resources ? { snapshot: (await call("GET", `/workspace-api/files/${id}/content`, undefined, ada)).body } : { snapshot: undefined };
      return (JSON.parse(snapshot?.resources.find((entry: { name: string }) => entry.name === "SHEET_RANGE_PROTECTION_PLUGIN")?.data ?? "{}")[s1] ?? [])[0] as { id: string; permissionId: string } | undefined;
    };
    let rule: Awaited<ReturnType<typeof ruleOf>>;
    for (let tries = 0; tries < 100 && !rule; tries++) { await new Promise((resolve) => setTimeout(resolve, 100)); rule = await ruleOf(); }
    assert.equal(rule?.permissionId, part);
    const refused = async (what: string, mutations: { id: string; params: unknown }[], who: Headers = bob) => {
      const answer = await submit(who, id, SHEET, mutations);
      assert.match(answer ?? "applied", /protect/, what);
    };
    const applied = async (what: string, mutations: { id: string; params: unknown }[], who: Headers = bob) => assert.equal(await submit(who, id, SHEET, mutations), undefined, what);
    const set = (cellValue: object, sheetId = s1) => ({ id: "sheet.mutation.set-range-values", params: { unitId: id, subUnitId: sheetId, cellValue } });
    const insert = (startRow: number, count = 1) => ({ id: "sheet.mutation.insert-row", params: { ...on, range: rows(startRow, startRow + count - 1) } });
    const unbind = { id: "sheet.mutation.delete-range-protection", params: { ...on, ruleIds: [rule!.id] } };
    const bind = (ranges: object[], permissionId = part, ruleId = rule!.id) => ({ id: "sheet.mutation.add-range-protection", params: { ...on, rules: [{ ...rule, ranges, permissionId, id: ruleId }] } });

    /* Inside it, whatever says so. */
    await refused("a value", [set({ 4: { 0: { v: 5 } } })]);
    await refused("rows put into it", [insert(5)]);
    await refused("its rows taken out", [{ id: "sheet.mutation.remove-rows", params: { ...on, range: rows(4, 4) } }]);
    await refused("its rows moved away", [{ id: "sheet.mutation.move-rows", params: { ...on, sourceRange: rows(4, 4), targetRange: rows(30, 30) } }]);
    await refused("its cells cut", [{ id: "sheet.mutation.move-range", params: { unitId: id, fromRange: block(4, 4), toRange: block(30, 30), from: { subUnitId: s1, value: { 4: { 0: null } } }, to: { subUnitId: s1, value: { 30: { 0: { v: 1 } } } } } }]);
    await refused("a formula of its own in the change that moves it", [insert(1), set({ 5: { 1: { f: "=A21+2", si: null } } })]);
    await refused("its sheet deleted", [{ id: "sheet.mutation.remove-sheet", params: { ...on, subUnitName: "Sheet1" } }]);
    await refused("its sheet deleted with the protection first", [unbind, { id: "sheet.mutation.remove-sheet", params: { ...on, subUnitName: "Sheet1" } }]);
    /* The protection itself. */
    await refused("the protection deleted", [unbind]);
    await refused("the protection deleted and made again elsewhere", [unbind, bind([block(60, 61)])]);
    await refused("the protection moved", [{ id: "sheet.mutation.set-range-protection", params: { ...on, ruleId: rule!.id, rule: { ...rule, ranges: [block(60, 61)] } } }]);
    await refused("the protection given another part", [{ id: "sheet.mutation.set-range-protection", params: { ...on, ruleId: rule!.id, rule: { ...rule, permissionId: "another" } } }]);
    await refused("a protection nobody made", [bind([block(60, 61)], "invented", "other")]);
    await refused("the part bound in a second place", [bind([block(60, 61)], part, "other")]);
    await refused("what it covers changed by a manager it does not name, the protection deleted after", [set({ 4: { 0: { v: 5 } } }), unbind], cleo);
    await refused("a version from before it put back", [{ id: RevertRevisionMutation.id, params: { unitId: id, revision: unprotected } }]);
    assert.deepEqual(await where(), ["A5:B6"]);
    /* A program's ways: a person's assistant over MCP, and a script of the Facade. */
    const assistant = await app("Bob's assistant", bob, "read write");
    assert.equal((await tool("office.sheet.write", { id, cell: "B5", rows: [[1]] }, assistant.headers)).refused, true);

    /* Around it: rows above push it down, with the formulas inside it following their cells; rows below change them too. */
    await applied("rows above it", [insert(1, 2), set({ 4: { 1: { f: null, si: null } }, 6: { 1: { f: "=A22+1", si: null } } })]);
    assert.deepEqual(await where(), ["A7:B8"]);
    await applied("a row between it and what it adds up", [insert(12), set({ 6: { 1: { f: "=A23+1", si: null } } })]);
    await applied("a value beside it", [set({ 6: { 3: { v: "Checked" } } })]);
    await applied("the sheet renamed", [{ id: "sheet.mutation.set-worksheet-name", params: { ...on, name: "Budget 2027" } }]);
    /* Its owner changes it, and a part that goes with its rows is out of effect. */
    await applied("rows put into it by the owner", [insert(7), { id: "sheet.mutation.set-range-protection", params: { ...on, ruleId: rule!.id, rule: { ...rule, ranges: [block(6, 8)] } } }], ada);
    assert.deepEqual(await where(), ["A7:B9"]);
    await applied("the protection moved by a manager of the file", [{ id: "sheet.mutation.set-range-protection", params: { ...on, ruleId: rule!.id, rule: { ...rule, ranges: [block(6, 9)] } } }], cleo);
    await applied("a version from before it put back by the owner", [{ id: RevertRevisionMutation.id, params: { unitId: id, revision: unprotected } }], ada);
    assert.deepEqual((await capability("office.part.list", { file: id }, ada)).body, { parts: [] });
    await applied("a value where it was", [set({ 4: { 0: { v: 5 } } })]);
  });
}

/** One editor each: what is protected in it, a change of it that is refused, and one beside it that goes on. */
const editors: Record<string, { kind: string; seed: [string, object]; find(read: any): object; inside(read: any): [string, object]; beside(read: any): [string, object]; gone?(read: any): [string, object] }> = {
  "a paragraph of a document": {
    kind: "doc", seed: ["office.doc.write", { text: "Agreed terms\nOpen questions" }],
    find: () => ({ kind: "doc.paragraph", id: "1" }),
    inside: () => ["office.doc.write", { mode: "replace", text: "Other terms" }],
    beside: () => ["office.doc.write", { text: "One more question" }],
  },
  "a section of a document": {
    kind: "doc", seed: ["office.doc.write", { text: "Agreed terms" }],
    find: () => ({ kind: "doc.section", id: "1" }),
    inside: () => ["office.doc.write", { text: "One more term" }],
    beside: () => ["office.doc.read", {}],
  },
  "a slide of a presentation": {
    kind: "slide", seed: ["office.slide.add", { slides: [{ title: "Results", body: "Up" }, { title: "Plans", body: "More" }] }],
    find: (read) => ({ kind: "slide.page", id: read.slides.at(-2).id }),
    inside: (read) => ["office.slide.change", { change: "set_title", slide: read.slides.at(-2).id, text: "Losses" }],
    beside: (read) => ["office.slide.change", { change: "set_title", slide: read.slides.at(-1).id, text: "Other plans" }],
    gone: (read) => ["office.slide.change", { change: "delete", slide: read.slides.at(-2).id }],
  },
  "an element of a slide": {
    kind: "slide", seed: ["office.slide.add", { slides: [{ title: "Results", body: "Up" }, { title: "Plans", body: "More" }] }],
    find: (read) => ({ kind: "slide.element", id: read.slides.at(-2).elements[0].id }),
    inside: (read) => ["office.slide.change", { change: "set_text", slide: read.slides.at(-2).id, element: read.slides.at(-2).elements[0].id, text: "Losses" }],
    beside: (read) => ["office.slide.change", { change: "set_text", slide: read.slides.at(-2).id, element: read.slides.at(-2).elements[1].id, text: "Down" }],
    gone: (read) => ["office.slide.change", { change: "delete", slide: read.slides.at(-2).id }],
  },
  "a record of a smart table": {
    kind: "base", seed: ["office.base.write", { records: [{ values: { Name: "First" } }, { values: { Name: "Second" } }] }],
    find: (read) => ({ kind: "base.record", id: read.records[0].id }),
    inside: (read) => ["office.base.write", { records: [{ id: read.records[0].id, values: { Name: "Changed" } }] }],
    beside: (read) => ["office.base.write", { records: [{ id: read.records[1].id, values: { Name: "Changed" } }, { values: { Name: "Third" } }] }],
    gone: (read) => ["office.base.write", { delete: [read.records[0].id] }],
  },
  "an element of a whiteboard": {
    kind: "board", seed: ["office.board.add", { items: [{ type: "sticky", text: "Agreed" }, { type: "sticky", text: "Open" }] }],
    find: (read) => ({ kind: "board.element", id: read.elements[0].id }),
    inside: (read) => ["office.board.change", { change: "set_text", element: read.elements[0].id, text: "Not agreed" }],
    beside: (read) => ["office.board.change", { change: "set_text", element: read.elements[1].id, text: "Closed" }],
    gone: (read) => ["office.board.change", { change: "delete", element: read.elements[0].id }],
  },
};

for (const engine of ["sqlite", "postgres"] as const) {
  test(`PP1 on ${engine}: every editor that can protect a part of its document keeps it from whom it does not name`, async (context) => {
    const { call, capability, tool, app, ada, bob } = await world(context, engine);
    const assistant = await app("Bob's assistant", bob, "read write");
    for (const [what, given] of Object.entries(editors)) {
      const made = await call("POST", routes.files, { kind: given.kind, name: what, parentId: null }, ada);
      assert.equal(made.status, 201, JSON.stringify(made.body));
      const id = made.body.id as string;
      assert.equal((await capability("drive.access.grant", { id, subject: { kind: "user", id: "bob" }, role: "editor" }, ada)).status, 200);
      const run = ([name, input]: [string, object], who: Headers) => capability(name, { id, ...input }, who);
      const seeded = await run(given.seed, ada);
      assert.equal(seeded.status, 200, `${what}: ${JSON.stringify(seeded.body)}`);
      const read = (await run([`office.${given.kind}.read`, {}], ada)).body;
      const part = await capability("office.part.protect", { file: id, object: given.find(read), name: "Agreed" }, ada);
      assert.equal(part.status, 200, `${what}: ${JSON.stringify(part.body)}`);
      for (const change of [given.inside(read), ...(given.gone ? [given.gone(read)] : [])]) {
        const refused = await run(change, bob);
        assert.equal(refused.status, 403, `${what}, ${JSON.stringify(change)}: ${JSON.stringify(refused.body)}`);
        assert.match(refused.body.message, /"Agreed" is protected/);
      }
      const [name, input] = given.inside(read);
      assert.match((await tool(name, { id, ...input }, assistant.headers)).text, /is protected/, what);
      const beside = await run(given.beside(read), bob);
      assert.equal(beside.status, 200, `beside ${what}: ${JSON.stringify(beside.body)}`);
      // Named over MCP by the owner's assistant or on the page alike, he changes it.
      assert.equal((await capability("office.part.grant", { file: id, part: part.body.id, subject: { kind: "user", id: "bob" } }, ada)).status, 200);
      const named = await run(given.inside(read), bob);
      assert.equal(named.status, 200, `${what}, named: ${JSON.stringify(named.body)}`);
    }
  });
}
