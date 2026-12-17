import assert from "node:assert/strict";
import { test } from "node:test";
import { UnitAction, UniverType } from "@univerjs/protocol";
import type { AccessReviewResourceEntry } from "@open-workspace/core/access-review";
import { routes } from "@open-workspace/core/api";
import type { AuditRecord } from "@open-workspace/server-core/audit";
import { world } from "./protected-parts.testing.ts";
import type { Headers } from "./testing.ts";

/*
 * What a document's protections are worth outside its editor (PP1, decision 0095): those a document had before the
 * workspace kept its parts, content replaced as a whole, changes held in a worktree, every way a whole copy leaves the
 * file, and moves that give the file to others. And what the audit says of a protection changed inside the document.
 */

const SHEET = UniverType.UNIVER_SHEET;
/** A workbook as the SDK keeps one that was protected in a page with nobody to ask: a range, a sheet, and the page's own store of them. */
const protectedBook = (id: string) => ({
  id, name: "Plan", appVersion: "1.6.0", locale: "enUS", styles: {}, sheetOrder: ["s1", "s2"],
  sheets: {
    s1: { id: "s1", name: "Plan", rowCount: 100, columnCount: 20, cellData: { 4: { 0: { v: 100 } } } },
    s2: { id: "s2", name: "Rates", rowCount: 100, columnCount: 20, cellData: { 0: { 0: { v: 3 } } } },
  },
  resources: [
    { name: "SHEET_RANGE_PROTECTION_PLUGIN", data: JSON.stringify({ s1: [{ ranges: [{ startRow: 4, endRow: 6, startColumn: 0, endColumn: 1, rangeType: 0 }], permissionId: "old-range", id: "r1", unitType: 3, unitId: "elsewhere", subUnitId: "s1", description: "Totals", viewState: "othersCanView", editState: "onlyMe" }] }) },
    { name: "SHEET_WORKSHEET_PROTECTION_PLUGIN", data: JSON.stringify({ elsewhere: [{ permissionId: "old-sheet", unitType: 2, unitId: "elsewhere", subUnitId: "s2", viewState: "othersCanView", editState: "onlyMe" }] }) },
    { name: "SHEET_AuthzIoMockService_PLUGIN", data: JSON.stringify([]) },
  ],
});

for (const engine of ["sqlite", "postgres"] as const) {
  test(`PP1 on ${engine}: a document protected before its parts were kept here keeps its protections, and its content is not replaced around them`, async (context) => {
    const { capability, call, database, ada, bob } = await world(context, engine);
    const made = (await call("POST", routes.files, { kind: "sheet", name: "Plan", parentId: null }, ada)).body;
    const id = made.id as string;
    assert.equal((await call("PUT", routes.fileContent(id), { content: protectedBook(id), preview: "Plan" }, ada)).status, 200);
    assert.equal((await capability("drive.access.grant", { id, subject: { kind: "user", id: "bob" }, role: "editor" }, ada)).status, 200);
    // Nobody opened it yet: an editor neither copies it nor saves other content over it.
    const copied = await capability("drive.file.copy", { id, name: "Bob's copy" }, bob);
    assert.equal(copied.status, 403, JSON.stringify(copied.body));
    assert.match(copied.body.message, /"Totals"/);
    const replaced = await call("PUT", routes.fileContent(id), { content: { ...protectedBook(id), resources: [] }, preview: "Plan" }, bob);
    assert.equal(replaced.status, 403, JSON.stringify(replaced.body));
    // Its protections became parts of the file, its owner's: named on nobody, so the owner alone changes what they cover.
    const listed = async () => (await capability("office.part.list", { file: id }, ada)).body.parts as { id: string; kind: string; name: string; createdBy: string; where: object; people: unknown[] }[];
    const parts = await listed();
    assert.deepEqual(parts.map(({ kind, name, createdBy, where, people }) => [kind, name, createdBy, where, people]).sort(), [
      ["sheet", "", "ada", { sheet: "Rates" }, []], ["sheet.range", "Totals", "ada", { sheet: "Plan", ranges: ["A5:B7"] }, []],
    ]);
    const write = (who: Headers, sheet: string, cell: string) => capability("office.sheet.write", { id, sheet, cell, rows: [[7]] }, who);
    for (const [sheet, cell] of [["Plan", "A5"], ["Rates", "D9"]]) assert.equal((await write(bob, sheet, cell)).status, 403, sheet);
    assert.equal((await capability("office.sheet.reshape", { id, change: "rename_sheet", sheet: "Rates", name: "Other" }, bob)).status, 403);
    assert.equal((await write(bob, "Plan", "D5")).status, 200);
    assert.equal((await write(ada, "Plan", "A5")).status, 200);

    // A document whose unit is older than the parts: its content says what is protected, and that is kept again.
    const older = (await call("POST", routes.files, { kind: "sheet", name: "Older", parentId: null }, ada)).body.id as string;
    assert.equal((await call("PUT", routes.fileContent(older), { content: protectedBook(older), preview: "Plan" }, ada)).status, 200);
    assert.equal((await call("POST", routes.fileUnit(older), {}, ada)).status, 200);
    assert.equal((await capability("drive.access.grant", { id: older, subject: { kind: "user", id: "bob" }, role: "editor" }, ada)).status, 200);
    const kept = await database.access.partsUnder("default", "office.part", [older]);
    assert.equal(kept.length, 2);
    await database.access.forgetParts("default", "office.part", kept.map((part) => part.id));
    assert.equal((await capability("office.sheet.write", { id: older, sheet: "Plan", cell: "A5", rows: [[7]] }, bob)).status, 403);
    assert.deepEqual((await database.access.partsUnder("default", "office.part", [older])).map((part) => [part.id, part.createdBy]).sort(), kept.map((part) => [part.id, "ada"]).sort());

    // Losing the file loses its parts.
    assert.equal((await capability("drive.file.trash", { id: older }, ada)).status, 200);
    assert.equal((await call("DELETE", routes.file(older), undefined, ada)).status < 300, true);
    assert.deepEqual(await database.access.partsUnder("default", "office.part", [older]), []);
  });

  test(`PP1 on ${engine}: a whole copy leaves by no way for whoever does not pass every part`, async (context) => {
    const { capability, call, person, ada, bob, cleo, sheet, allowed } = await world(context, engine);
    const made = await capability("office.part.protect", { file: sheet.id, range: "A1:B2", name: "Totals" }, ada);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const refused = async (what: string, answer: Promise<{ status: number; body: any }>) => {
      const { status, body } = await answer;
      assert.equal(status, 403, `${what}: ${JSON.stringify(body)}`);
      assert.match(body.message, /"Totals"/, what);
      assert.deepEqual(body.hintCapabilities ?? body.hint, body.hintCapabilities ? ["office.part.request"] : body.hint, what);
    };
    // A manager of the file is kept from it as an editor is: managing a protection is not passing it.
    for (const who of [bob, cleo]) {
      await refused("a copy", capability("drive.file.copy", { id: sheet.id, name: "Mine" }, who));
      for (const format of ["xlsx", "pdf"]) await refused(`a ${format} export`, (async () => {
        const queued = await capability("office.document.export", { id: sheet.id, format }, who);
        for (let tries = 0; tries < 300; tries++) {
          const task = (await capability("workspace.task.get", { id: queued.body.id }, who)).body;
          if (task.state === "failed") return { status: task.error.code === "forbidden" ? 403 : 500, body: task.error };
          assert.notEqual(task.state, "done");
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return queued;
      })());
    }
    const olga = await person("olga", "owner");
    assert.equal((await capability("drive.access.grant", { id: sheet.id, subject: { kind: "user", id: "olga" }, role: "editor" }, ada)).status, 200);
    await refused("an organization's template", capability("office.template.org.publish", { title: "Budget", sourceFileId: sheet.id }, olga));
    // Reading, printing and copying a selection go on: every reader has the whole of it. The menus offer a copy and an
    // export too, so that whoever tries is told which part keeps them from it and whom to ask.
    assert.deepEqual(await allowed(bob, sheet.id, [UnitAction.View, UnitAction.Print, UnitAction.Copy, UnitAction.Duplicate, UnitAction.Export]), { View: true, Print: true, Copy: true, Duplicate: true, Export: true });

    // In a shared drive nobody owns the file: its parts let through whom they name.
    const drive = await capability("drive.drive.create", { name: "Finance" }, ada);
    assert.equal(drive.status, 200, JSON.stringify(drive.body));
    assert.equal((await capability("drive.drive.member.add", { id: drive.body.id, userId: "bob", role: "contentManager" }, ada)).status, 200);
    const shared = (await call("POST", routes.files, { kind: "sheet", name: "Shared budget", parentId: drive.body.id }, ada)).body.id as string;
    const inDrive = await capability("office.part.protect", { file: shared, range: "A1:B2", name: "Totals" }, ada);
    assert.equal(inDrive.status, 200, JSON.stringify(inDrive.body));
    assert.equal((await capability("office.sheet.write", { id: shared, cell: "A1", rows: [[1]] }, bob)).status, 403);
    assert.equal((await capability("office.sheet.write", { id: shared, cell: "A1", rows: [[1]] }, ada)).status, 200, "it is its maker's");
    // "Why can or cannot" answers for the part, and the access review shows whom it names, what it is and what it is inside.
    const why = await capability("office.part.explain", { file: shared, part: inDrive.body.id }, bob);
    assert.equal(why.status, 200, JSON.stringify(why.body));
    assert.equal(why.body.passes, false);
    assert.deepEqual([why.body.actions.edit.allowed, why.body.actions.edit.limitedBy?.kind], [false, "part"], JSON.stringify(why.body));
    const reviewed = (await capability("authorization.review.byPerson", { userId: "ada", resourceType: "office.part" }, olga)).body;
    // The owner reaches the original part too, even without an explicit grant.
    const parts = new Map<string, AccessReviewResourceEntry>(
      reviewed.entries.map((entry: AccessReviewResourceEntry) => [entry.resource.id, entry]),
    );
    assert.equal(reviewed.entries.length, 2);
    assert.deepEqual(parts.get(inDrive.body.id)?.resource, { type: "office.part", id: inDrive.body.id, part: { name: "Totals", parent: { type: "drive.file", id: shared } } });
    assert.deepEqual(parts.get(made.body.id)?.resource, { type: "office.part", id: made.body.id, part: { name: "Totals", parent: { type: "drive.file", id: sheet.id } } });
    assert.equal(parts.get(made.body.id)?.owner, true);
    assert.equal(parts.get(made.body.id)?.actions?.edit?.allowed, true);
    // Asked for, the request reaches who protected the part and the drive's managers.
    const asked = await capability("office.part.request", { file: shared, part: inDrive.body.id }, bob);
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    const waiting = await capability("workspace.request.get", { id: asked.body.request.id }, ada);
    assert.equal(waiting.status, 200, JSON.stringify(waiting.body));
    assert.deepEqual(waiting.body.deciders.map((decider: { kind: string }) => decider.kind).sort(), ["managers", "person"]);
    assert.equal((await capability("workspace.request.decide", { id: asked.body.request.id, decision: "approve" }, ada)).status, 200);
    assert.equal((await capability("office.sheet.write", { id: shared, cell: "A1", rows: [[2]] }, bob)).status, 200);
  });

  test(`PP1 on ${engine}: a change held for review is merged only by who may make it, and a protection changed in the document is in the audit`, async (context) => {
    const { capability, sdk, submit, app, person, ada, bob, cleo, sheet } = await world(context, engine);
    const id = sheet.id;
    const olga = await person("olga", "owner");
    const made = await capability("office.part.protect", { file: id, range: "A1:B2", name: "Totals" }, ada);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const part = made.body.id as string;
    assert.equal((await capability("admin.setting.change", { key: "features.worktree.enabled", value: true, expectedVersion: 0 }, olga)).status, 200);
    assert.equal((await capability("office.review.update", { id, expectedVersion: 0, enabled: true }, ada)).status, 200);
    // Bob's assistant writes into the part: the change waits in a worktree, and merging it is a change of the document by
    // whoever merges it. Cleo manages the file and may merge, but not into a part she does not pass.
    const assistant = await app("Bob's assistant", bob, "read write");
    const held = await capability("office.sheet.write", { id, cell: "A1", rows: [[5]] }, assistant.headers);
    const [draft] = (await capability("office.worktree.list", { id }, cleo)).body as { id: string }[];
    assert.ok(draft, JSON.stringify(held.body));
    const values = async () => (await capability("office.sheet.read", { id, range: "A1:A1" }, ada)).body.values;
    assert.equal((await capability("office.worktree.submit", { id, worktree: draft.id }, assistant.headers)).status, 200);
    const merged = await capability("office.worktree.merge", { id, worktree: draft.id }, cleo);
    assert.notEqual(merged.status, 200, JSON.stringify(merged.body));
    assert.match(merged.body.message, /"Totals" is protected/);
    assert.notDeepEqual(await values(), [[5]]);
    const byOwner = await capability("office.worktree.merge", { id, worktree: draft.id }, ada);
    assert.equal(byOwner.status, 200, JSON.stringify(byOwner.body));
    assert.deepEqual(await values(), [[5]]);

    // Taken out in the page, as its panel or an undo does, the protection's end is recorded as the capability it is.
    const { snapshot, changesets } = (await sdk("GET", `/universer-api/snapshot/${SHEET}/unit/${id}/rev/0`, ada)).body;
    const ruleId = /\\+"id\\+":\\+"([^"\\]+)\\+",\\+"unitType/.exec(JSON.stringify([snapshot, changesets]))?.[1];
    assert.ok(ruleId, JSON.stringify(changesets).slice(0, 2000));
    assert.equal(await submit(cleo, id, SHEET, [{ id: "sheet.mutation.delete-range-protection", params: { unitId: id, subUnitId: "sheet-1", ruleIds: [ruleId] } }]), undefined);
    assert.deepEqual((await capability("office.part.list", { file: id }, ada)).body, { parts: [] });
    const recorded = async (name: string) => ((await capability("admin.audit.list", { capability: name }, olga)).body as AuditRecord[]).map((record) => [record.actor.id, record.outcome, record.operation?.resource?.id]);
    assert.deepEqual(await recorded("office.part.unprotect"), [["cleo", "done", part]]);
    assert.deepEqual((await recorded("office.part.protect")).map(([who, outcome]) => [who, outcome]), [["ada", "done"]]);
  });
}
