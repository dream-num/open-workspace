import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { routes } from "@open-workspace/core/api";
import { draftOperations, PROTECTED_DRAFT, type FileDraft, type FileView } from "@open-workspace/core/files";
import { teamDriveOperations, type TeamDrive } from "@open-workspace/core/team-drives";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Drafts kept on a conflict (EN1; ENT-001, ENT-002, the server's part of EAT-09), through HTTP and MCP, on SQLite and
 * PostgreSQL. What an editor held when its save was refused is kept beside the file for its person alone, offered again,
 * compared, discarded or kept as a copy; someone whose edit access went keeps their work; a protected file keeps none.
 * The page's part, two tabs of a sheet in conflict, is tests/drafts.spec.ts.
 */

type Engine = "sqlite" | "postgres";

async function on(context: TestContext, engine: Engine) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());
  const server = await accountsServer(context, pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {});
  /** An MCP tool's answer, as its JSON, or its refusal. */
  const tool = async (name: string, input: object, who: Headers) => {
    const answer = await server.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, who);
    const result = answer.body?.result;
    if (!result) return { refused: true, body: answer.body };
    if (result.isError) return { refused: true, body: result.structuredContent ?? result.content?.[0]?.text };
    const text = result.content[0].text as string;
    try { return { refused: false, body: JSON.parse(text) }; } catch { return { refused: false, body: text }; }
  };
  return { ...server, tool };
}

/** A sheet's snapshot as the editor saves it, with one cell. */
const sheet = (id: string, value: string) => ({ id, sheets: { s1: { id: "s1", name: "Sheet1", cellData: { 0: { 0: { v: value } } } } }, sheetOrder: ["s1"] });

for (const engine of ["sqlite", "postgres"] as const) {
  const where = engine === "sqlite" ? "SQLite" : "PostgreSQL";

  test(`EAT-09 on ${where}: a refused save's work is kept as the person's draft, offered, compared, and kept as a copy`, async (context) => {
    const { call, capability, person, tool } = await on(context, engine);
    const ada = await person("ada", "member");
    const grace = await person("grace", "member");
    const made = await call("POST", routes.files, { kind: "sheet", name: "Ordinary", parentId: null }, ada);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const file = made.body as FileView;
    const saved = await call("PUT", routes.fileContent(file.id), { content: sheet(file.id, "Theirs"), preview: "Theirs" }, ada);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const base = (saved.body as FileView).savedAt!;

    // A second save made from the content before is refused: the file moved on (the stale revision of a second tab).
    const stale = await call("PUT", routes.fileContent(file.id), { content: sheet(file.id, "Mine"), preview: "Mine", base: base - 1 }, ada);
    assert.equal(stale.status, 409);

    // What that tab held is kept as Ada's draft beside the file, and offered to her alone.
    const kept = await capability(draftOperations.keep, { id: file.id, content: sheet(file.id, "Mine"), preview: "Mine", base: base - 1, reason: "conflict" }, ada);
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    assert.deepEqual({ ...(kept.body as FileDraft), keptAt: 0 }, { fileId: file.id, name: "Ordinary", kind: "sheet", reason: "conflict", base: base - 1, keptAt: 0, size: JSON.stringify(sheet(file.id, "Mine")).length, preview: "Mine" });
    const listed = (await capability(draftOperations.list, {}, ada)).body as FileDraft[];
    assert.deepEqual(listed.map((draft) => [draft.fileId, draft.reason, "content" in draft]), [[file.id, "conflict", false]]);
    assert.deepEqual((await capability(draftOperations.list, { id: file.id }, ada)).body, listed);
    assert.deepEqual((await capability(draftOperations.list, {}, grace)).body, []);
    assert.equal((await capability(draftOperations.get, { id: file.id }, grace)).status, 404);

    // Read with its content, it compares with the file: the draft holds Ada's cell, the file the other tab's.
    const read = (await capability(draftOperations.get, { id: file.id }, ada)).body as FileDraft;
    assert.deepEqual(read.content, sheet(file.id, "Mine"));
    assert.equal((await call("GET", routes.fileContent(file.id), undefined, ada)).body.sheets.s1.cellData[0][0].v, "Theirs");
    // A program reads the same draft over MCP.
    const overMcp = await tool(draftOperations.get, { id: file.id }, ada);
    assert.equal(overMcp.refused, false, JSON.stringify(overMcp.body));
    assert.deepEqual((overMcp.body as FileDraft).content, sheet(file.id, "Mine"));

    // Kept as a copy: a new file next to the original with the draft as its content; the draft goes, the file stays.
    const copied = await capability(draftOperations.copy, { id: file.id }, ada);
    assert.equal(copied.status, 200, JSON.stringify(copied.body));
    const copy = copied.body as FileView;
    assert.equal(copy.name, "Ordinary (my changes)");
    assert.equal(copy.kind, "sheet");
    assert.equal(copy.parentId, null);
    assert.equal((await call("GET", routes.fileContent(copy.id), undefined, ada)).body.sheets.s1.cellData[0][0].v, "Mine");
    assert.equal((await call("GET", routes.fileContent(file.id), undefined, ada)).body.sheets.s1.cellData[0][0].v, "Theirs");
    assert.deepEqual((await capability(draftOperations.list, {}, ada)).body, []);
    assert.equal((await capability(draftOperations.copy, { id: file.id }, ada)).status, 404);

    // Kept again over MCP and discarded: Ada keeps the file as it is. Discarding again changes nothing.
    const again = await tool(draftOperations.keep, { id: file.id, content: sheet(file.id, "Again"), reason: "failed" }, ada);
    assert.equal(again.refused, false, JSON.stringify(again.body));
    assert.equal((again.body as FileDraft).reason, "failed");
    assert.deepEqual((await capability(draftOperations.discard, { id: file.id }, ada)).body, { fileId: file.id, removed: true });
    assert.deepEqual((await tool(draftOperations.discard, { id: file.id }, ada)).body, { fileId: file.id, removed: false });
    assert.deepEqual((await capability(draftOperations.list, {}, ada)).body, []);

    // A draft goes with its file.
    await capability(draftOperations.keep, { id: file.id, content: sheet(file.id, "Last") }, ada);
    assert.equal((await call("PATCH", routes.file(file.id), { trashedAt: Date.now() }, ada)).status, 200);
    assert.deepEqual((await capability(draftOperations.list, {}, ada)).body, []);
    assert.equal((await call("DELETE", routes.file(file.id), undefined, ada)).status, 200);
    assert.equal((await capability(draftOperations.get, { id: file.id }, ada)).status, 404);
  });

  test(`ENT-002 on ${where}: whoever may still read the file keeps their work; others cannot keep one; a protected file keeps none`, async (context) => {
    const { call, capability, person, tool } = await on(context, engine);
    const ada = await person("ada", "member");
    const grace = await person("grace", "member");
    const lee = await person("lee", "member");
    const hedy = await person("hedy", "admin");
    const plan = (await call("POST", routes.files, { kind: "doc", name: "Plan", parentId: null }, ada)).body as FileView;
    assert.equal((await capability("drive.access.grant", { id: plan.id, subject: { kind: "user", id: "grace" }, role: "editor" }, ada)).status, 200);
    // Grace's edit access is taken while she works: her failed save still gives her work back to her.
    assert.equal((await capability("drive.access.grant", { id: plan.id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada)).status, 200);
    const graces = await capability(draftOperations.keep, { id: plan.id, content: { id: plan.id, body: { dataStream: "Grace's lines\r\n" } }, reason: "failed" }, grace);
    assert.equal(graces.status, 200, JSON.stringify(graces.body));
    assert.deepEqual(((await capability(draftOperations.list, {}, ada)).body as FileDraft[]).map((draft) => draft.fileId), []);
    // Someone the file is not shared with keeps nothing of it.
    assert.ok([403, 404].includes((await capability(draftOperations.keep, { id: plan.id, content: {} }, lee)).status));
    assert.equal((await tool(draftOperations.keep, { id: plan.id, content: {} }, lee)).refused, true);
    // Only an editor's file keeps a draft.
    const folder = (await call("POST", routes.files, { kind: "folder", name: "Folder", parentId: null }, ada)).body as FileView;
    assert.equal((await capability(draftOperations.keep, { id: folder.id, content: {} }, ada)).status, 400);
    // Once she may not read it at all, her draft is no longer offered or read.
    assert.equal((await capability("drive.access.revoke", { id: plan.id, subject: { kind: "user", id: "grace" } }, ada)).status, 200);
    assert.deepEqual((await capability(draftOperations.list, {}, grace)).body, []);
    assert.ok([403, 404].includes((await capability(draftOperations.get, { id: plan.id }, grace)).status));

    // A protected file keeps no draft, on the server either (ENT-025): the reason is said, over HTTP and MCP.
    const finance = (await capability(teamDriveOperations.create.id, { name: "Finance" }, ada)).body as TeamDrive;
    const budget = (await call("POST", routes.files, { kind: "sheet", name: "Budget", parentId: finance.id }, ada)).body as FileView;
    assert.equal((await capability(draftOperations.keep, { id: budget.id, content: sheet(budget.id, "Before") }, ada)).status, 200);
    assert.equal((await capability("authorization.protection.set", { resource: { type: "drive.file", id: finance.id } }, hedy)).status, 200);
    const refused = await capability(draftOperations.keep, { id: budget.id, content: sheet(budget.id, "Secret") }, ada);
    assert.equal(refused.status, 403);
    assert.equal(refused.body.message, PROTECTED_DRAFT);
    const overMcp = await tool(draftOperations.keep, { id: budget.id, content: sheet(budget.id, "Secret") }, ada);
    assert.equal(overMcp.refused, true);
    // One kept before the protection is not read any more, nor copied out.
    assert.equal((await capability(draftOperations.get, { id: budget.id }, ada)).status, 403);
    assert.equal((await capability(draftOperations.copy, { id: budget.id }, ada)).status, 403);
  });
}
