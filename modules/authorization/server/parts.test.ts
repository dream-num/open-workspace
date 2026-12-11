import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import type { Part, PartDraft } from "@open-workspace/core/parts";
import type { Placement } from "@open-workspace/server-core/authorization";
import { memoryAccess } from "./memory.ts";
import { createAuthorization } from "./service.ts";

/*
 * Parts of a resource (PP1, decision 0095; the owner's decisions of 2026-12-11): a part is decided under its parent and
 * can only take away from the parent's answer. Ada owns "sheet". Bob is an editor of it, Cleo a manager, Dan a viewer,
 * and Erin, in the group "finance", an editor through it.
 */

const as = (id: string, role: WorkspaceRole = "member"): ExecutionContext => ({ workspace: "acme", role, actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r" });
const file = (id: string) => ({ workspace: "acme", type: "drive.file", id });
const part = (id: string) => ({ workspace: "acme", type: "office.part", id });

async function setup(placement: Placement = { owner: "ada", parents: [] }) {
  const repository = memoryAccess();
  const changes: { type: string; change: Record<string, unknown> }[] = [];
  const made: { id: string; what: string }[] = [];
  const authorization = createAuthorization({
    repository, groupsOf: async (_workspace, user) => user === "erin" ? ["finance"] : [], isMember: async (_workspace, user) => user !== "stranger",
    policy: async () => ({ floors: {}, shareWithMembers: true }), now: () => 1000,
    changed: async (_context, resource, change) => { changes.push({ type: resource.type, change }); },
    partChanged: async (_context, changed, what) => { made.push({ id: changed.id, what }); },
  });
  authorization.register({ type: "drive.file", async resolve(_workspace, ids) { return new Map(ids.filter((id) => id === "sheet" || id === "other").map((id) => [id, placement])); } });
  authorization.registerParts!({ type: "office.part", parent: "drive.file" });
  await authorization.grant(as("ada"), file("sheet"), { kind: "user", id: "bob" }, "editor");
  await authorization.grant(as("ada"), file("sheet"), { kind: "user", id: "cleo" }, "manager");
  await authorization.grant(as("ada"), file("sheet"), { kind: "user", id: "dan" }, "viewer");
  await authorization.grant(as("ada"), file("sheet"), { kind: "group", id: "finance" }, "editor");
  changes.length = 0;
  return { authorization, repository, changes, made };
}
/** A part its file's content binds, as the module that owns the content reports it. */
async function bound(authorization: Awaited<ReturnType<typeof setup>>["authorization"], who: string, draft: Omit<PartDraft, "type" | "parent"> & { parent?: string }) {
  const parent = draft.parent ?? "sheet";
  const made = await authorization.createPart!(as(who), { type: "office.part", ...draft, parent });
  await authorization.boundParts!("acme", "office.part", parent, [made.id], { adding: true });
  return made;
}
const refused = async (work: Promise<unknown>) => {
  try { await work; } catch (error) { return { code: (error as { code: string }).code, message: (error as Error).message, detail: (error as { toBody?: () => { detail?: unknown } }).toBody?.().detail }; }
  assert.fail("it was allowed");
};
const answers = async (authorization: Awaited<ReturnType<typeof setup>>["authorization"], who: string, id: string, actions = ["view", "edit", "manage"]) =>
  Object.fromEntries(Object.entries((await authorization.decideParts!(as(who), "office.part", "sheet", [id], actions)).get(id)!.answers).map(([action, answer]) => [action, answer.allowed]));

test("protecting is an editor's action on the file, and its maker passes what they protected without managing it", async () => {
  const { authorization, changes, made } = await setup();
  assert.equal((await authorization.check(as("bob"), file("sheet"), "protect")).capabilities.canProtect, true);
  assert.equal((await refused(authorization.check(as("dan"), file("sheet"), "protect"))).message, "Protecting a part of it needs an editor's access.");
  assert.equal((await refused(authorization.createPart!(as("dan"), { type: "office.part", parent: "sheet", kind: "sheet.range", line: { edit: "named" } }))).code, "forbidden");
  const made1 = await authorization.createPart!(as("bob"), { type: "office.part", parent: "sheet", kind: "sheet.range", name: "Totals", line: { edit: "named" } });
  assert.deepEqual([made1.parent, made1.kind, made1.name, made1.createdBy, made1.version], ["sheet", "sheet.range", "Totals", "bob", 1]);
  assert.deepEqual(await authorization.partGrants!(as("bob"), part(made1.id)), [{ subject: { kind: "user", id: "bob" }, grantedBy: "bob", grantedAt: 1000 }]);
  assert.deepEqual(changes, [{ type: "office.part", change: { subject: { kind: "user", id: "bob" }, role: "editor", parent: "sheet" } }]);
  assert.deepEqual(made, [{ id: made1.id, what: "created" }]);
  assert.deepEqual(await answers(authorization, "bob", made1.id), { view: true, edit: true, manage: false });
  // The owner passes every line already: nobody names them, not even themselves.
  const owners = await authorization.createPart!(as("ada"), { type: "office.part", parent: "sheet", kind: "sheet", line: { edit: "named" }, named: [{ kind: "user", id: "ada" }] });
  assert.deepEqual(await authorization.partGrants!(as("ada"), part(owners.id)), []);
});

test("a part narrows the file and never widens it: only the owner passes its line, a manager is limited until named", async () => {
  const { authorization } = await setup();
  const totals = await authorization.createPart!(as("ada"), { type: "office.part", parent: "sheet", kind: "sheet.range", line: { edit: "named" } });
  assert.deepEqual(await answers(authorization, "ada", totals.id), { view: true, edit: true, manage: true });
  assert.deepEqual(await answers(authorization, "bob", totals.id), { view: true, edit: false, manage: false });
  // A manager of the file changes the protection but does not pass it (the owner, 2026-12-11, decisions 2 and 3).
  assert.deepEqual(await answers(authorization, "cleo", totals.id), { view: true, edit: false, manage: true });
  const refusal = await refused(authorization.checkPart!(as("bob"), part(totals.id), "edit"));
  assert.equal(refusal.code, "forbidden");
  assert.match(refusal.message, /protected: only the people its protection names/);
  assert.deepEqual(refusal.detail, { part: { id: totals.id, name: "" }, needs: "editor" });
  // The owner names Bob, and a viewer, Dan: Bob passes; Dan gains nothing, because he may not change the file.
  await authorization.grantPart!(as("ada"), part(totals.id), { kind: "user", id: "bob" });
  await authorization.grantPart!(as("cleo"), part(totals.id), { kind: "user", id: "dan" });
  assert.deepEqual(await answers(authorization, "bob", totals.id), { view: true, edit: true, manage: false });
  assert.deepEqual(await answers(authorization, "dan", totals.id), { view: true, edit: false, manage: false });
  assert.equal((await refused(authorization.checkPart!(as("dan"), part(totals.id), "edit"))).message, "Changing it needs an editor's access.");
  // A group named on it counts for its members, as on any resource.
  await authorization.grantPart!(as("cleo"), part(totals.id), { kind: "group", id: "finance" });
  assert.deepEqual(await answers(authorization, "erin", totals.id), { view: true, edit: true, manage: false });
  // Someone who loses the file loses its parts.
  await authorization.revoke(as("ada"), file("sheet"), { kind: "user", id: "bob" });
  assert.equal((await refused(authorization.decideParts!(as("bob"), "office.part", "sheet", [totals.id], ["edit"]))).code, "not_found");
});

test("managing a part is for the file's owner and managers: an editor who made it changes neither its line nor its names", async () => {
  const { authorization, made } = await setup();
  const bobs = await bound(authorization, "bob", { kind: "sheet", line: { edit: "named", actions: { sort: "all" } }, named: [{ kind: "group", id: "finance" }] });
  assert.deepEqual((await authorization.partGrants!(as("ada"), part(bobs.id))).map(({ subject }) => (subject as { id: string }).id).sort(), ["bob", "finance"]);
  for (const work of [
    () => authorization.grantPart!(as("bob"), part(bobs.id), { kind: "user", id: "dan" }), () => authorization.revokePart!(as("bob"), part(bobs.id), { kind: "group", id: "finance" }),
    () => authorization.changePart!(as("bob"), part(bobs.id), { line: { edit: "all" } }), () => authorization.changePart!(as("erin"), part(bobs.id), { name: "Mine" }),
  ]) {
    const refusal = await refused(work());
    assert.deepEqual([refusal.code, refusal.detail], ["forbidden", { part: { id: bobs.id, name: "" }, needs: "manager" }]);
  }
  assert.equal((await refused(authorization.grantPart!(as("cleo"), part(bobs.id), { kind: "user", id: "stranger" }))).code, "invalid_input");
  assert.equal((await refused(authorization.grantPart!(as("cleo"), part(bobs.id), { kind: "user", id: "ada" }))).code, "conflict");
  // A line of its own for one action: anyone who may change the file sorts.
  assert.deepEqual(await answers(authorization, "cleo", bobs.id, ["edit", "sort"]), { edit: false, sort: true });
  const changed = await authorization.changePart!(as("cleo"), part(bobs.id), { line: { edit: "all" }, name: "Inputs", expectedVersion: 2 });
  assert.deepEqual([changed.version, changed.name, changed.line], [3, "Inputs", { edit: "all" }]);
  assert.equal((await refused(authorization.changePart!(as("cleo"), part(bobs.id), { name: "Late", expectedVersion: 2 }))).code, "conflict");
  assert.deepEqual(made.map((entry) => entry.what), ["created", "bound", "changed"]);
  // Someone named leaves by themselves; the explanation says what the file gives and what the part takes away.
  await authorization.revokePart!(as("bob"), part(bobs.id), { kind: "user", id: "bob" });
  const why = await authorization.explainPart!(as("cleo"), part(bobs.id));
  assert.deepEqual([why.named, why.owner, why.passes, why.parent, why.actions.edit], [false, false, true, { type: "drive.file", id: "sheet", role: "manager" }, { allowed: true }]);
  await authorization.changePart!(as("ada"), part(bobs.id), { line: { edit: "named" } });
  assert.deepEqual((await authorization.explainPart!(as("cleo"), part(bobs.id))).actions.edit, { allowed: false, limitedBy: { kind: "part", where: bobs.id, needs: "editor" } });
  assert.deepEqual((await authorization.explainPart!(as("dan"), part(bobs.id))).actions.edit, { allowed: false, limitedBy: { kind: "role", needs: "editor" } });
});

test("a request for a part is answered by who manages it or by its author, who admits the asker and nothing more", async () => {
  const { authorization } = await setup();
  const bobs = await bound(authorization, "bob", { kind: "sheet", line: { edit: "named" } });
  assert.equal((await refused(authorization.admitToPart!(as("erin"), part(bobs.id), "erin"))).code, "forbidden");
  assert.deepEqual((await authorization.admitToPart!(as("bob"), part(bobs.id), "dan")).map(({ subject }) => (subject as { id: string }).id).sort(), ["bob", "dan"]);
  await authorization.admitToPart!(as("cleo"), part(bobs.id), "erin");
  assert.equal((await answers(authorization, "erin", bobs.id)).edit, true);
  // An author who may no longer change it admits nobody.
  await authorization.revokePart!(as("ada"), part(bobs.id), { kind: "user", id: "bob" });
  assert.equal((await refused(authorization.admitToPart!(as("bob"), part(bobs.id), "cleo"))).code, "forbidden");
});

test("an id that names no part of the file is answered closed, and a part of another file is no part of this one", async () => {
  const { authorization } = await setup();
  const elsewhere = await authorization.createPart!(as("ada"), { type: "office.part", parent: "other", kind: "sheet.range", line: { edit: "all" } });
  for (const id of ["stranger-id", elsewhere.id]) {
    assert.deepEqual(await answers(authorization, "bob", id), { view: true, edit: false, manage: false });
    assert.deepEqual(await answers(authorization, "cleo", id), { view: true, edit: false, manage: true });
    assert.equal((await authorization.decideParts!(as("bob"), "office.part", "sheet", [id], [])).get(id)!.known, false);
  }
  assert.equal((await refused(authorization.checkPart!(as("bob"), part("stranger-id"), "edit"))).code, "not_found");
});

test("a copy is kept from whoever does not pass every part in effect, and allowed once they are named", async () => {
  const { authorization } = await setup();
  const totals = await authorization.createPart!(as("ada"), { type: "office.part", parent: "sheet", kind: "sheet.range", name: "Totals", line: { edit: "named" } });
  // Made, and not yet in the content: nobody is kept from anything.
  assert.deepEqual(await authorization.unpassedParts!(as("dan"), file("sheet")), []);
  assert.deepEqual(await authorization.partsOf!(as("dan"), "office.part", "sheet"), []);
  await authorization.boundParts!("acme", "office.part", "sheet", [totals.id], { adding: true });
  await bound(authorization, "ada", { kind: "sheet.range", line: { edit: "all" } });
  assert.deepEqual(await authorization.unpassedParts!(as("ada"), file("sheet")), []);
  assert.deepEqual((await authorization.unpassedParts!(as("dan"), file("sheet"))).map((found: Part) => found.name), ["Totals"]);
  assert.deepEqual((await authorization.unpassedParts!(as("bob"), file("sheet"))).map((found: Part) => found.id), [totals.id]);
  await authorization.grantPart!(as("ada"), part(totals.id), { kind: "user", id: "dan" });
  assert.deepEqual(await authorization.unpassedParts!(as("dan"), file("sheet")), []);
  // A part the content no longer holds keeps nobody from a copy, and comes back with its grants when the content holds it again.
  await authorization.boundParts!("acme", "office.part", "sheet", []);
  assert.deepEqual(await authorization.unpassedParts!(as("bob"), file("sheet")), []);
  assert.deepEqual(await authorization.partsOf!(as("bob"), "office.part", "sheet"), []);
  await authorization.boundParts!("acme", "office.part", "sheet", [totals.id]);
  assert.deepEqual((await authorization.unpassedParts!(as("bob"), file("sheet"))).map((found: Part) => found.id), [totals.id]);
  assert.equal((await authorization.partsOf!(as("bob"), "office.part", "sheet")).length, 1);
});

test("content new to a file brings parts of its own: the line comes, the names do not; forgetting the file forgets them", async () => {
  const { authorization, repository } = await setup();
  const totals = await authorization.createPart!(as("ada"), { type: "office.part", parent: "sheet", kind: "sheet.range", name: "Totals", line: { edit: "named", actions: { sort: "all" } } });
  await authorization.grantPart!(as("ada"), part(totals.id), { kind: "user", id: "bob" });
  const adopted = await authorization.adoptParts!("acme", "office.part", "other", [{ id: totals.id, kind: "sheet.range" }, { id: "from-the-browser", kind: "sheet" }], { by: "ada" });
  const copied = adopted.get(totals.id)!;
  assert.notEqual(copied, totals.id);
  const [copy] = await repository.parts("acme", "office.part", [copied]);
  assert.deepEqual([copy.parent, copy.name, copy.line, copy.createdBy, copy.removedAt], ["other", "Totals", { edit: "named", actions: { sort: "all" } }, "ada", undefined]);
  assert.deepEqual(await repository.grants("acme", "office.part", [copied]), [], "the owner is named on nothing, and Bob's grant stays with the original");
  const [stranger] = await repository.parts("acme", "office.part", [adopted.get("from-the-browser")!]);
  assert.deepEqual([stranger.kind, stranger.line], ["sheet", { edit: "named" }]);
  // Adopting what is the file's already changes nothing; whom the module says is named on what came in, as in a
  // shared drive, which nobody owns.
  const again = await authorization.adoptParts!("acme", "office.part", "other", [{ id: copied, kind: "sheet.range" }, { id: "x", kind: "sheet" }], { by: "bob", names: "bob" });
  assert.equal(again.get(copied), copied);
  assert.deepEqual((await repository.grants("acme", "office.part", [again.get("x")!])).map((grant) => [grant.subject, grant.role]), [[{ kind: "user", id: "bob" }, "editor"]]);
  // Content the file had before its parts were kept: the id stays, unless another file's part has it.
  const kept = await authorization.adoptParts!("acme", "office.part", "other", [{ id: "old", kind: "sheet" }, { id: totals.id, kind: "sheet.range" }], { by: "ada", keep: true });
  assert.equal(kept.get("old"), "old");
  assert.notEqual(kept.get(totals.id), totals.id);
  await authorization.forget("acme", "drive.file", ["sheet"]);
  assert.deepEqual(await repository.partsUnder("acme", "office.part", ["sheet"]), []);
  assert.deepEqual(await repository.grants("acme", "office.part", [totals.id]), []);
  assert.equal((await repository.partsUnder("acme", "office.part", ["other"])).length, 5);
});

test("a person's agent that may only read changes no part, and an agent's file answer is the part's first factor", async () => {
  const { authorization } = await setup();
  const totals = await authorization.createPart!(as("ada"), { type: "office.part", parent: "sheet", kind: "sheet.range", line: { edit: "all" } });
  authorization.registerAgentLimits!({ limit: async () => ({ access: "read" }) } as never);
  const agent: ExecutionContext = { ...as("bob"), actor: { ...as("bob").actor, agent: { id: "bob-agent", name: "Bob's agent" } } } as ExecutionContext;
  const decided = (await authorization.decideParts!(agent, "office.part", "sheet", [totals.id], ["view", "edit"])).get(totals.id)!;
  assert.deepEqual([decided.answers.view.allowed, decided.answers.edit.allowed, decided.answers.edit.limitedBy?.kind], [true, false, "agent"]);
});

test("the module that owns the content is asked for what nobody looked at yet before a copy is decided", async () => {
  const { authorization } = await setup();
  authorization.register({ type: "wiki.page", async resolve(_workspace: string, ids: string[]) { return new Map(ids.map((id) => [id, { owner: "ada", parents: [], open: "viewer" }])); } } as never);
  const asked: string[] = [];
  authorization.registerParts!({ type: "wiki.block", parent: "wiki.page" }, async (workspace, parent) => {
    asked.push(parent);
    await authorization.adoptParts!(workspace, "wiki.block", parent, [{ id: "b1", kind: "block", name: "Rules" }], { by: "ada", keep: true });
  });
  await authorization.grant(as("ada"), { workspace: "acme", type: "wiki.page", id: "p" }, { kind: "user", id: "bob" }, "viewer");
  assert.deepEqual((await authorization.unpassedParts!(as("bob"), { workspace: "acme", type: "wiki.page", id: "p" })).map((found: Part) => found.name), ["Rules"]);
  assert.deepEqual(asked, ["p"]);
});
