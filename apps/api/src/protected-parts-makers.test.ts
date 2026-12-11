import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { ObjectScope, UnitAction, UnitObject, UnitRole, UniverType } from "@univerjs/protocol";
import { routes } from "@open-workspace/core/api";
import { world } from "./protected-parts.testing.ts";
import type { Headers } from "./testing.ts";

/*
 * Whose a protected part is (PP1, decision 0095; the owner's decisions of 2026-12-12): whoever protected it changes and
 * removes the protection, names people and answers requests, by every way in, for as long as they may edit the file;
 * the file's owner is never limited, and managers of the file manage what its maker no longer can. A move takes the
 * parts and their people along; a copy's parts are whoever's made the copy.
 */

const SHEET = UniverType.UNIVER_SHEET;
interface ListedPart { id: string; name: string; createdBy: string; you: { edit: boolean; manage: boolean; passes: boolean }; people: { subject: { id: string } }[] }

for (const engine of ["sqlite", "postgres"] as const) {
  test(`PP1 on ${engine}: worksheet layout permissions let an editor insert and format without changing values`, async (context) => {
    const { capability, call, submit, ada, bob, sheet, write } = await world(context, engine);
    const file = sheet.id;
    const made = await capability("office.part.protect", { file, sheet: "Sheet1", name: "Forecast" }, ada);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const updated = await call("PUT", `/universer-api/authz/${UnitObject.Worksheet}/object/${made.body.id}`, {
      unitID: file, objectType: UnitObject.Worksheet, objectID: made.body.id, name: "Forecast",
      scope: { edit: ObjectScope.SomeCollaborator, read: ObjectScope.AllCollaborator },
      strategies: [UnitAction.InsertRow, UnitAction.SetColumnStyle, UnitAction.SetCellStyle].map((action) => ({ role: UnitRole.Editor, action })),
    }, ada);
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    const on = { unitId: file, subUnitId: "sheet-1" };
    const range = { startRow: 2, endRow: 2, startColumn: 0, endColumn: 19, rangeType: 1 };
    const insert = await submit(bob, file, SHEET, [{ id: "sheet.mutation.insert-row", params: { ...on, range } }]);
    assert.equal(insert, undefined);
    const width = await submit(bob, file, SHEET, [{ id: "sheet.mutation.set-worksheet-col-width", params: { ...on, ranges: [range], colWidth: 80 } }]);
    assert.equal(width, undefined);
    const style = await submit(bob, file, SHEET, [{ id: "sheet.mutation.set-range-values", params: { ...on, cellValue: { 0: { 0: { s: { bl: 1 } } } } } }]);
    assert.equal(style, undefined);
    assert.equal((await write(bob)).status, 403);
  });

  test(`PP1 on ${engine}: a part is its maker's over HTTP, MCP, the page's routes and an undo, for as long as they may edit the file`, async (context) => {
    const { capability, call, tool, app, submit, person, ada, bob, cleo, dan, sheet, allowed, write } = await world(context, engine);
    const id = sheet.id;
    const eve = await person("eve", "member");
    const olga = await person("olga", "owner");
    assert.equal((await capability("drive.access.grant", { id, subject: { kind: "user", id: "eve" }, role: "editor" }, ada)).status, 200);
    const listed = async (who: Headers) => (await capability("office.part.list", { file: id }, who)).body.parts as ListedPart[];
    const grant = (who: Headers, part: string, user: string) => capability("office.part.grant", { file: id, part, subject: { kind: "user", id: user } }, who);

    // Only who may edit the file protects a part of it. Bob does, and the file's owner is not limited by it.
    assert.equal((await capability("office.part.protect", { file: id, range: "A1:B2" }, dan)).status, 403);
    const made = await capability("office.part.protect", { file: id, sheet: "Sheet1", range: "A1:B2", name: "Forecast" }, bob);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const part = made.body.id as string;
    assert.deepEqual(made.body.you, { view: true, edit: true, manage: true, passes: true });
    assert.equal((await write(ada)).status, 200);
    assert.equal((await write(bob)).status, 200);
    for (const who of [cleo, eve]) assert.equal((await write(who)).status, 403);
    assert.deepEqual(await allowed(bob, part, [UnitAction.Edit, UnitAction.ManageCollaborator, UnitAction.Delete]), { Edit: true, ManageCollaborator: true, Delete: true });

    // He names Eve over HTTP: she changes what it covers, and neither its protection nor whom it names.
    assert.equal((await grant(bob, part, "eve")).status, 200);
    assert.equal((await write(eve)).status, 200);
    assert.equal((await grant(eve, part, "cleo")).status, 403);
    for (const name of ["office.part.update", "office.part.unprotect"]) {
      const refused = await capability(name, { file: id, part, ...(name.endsWith("update") ? { edit: "all" } : {}) }, eve);
      assert.equal(refused.status, 403, name);
      assert.match(refused.body.message, /is for whoever protected it and for the file's owner and managers/);
    }
    // His assistant renames it and takes Eve off over MCP; Eve's is refused.
    const bobs = await app("Bob's assistant", bob, "read write");
    const eves = await app("Eve's assistant", eve, "read write");
    assert.equal((await tool("office.part.update", { file: id, part, name: "Mine" }, eves.headers)).refused, true);
    const renamed = await tool("office.part.update", { file: id, part, name: "Outlook" }, bobs.headers);
    assert.equal(renamed.refused, false, renamed.text);
    const off = await tool("office.part.revoke", { file: id, part, subject: { kind: "user", id: "eve" } }, bobs.headers);
    assert.equal(off.refused, false, off.text);
    assert.equal((await write(eve)).status, 403);
    // The page's panel names others beside him and never takes him off; nobody else does either.
    const panel = await call("PUT", `/universer-api/authz/${UnitObject.SelectRange}/object/${part}`, {
      objectType: UnitObject.SelectRange, objectID: part, unitID: id, name: "Outlook", strategies: [], scope: { edit: ObjectScope.SomeCollaborator, read: ObjectScope.AllCollaborator },
      collaborators: { collaborators: [{ id: "cleo", role: 1, subject: { userID: "cleo", name: "cleo", avatar: "" } }] },
    }, bob);
    assert.equal(panel.status, 200, JSON.stringify(panel.body));
    const chosen = await call("GET", `/universer-api/authz/collaborator?objectID=${part}&unitID=${id}`, undefined, bob);
    assert.deepEqual((chosen.body.collaborators as { id: string }[]).map((entry) => entry.id), ["cleo"]);
    assert.deepEqual((await listed(bob)).map((entry) => [entry.name, entry.people.map(({ subject }) => subject.id).sort()]), [["Outlook", ["bob", "cleo"]]]);
    assert.equal((await capability("office.part.revoke", { file: id, part, subject: { kind: "user", id: "bob" } }, cleo)).status, 409);

    // In the document itself: he moves the protection, takes it out as an undo does, and puts it back as a redo does.
    const content = async () => (await call("GET", routes.fileContent(id), undefined, ada)).body as { resources?: { name: string; data: string }[] };
    type Rule = { id: string; permissionId: string; ranges: object[] };
    let rule: Rule | undefined;
    for (let tries = 0; tries < 100 && !rule; tries++) {
      await wait(100);
      rule = (JSON.parse((await content()).resources?.find((entry) => entry.name === "SHEET_RANGE_PROTECTION_PLUGIN")?.data || "{}") as Record<string, Rule[]>)["sheet-1"]?.[0];
    }
    assert.equal(rule?.permissionId, part);
    const on = { unitId: id, subUnitId: "sheet-1" };
    const unbind = { id: "sheet.mutation.delete-range-protection", params: { ...on, ruleIds: [rule!.id] } };
    assert.equal(await submit(bob, id, SHEET, [{ id: "sheet.mutation.set-range-protection", params: { ...on, ruleId: rule!.id, rule: { ...rule, ranges: [{ startRow: 0, endRow: 2, startColumn: 0, endColumn: 1, rangeType: 0 }] } } }]), undefined);
    assert.equal((await write(eve, "A3")).status, 403);
    // An editor it does not name neither takes it out nor changes whom it keeps out; one it names does not either.
    assert.match(await submit(eve, id, SHEET, [unbind]) ?? "applied", /protect/);
    assert.equal((await grant(bob, part, "eve")).status, 200);
    assert.match(await submit(eve, id, SHEET, [unbind]) ?? "applied", /is for whoever protected it/);
    assert.equal((await capability("office.part.revoke", { file: id, part, subject: { kind: "user", id: "eve" } }, bob)).status, 200);
    assert.equal(await submit(bob, id, SHEET, [unbind]), undefined);
    assert.deepEqual(await listed(ada), []);
    assert.equal(await submit(bob, id, SHEET, [{ id: "sheet.mutation.add-range-protection", params: { ...on, rules: [rule] } }]), undefined);
    assert.deepEqual((await listed(bob)).map((entry) => [entry.id, entry.you.manage]), [[part, true]]);

    // Asked for, the request reaches him and the file's owner, and no manager of the file.
    const asked = await capability("office.part.request", { file: id, part }, eve);
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    const waiting = await capability("workspace.request.get", { id: asked.body.request.id }, bob);
    assert.deepEqual(waiting.body.deciders.map((decider: { kind: string; id: string }) => [decider.kind, decider.id]).sort(), [["person", "ada"], ["person", "bob"]], JSON.stringify(waiting.body));
    assert.equal((await capability("workspace.request.decide", { id: asked.body.request.id, decision: "approve" }, bob)).status, 200);
    assert.equal((await write(eve)).status, 200);

    // No editor any more, he holds it no longer: a manager does, the next request is the owner's, and it names who goes on.
    assert.equal((await capability("drive.access.grant", { id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada)).status, 200);
    assert.equal((await capability("office.part.update", { file: id, part, edit: "all" }, bob)).status, 403);
    assert.equal((await capability("office.part.unprotect", { file: id, part }, bob)).status, 403);
    assert.equal((await capability("office.part.revoke", { file: id, part, subject: { kind: "user", id: "eve" } }, cleo)).status, 200);
    const later = await capability("office.part.request", { file: id, part }, eve);
    assert.equal(later.status, 200, JSON.stringify(later.body));
    const owners = await capability("workspace.request.get", { id: later.body.request.id }, ada);
    assert.deepEqual(owners.body.deciders.map((decider: { id: string }) => decider.id), ["ada"], JSON.stringify(owners.body));
    // Back as an editor it is his again; gone from the organization, the file's managers have it.
    assert.equal((await capability("drive.access.grant", { id, subject: { kind: "user", id: "bob" }, role: "editor" }, ada)).status, 200);
    assert.equal((await listed(bob))[0].you.manage, true);
    const left = await capability("organization.member.remove", { userId: "bob" }, olga);
    assert.equal(left.status, 200, JSON.stringify(left.body));
    assert.deepEqual((await listed(cleo)).map((entry) => [entry.id, entry.createdBy, entry.you.manage]), [[part, "bob", true]]);
    assert.equal((await grant(cleo, part, "eve")).status, 200);
    assert.deepEqual((await capability("office.part.unprotect", { file: id, part }, cleo)).body, { removed: true });
  });

  test(`PP1 on ${engine}: a file moves to another owner or a shared drive with its parts and their people, and a copy's parts are whoever's made it`, async (context) => {
    const { capability, call, person, ada, bob, cleo, dan, sheet, write } = await world(context, engine);
    const id = sheet.id;
    const olga = await person("olga", "owner");
    const protect = async (who: Headers, file: string, range: string, name: string) => {
      const made = await capability("office.part.protect", { file, range, name }, who);
      assert.equal(made.status, 200, JSON.stringify(made.body));
      return made.body.id as string;
    };
    const parts = async (who: Headers, file = id) => ((await capability("office.part.list", { file }, who)).body.parts as ListedPart[])
      .map((entry) => [entry.name, entry.createdBy, (entry.people ?? []).map(({ subject }) => subject.id).sort(), entry.you.edit, entry.you.manage] as const).sort();
    const totals = await protect(ada, id, "A1:B2", "Totals");
    await protect(bob, id, "D1:D9", "Rates");
    assert.equal((await capability("office.part.grant", { file: id, part: totals, subject: { kind: "user", id: "cleo" } }, ada)).status, 200);

    // Handed to Dan, who passed none of them: he owns the file and is limited by nothing. Ada edits it and keeps her part.
    const handed = await capability("drive.admin.file.transfer", { id, to: "dan" }, olga);
    assert.equal(handed.status, 200, JSON.stringify(handed.body));
    assert.deepEqual(await parts(dan), [["Rates", "bob", ["bob"], true, true], ["Totals", "ada", ["cleo"], true, true]]);
    assert.deepEqual(await parts(ada), [["Rates", "bob", ["bob"], false, false], ["Totals", "ada", ["cleo"], true, true]]);
    assert.equal((await write(cleo)).status, 200, "named before the handover, named after it");
    assert.equal((await write(bob)).status, 403);

    // A content manager of a shared drive whom a part does not name moves the file out: a move is no copy.
    const drive = (await capability("drive.drive.create", { name: "Finance" }, ada)).body.id as string;
    for (const [userId, role] of [["bob", "contentManager"], ["dan", "contentManager"]]) assert.equal((await capability("drive.drive.member.add", { id: drive, userId, role }, ada)).status, 200);
    const shared = (await call("POST", routes.files, { kind: "sheet", name: "Shared", parentId: drive }, ada)).body.id as string;
    const plan = await protect(ada, shared, "A1:B2", "Plan");
    const locked = await capability("drive.file.copy", { id: shared, name: "Bob's" }, bob);
    assert.equal(locked.status, 403, JSON.stringify(locked.body));

    // Named, Bob copies it inside the drive, which nobody owns: the copy's part is his, whoever opens the copy first.
    assert.equal((await capability("office.part.grant", { file: shared, part: plan, subject: { kind: "user", id: "bob" } }, ada)).status, 200);
    await wait(2000);
    const copied = await capability("drive.file.copy", { id: shared, name: "Bob's" }, bob);
    assert.equal(copied.status, 200, JSON.stringify(copied.body));
    assert.equal((await call("POST", routes.fileUnit(copied.body.id), {}, dan)).status, 200);
    assert.deepEqual(await parts(bob, copied.body.id), [["Plan", "bob", ["bob"], true, true]]);
    assert.deepEqual(await parts(dan, copied.body.id).then(([entry]) => entry.slice(3)), [false, false]);
    // The drive's managers manage a part of it they did not make.
    assert.equal((await parts(ada, copied.body.id))[0][4], true);

    // Out of the drive by Dan, whom "Plan" does not name: it is his file then, with the part and whom it names.
    const moved = await capability("drive.file.update", { id: shared, folder: null }, dan);
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.deepEqual(await parts(dan, shared), [["Plan", "ada", ["ada", "bob"], true, true]]);
    // And into it, by the owner of a file with a part of somebody else's.
    const back = await capability("drive.file.update", { id, folder: drive }, dan);
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.deepEqual((await parts(ada)).map(([name, maker, people]) => [name, maker, people]), [["Rates", "bob", ["bob"]], ["Totals", "ada", ["cleo"]]]);

    // With its maker gone, a shared drive's managers receive and decide requests for the copied part.
    assert.equal((await capability("drive.drive.member.remove", { id: drive, userId: "bob" }, ada)).status, 200);
    const copy = copied.body.id;
    const [orphan] = (await capability("office.part.list", { file: copy }, ada)).body.parts as ListedPart[];
    const asked = await capability("office.part.request", { file: copy, part: orphan.id }, dan);
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    const request = asked.body.request.id;
    const pending = await capability("workspace.request.get", { id: request }, ada);
    assert.deepEqual(pending.body.deciders, [{ kind: "managers", type: "drive.drive", id: drive }]);
    assert.equal((await capability("workspace.request.decide", { id: request, decision: "approve" }, ada)).status, 200);
    assert.equal((await parts(dan, copy))[0][3], true);
  });
}
