import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { ObjectScope, UnitAction, UnitObject } from "@univerjs/protocol";
import { routes } from "@open-workspace/core/api";
import type { FileView } from "@open-workspace/core/files";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Protected parts of documents (PP1, decision 0095; the owner's decisions of 2026-12-11), through the page's routes,
 * HTTP and MCP, on SQLite and PostgreSQL. Ada owns a budget sheet; Bob edits it, Cleo manages it, Dan views it.
 *
 * - The SDK's authorization routes are answered: a part is made, listed, its people named; each object is answered as
 *   itself, not as the file.
 * - An editor without a grant cannot change a protected range, by the page's answers and by a program, over HTTP and
 *   MCP; once the owner names them, they can.
 * - A viewer named on a part gains nothing; a manager without a grant is limited, the owner is not.
 * - A copy is refused to who does not pass a part, they ask for access, the author grants it, and the copy is made;
 *   the copy's parts are its own.
 * - Explain says why.
 */

type Engine = "sqlite" | "postgres";

async function world(context: TestContext, engine: Engine) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  let server: Awaited<ReturnType<typeof accountsServer>>;
  try {
    server = await accountsServer(context, { WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}) });
  } finally {
    // After the server closes: a database stopped under a server's open pool keeps it waiting at close.
    if (pg) context.after(() => pg.stop());
  }
  const { call, capability, person, mcp, app } = server;
  const ada = await person("ada", "member");
  const bob = await person("bob", "member");
  const cleo = await person("cleo", "member");
  const dan = await person("dan", "member");
  const made = (await call("POST", routes.files, { kind: "sheet", name: "Budget", parentId: null }, ada)).body as FileView;
  for (const [who, role] of [["bob", "editor"], ["cleo", "manager"], ["dan", "viewer"]] as const) {
    const shared = await capability("drive.access.grant", { id: made.id, subject: { kind: "user", id: who }, role }, ada);
    assert.equal(shared.status, 200, JSON.stringify(shared.body));
  }
  assert.equal((await call("POST", routes.fileUnit(made.id), {}, ada)).status, 200);
  const tool = async (name: string, input: object, who: Headers) => {
    const result = (await mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, who)).body?.result;
    return { refused: Boolean(!result || result.isError), text: String(result?.content?.[0]?.text ?? ""), structured: result?.structuredContent };
  };
  /** What the editors' permission service is answered for an object of the sheet. */
  const allowed = async (who: Headers, objectID: string, actions: UnitAction[], objectType = UnitObject.SelectRange) => {
    const answered = await call("POST", "/universer-api/authz/-/object/-/batch_allowed", { requests: [{ unitID: made.id, objectID, objectType, actions }] }, who);
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    return Object.fromEntries((answered.body.objectActions[0].actions as { action: UnitAction; allowed: boolean }[]).map(({ action, allowed: yes }) => [UnitAction[action], yes]));
  };
  const write = (who: Headers, cell = "A1") => capability("office.sheet.write", { id: made.id, cell, rows: [[7]] }, who);
  return { ...server, call, capability, tool, app, ada, bob, cleo, dan, sheet: made, allowed, write };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`PP1 on ${engine}: the editors' permission routes make, list and answer protected parts from the authorization service`, async (context) => {
    const { call, ada, bob, cleo, dan, sheet, allowed } = await world(context, engine);
    // Who may be named: the people the file gives editing or more, as the directory names them.
    const candidates = await call("GET", `/universer-api/authz/collaborator?objectID=${sheet.id}&unitID=${sheet.id}`, undefined, ada);
    assert.equal(candidates.status, 200, JSON.stringify(candidates.body));
    assert.deepEqual((candidates.body.collaborators as { id: string; subject: { name: string } }[]).map((entry) => [entry.id, entry.subject.name]).sort(), [["ada", "ada"], ["bob", "bob"], ["cleo", "cleo"]]);
    // Making one needs an editor's access; a viewer is refused.
    const create = (who: Headers) => call("POST", `/universer-api/authz/${UnitObject.SelectRange}/object`, {
      objectType: UnitObject.SelectRange, selectRangeObject: { unitID: sheet.id, name: "Totals", collaborators: [], scope: { edit: ObjectScope.SomeCollaborator, read: ObjectScope.AllCollaborator } },
    }, who);
    assert.equal((await create(dan)).status, 403);
    const made = await create(ada);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const part = made.body.objectID as string;
    assert.ok(part);
    // Each object is answered as itself: the file's editors may not change the part; its owner and its managers manage it.
    const all = [UnitAction.View, UnitAction.Edit, UnitAction.ManageCollaborator, UnitAction.Delete];
    assert.deepEqual(await allowed(ada, part, all), { View: true, Edit: true, ManageCollaborator: true, Delete: true });
    assert.deepEqual(await allowed(bob, part, all), { View: true, Edit: false, ManageCollaborator: false, Delete: false });
    assert.deepEqual(await allowed(cleo, part, all), { View: true, Edit: false, ManageCollaborator: true, Delete: true });
    assert.deepEqual(await allowed(dan, part, all), { View: true, Edit: false, ManageCollaborator: false, Delete: false });
    // The file is still answered as the file, and protecting is an editor's action on it.
    assert.deepEqual(await allowed(bob, sheet.id, [UnitAction.Edit, UnitAction.CreatePermissionObject], UnitObject.Workbook), { Edit: true, CreatePermissionObject: true });
    assert.deepEqual(await allowed(dan, sheet.id, [UnitAction.Edit, UnitAction.CreatePermissionObject], UnitObject.Workbook), { Edit: false, CreatePermissionObject: false });
    // The owner names Bob from the panel; the list shows the part, its maker and the caller's own answers.
    const named = await call("PUT", `/universer-api/authz/${UnitObject.SelectRange}/object/${part}`, {
      objectType: UnitObject.SelectRange, objectID: part, unitID: sheet.id, name: "Totals", strategies: [],
      scope: { edit: ObjectScope.SomeCollaborator, read: ObjectScope.AllCollaborator }, collaborators: { collaborators: [{ id: "bob", role: 1, subject: { userID: "bob", name: "bob", avatar: "" } }] },
    }, ada);
    assert.equal(named.status, 200, JSON.stringify(named.body));
    assert.equal(named.body.error.code, 1);
    assert.deepEqual(await allowed(bob, part, [UnitAction.Edit]), { Edit: true });
    const people = await call("GET", `/universer-api/authz/collaborator?objectID=${part}&unitID=${sheet.id}`, undefined, cleo);
    assert.deepEqual((people.body.collaborators as { id: string; role: number }[]).map((entry) => [entry.id, entry.role]), [["bob", 1]]);
    const listed = await call("POST", "/universer-api/authz/-/object/list", { unitID: sheet.id, objectIDs: [part], actions: [UnitAction.Edit] }, bob);
    assert.deepEqual(listed.body.objects.map((object: { objectID: string; name: string; creator: { userID: string }; actions: { allowed: boolean }[] }) => [object.objectID, object.name, object.creator.userID, object.actions[0].allowed]), [[part, "Totals", "ada", true]]);
    // Bob is taken off from the panel's own route, and a viewer named there still gains nothing.
    assert.equal((await call("DELETE", `/universer-api/authz/collaborator?objectID=${part}&unitID=${sheet.id}&collaboratorID=bob`, undefined, cleo)).status, 200);
    assert.equal((await call("POST", "/universer-api/authz/collaborator", { objectID: part, unitID: sheet.id, collaborators: [{ id: "dan", role: 1 }] }, cleo)).status, 200);
    assert.deepEqual(await allowed(bob, part, [UnitAction.Edit]), { Edit: false });
    assert.deepEqual(await allowed(dan, part, [UnitAction.Edit]), { Edit: false });
    // An editor who is not a manager does not change whom it names; a document only shown changes nothing.
    assert.equal((await call("POST", "/universer-api/authz/collaborator", { objectID: part, unitID: sheet.id, collaborators: [{ id: "bob", role: 1 }] }, bob)).status, 403);
    assert.equal((await call("POST", `/universer-api/authz/view/${UnitObject.SelectRange}/object`, { selectRangeObject: { unitID: sheet.id } }, ada)).status, 403);
  });

  test(`PP1 on ${engine}: an editor without a grant cannot change a protected range, by program over HTTP and MCP, until the owner names them`, async (context) => {
    const { capability, tool, app, ada, bob, cleo, dan, sheet, write } = await world(context, engine);
    const protectedRange = await capability("office.part.protect", { file: sheet.id, sheet: "Sheet1", range: "A1:B2", name: "Totals" }, ada);
    assert.equal(protectedRange.status, 200, JSON.stringify(protectedRange.body));
    const part = protectedRange.body.id as string;
    assert.deepEqual([protectedRange.body.kind, protectedRange.body.where], ["sheet.range", { sheet: "Sheet1", ranges: ["A1:B2"] }]);
    // Outside it Bob writes; inside it he is refused, with the reason, over HTTP and over MCP.
    assert.equal((await write(bob, "D5")).status, 200);
    const refused = await write(bob, "A1");
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.match(refused.body.message, /"Totals" is protected/);
    const assistant = await app("Bob's assistant", bob, "read write");
    const viaMcp = await tool("office.sheet.write", { id: sheet.id, cell: "B2", rows: [[1]] }, assistant.headers);
    assert.equal(viaMcp.refused, true);
    assert.match(viaMcp.text, /is protected/);
    // Explain says what draws the line: the part, not the file.
    const why = await capability("office.part.explain", { file: sheet.id, part }, bob);
    assert.equal(why.status, 200, JSON.stringify(why.body));
    assert.deepEqual([why.body.parent.role, why.body.actions.edit.allowed, why.body.actions.edit.limitedBy], ["editor", false, { kind: "part", where: part, needs: "editor" }]);
    // A manager of the file is limited until named; the owner is not.
    assert.equal((await write(cleo, "B1")).status, 403);
    assert.equal((await write(ada, "B1")).status, 200);
    assert.equal((await capability("office.part.grant", { file: sheet.id, part, subject: { kind: "user", id: "cleo" }, role: "editor" }, cleo)).status, 200);
    assert.equal((await write(cleo, "B1")).status, 200);
    // A viewer named on a part gains nothing.
    assert.equal((await capability("office.part.grant", { file: sheet.id, part, subject: { kind: "user", id: "dan" }, role: "editor" }, ada)).status, 200);
    assert.equal((await write(dan, "A2")).status, 403);
    // An editor may not name themselves; the owner names Bob over MCP, and he writes.
    assert.equal((await capability("office.part.grant", { file: sheet.id, part, subject: { kind: "user", id: "bob" }, role: "editor" }, bob)).status, 403);
    const adas = await app("Ada's assistant", ada, "read write");
    const granted = await tool("office.part.grant", { file: sheet.id, part, subject: { kind: "user", id: "bob" }, role: "editor" }, adas.headers);
    assert.equal(granted.refused, false, granted.text);
    assert.equal((await write(bob, "A1")).status, 200);
    // The list says who it names and what each caller may do.
    const listed = await tool("office.part.list", { file: sheet.id }, assistant.headers);
    assert.equal(listed.refused, false, listed.text);
    const parts = (listed.structured?.parts ?? JSON.parse(listed.text).parts) as { id: string; you: { edit: boolean }; people: { subject: { id: string } }[] }[];
    assert.deepEqual(parts.map((entry) => [entry.id, entry.you.edit, entry.people.map((grant) => grant.subject.id).sort()]), [[part, true, ["bob", "cleo", "dan"]]]);
    // An editor does not remove what they may not manage; the owner does, and the range is open to every editor again.
    assert.equal((await capability("office.part.unprotect", { file: sheet.id, part }, bob)).status, 403);
    const removed = await capability("office.part.unprotect", { file: sheet.id, part }, ada);
    assert.deepEqual([removed.status, removed.body], [200, { removed: true }]);
    assert.deepEqual((await capability("office.part.list", { file: sheet.id }, bob)).body, { parts: [] });
    assert.equal((await capability("office.part.revoke", { file: sheet.id, part, subject: { kind: "user", id: "bob" } }, ada)).status, 200);
    assert.equal((await write(bob, "A2")).status, 200);
  });

  test(`PP1 on ${engine}: a copy is refused to who does not pass a protected part, allowed after its author grants their request, and owns parts of its own`, async (context) => {
    const { capability, call, ada, bob, dan, sheet } = await world(context, engine);
    const made = await capability("office.part.protect", { file: sheet.id, sheet: "Sheet1", name: "Payroll" }, bob);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const part = made.body.id as string;
    // Drive keeps the document's newest content a moment after its last change; a copy is made from it.
    await wait(2000);
    // The owner passes every part and copies as before.
    assert.equal((await capability("drive.file.copy", { id: sheet.id, name: "Ada's copy" }, ada)).status, 200);
    // Dan may copy the file, but not take a part he may not change out of its protection.
    const refused = await capability("drive.file.copy", { id: sheet.id, name: "Dan's copy" }, dan);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.match(refused.body.message, /"Payroll"/);
    assert.deepEqual(refused.body.detail.parts.map((entry: { id: string }) => entry.id), [part]);
    assert.equal((await call("POST", routes.fileCopy(sheet.id), { name: "Dan's copy" }, dan)).status, 403);
    // He asks; Bob, who made the part, decides; Dan copies.
    const asked = await capability("office.part.request", { file: sheet.id, part, message: "For the audit" }, dan);
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    const request = asked.body.request as { id: string; state: string };
    assert.equal(request.state, "waiting");
    assert.equal((await capability("workspace.request.decide", { id: request.id, decision: "approve" }, dan)).status === 200, false, "not his own to decide");
    await capability("workspace.request.get", { id: request.id }, bob);
    const decided = await capability("workspace.request.decide", { id: request.id, decision: "approve" }, bob);
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    const copied = await capability("drive.file.copy", { id: sheet.id, name: "Dan's copy" }, dan);
    assert.equal(copied.status, 200, JSON.stringify(copied.body));
    // Opened, the copy's protection is a part of its own, named on nobody: Dan owns it and passes it; nobody else is carried over.
    assert.equal((await call("POST", routes.fileUnit(copied.body.id), {}, dan)).status, 200);
    const own = await capability("office.part.list", { file: copied.body.id }, dan);
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.equal(own.body.parts.length, 1);
    assert.notEqual(own.body.parts[0].id, part);
    assert.deepEqual([own.body.parts[0].kind, own.body.parts[0].name, own.body.parts[0].you.edit, own.body.parts[0].people], ["sheet", "Payroll", true, []]);
  });
}

