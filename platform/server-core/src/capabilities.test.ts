import assert from "node:assert/strict";
import { test } from "node:test";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { CatalogError } from "@open-workspace/core/files";
import { chatTaskStates, mentionTaskSchema, type MentionTask } from "@open-workspace/core/mention-task";
import type { AgentPolicy } from "./agents.ts";
import { memoryAudit, noteAudit } from "./audit.ts";
import { ADMINISTRATION_RULE, askedInPerson, askFirst, callOf, confirmedActOf, contextFor, createRegistry, fingerprintOf, holdToConfirmed, inOwnConversation, itemCovers, Picture, withinPlan, type Capability } from "./capabilities.ts";
import { memoryIdempotency, type IdempotencyRepository } from "./idempotency.ts";
import { memoryRequests } from "./requests/memory.ts";
import { createRequests } from "./requests/service.ts";
import { memoryTasks } from "./tasks/memory.ts";
import { createTasks } from "./tasks/queue.ts";

/* The rules of the catalog and the stages of the pipeline (capabilities.ts). */

const definition = (overrides: Partial<CapabilityDefinition> = {}): CapabilityDefinition => ({
  acts: [{ act: "edit", resource: "test.fixture" }],
  id: "notes.note.add", version: 1, module: "notes", kind: "command", description: "Adds a note.",
  input: { type: "object", properties: { text: { type: "string" }, color: { type: "string", enum: ["red", "blue"] } }, required: ["text"] },
  output: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  channels: ["http", "mcp", "automation"], requires: { scopes: ["write"] }, effect: "write", execution: "inline", idempotent: false,
  ...overrides,
});
const note = (overrides: Partial<Capability> = {}): Capability => ({ definition: definition(), run: () => ({ id: "n1" }), ...overrides });
const person = (scopes: ("read" | "write")[] = ["read", "write"], channel: ExecutionContext["channel"] = "mcp") =>
  contextFor({ user: { id: "u1", name: "Ada" }, kind: "person", scopes, workspace: { id: "default", name: "Test", role: "member" } }, channel, "r1");
const refusal = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { if (error instanceof WorkspaceError) return { code: error.code, message: error.message }; throw error; }
  assert.fail("it was not refused");
};

test("a call runs with the context it was given, and answers with the output", async () => {
  const registry = createRegistry();
  let seen: ExecutionContext | undefined;
  registry.register([note({ run: (input, context) => { seen = context; return { id: `for ${input.text}` }; } })]);
  assert.deepEqual(await registry.execute("notes.note.add", { text: "hello" }, person()), { id: "for hello" });
  // The pipeline adds which operation the call is (AGP-044) and its own mark of the call (`callOf`), and nothing else.
  const { operationId, ...given } = seen!;
  assert.equal(typeof operationId, "string");
  assert.ok(callOf(seen!));
  assert.deepEqual(JSON.parse(JSON.stringify(given)), { workspace: "default", role: "member", actor: { id: "u1", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "mcp", requestId: "r1" });
});

test("a mention task carries its queue reach and a reason only while waiting (AGP-071, CHAT-102)", async () => {
  const registry = createRegistry();
  registry.register([note({ definition: definition({ input: mentionTaskSchema }) })]);
  const root = { workspace: "default", type: "chat.message", id: "root" };
  const file = { workspace: "default", type: "drive.file", id: "sheet" };
  const task: MentionTask = {
    id: "task", workspace: "default", conversation: "room", thread: root.id, message: "reply",
    author: "ada", connector: "app", files: [file.id], state: "queued",
    reach: { capability: "notes.note.add", channel: "mcp", items: ["grant-item"],
      targets: [root, file], uses: [{ resource: file, action: "read" }] },
  };
  const submit = (input: Record<string, unknown>) => registry.execute("notes.note.add", input, person());
  for (const state of chatTaskStates) {
    await submit({ ...task, state, ...(state === "waiting_for_input" && { waitReason: "grant" }) });
  }
  await submit({ ...task, state: "waiting_for_input", waitReason: "input" });
  for (const invalid of [
    { state: "retrying" }, { state: "waiting_for_input" }, { waitReason: "grant" },
    { reach: { ...task.reach, items: undefined } }, { reach: { ...task.reach, targets: [file.id] } },
    { reach: { ...task.reach, uses: [{ resource: file }] } },
  ]) {
    assert.equal((await refusal(submit({ ...task, ...invalid }))).code, "invalid_input");
  }
});

test("the catalog refuses a capability that breaks its rules, with every reason", () => {
  const registry = createRegistry();
  assert.throws(() => registry.register([
    note({ definition: definition({ id: "Notes.Add" }) }),
    note({ definition: definition({ id: "other.note.add" }) }),
    note({ definition: definition({ kind: "query" }) }),
    note({ definition: definition({ acts: [{ act: "add", resource: "note", undo: "missing-identifier" }] }) }),
    note({ definition: definition({ input: { type: "object", properties: { text: { type: "text" } } } }) }),
  ]), (error: Error) => {
    assert.match(error.message, /invalid acts declaration/);
    assert.match(error.message, /Notes\.Add: an id is <module>\.<noun>\.<verb> in lower case/);
    assert.match(error.message, /other\.note\.add: the id must start with its module, notes/);
    assert.match(error.message, /a query changes nothing, so its effect is none/);
    assert.match(error.message, /its schema is not valid/);
    return true;
  });
  registry.register([note()]);
  assert.throws(() => registry.register([note()]), /notes\.note\.add: registered twice/);
});

test("a capability declares a nonempty list of acts conditioned on its own input properties", async () => {
  const registry = createRegistry();
  const add = { act: "create", resource: "drive.file" };
  const tint = { act: "edit", resource: "drive.file", when: "color" };
  const register = (acts: CapabilityDefinition["acts"]) => registry.register([note({ definition: definition({ acts }) })]);
  assert.throws(() => registry.register([note({ definition: definition({ acts: undefined }) })]), /invalid acts declaration/);
  assert.throws(() => register([add, { ...add, act: "drive.file.read" }]), /unknown grant act "drive.file.read"/);
  assert.throws(() => register([add, { ...add, resource: "note" }]), /unknown grant resource kind "note"/);
  assert.throws(() => register([]), /invalid acts declaration/);
  assert.throws(() => register([add, { ...tint, when: "toString" }]), /acts.when "toString" must name a declared input property/);
  register([add, tint]);
  assert.deepEqual((await registry.catalog(person()))[0].acts, [add, tint]);
});

test("each stage refuses with its own code", async () => {
  const registry = createRegistry();
  registry.register([note(), note({ definition: definition({ id: "notes.note.share", channels: ["http"] }) })]);
  assert.deepEqual(await refusal(registry.execute("notes.note.remove", {}, person())), { code: "not_found", message: "There is no capability notes.note.remove." });
  assert.deepEqual(await refusal(registry.execute("notes.note.share", { text: "x" }, person())), { code: "unsupported", message: "notes.note.share is not offered over mcp." });
  assert.deepEqual(await refusal(registry.execute("notes.note.add", { text: "x" }, person(["read"]))), { code: "forbidden", message: "notes.note.add needs permission to write." });
  assert.deepEqual(await refusal(registry.execute("notes.note.add", { color: "green" }, person())), { code: "invalid_input", message: "text is needed. color must be one of red, blue." });
  assert.deepEqual(await refusal(registry.execute("notes.note.add", { text: 3 }, person())), { code: "invalid_input", message: "text must be string." });
});

test("a capability that cannot run now is in the catalog with its reason, and refuses with its state", async () => {
  const registry = createRegistry();
  registry.register([note({ availability: () => ({ state: "not_configured", reason: "Set NOTES_FOLDER to the folder for notes." }) })]);
  const [entry] = await registry.catalog(person());
  assert.deepEqual(entry.availability, { state: "not_configured", reason: "Set NOTES_FOLDER to the folder for notes." });
  assert.deepEqual(await refusal(registry.execute("notes.note.add", { text: "x" }, person())), { code: "not_configured", message: "Set NOTES_FOLDER to the folder for notes." });
  // One that cannot even say whether it can run is out of reach, not ready.
  const broken = createRegistry();
  broken.register([note({ availability: () => { throw new Error("The notes service does not answer."); } })]);
  assert.deepEqual((await broken.catalog(person()))[0].availability, { state: "unavailable", reason: "The notes service does not answer." });
});

test("availability is asked for the caller, so that what one organization turned off is off there alone", async () => {
  const registry = createRegistry();
  registry.register([note({
    availability: (context) => context.workspace === "default" ? { state: "not_enabled", reason: "An administrator turned notes off here." } : { state: "ready" },
  })]);
  const elsewhere = { ...person(), workspace: "other" };
  assert.deepEqual((await registry.catalog(person()))[0].availability, { state: "not_enabled", reason: "An administrator turned notes off here." });
  assert.deepEqual((await registry.catalog(elsewhere))[0].availability, { state: "ready" });
  assert.deepEqual(await refusal(registry.execute("notes.note.add", { text: "x" }, person())), { code: "not_enabled", message: "An administrator turned notes off here." });
  assert.deepEqual(await registry.execute("notes.note.add", { text: "x" }, elsewhere), { id: "n1" });
});

test("the catalog shows a caller what its scopes allow and nothing else", async () => {
  const registry = createRegistry();
  registry.register([note(), note({ definition: definition({ id: "notes.note.list", kind: "query", effect: "none", requires: { scopes: ["read"] } }) })]);
  assert.deepEqual((await registry.catalog(person(["read"]))).map((entry) => entry.id), ["notes.note.list"]);
  assert.deepEqual((await registry.catalog(person())).map((entry) => entry.id), ["notes.note.add", "notes.note.list"]);
  assert.deepEqual(await registry.catalog(person(["read"]), ["notes.note.add", "notes.note.missing"]), []);
  assert.deepEqual((await registry.catalog(person(), ["notes.note.list", "notes.note.list"])).map(entry => entry.id), ["notes.note.list"]);
});

test("what an implementation throws becomes a refusal with a code", async () => {
  const registry = createRegistry();
  registry.register([
    note({ definition: definition({ id: "notes.note.find" }), run: () => { throw new WorkspaceError("not_found", "There is no such note."); } }),
    note({ definition: definition({ id: "notes.note.move" }), run: () => { throw new CatalogError("A folder cannot be moved into itself."); } }),
    note({ definition: definition({ id: "notes.note.fail" }), run: () => { throw new Error("disk full"); } }),
  ]);
  assert.equal((await refusal(registry.execute("notes.note.find", { text: "x" }, person()))).code, "not_found");
  assert.deepEqual(await refusal(registry.execute("notes.note.move", { text: "x" }, person())), { code: "conflict", message: "A folder cannot be moved into itself." });
  assert.deepEqual(await refusal(registry.execute("notes.note.fail", { text: "x" }, person())), { code: "internal", message: "disk full" });
});

test("authorization is asked about the resources a call points at", async () => {
  const asked: string[] = [];
  const registry = createRegistry({ authorize: (context, definition, resources) => {
    asked.push(`${context.actor.id} ${definition.id} ${resources.map(({ resource, action }) => `${action} ${resource.id}`).join(",")}`);
    if (resources.some(({ resource }) => resource.id === "secret")) throw new WorkspaceError("forbidden", "Not yours.");
  } });
  let ran = 0;
  registry.register([note({
    resources: (input, context) => [{ resource: { workspace: context.workspace, type: "notes.note", id: String(input.text) }, action: "edit" }],
    run: () => ({ id: String(++ran), name: "x" }),
  })]);
  await registry.execute("notes.note.add", { text: "mine" }, person());
  assert.equal((await refusal(registry.execute("notes.note.add", { text: "secret" }, person()))).code, "forbidden");
  assert.deepEqual(asked, ["u1 notes.note.add edit mine", "u1 notes.note.add edit secret"]);
  // A refusal is decided before the implementation runs.
  assert.equal(ran, 1);
});

test("in testing, an output its schema does not allow is an error", async () => {
  const strict = createRegistry({ checkOutputs: true });
  strict.register([note({ run: () => ({ name: "no id" }) })]);
  assert.deepEqual(await refusal(strict.execute("notes.note.add", { text: "x" }, person())),
    { code: "internal", message: "notes.note.add answered with something its output schema does not allow: id is needed." });
  const lenient = createRegistry();
  lenient.register([note({ run: () => ({ name: "no id" }) })]);
  assert.deepEqual(await lenient.execute("notes.note.add", { text: "x" }, person()), { name: "no id" });
});

test("every call is recorded with who it was for and how it ended", async () => {
  const records: unknown[] = [];
  const registry = createRegistry({ onExecuted: (record) => records.push(record) });
  registry.register([note()]);
  await registry.execute("notes.note.add", { text: "x" }, person());
  await refusal(registry.execute("notes.note.add", {}, person()));
  assert.deepEqual(records, [
    { requestId: "r1", capability: "notes.note.add", workspace: "default", actor: { id: "u1", name: "Ada", kind: "person" }, channel: "mcp", outcome: "done" },
    { requestId: "r1", capability: "notes.note.add", workspace: "default", actor: { id: "u1", name: "Ada", kind: "person" }, channel: "mcp", outcome: "invalid_input" },
  ]);
});

test("a command, and every call refused, is recorded in the audit log; a query that answered is not", async () => {
  const audit = memoryAudit();
  const registry = createRegistry({ audit, now: () => 500 });
  registry.register([note(), note({ definition: definition({ id: "notes.note.list", kind: "query", effect: "none", requires: { scopes: ["read"] }, input: { type: "object" } }), run: () => ({ id: "n" }) })]);
  await registry.execute("notes.note.add", { text: "hello" }, { ...person(), correlationId: "chain-1" });
  await registry.execute("notes.note.list", {}, person());
  await refusal(registry.execute("notes.note.add", { text: "hello" }, person(["read"])));
  const records = await audit.list({ workspace: "default", limit: 10 });
  assert.deepEqual(records.map(({ capability, outcome, at, correlationId, actor }) => ({ capability, outcome, at, correlationId, actor: actor.id })), [
    { capability: "notes.note.add", outcome: "forbidden", at: 500, correlationId: undefined, actor: "u1" },
    { capability: "notes.note.add", outcome: "done", at: 500, correlationId: "chain-1", actor: "u1" },
  ]);
});

test("a command with an idempotency key runs once, answers the same again, and refuses the key for another input", async () => {
  const registry = createRegistry({ idempotency: memoryIdempotency() });
  let runs = 0;
  let fail = true;
  registry.register([note({ authorizeResult() {}, run: (input) => {
    runs++;
    if (fail) { fail = false; throw new Error("The disk is full."); }
    return { id: `n${runs}:${input.text}` };
  } })]);
  const keyed = { ...person(), idempotencyKey: "key-1" };
  // A call that failed leaves its key free for the next try.
  await refusal(registry.execute("notes.note.add", { text: "hi" }, keyed));
  assert.deepEqual(await registry.execute("notes.note.add", { text: "hi" }, keyed), { id: "n2:hi" });
  assert.deepEqual(await registry.execute("notes.note.add", { text: "hi" }, keyed), { id: "n2:hi" });
  assert.equal(runs, 2);
  assert.deepEqual(await refusal(registry.execute("notes.note.add", { text: "something else" }, keyed)),
    { code: "conflict", message: "That idempotency key was used for another call. Use a new key for a new call." });
  // Without a key, every call runs.
  await registry.execute("notes.note.add", { text: "hi" }, person());
  assert.equal(runs, 3);
});

test("a module an organization turned off is in its catalog as not_enabled and refused there, and nowhere else (EXT-11, AT-28)", async () => {
  const asked: string[] = [];
  const registry = createRegistry({
    async modulesOff(workspace) {
      asked.push(workspace);
      return new Set(workspace === "default" ? ["notes"] : []);
    },
  });
  registry.register([note(), note({ definition: definition({ id: "notes.note.list", kind: "query", effect: "none" }) })]);
  const catalog = await registry.catalog(person());
  assert.deepEqual(catalog.map((entry) => entry.availability.state), ["not_enabled", "not_enabled"]);
  // The catalog asks once, however many capabilities the module has.
  assert.deepEqual(asked, ["default"]);
  assert.equal((await refusal(registry.execute("notes.note.add", { text: "x" }, person()))).code, "not_enabled");
  const elsewhere = { ...person(), workspace: "other" };
  assert.deepEqual(await registry.execute("notes.note.add", { text: "x" }, elsewhere), { id: "n1" });
});

test("administration reaches MCP only where the organization opened it, and is checked call by call when it is (ADM-06, AT-50)", async () => {
  let opened = false;
  const registry = createRegistry({ administrationOverMcp: async () => opened });
  registry.register([note({ definition: definition({ id: "notes.setting.change", channels: ["http"], administrative: true, leftOut: { mcp: "Only where opened.", cli: "Not for terminals.", automation: "Not a step." } }) })]);
  const channels = async () => (await registry.catalog(person()))[0].channels;
  const leftOut = async () => (await registry.catalog(person()))[0].leftOut;
  assert.deepEqual(await channels(), ["http"]);
  assert.deepEqual(await leftOut(), { mcp: "Only where opened.", cli: "Not for terminals.", automation: "Not a step." });
  assert.equal((await refusal(registry.execute("notes.setting.change", { text: "x" }, person()))).code, "unsupported");
  opened = true;
  assert.deepEqual(await channels(), ["http", "mcp"]);
  // The catalog names no reason for a channel it serves the capability on.
  assert.deepEqual(await leftOut(), { cli: "Not for terminals.", automation: "Not a step." });
  assert.deepEqual(await registry.execute("notes.setting.change", { text: "x" }, person()), { id: "n1" });
  // Opened, its scopes are still asked for.
  assert.equal((await refusal(registry.execute("notes.setting.change", { text: "x" }, person(["read"])))).code, "forbidden");
});

test("long work is checked, then handed to the queue; the task's own call does it", async () => {
  const deferred: { id: string; input: unknown }[] = [];
  let ran = 0;
  const registry = createRegistry({ defer: async (id, input) => { deferred.push({ id, input }); return { task: "t1" }; } });
  registry.register([note({ definition: definition({ execution: "task" }), run: () => { ran++; return { id: "n1" }; } })]);
  assert.equal((await refusal(registry.execute("notes.note.add", {}, person()))).code, "invalid_input");
  assert.deepEqual(await registry.execute("notes.note.add", { text: "x" }, person()), { task: "t1" });
  assert.deepEqual([deferred, ran], [[{ id: "notes.note.add", input: { text: "x" } }], 0]);
  assert.deepEqual(await registry.execute("notes.note.add", { text: "x" }, { ...person(), taskId: "t1" }), { id: "n1" });
  assert.equal(ran, 1);
});

test("long work takes a callback address besides its own input, which the pipeline hands to the queue and the capability never sees (AGF-005)", async () => {
  const deferred: { input: unknown; callback?: string }[] = [];
  let seen: unknown;
  const registry = createRegistry({ defer: async (_id, input, _context, options) => { deferred.push({ input, ...options }); return { task: "t1" }; } });
  registry.register([note({ definition: definition({ execution: "task", input: { ...definition().input, additionalProperties: false } }), run: (input) => { seen = input; return { id: "n1" }; } })]);
  // Every channel describes it: the catalog, the definitions OpenAPI and MCP are made from.
  const shown = registry.definitions()[0].input.properties as Record<string, { type: string }>;
  assert.deepEqual([shown.text.type, shown.callback.type], ["string", "string"]);
  assert.equal(((await registry.catalog(person()))[0].input.properties as Record<string, unknown>).callback !== undefined, true);

  assert.deepEqual(await registry.execute("notes.note.add", { text: "x", callback: "https://hooks.example.com/done" }, person()), { task: "t1" });
  assert.deepEqual(deferred, [{ input: { text: "x" }, callback: "https://hooks.example.com/done" }]);
  assert.equal((await refusal(registry.execute("notes.note.add", { text: "x", callback: 5 }, person()))).code, "invalid_input");
  // The task's own call gets the input without it.
  await registry.execute("notes.note.add", { text: "x" }, { ...person(), taskId: "t1" });
  assert.deepEqual(seen, { text: "x" });
  // Work done at once takes no callback, and a capability cannot name an input of its own so.
  const inline = createRegistry();
  inline.register([note()]);
  assert.equal((inline.definitions()[0].input.properties as Record<string, unknown>).callback, undefined);
  assert.throws(() => createRegistry().register([note({
    definition: definition({ execution: "task", input: { type: "object", properties: { callback: { type: "string" } } } }),
  })]), /callback is the address/);
  const noQueue = createRegistry();
  noQueue.register([note({ definition: definition({ execution: "task" }) })]);
  assert.equal((await refusal(noQueue.execute("notes.note.add", { text: "x", callback: "https://hooks.example.com/done" }, person()))).code, "unsupported");
});

test("a check takes a call through the pipeline without running it or recording it, and asks the capability's own check (FLW-020)", async () => {
  const audit = memoryAudit();
  const registry = createRegistry({
    audit,
    authorize(_context, _definition, uses) { if (uses.some((use) => use.resource.id === "locked")) throw new WorkspaceError("forbidden", "Ada can no longer edit Locked."); },
  });
  let ran = 0;
  registry.register([note({
    run: () => { ran += 1; return { id: "n1" }; },
    resources: (input) => [{ resource: { workspace: "default", type: "notes.note", id: String(input.text) }, action: "edit" }],
    check: (input) => input.color === "blue" ? [{ code: "column_missing", message: "There is no column Blue.", fix: "Choose another column.", path: "/color" }] : [],
  })]);
  assert.deepEqual(await registry.check("notes.note.add", { text: "hello" }, person()), { findings: [] });
  assert.deepEqual(await registry.check("notes.note.add", { text: "hello", color: "blue" }, person()), {
    findings: [{ code: "column_missing", message: "There is no column Blue.", fix: "Choose another column.", path: "/color" }],
  });
  assert.deepEqual((await registry.check("notes.note.add", {}, person())).refusal, { code: "invalid_input", message: "text is needed." });
  assert.deepEqual((await registry.check("notes.note.add", { text: "locked" }, person())).refusal, { code: "forbidden", message: "Ada can no longer edit Locked." });
  assert.deepEqual((await registry.check("notes.note.add", { text: "x" }, person(["read"]))).refusal?.code, "forbidden");
  assert.deepEqual((await registry.check("notes.none.add", { text: "x" }, person())).refusal?.code, "not_found");
  assert.equal(ran, 0);
  assert.deepEqual(await audit.list({ workspace: "default", limit: 10 }), []);
});

test("a preview is asked only of a capability that declares one, and keeps no idempotent answer (FLW-021)", async () => {
  const registry = createRegistry({ idempotency: memoryIdempotency() });
  const previews: boolean[] = [];
  registry.register([
    note({ definition: definition({ preview: true }), run: (_input, context) => { previews.push(Boolean(context.preview)); return { id: context.preview ? "would-be" : "n1" }; } }),
    note({ definition: definition({ id: "notes.note.send", effect: "external" }) }),
  ]);
  const previewing = { ...person(), preview: true as const, idempotencyKey: "k1" };
  assert.deepEqual(await registry.execute("notes.note.add", { text: "a" }, previewing), { id: "would-be" });
  assert.deepEqual(await registry.execute("notes.note.add", { text: "a" }, { ...person(), idempotencyKey: "k1" }), { id: "n1" });
  assert.deepEqual(previews, [true, false]);
  assert.deepEqual(await refusal(registry.execute("notes.note.send", { text: "a" }, previewing)), { code: "unsupported", message: "notes.note.send cannot show what it would do without doing it." });
});

test("a flow previews a task without queuing work or sending a callback (FLW-021)", async () => {
  const queued: unknown[] = [];
  const registry = createRegistry({ defer: async (...args) => { queued.push(args); return { task: "t1" }; } });
  const task = note({
    definition: definition({ execution: "task", preview: true }),
    run(input, context) {
      assert.equal(context.preview, true);
      assert.deepEqual(input, { text: "x" });
      return { id: "would-be" };
    },
  });
  registry.register([task]);
  const input = { text: "x", callback: "https://hooks.example.com/done" };
  assert.deepEqual(await registry.execute("notes.note.add", input, { ...person(), preview: true }), { id: "would-be" });
  assert.deepEqual(queued, []);
  const noQueue = createRegistry();
  noQueue.register([task]);
  assert.deepEqual(await noQueue.execute("notes.note.add", input, { ...person(), preview: true }), { id: "would-be" });
});

test("receipt keys belong to the OAuth grant and a one-time response is never stored", async () => {
  const store = memoryIdempotency();
  const saved: unknown[] = [];
  let readable = true;
  const registry = createRegistry({ idempotency: { ...store, async complete(workspace, actor, key, output) {
    saved.push(output);
    await store.complete(workspace, actor, key, output);
  } } });
  registry.registerAgentResources({
    targets: (_definition, type, _input, context) => ({ targets: [{ workspace: context.workspace, type, id: "note" }], uses: [] }),
    covers: async (context, item, _workspace, act, target) => item.grant === context.delegation?.grant && item.acts.includes(act) && item.resource.id === target.id,
  });
  registry.registerGrantStore({
    items: async context => [{ id: "item", grant: context.delegation!.grant, acts: ["edit"], resource: { kind: "test.fixture", id: "note" },
      confirm: false, source: "consent", grantedBy: context.actor.id, createdAt: 1 }],
    consume: async () => {},
    bindTask: async () => assert.fail("inline commands never bind a task"),
  });
  let calls = 0;
  registry.register([note({ authorizeResult() { if (!readable) throw new WorkspaceError("forbidden", "Access was removed."); }, run: () => ({ id: String(++calls) }) }), note({ definition: { ...definition(), id: "notes.key.create", oneTimeResult: true }, run: () => ({ id: "example-credential" }) })]);
  const ctx = (grant: string) => ({ ...person(), idempotencyKey: "the-same-key", delegation: { client: "portal", name: "Portal", grant } });
  const one = await registry.execute("notes.note.add", { text: "one" }, ctx("first"));
  const two = await registry.execute("notes.note.add", { text: "two" }, ctx("second"));
  assert.notDeepEqual(one, two);
  assert.deepEqual(await registry.execute("notes.note.add", { text: "one" }, ctx("first")), one);
  assert.deepEqual(await registry.execute("notes.note.add", { text: "two" }, ctx("second")), two);
  assert.equal(calls, 2);
  readable = false;
  await assert.rejects(registry.execute("notes.note.add", { text: "one" }, ctx("first")), /Access was removed/);
  assert.equal(calls, 2);
  const once = { ...ctx("first"), idempotencyKey: "one-time" };
  assert.deepEqual(await registry.execute("notes.key.create", { text: "test" }, once), { id: "example-credential" });
  await assert.rejects(registry.execute("notes.key.create", { text: "test" }, once), /one-time result/);
  assert.deepEqual(saved, [{ value: one }, { value: two }, null]);
  const now = Date.now();
  await store.claim({ workspace: "default", actor: "u1", key: "old", capability: "notes.note.add", fingerprint: "old", createdAt: now, expiresAt: now + 60_000 });
  await assert.rejects(registry.execute("notes.note.add", { text: "new" }, { ...ctx("second"), idempotencyKey: "old" }), /older receipt/);
  assert.equal(calls, 2);
});


test("keyed image commands and commands without a read check report completion without replaying the effect", async () => {
  const registry = createRegistry({ idempotency: memoryIdempotency() });
  let writes = 0;
  registry.register([
    note({ run() { writes++; return { id: "one" }; } }),
    note({ definition: definition({ id: "notes.image.create" }), authorizeResult() {}, run() { writes++; return new Picture(new Uint8Array([1]), "image/png"); } }),
  ]);
  for (const id of ["notes.note.add", "notes.image.create"]) {
    const context = { ...person(), idempotencyKey: id };
    await registry.execute(id, { text: "hello" }, context);
    await assert.rejects(registry.execute(id, { text: "hello" }, context), /operation completed/);
  }
  assert.equal(writes, 2);
});

// A rule the organization set: ask first before what leaves the workspace.
const organizationAsks: AgentPolicy = {
  async decide(_context, { effect }) {
    return { decision: effect === "external" ? "ask" : "allowed", rule: { key: effect, level: "organization" }, because: "The organization asks first." };
  },
};

test("a rule nobody set asks an outside app's person and a person's own agent, and does not ask a service account", async () => {
  const registry = createRegistry();
  const acts = [{ act: "read", resource: "office.input" }];
  registry.register([note({ definition: definition({ id: "notes.note.send", effect: "external", acts }) })]);
  const asked = async (context: ExecutionContext) => assert.rejects(registry.execute("notes.note.send", { text: "One" }, context), (error: WorkspaceError) => {
    assert.deepEqual(error.toBody().detail, { resolution: "approve_yourself" });
    return true;
  });
  // Decision 0042's default applies to an app acting for a person. Without a request service nobody can be asked.
  await asked({ ...person(), delegation: { grant: "app-grant", client: "app", name: "Notes app" } });
  await asked({ ...person(), actor: { ...person().actor, agent: { id: "agent", name: "Mochi" } } });
  // A service account has no person: a rule nobody set lets it through to its own grants on the resource.
  const service = contextFor({ user: { id: "job", name: "Job" }, kind: "service", scopes: ["write"], workspace: { id: "default", name: "Test", role: "member" } }, "mcp");
  assert.deepEqual(await registry.execute("notes.note.send", { text: "Two" }, service), { id: "n1" });
});

function confirming(policy?: AgentPolicy, idempotency: IdempotencyRepository = memoryIdempotency()) {
  let clock = 1_000_000;
  const tasks = createTasks({
    repository: memoryTasks(), now: () => clock, asked: (id) => requests.standing(id),
    // A task an app asked for runs under the app's grant, as the server restores it.
    contextOf: async (task) => ({ workspace: task.workspace, actor: task.actor, scopes: task.scopes, channel: "automation", requestId: task.requestId, correlationId: task.correlationId,
      ...(task.grantId ? { delegation: { grant: task.grantId, client: "app", name: "Notes app" } } : {}) }),
  });
  const requests = createRequests({ repository: memoryRequests(), tasks, now: () => clock });
  requests.registerManagers({ type: "identity.serviceaccount", managedBy: async (context) => context.actor.id === "lead" ? ["job"] : [], people: async () => ["lead"] });
  const registry = createRegistry({ requests, idempotency, now: () => clock, defer: (_id, input, context) => tasks.enqueue("notes.task.run", input, context, { ...(context.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}) }) });
  if (policy) registry.registerAgentPolicy(policy);
  tasks.registerAgentCheck(registry.recheckTask);
  tasks.defineQueue({ name: "work", concurrency: 1, timeoutMs: 1000, maxWaiting: 9, maxWaitingPerOrganization: 9, organizationShare: 1 });
  const sent: unknown[] = [];
  const acts = [{ act: "read", resource: "office.input" }];
  const input = { type: "object" as const, required: ["to"], properties: { to: { type: "array", items: { type: "string" } }, attachments: { type: "array", items: { type: "object", properties: { id: { type: "string" }, version: { type: "string" } } } } } };
  registry.register([
    note({ definition: definition({ id: "notes.note.send", effect: "external", acts, input, channels: ["http", "mcp", "automation"] }), run: (given) => { sent.push(given); return { id: `sent-${sent.length}` }; } }),
    note({ definition: definition({ id: "notes.note.queue", effect: "external", acts, input, execution: "task" }), run: (given) => { sent.push(given); return { id: `queued-${sent.length}` }; } }),
    note({ definition: definition({ id: "notes.note.forward", acts, input }), run: (given, context) => registry.execute("notes.note.send", given, context) }),
  ]);
  tasks.define({ kind: "notes.task.run", queue: "work", description: "Runs the queued send.", run: (given, { context }) => registry.execute("notes.note.queue", given, context) });
  tasks.define({ kind: "notes.task.forward", queue: "work", description: "Sends as a step of other work.", run: (given, { context }) => registry.execute("notes.note.send", given, context) });
  const app = (): ExecutionContext => ({ ...person(), delegation: { grant: "app-grant", client: "app", name: "Notes app" } });
  const signedIn = (id = "u1", role: "member" | "admin" = "member"): ExecutionContext => contextFor({ user: { id, name: id }, kind: "person", scopes: ["read", "write"], workspace: { id: "default", name: "Test", role } }, "http");
  const refused = async (work: Promise<unknown>) => {
    try { await work; } catch (error) { if (error instanceof WorkspaceError) return error.toBody() as { code: string; message: string; detail: { resolution: string; request?: { id: string; state: string; link: string } } }; throw error; }
    return assert.fail("it was not refused");
  };
  const turn = async () => { await tasks.tick(); await tasks.idle(); };
  return { registry, requests, tasks, sent, app, signedIn, refused, turn, pass: (ms: number) => { clock += ms; } };
}

test("an act that asks first is refused with a request, and once approved the same call runs once, however often it is approved or retried (AGP-031)", async () => {
  const { registry, requests, sent, app, signedIn, refused, pass } = confirming();
  const quote = { to: ["chen@example.com"], attachments: [{ id: "f1", version: "3" }] };
  const first = await refused(registry.execute("notes.note.send", quote, app()));
  assert.deepEqual([first.code, first.detail.resolution, first.detail.request?.state], ["forbidden", "approve_yourself", "waiting"]);
  const id = first.detail.request!.id;
  assert.equal(first.detail.request!.link, `/#/requests/${id}`);
  // Asked again before it is decided, it is the same request; a look without doing makes none.
  assert.equal((await refused(registry.execute("notes.note.send", quote, app()))).detail.request!.id, id);
  assert.deepEqual((await registry.check("notes.note.send", { to: ["new@example.com"] }, app())).refusal?.detail, { resolution: "approve_yourself" });
  const shown = await requests.get(signedIn(), id);
  assert.deepEqual([shown.kind, shown.capability, shown.shown, shown.mayDecide, shown.app?.name], ["confirmation", "notes.note.send", { recipients: ["chen@example.com"], attachments: [{ id: "f1", version: "3" }] }, true, "Notes app"]);
  assert.equal(sent.length, 0);
  // The app does not give its person's answer.
  assert.equal((await refused(requests.decide(app(), id, "approve"))).code, "forbidden");

  await requests.decide(signedIn(), id, "approve");
  await requests.decide(signedIn(), id, "approve");
  assert.deepEqual(await registry.execute("notes.note.send", quote, app()), { id: "sent-1" });
  // A retry does not send again: the first answer is what is left of the act.
  for (let retry = 0; retry < 2; retry++) {
    const again = await registry.execute("notes.note.send", quote, app()).catch((error: WorkspaceError) => error.toBody());
    assert.ok((again as { id?: string }).id === "sent-1" || (again as { code?: string }).code === "conflict", JSON.stringify(again));
  }
  // Under a key of its own the same act is another operation: it asks on its own, and runs once under that key.
  const keyed = { ...app(), idempotencyKey: "k1" };
  const other = (await refused(registry.execute("notes.note.send", quote, keyed))).detail.request!;
  assert.deepEqual([other.state, other.id === id], ["waiting", false]);
  assert.deepEqual(sent, [quote]);
  await requests.decide(signedIn(), other.id, "approve");
  assert.deepEqual(await registry.execute("notes.note.send", quote, keyed), { id: "sent-2" });
  const repeated = await registry.execute("notes.note.send", quote, keyed).catch((error: WorkspaceError) => error.toBody());
  assert.ok((repeated as { id?: string }).id === "sent-2" || (repeated as { code?: string }).code === "conflict", JSON.stringify(repeated));
  assert.deepEqual(sent, [quote, quote]);
  // Another recipient, another attachment's version, or one more: another act, which asks again.
  for (const changed of [{ ...quote, to: ["li@example.com"] }, { ...quote, attachments: [{ id: "f1", version: "4" }] }, { ...quote, to: [...quote.to, "li@example.com"] }]) {
    const other = await refused(registry.execute("notes.note.send", changed, app()));
    assert.deepEqual([other.detail.request!.state, other.detail.request!.id === id], ["waiting", false]);
  }
  // Another app's same call is its own asking, as is the person's other grant.
  assert.notEqual((await refused(registry.execute("notes.note.send", quote, { ...app(), delegation: { grant: "other-grant", client: "other", name: "Other" } }))).detail.request!.id, id);
  // Once nothing is left of the act, the same call is a new act: the confirmation held for one.
  pass(25 * 60 * 60 * 1000);
  const later = await refused(registry.execute("notes.note.send", quote, app()));
  assert.deepEqual([later.detail.request!.state, later.detail.request!.id === id], ["waiting", false]);
  assert.equal(sent.length, 2);
});

test("a confirmed act is handed what was approved, and one that changes after the last check asks again and does nothing (issue #479)", async () => {
  const { registry, requests, app, signedIn, refused } = confirming();
  // A draft kept on the server: the input names it, the state says whom it reaches.
  const drafts = new Map<string, string[]>([["d1", ["chen@example.com"]]]);
  const sent: { to: string[]; confirmed?: unknown }[] = [];
  const reach = (draft: string) => ({ shown: { recipients: drafts.get(draft) ?? [] }, bound: { draft } });
  // What lands between the pipeline's last check and the send: a recipient added to the draft.
  let landing: (() => void) | undefined;
  const acts = [{ act: "read", resource: "office.input" }];
  registry.register([
    note({
      definition: definition({ id: "notes.draft.send", effect: "external", acts, input: { type: "object", required: ["draft"], properties: { draft: { type: "string" } } } }),
      confirmation: (input) => reach(String(input.draft)),
      run: async (input, context) => {
        landing?.();
        const draft = String(input.draft);
        // The send holds the very recipients it sends to against the approval.
        holdToConfirmed(context, reach(draft));
        sent.push({ to: drafts.get(draft)!, confirmed: confirmedActOf(context) });
        // A capability it calls in turn is not handed this one's approval.
        await registry.execute("notes.note.add", { text: "sent" }, { ...context, idempotencyKey: undefined });
        return { id: `sent-${sent.length}` };
      },
    }),
    note({ definition: definition({ acts }), run: (_input, context) => { assert.equal(confirmedActOf(context), undefined); return { id: "n1" }; } }),
  ]);
  const first = (await refused(registry.execute("notes.draft.send", { draft: "d1" }, app()))).detail.request!.id;
  assert.deepEqual((await requests.get(signedIn(), first)).shown, { recipients: ["chen@example.com"] });
  await requests.decide(signedIn(), first, "approve");

  // The draft gains a recipient after the last check and before the send: nothing is sent, and the person is asked
  // about the act as it would now be.
  landing = () => { drafts.set("d1", ["chen@example.com", "li@example.com"]); landing = undefined; };
  const again = await refused(registry.execute("notes.draft.send", { draft: "d1" }, app()));
  assert.deepEqual([again.code, again.detail.resolution, again.detail.request?.state], ["forbidden", "approve_yourself", "waiting"]);
  assert.notEqual(again.detail.request!.id, first);
  assert.deepEqual((await requests.get(signedIn(), again.detail.request!.id)).shown, { recipients: ["chen@example.com", "li@example.com"] });
  assert.equal(sent.length, 0);

  // Approved as it is, it is sent once, and the capability was handed what was approved.
  await requests.decide(signedIn(), again.detail.request!.id, "approve");
  assert.deepEqual(await registry.execute("notes.draft.send", { draft: "d1" }, app()), { id: "sent-1" });
  assert.deepEqual(sent, [{ to: ["chen@example.com", "li@example.com"], confirmed: reach("d1") }]);
  // A call nobody confirmed is handed nothing, and holding it to nothing refuses nothing.
  assert.equal(confirmedActOf(app()), undefined);
  holdToConfirmed(app(), reach("d1"));
});

test("a resumed proposal can use only its original confirmation, including a change during the write", async () => {
  const { registry, requests, app, signedIn, refused } = confirming();
  let version = 1;
  let duringWrite = false;
  let writes = 0;
  const act = () => ({ shown: { targetVersion: String(version) } });
  const capability = "notes.draft.send";
  registry.register([note({ definition: definition({ id: capability, effect: "external", acts: [{ act: "read", resource: "office.input" }] }),
    confirmation: act, run: (_input, context) => {
      if (duringWrite) version++;
      holdToConfirmed(context, act());
      return { writes: ++writes };
    },
  })]);
  const first = askFirst({ ...app(), idempotencyKey: "one-proposal" }, "Send this draft");
  const input = { text: "draft" };
  const request = (await registry.ask(capability, input, first))!;
  const original = askFirst(first, "Send this draft", undefined, undefined, request.id);
  assert.equal((await refused(registry.execute(capability, input, original))).detail.request?.id, request.id);
  await requests.decide(signedIn(), request.id, "approve");
  version++;
  assert.equal((await refused(registry.execute(capability, input, original))).code, "conflict");
  version--;
  const wrong = askFirst(first, "Send this draft", undefined, undefined, "another-request");
  assert.equal((await refused(registry.execute(capability, input, wrong))).code, "conflict");
  duringWrite = true;
  assert.equal((await refused(registry.execute(capability, input, original))).code, "conflict");
  assert.equal(writes, 0);
  assert.deepEqual(await requests.list(signedIn(), { role: "decider", states: ["waiting"] }), []);
});

test("a key whose confirmed act ran answers what it answered, without asking again, and only for the app that gave it (issue 483)", async () => {
  const { registry, requests, sent, app, signedIn, refused } = confirming();
  // What the act resolves to can change after it ran, as a draft's recipients can: the same key is still that act.
  let recipients = ["chen@example.com"];
  registry.register([note({ definition: definition({ id: "notes.draft.send", effect: "external", acts: [{ act: "read", resource: "office.input" }], input: { type: "object", properties: { draft: { type: "string" } } }, channels: ["http", "mcp"] }),
    confirmation: () => ({ shown: { recipients: [...recipients] } }), run: (given) => { sent.push(given); return { id: `draft-${sent.length}` }; } })]);
  const keyed = { ...app(), idempotencyKey: "send-once" };
  const asked = (await refused(registry.execute("notes.draft.send", { draft: "d1" }, keyed))).detail.request!;
  await requests.decide(signedIn(), asked.id, "approve");
  assert.deepEqual(await registry.execute("notes.draft.send", { draft: "d1" }, keyed), { id: "draft-1" });
  recipients = ["chen@example.com", "li@example.com"];
  const waiting = async () => (await requests.list(signedIn(), { role: "decider" })).filter((request) => request.state === "waiting").length;
  const before = await waiting();
  for (let retry = 0; retry < 2; retry++) assert.deepEqual(await registry.execute("notes.draft.send", { draft: "d1" }, keyed), { id: "draft-1" });
  assert.equal(await waiting(), before, "no new request for an act that already ran");
  // The key with another input is a conflict, not a new act to ask about.
  assert.equal((await refused(registry.execute("notes.draft.send", { draft: "d2" }, keyed))).code, "conflict");
  // Another app's same key and input is its own call: it is asked about, never answered the first app's result.
  const other = { ...keyed, delegation: { grant: "other-grant", client: "other", name: "Other" } };
  const theirs = await refused(registry.execute("notes.draft.send", { draft: "d1" }, other));
  assert.deepEqual([theirs.code, theirs.detail.request?.state], ["forbidden", "waiting"]);
  assert.equal(sent.length, 1);
});

test("looking for what a key answered claims nothing, so a repeat meanwhile is not told it is still running (issue 483)", async () => {
  const store = memoryIdempotency();
  const claimed: string[] = [];
  const watched: IdempotencyRepository = { ...store, claim: (entry) => { claimed.push(entry.key); return store.claim(entry); } };
  const { registry, requests, app, signedIn, refused } = confirming(undefined, watched);
  const keyed = { ...app(), idempotencyKey: "look-only" };
  const quote = { to: ["chen@example.com"] };
  // Asked about, nothing is claimed: a repeat that comes meanwhile asks about the same act and is not told a key is running.
  const [asked, meanwhile] = await Promise.all([refused(registry.execute("notes.note.send", quote, keyed)), refused(registry.execute("notes.note.send", quote, keyed))]);
  assert.deepEqual([asked.code, meanwhile.code, meanwhile.detail.request?.id === asked.detail.request?.id], ["forbidden", "forbidden", true]);
  assert.deepEqual(claimed, []);
  await requests.decide(signedIn(), asked.detail.request!.id, "approve");
  assert.deepEqual(await registry.execute("notes.note.send", quote, keyed), { id: "sent-1" });
  // Run, the act claims its keys; its repeat is answered from them by a look alone.
  const afterRun = claimed.length;
  assert.ok(afterRun > 0);
  assert.deepEqual(await registry.execute("notes.note.send", quote, keyed), { id: "sent-1" });
  assert.equal(claimed.length, afterRun);
});

test("a trusted terminal's call runs without asking first, and a task's credential is never trusted (K1)", async () => {
  const { registry, sent, app, refused } = confirming();
  const trusted = (extra: object = {}): ExecutionContext => ({ ...app(), delegation: { ...app().delegation!, trust: "trust-1", trustedUntil: Number.MAX_SAFE_INTEGER, ...extra } });
  assert.deepEqual(await registry.execute("notes.note.send", { to: ["chen@example.com"] }, trusted()), { id: "sent-1" });
  // Run out, or carried by a mention task's credential, it asks as any app's call does.
  for (const extra of [{ trustedUntil: 1 }, { task: "mention-task" }]) {
    const asked = await refused(registry.execute("notes.note.send", { to: ["li@example.com"] }, trusted(extra)));
    assert.equal(asked.code, "forbidden", JSON.stringify(extra));
  }
  assert.equal(sent.length, 1);
});

test("a declined confirmation refuses the act, and asking again is a new request", async () => {
  const { registry, requests, sent, app, signedIn, refused } = confirming();
  const quote = { to: ["chen@example.com"] };
  const id = (await refused(registry.execute("notes.note.send", quote, app()))).detail.request!.id;
  assert.equal((await requests.decide(signedIn(), id, "decline", "Not yet")).state, "declined");
  const again = await refused(registry.execute("notes.note.send", quote, app()));
  assert.deepEqual([again.detail.request!.state, again.detail.request!.id === id], ["waiting", false]);
  assert.equal(sent.length, 0);
});

test("work that answers with a task is queued once its confirmation is approved, and its task runs it once", async () => {
  const { registry, requests, tasks, sent, app, signedIn, refused, turn } = confirming();
  const quote = { to: ["chen@example.com"] };
  const id = (await refused(registry.execute("notes.note.queue", quote, app()))).detail.request!.id;
  await turn();
  assert.equal(sent.length, 0, "nothing is queued before the answer");
  await requests.decide(signedIn(), id, "approve");
  const queued = await registry.execute("notes.note.queue", quote, app()) as { id: string };
  assert.equal((await registry.execute("notes.note.queue", quote, app()) as { id: string }).id, queued.id, "a retry answers the same task");
  await turn();
  await turn();
  const done = await tasks.get(queued.id);
  assert.deepEqual([done?.state, done?.output, sent.length], ["done", { id: "queued-1" }, 1]);
  assert.ok((await requests.get(signedIn(), id)).usedAt);
});

test("a task whose step asks first waits, goes on once when it is approved, and fails with the reason when it is declined (AGP-031)", async () => {
  const { requests, tasks, sent, app, signedIn, turn } = confirming();
  const start = async (to: string) => (await tasks.enqueue("notes.task.forward", { to: [to] }, app())).id;
  const [approved, declined] = [await start("chen@example.com"), await start("li@example.com")];
  await turn();
  await turn();
  assert.deepEqual([(await tasks.get(approved))?.state, (await tasks.get(declined))?.state], ["waiting", "waiting"]);
  const asked = await requests.list(signedIn(), { role: "decider" });
  const of = (task: string) => asked.find((request) => request.task === task)!.id;
  assert.equal((await tasks.get(approved))?.waitingFor, `A decision on request ${of(approved)}.`);
  await requests.decide(signedIn(), of(approved), "approve");
  await requests.decide(signedIn(), of(approved), "approve");
  await requests.decide(signedIn(), of(declined), "decline", "Wrong customer");
  await turn();
  await turn();
  const done = await tasks.get(approved);
  assert.deepEqual([done?.state, done?.output, sent], ["done", { id: "sent-1" }, [{ to: ["chen@example.com"] }]]);
  const failed = await tasks.get(declined);
  assert.deepEqual([failed?.state, failed?.error?.message], ["failed", `Request ${of(declined)} was declined: Wrong customer`]);
});

test("a service account is asked only by a rule a level set, and those who answer for it confirm", async () => {
  const { registry, requests, sent, signedIn, refused } = confirming(organizationAsks);
  const service = contextFor({ user: { id: "job", name: "Job" }, kind: "service", scopes: ["write"], workspace: { id: "default", name: "Test", role: "member" } }, "mcp");
  const quote = { to: ["chen@example.com"] };
  const first = await refused(registry.execute("notes.note.send", quote, service));
  assert.deepEqual([first.code, first.detail.resolution, first.detail.request?.state], ["forbidden", "ask_admin", "waiting"]);
  const id = first.detail.request!.id;
  assert.deepEqual((await requests.list(signedIn("lead"), { role: "decider" })).map((request) => [request.id, request.asker.kind, request.deciders]),
    [[id, "service", [{ kind: "managers", type: "identity.serviceaccount", id: "job" }]]]);
  assert.deepEqual(await requests.list(signedIn("u1"), { role: "decider" }), [], "another member is not asked");
  await requests.decide(signedIn("lead"), id, "approve");
  assert.deepEqual(await registry.execute("notes.note.send", quote, service), { id: "sent-1" });
  assert.equal(sent.length, 1);
});

test("a rule that forbids and may be excepted asks the administrator it names, and nobody excepts themselves (AGP-011)", async () => {
  const policy: AgentPolicy = { async decide(_context, { effect }) {
    return effect === "external" ? { decision: "forbidden", rule: { key: "data.leaves", level: "organization" }, because: "Quote data stays inside.", exception: { administrator: "root" } }
      : { decision: "allowed", rule: { key: effect, level: "default" }, because: "" };
  } };
  const { registry, requests, sent, app, signedIn, refused } = confirming(policy);
  const quote = { to: ["chen@example.com"] };
  const first = await refused(registry.execute("notes.note.send", quote, app()));
  assert.deepEqual([first.code, first.detail.resolution, first.detail.request?.state], ["forbidden", "ask_admin", "waiting"]);
  const id = first.detail.request!.id;
  assert.equal((await refused(requests.decide(signedIn(), id, "approve"))).code, "not_found");
  // The person's own agent cannot be excepted by its person's answer, nor by its module asking first.
  const own = { ...person(), actor: { ...person().actor, agent: { id: "agent", name: "Mochi" } } };
  assert.deepEqual((await refused(registry.execute("notes.note.send", quote, askFirst(own, "Mochi proposes it.")))).detail, { resolution: "forbidden_by_policy", rule: "data.leaves", level: "organization" });
  assert.equal((await requests.decide(signedIn("root", "admin"), id, "approve")).kind, "exception");
  assert.deepEqual(await registry.execute("notes.note.send", quote, app()), { id: "sent-1" });
  assert.equal(sent.length, 1);
});

test("a person's own agent is asked by a request like an app, decided by its person alone, and runs once (AP3, #480)", async () => {
  const { registry, requests, sent, signedIn, refused } = confirming();
  const own = (): ExecutionContext => ({ ...person(), actor: { ...person().actor, agent: { id: "agent-1", name: "Mochi" } } });
  const quote = { to: ["chen@example.com"] };
  const first = await refused(registry.execute("notes.note.send", quote, own()));
  assert.deepEqual([first.code, first.detail.resolution, first.detail.request?.state], ["forbidden", "approve_yourself", "waiting"]);
  const id = first.detail.request!.id;
  const shown = await requests.get(signedIn(), id);
  assert.deepEqual([shown.kind, shown.app, shown.mayDecide, shown.deciders], ["confirmation", { client: "agent:agent-1", name: "Mochi" }, true, [{ kind: "person", id: "u1" }]]);
  // The agent follows what it asked and never answers it.
  assert.deepEqual((await requests.list(own(), {})).map((request) => request.id), [id]);
  assert.equal((await refused(requests.decide(own(), id, "approve"))).code, "forbidden");
  await requests.decide(signedIn(), id, "approve");
  assert.deepEqual(await registry.execute("notes.note.send", quote, own()), { id: "sent-1" });
  assert.equal((await refused(registry.execute("notes.note.send", { to: ["li@example.com"] }, own()))).detail.request?.state, "waiting", "another act is asked about");
  assert.equal(sent.length, 1);
});

test("a module asks its person first whatever the rules say, with why, and the act runs once approved", async () => {
  const allows: AgentPolicy = { async decide(_context, { effect }) { return { decision: "allowed", rule: { key: effect, level: "default" }, because: "" }; } };
  const { registry, requests, sent, signedIn, refused } = confirming(allows);
  const own = (): ExecutionContext => ({ ...person(), actor: { ...person().actor, agent: { id: "agent-1", name: "Mochi" } } });
  const quote = { to: ["chen@example.com"] };
  const first = await refused(registry.execute("notes.note.send", quote, askFirst(own(), "Mochi noticed you send this every Monday.", { key: "copilot.proposal", level: "person" })));
  const id = first.detail.request!.id;
  const shown = await requests.get(signedIn(), id);
  assert.deepEqual([shown.message, shown.rule], ["Mochi noticed you send this every Monday.", { key: "copilot.proposal", level: "person" }]);
  assert.equal(sent.length, 0);
  await requests.decide(signedIn(), id, "approve");
  assert.deepEqual(await registry.execute("notes.note.send", quote, askFirst(own(), "Mochi noticed you send this every Monday.")), { id: "sent-1" });
  // Without being asked first the rules allow it at once, as before.
  assert.deepEqual(await registry.execute("notes.note.send", { to: ["li@example.com"] }, own()), { id: "sent-2" });
});

test("a source query claims its approved read once, including concurrent rechecks; discovery never asks for another resource", async () => {
  const source = "notes.note.read";
  const { registry, requests, signedIn } = confirming({ async decide(_ctx, definition) {
    return { decision: definition.id === source ? "ask" : "allowed", rule: { key: "read", level: "person" }, because: "Ask before reading a note." };
  } });
  const query = (id: string) => definition({ id, kind: "query", effect: "none", acts: [{ act: "read", resource: "office.input" }] });
  const own = { ...person(), actor: { ...person().actor, agent: { id: "agent-1", name: "Mochi" } } };
  registry.register([note({ definition: query(source) }), note({ definition: query("notes.index.read"), async run(input, context) {
    const candidate = await registry.admitRead(source, input, context, "candidate");
    const checked = await Promise.all([registry.admitRead(source, input, context), registry.admitRead(source, input, context)]);
    return [candidate, ...checked, await registry.admitRead(source, { text: "another" }, context)];
  } })]);
  const input = { text: "assigned" };
  assert.deepEqual(await registry.execute("notes.index.read", input, own), [false, false, false, false]);
  assert.equal((await requests.list(signedIn(), {})).length, 0);
  const asked = await registry.ask(source, input, own);
  assert.ok(asked);
  await requests.decide(signedIn(), asked.id, "approve");
  assert.deepEqual(await registry.execute("notes.index.read", input, own), [true, true, true, false]);
  assert.equal((await registry.check(source, input, own)).refusal, undefined);
  assert.deepEqual(await registry.execute("notes.index.read", input, own), [false, false, false, false]);
  assert.equal((await requests.list(signedIn(), {})).length, 1);
});

test("source read receipts stay with the actor, workspace and grant that received them, and recheck withdrawals", async () => {
  const registry = createRegistry();
  const consumed: string[] = [];
  let enabled = true;
  const principal = (context: ExecutionContext) => JSON.stringify([context.actor.id, context.workspace, context.delegation!.grant]);
  registry.registerGrantStore({ items: async context => enabled ? [{ id: principal(context), grant: context.delegation!.grant, acts: ["read"],
    resource: { kind: "test.fixture" }, confirm: false, source: "consent", grantedBy: context.actor.id, createdAt: 1 }] : [],
    consume: async context => { consumed.push(principal(context)); }, bindTask: async () => {} });
  const source = "notes.note.read", page = "notes.index.read";
  registry.register([note({ definition: definition({ id: source, kind: "query", effect: "none", acts: [{ act: "read", resource: "test.fixture", target: "text" }] }) }),
    note({ definition: definition({ id: page, kind: "query", effect: "none", acts: [{ act: "read", resource: "office.input" }] }), async run(input, parent) {
      const results = [];
      for (const [user, workspace, grant] of [["ada", "north", "first"], ["bob", "north", "first"], ["ada", "south", "first"], ["ada", "north", "second"]]) {
        const caller = { ...parent, workspace, actor: { ...parent.actor, id: user }, delegation: { client: "index", grant, name: "Index" } };
        results.push(await registry.admitRead(source, input, caller), await registry.admitRead(source, input, caller));
        if (grant === "second") {
          enabled = false;
          results.push(await registry.admitRead(source, input, caller));
        }
      }
      return results;
    } })]);
  assert.deepEqual(await registry.execute(page, { text: "same-file" }, person()), [...Array(8).fill(true), false]);
  assert.equal(consumed.length, 4);
  assert.equal(new Set(consumed).size, 4);
});

test("an app's items are asked about a resource its call came upon, whatever the call itself was admitted for", async () => {
  const registry = createRegistry();
  const consumed: string[] = [];
  registry.registerGrantStore({ items: async context => [
    { id: "notes", grant: context.delegation!.grant, acts: ["read"], resource: { kind: "test.fixture" }, confirm: false, source: "consent", grantedBy: context.actor.id, createdAt: 1 },
    { id: "room", grant: context.delegation!.grant, acts: ["read"], resource: { kind: "chat.conversation", id: "r1" }, confirm: false, source: "consent", grantedBy: context.actor.id, createdAt: 1 },
    { id: "asked", grant: context.delegation!.grant, acts: ["read"], resource: { kind: "mail.mailbox" }, confirm: true, source: "consent", grantedBy: context.actor.id, createdAt: 1 },
  ], consume: async (_context, _at, items) => { consumed.push(...items.keys()); }, bindTask: async () => {} });
  const reached: boolean[] = [];
  registry.register([note({ definition: definition({ kind: "query", effect: "none", acts: [{ act: "read", resource: "test.fixture", target: "text" }] }), async run(_input, context) {
    const ask = (type: string, id: string, act = "read") => registry.grantAllows(context, { workspace: context.workspace, type, id }, act);
    reached.push(...await Promise.all([ask("chat.conversation", "r1"), ask("chat.conversation", "r2"), ask("chat.conversation", "r1", "post"), ask("mail.mailbox", "ada@example.com"), ask("test.fixture", "another")]));
    return { id: "n1" };
  } })]);
  await registry.execute("notes.note.add", { text: "n1" }, { ...person(), delegation: { grant: "app-grant", client: "app", name: "Notes app" } });
  assert.deepEqual(reached.splice(0), [true, false, false, false, true]);
  assert.deepEqual([...new Set(consumed)], ["notes"], "asking consumes nothing");
  await registry.execute("notes.note.add", { text: "n1" }, person());
  assert.deepEqual(reached, [true, true, true, true, true], "a person holds no app's grant to be asked about");
});

test("a step its module runs itself makes the request, and claims the approved confirmation once before its act (AGP-031, #485)", async () => {
  const { registry, requests, sent, app, signedIn, refused } = confirming();
  const quote = { to: ["chen@example.com"] };
  const step = (): ExecutionContext => ({ ...app(), channel: "automation", idempotencyKey: "run-1:/do/0" });
  const first = await refused(registry.claim("notes.note.send", quote, step()));
  assert.deepEqual([first.code, first.detail.resolution, first.detail.request?.state], ["forbidden", "approve_yourself", "waiting"]);
  assert.equal((await refused(registry.claim("notes.note.send", quote, step()))).detail.request?.id, first.detail.request!.id, "asked again while it waits, the same request");
  await requests.decide(signedIn(), first.detail.request!.id, "approve");
  assert.deepEqual(await registry.claim("notes.note.send", quote, step()), { confirmedBy: first.detail.request!.id });
  // Claimed once: the same act again is asked about anew. Nothing ran through the pipeline; the module acts itself.
  const again = await refused(registry.claim("notes.note.send", quote, step()));
  assert.notEqual(again.detail.request?.id, first.detail.request!.id);
  assert.equal(sent.length, 0);
  // What nothing asks first about is claimed with no confirmation.
  assert.deepEqual(await registry.claim("notes.note.send", quote, { ...signedIn(), channel: "automation" }), {});
});

test("what its module verified to be its person's own asking is not asked back; a rule that forbids still forbids (section 13.1)", async () => {
  const policy = (decision: "ask" | "forbidden"): AgentPolicy => ({ async decide() { return { decision, rule: { key: "copilot.agentExternalActions", level: "organization" }, because: `The rule says ${decision}.` }; } });
  for (const decision of ["ask", "forbidden"] as const) {
    const { registry, requests, sent, app, refused } = confirming(policy(decision));
    const replies: unknown[] = [];
    registry.register([note({
      definition: definition({ id: "notes.reply.post", effect: "external", acts: [{ act: "read", resource: "office.input" }], input: { type: "object", required: ["delivery"], properties: { delivery: { type: "string" } } }, channels: ["http", "mcp"] }),
      askedByItsPerson: ({ delivery }) => delivery === "mentioned-here",
      run: (given) => { replies.push(given); return { posted: replies.length }; },
    })]);
    if (decision === "ask") {
      assert.deepEqual(await registry.execute("notes.reply.post", { delivery: "mentioned-here" }, app()), { posted: 1 });
      assert.equal((await refused(registry.execute("notes.reply.post", { delivery: "elsewhere" }, app()))).detail.request?.state, "waiting", "anywhere else it is asked");
      assert.equal((await requests.list(app(), {})).length, 1);
    } else {
      assert.equal((await refused(registry.execute("notes.reply.post", { delivery: "mentioned-here" }, app()))).detail.resolution, "forbidden_by_policy");
    }
    assert.equal(sent.length, 0);
  }
});

test("an app cannot show its person's answer itself: only a task carries an approved request's", async () => {
  const { registry, sent, app, refused } = confirming();
  const quote = { to: ["chen@example.com"] };
  assert.equal((await refused(registry.execute("notes.note.send", quote, app()))).detail.request?.state, "waiting");
  assert.equal(sent.length, 0);
});

test("an administrator's own agent, in a conversation with them, administers whatever administration over MCP says, asked once for a whole plan of administration alone (section 13.1)", async () => {
  const requests = createRequests({ repository: memoryRequests() });
  const changed: unknown[] = [];
  const sent: unknown[] = [];
  const audit = memoryAudit();
  const registry = createRegistry({ requests, audit, idempotency: memoryIdempotency(), administrationOverMcp: async () => false });
  const settingInput = { type: "object" as const, required: ["key"], properties: { key: { type: "string" }, value: {} } };
  registry.register([
    note({ definition: definition({ id: "notes.setting.change", effect: "write", administrative: true, channels: ["http", "cli"], leftOut: { mcp: "Administration.", automation: "Administration." }, input: settingInput }), run: (given) => { changed.push(given); return { changed: changed.length }; } }),
    note({ definition: definition({ id: "notes.setting.list", kind: "query", effect: "none", administrative: true, input: { type: "object", properties: {} }, channels: ["http", "cli"], leftOut: { mcp: "Administration.", automation: "Administration." } }), run: () => ({ settings: [] }) }),
    note({ definition: definition({ id: "notes.note.send", effect: "external", input: { type: "object", properties: { to: { type: "string" } } } }), run: (given) => { sent.push(given); return { sent: sent.length }; } }),
  ]);
  registry.registerAgentPolicy({ async decide(_context, { effect }) { return effect === "external" ? { decision: "ask", rule: { key: "copilot.agentExternalActions", level: "default" }, because: "It reaches outside." } : { decision: "allowed", rule: { key: effect, level: "default" }, because: "" }; } });
  const admin = contextFor({ user: { id: "root", name: "Root" }, kind: "person", scopes: ["read", "write", "admin"], workspace: { id: "default", name: "Test", role: "admin" } }, "mcp");
  const agentOf = (context: ExecutionContext, run = "copilot.run:r1"): ExecutionContext => ({ ...context, correlationId: run, actor: { ...context.actor, agent: { id: "agent-root", name: "Mochi" } } });
  const talking = (run?: string) => inOwnConversation(agentOf(admin, run));
  const member = inOwnConversation({ ...person(), correlationId: "copilot.run:r9", actor: { ...person().actor, agent: { id: "agent-u1", name: "Pip" } } });
  const signedIn = () => contextFor({ user: { id: "root", name: "Root" }, kind: "person", scopes: ["read", "write", "admin"], workspace: { id: "default", name: "Test", role: "admin" } }, "http");
  const refused = async (work: Promise<unknown>) => {
    try { await work; } catch (error) { if (error instanceof WorkspaceError) return error.toBody() as unknown as { code: string; detail: { resolution: string; request?: { id: string; state: string } } }; throw error; }
    return assert.fail("it was not refused");
  };
  // An outside app, a member's agent, and the administrator's agent outside a conversation with them (a mention's
  // run, a flow's step, a task) are not offered administration while it is closed to programs.
  assert.equal((await refused(registry.execute("notes.setting.list", {}, admin))).code, "unsupported");
  assert.equal((await refused(registry.execute("notes.setting.list", {}, member))).code, "unsupported");
  assert.equal((await refused(registry.execute("notes.setting.list", {}, agentOf(admin)))).code, "unsupported", "the shape of the context is not enough");
  assert.equal((await refused(registry.execute("notes.setting.list", {}, { ...talking(), taskId: "t1" }))).code, "unsupported", "nor in a task");
  assert.equal((await refused(registry.execute("notes.setting.list", {}, { ...talking(), channel: "automation" }))).code, "unsupported", "nor over flows");
  // In a conversation, the administrator's own agent reads at once, and a change outside a plan is asked about on its own.
  assert.deepEqual(await registry.execute("notes.setting.list", {}, talking()), { settings: [] });
  const alone = await refused(registry.execute("notes.setting.change", { key: "a", value: 1 }, talking()));
  assert.equal(alone.detail.request?.state, "waiting");
  assert.equal((await requests.get(signedIn(), alone.detail.request!.id)).rule?.key, ADMINISTRATION_RULE.key);

  // A plan of two acts, each bound as it would run. What is not administration is not planned, nor asked for.
  const acts = [{ key: "b", value: 2 }, { key: "c", value: 3 }];
  await assert.rejects(registry.planned("notes.note.send", { to: "chen@example.com" }, talking()), /not administration/);
  await assert.rejects(registry.planned("notes.setting.change", acts[0], agentOf(admin)), /in a conversation/);
  const bound = await Promise.all(acts.map((input) => registry.planned("notes.setting.change", input, talking())));
  assert.deepEqual(bound.map((each) => each.act.capability), ["notes.setting.change", "notes.setting.change"]);
  const draft = (title: string) => ({ title, runbook: "admin-notes", acts: bound.map((each, index) => ({ capability: each.definition.id, description: each.definition.description, effect: each.definition.effect, input: acts[index], fingerprint: each.fingerprint })) });
  await assert.rejects(requests.plan(talking(), { title: "x", acts: [{ capability: "notes.note.send", description: "", effect: "external", input: {}, fingerprint: "f" }] }), /not administration/);
  await assert.rejects(requests.plan(talking(), { title: "x", acts: [draft("x").acts[0], draft("x").acts[0]] }), /each act once/);
  const plan = await requests.plan(talking(), draft("Turn b and c on"));
  assert.equal((await requests.plan(talking(), draft("Again"))).id, plan.id, "the same set asked again by the same run is the same plan");
  assert.notEqual((await requests.plan(talking("copilot.run:r2"), draft("Another run"))).id, plan.id, "another run's is another");
  await assert.rejects(requests.plan(admin, { title: "x", acts: [] }), /own Workspace Agent/);
  // Only in a conversation with its person: not without the server-only mark, nor in a task or over flows with it.
  await assert.rejects(requests.plan(agentOf(admin), draft("Unmarked")), /own Workspace Agent/);
  await assert.rejects(requests.plan({ ...talking(), taskId: "t1" }, draft("In a task")), /own Workspace Agent/);
  await assert.rejects(requests.plan({ ...talking(), channel: "automation" }, draft("A flow's step")), /own Workspace Agent/);
  const view = await requests.get(signedIn(), plan.id);
  assert.deepEqual([view.kind, view.plan?.acts.map((act) => act.input), view.plan?.runbook, view.mayDecide], ["plan", acts, "admin-notes", true]);
  // Before it is approved, an act of it is asked about as any.
  assert.equal((await refused(registry.execute("notes.setting.change", acts[0], withinPlan(talking(), plan.id, 0)))).detail.request?.state, "waiting");
  await requests.decide(signedIn(), plan.id, "approve");
  const pinned = askFirst(withinPlan(talking(), plan.id, 0), "Use the original confirmation", undefined, undefined, "different-request");
  assert.equal((await refused(registry.execute("notes.setting.change", acts[0], pinned))).code, "conflict", "an approved plan does not replace the bound request");

  // An act runs only at its own place, and only in the run that asked.
  assert.equal((await refused(registry.execute("notes.setting.change", acts[0], withinPlan(talking(), plan.id, 1)))).detail.request?.state, "waiting", "not at another act's place");
  assert.equal((await refused(registry.execute("notes.setting.change", acts[0], withinPlan(talking("copilot.run:r2"), plan.id, 0)))).detail.request?.state, "waiting", "not in another run");
  assert.deepEqual(await registry.execute("notes.setting.change", acts[0], withinPlan(talking(), plan.id, 0)), { changed: 1 });
  assert.deepEqual(await registry.execute("notes.setting.change", acts[1], withinPlan(talking(), plan.id, 1)), { changed: 2 });
  // Each act runs once, one outside the set is asked about again, and a plan lets nothing but administration through.
  assert.equal((await refused(registry.execute("notes.setting.change", acts[0], withinPlan(talking(), plan.id, 0)))).code, "conflict");
  assert.equal((await refused(registry.execute("notes.setting.change", { key: "d", value: 4 }, withinPlan(talking(), plan.id, 0)))).detail.request?.state, "waiting");
  assert.equal((await refused(registry.execute("notes.note.send", { to: "chen@example.com" }, withinPlan(talking(), plan.id, 0)))).detail.request?.state, "waiting");
  assert.deepEqual([changed.length, sent.length], [2, 0]);
  // A member's agent cannot borrow the plan.
  assert.equal((await refused(registry.execute("notes.setting.change", acts[0], withinPlan(member, plan.id, 0)))).code, "unsupported");
  const records = await audit.list({ workspace: "default", limit: 50 });
  assert.equal(records.filter((record) => record.outcome === "done" && record.capability === "notes.setting.change" && record.operation?.confirmedBy === plan.id).length, 2);
});


test("what its person asked for themselves, verified, is not asked back; a rule that forbids still forbids", async () => {
  const { registry, requests, tasks, sent, app, signedIn, refused, turn } = confirming();
  const quote = { to: ["chen@example.com"] };
  assert.deepEqual(await registry.execute("notes.note.send", quote, askedInPerson(app(), fingerprintOf("notes.note.send", quote))), { id: "sent-1" });
  // Only for exactly what was asked.
  assert.equal((await refused(registry.execute("notes.note.send", { to: ["li@example.com"] }, askedInPerson(app(), fingerprintOf("notes.note.send", quote))))).detail.request?.state, "waiting");
  // Queued, its task runs it without asking either.
  const queued = await registry.execute("notes.note.queue", quote, askedInPerson(app(), fingerprintOf("notes.note.queue", quote))) as { id: string };
  await turn();
  await turn();
  assert.deepEqual([(await tasks.get(queued.id))?.state, sent.length], ["done", 2]);
  assert.equal((await requests.list(signedIn(), { role: "decider" })).length, 1);
  const forbids = confirming({ async decide() { return { decision: "forbidden", rule: { key: "data.leaves", level: "organization" }, because: "Quote data stays inside.", exception: {} }; } });
  assert.deepEqual((await forbids.refused(forbids.registry.execute("notes.note.send", quote, askedInPerson(forbids.app(), fingerprintOf("notes.note.send", quote))))).detail, { resolution: "forbidden_by_policy", rule: "data.leaves", level: "organization" });
});

test("an agent whose person lacks access is refused with a request to whoever may grant it (AGP-033, AGP-034)", async () => {
  const requests = createRequests({ repository: memoryRequests() });
  const open = new Set<string>();
  requests.registerAccess({ type: "test.fixture", route: async (_context, resource) => resource.id === "hidden" ? undefined : { route: [[{ kind: "person", id: "owen" }]], name: "Plan" }, approve: async (request) => { open.add(request.resource!.id); } });
  const registry = createRegistry({ requests, authorize: async (_context, _definition, uses) => {
    if (uses.some((use) => !open.has(use.resource.id))) throw new WorkspaceError("forbidden", "You may only read this note.");
  } });
  registry.register([note({ resources: (input, context) => [{ resource: { workspace: context.workspace, type: "test.fixture", id: String(input.text) }, action: "edit" }] })]);
  registry.registerGrantStore({
    items: async context => [{ id: "item", grant: context.delegation!.grant, acts: ["edit"], resource: { kind: "test.fixture" }, confirm: false, source: "consent", grantedBy: context.actor.id, createdAt: 1 }],
    consume: async () => {}, bindTask: async () => {},
  });
  const app = { ...person(), delegation: { grant: "app-grant", client: "app", name: "Notes app" } };
  const first = await registry.execute("notes.note.add", { text: "plan" }, app).catch((error: WorkspaceError) => error.toBody()) as { code: string; message: string; detail: { resolution: string; request?: { id: string; state: string } } };
  assert.deepEqual([first.code, first.detail.resolution, first.detail.request?.state], ["forbidden", "ask_resource_owner", "waiting"]);
  assert.match(first.message, /^You may only read this note\. Request .* waits for a decision\.$/);
  // Where nobody can be asked, the refusal names the way out and carries no request; a person is not asked for either.
  const body = (work: Promise<unknown>) => work.then(() => assert.fail("it was not refused"), (error: WorkspaceError) => error.toBody());
  assert.deepEqual((await body(registry.execute("notes.note.add", { text: "hidden" }, app))).detail, { resolution: "ask_resource_owner" });
  assert.equal((await body(registry.execute("notes.note.add", { text: "plan" }, person()))).detail, undefined);
  assert.deepEqual((await registry.check("notes.note.add", { text: "other" }, app)).refusal?.detail, { resolution: "ask_resource_owner" });
  const owner = contextFor({ user: { id: "owen", name: "Owen" }, kind: "person", scopes: ["read", "write"], workspace: { id: "default", name: "Test", role: "member" } }, "http");
  assert.deepEqual((await requests.list(owner, { role: "decider" })).map((request) => [request.id, request.action, request.resource]), [[first.detail.request!.id, "edit", { type: "test.fixture", id: "plan", name: "Plan" }]]);
  await requests.decide(owner, first.detail.request!.id, "approve");
  assert.deepEqual(await registry.execute("notes.note.add", { text: "plan" }, app), { id: "n1" });
});

test("agent policy applies to every channel and records the deciding rule (AGP-070)", async () => {
  const audit = memoryAudit();
  const registry = createRegistry({ audit });
  registry.registerAgentPolicy(organizationAsks);
  const channels = ["http", "mcp", "cli", "automation"] as const;
  const acts = [{ act: "read", resource: "office.input" }];
  registry.register([note({ definition: definition({ channels, acts }) }), note({ definition: definition({ channels, acts, id: "notes.note.send", effect: "external" }) })]);
  const delegation = { grant: "app-grant", client: "app", name: "Notes app" };
  for (const channel of channels) {
    const caller = { ...person(undefined, channel), delegation };
    await registry.execute("notes.note.add", { text: "One" }, caller);
    await assert.rejects(registry.execute("notes.note.send", { text: "Two" }, caller), (error: WorkspaceError) => {
      assert.deepEqual(error.toBody().detail, { resolution: "approve_yourself" });
      return true;
    });
  }
  const records = await audit.list({ workspace: "default", limit: 10 });
  assert.equal(records.length, 8);
  assert.ok(records.filter(record => record.outcome === "forbidden").every(record => record.operation?.rule?.decision === "ask"));
});

test("a queued service can use its original resource but cannot acquire a later share (AGP-071)", async () => {
  const tasks = createTasks({ repository: memoryTasks() });
  tasks.defineQueue({ name: "work", concurrency: 1, timeoutMs: 1000, maxWaiting: 5, maxWaitingPerOrganization: 5, organizationShare: 1 });
  const shared = new Set(["original"]);
  const registry = createRegistry({
    authorize: async (_context, _definition, uses) => {
      if (uses.some(use => !shared.has(use.resource.id))) throw new WorkspaceError("forbidden", "This note is private.");
    },
    defer: (_id, input, context) => tasks.enqueue("notes.task.apply", input, context),
  });
  tasks.registerAgentCheck(registry.recheckTask);
  const service = contextFor({ user: { id: "job", name: "Job" }, kind: "service", scopes: ["write"], workspace: { id: "default", name: "Test", role: "member" } }, "http");
  const use = (id: string) => [{ resource: { workspace: service.workspace, type: "test.fixture", id }, action: "edit" }];
  registry.register([
    note({ resources: input => use(String(input.text)) }),
    note({ definition: definition({ id: "notes.task.apply", execution: "task" }), resources: () => use("original") }),
  ]);
  tasks.define({ kind: "notes.task.apply", queue: "work", description: "Apply a queued edit.", run: (input, { context }) => registry.execute("notes.note.add", input, context) });
  const enqueue = async (text: string) => (await registry.execute("notes.task.apply", { text }, service) as { id: string }).id;
  const original = await enqueue("original");
  const later = await enqueue("later");
  shared.add("later");
  assert.deepEqual(await registry.execute("notes.note.add", { text: "later" }, service), { id: "n1" });
  await tasks.tick();
  await tasks.idle();
  await tasks.tick();
  await tasks.idle();
  const completed = await tasks.get(original);
  const refused = await tasks.get(later);
  assert.deepEqual([completed?.state, completed?.output], ["done", { id: "n1" }]);
  assert.deepEqual([refused?.state, refused?.error?.detail], ["failed", { resolution: "ask_resource_owner" }]);
});

test("transient input requires policy but no stored consent or item lookup", async () => {
  const registry = createRegistry();
  registry.registerAgentPolicy(organizationAsks);
  registry.registerGrantStore({
    items: async () => assert.fail("transient input has no item"),
    consume: async () => assert.fail("transient input consumes nothing"),
    bindTask: async () => assert.fail("no task was created"),
  });
  const acts = [{ act: "read", resource: "office.input" }];
  registry.register([note({ definition: definition({ acts }) }), note({ definition: definition({ id: "notes.note.send", effect: "external", acts }) })]);
  const caller = { ...person(), delegation: { client: "app", name: "App", grant: "grant" } };
  assert.deepEqual(await registry.execute("notes.note.add", { text: "Draft" }, caller), { id: "n1" });
  await assert.rejects(registry.execute("notes.note.send", { text: "Draft" }, caller), (error: WorkspaceError) => {
    assert.deepEqual(error.toBody().detail, { resolution: "approve_yourself" });
    return true;
  });
});

test("an agent's call is recorded with the task, the operation and the grant items its person's activity shares with the audit (AGP-044)", async () => {
  const audit = memoryAudit();
  const registry = createRegistry({ audit });
  const item = { id: "item-1", grant: "app-grant", acts: ["edit", "create"], resource: { kind: "test.fixture" }, confirm: false, source: "consent" as const, grantedBy: "u1", createdAt: 1 };
  registry.registerGrantStore({ items: async () => [item], consume: async () => {}, bindTask: async () => {} });
  registry.registerAgentPolicy({ decide: async (_context, { id }) => id === "notes.note.send"
    ? { decision: "forbidden", rule: { key: "external", level: "organization" }, because: "The organization forbids it." }
    : { decision: "allowed", rule: { key: "write", level: "default" }, because: "" } });
  registry.register([
    note({ run: (_input, context) => { noteAudit(context, { recipients: ["grace"] }); return { id: "n1" }; } }),
    note({ definition: definition({ id: "notes.note.make", acts: [{ act: "create", resource: "test.fixture", undo: "notes.note.add", reaches: ["people"] }] }), run: () => ({ id: "made-1" }) }),
    note({ definition: definition({ id: "notes.note.send", effect: "external" }) }),
  ]);
  const app = { ...person(), delegation: { grant: "app-grant", client: "app", name: "Notes app" } };
  let seen: string | undefined;
  registry.register([note({ definition: definition({ id: "notes.note.peek" }), run: (_input, context) => { seen = context.operationId; return { id: "n" }; } })]);

  await registry.execute("notes.note.add", { text: "one" }, { ...app, requestId: "first" });
  // The same act asked for again under its key is one operation; another key is another act.
  await registry.execute("notes.note.add", { text: "two" }, { ...app, requestId: "second", idempotencyKey: "key-1" });
  await registry.execute("notes.note.add", { text: "two" }, { ...app, requestId: "third", idempotencyKey: "key-1" });
  await registry.execute("notes.note.add", { text: "two" }, { ...app, requestId: "fourth", idempotencyKey: "key-2", correlationId: "chain-1" });
  await registry.execute("notes.note.make", { text: "made" }, { ...app, requestId: "fifth" });
  await refusal(registry.execute("notes.note.send", { text: "out" }, { ...app, requestId: "sixth" }));
  await registry.execute("notes.note.peek", { text: "x" }, { ...app, requestId: "seventh" });

  const [peek, sent, made, fourth, third, second, first] = await audit.list({ workspace: "default", limit: 10 });
  assert.equal(first.task, "first", "a call that belongs to no chain is a task of its own");
  assert.equal(fourth.task, "chain-1", "a call in a chain belongs to the chain's task");
  assert.ok(first.operationId && second.operationId && first.operationId !== second.operationId);
  assert.equal(second.operationId, third.operationId, "a retry under the same key is the same operation");
  assert.deepEqual([second.task, third.task], [second.operationId, second.operationId], "and the same task, though it arrived as another request");
  assert.notEqual(third.operationId, fourth.operationId);
  assert.equal(peek.operationId, seen, "the capability is told which operation it is");
  assert.deepEqual(first.grantItems, ["item-1"]);
  assert.deepEqual(first.operation, { acts: [{ act: "edit", resource: "test.fixture" }], recipients: ["grace"] });
  // What an act made is named by its result, and whom it reaches by its declaration.
  assert.deepEqual(made.operation, { acts: [{ act: "create", resource: "test.fixture" }], reaches: ["people"], resource: { workspace: "default", type: "test.fixture", id: "made-1" } });
  assert.equal(sent.outcome, "forbidden");
  assert.deepEqual(sent.operation?.refusal, { resolution: "forbidden_by_policy" });
  assert.deepEqual(sent.operation?.acts, [{ act: "edit", resource: "test.fixture" }], "a call refused first of all still says what it was");
  // The audit answers by each of the three ids, and by the agent a record was made through.
  const ids = async (filter: Partial<Parameters<typeof audit.list>[0]>) => (await audit.list({ workspace: "default", limit: 10, ...filter })).map((record) => record.requestId);
  assert.deepEqual(await ids({ task: "chain-1" }), ["fourth"]);
  assert.deepEqual(await ids({ operation: second.operationId }), ["third", "second"]);
  assert.equal((await ids({ grant: "app-grant" })).length, 7);
  assert.equal((await ids({ agent: "app" })).length, 7);

  // What a person does themselves carries the ids too, and nothing of an agent's.
  await registry.execute("notes.note.peek", { text: "mine" }, { ...person(), requestId: "own" });
  const [own] = await audit.list({ workspace: "default", limit: 1 });
  assert.deepEqual([own.task, typeof own.operationId, own.grantItems, own.operation], ["own", "string", undefined, undefined]);
  assert.deepEqual(await ids({ agent: true, limit: 1 }), ["seventh"]);
});

test("an agent's call is recorded as the act its capability narrowed it to, not every act declared (AP4, AP5)", async () => {
  const audit = memoryAudit();
  const registry = createRegistry({ audit });
  const item = { id: "item-1", grant: "app-grant", acts: ["edit", "write_worktree"], resource: { kind: "test.fixture" }, confirm: false, source: "consent" as const, grantedBy: "u1", createdAt: 1 };
  registry.registerGrantStore({ items: async () => [item], consume: async () => {}, bindTask: async () => {} });
  const both = [{ act: "edit", resource: "test.fixture" }, { act: "write_worktree", resource: "test.fixture", reaches: ["people" as const] }];
  const tool = note({ definition: definition({ acts: both }) });
  // As Office does for a document held for review: the capability asks one of its two declared acts.
  tool.acts = async (input) => tool.definition.acts!.filter((act) => act.act === (input.text === "held" ? "write_worktree" : "edit"));
  registry.register([tool]);
  const app = { ...person(), delegation: { grant: "app-grant", client: "app", name: "Notes app" } };
  await registry.execute("notes.note.add", { text: "plain" }, { ...app, requestId: "plain" });
  await registry.execute("notes.note.add", { text: "held" }, { ...app, requestId: "held" });
  const [held, plain] = await audit.list({ workspace: "default", limit: 2 });
  assert.deepEqual(plain.operation?.acts, [{ act: "edit", resource: "test.fixture" }]);
  assert.equal(plain.operation?.reaches, undefined);
  assert.deepEqual([held.operation?.acts, held.operation?.reaches], [[{ act: "write_worktree", resource: "test.fixture" }], ["people"]]);
});

test("one test of an item for every way it is asked: act, end, organization, audience and placement", async () => {
  const item = { id: "item", grant: "grant", acts: ["read"], resource: { kind: "chat.thread", id: "root" }, confirm: false, source: "consent" as const, grantedBy: "ada", createdAt: 0 };
  const target = { workspace: "org", type: "chat.thread", id: "root" };
  const check = { now: 10, workspace: "org", audience: () => true };
  assert.equal(await itemCovers(item, "read", "chat.thread", target, check), true);
  assert.equal(await itemCovers(item, "reply", "chat.thread", target, check), false);
  assert.equal(await itemCovers({ ...item, expiresAt: 10 }, "read", "chat.thread", target, check), false);
  assert.equal(await itemCovers({ ...item, confirm: true }, "read", "chat.thread", target, check), false);
  assert.equal(await itemCovers(item, "read", "chat.thread", { ...target, workspace: "other" }, check), false);
  assert.equal(await itemCovers({ ...item, audience: "organization" }, "read", "chat.thread", target, { ...check, audience: () => false }), false);
  assert.equal(await itemCovers({ ...item, resource: { kind: "chat.thread" } }, "read", "chat.thread", { ...target, id: "other" }, check), true);
  assert.equal(await itemCovers(item, "read", "chat.thread", { ...target, id: "reply" }, check), false);
  assert.equal(await itemCovers(item, "read", "chat.thread", { ...target, id: "reply" }, { ...check, covers: async () => true }), true);
});

test("each admitted call is marked with a value of its own, which its acts, confirmation and run share and no client sets", async () => {
  const { registry, requests, app, signedIn, refused } = confirming();
  const seen: { where: string; call?: object }[] = [];
  const acts = [{ act: "read", resource: "office.input" }];
  registry.register([
    note({
      definition: definition({ id: "notes.call.mark", effect: "external", acts, input: { type: "object", properties: { text: { type: "string" } } } }),
      acts: (_input, context) => { seen.push({ where: "acts", call: callOf(context) }); return acts; },
      confirmation: (_input, context) => { seen.push({ where: "confirmation", call: callOf(context) }); return { shown: {} }; },
      run: async (_input, context) => {
        seen.push({ where: "run", call: callOf(context) });
        await registry.execute("notes.call.inner", {}, { ...context, idempotencyKey: undefined });
        return { id: "n1" };
      },
    }),
    note({ definition: definition({ id: "notes.call.inner", acts, input: { type: "object" } }), run: (_input, context) => { seen.push({ where: "inner", call: callOf(context) }); return { id: "n2" }; } }),
  ]);
  assert.equal(callOf(app()), undefined);
  const request = (await refused(registry.execute("notes.call.mark", {}, app()))).detail.request!.id;
  await requests.decide(signedIn(), request, "approve");
  seen.length = 0;
  // The same request id as the call before: still a call of its own.
  await registry.execute("notes.call.mark", {}, app());
  const outer = seen.filter((entry) => entry.where !== "inner");
  assert.deepEqual([...new Set(outer.map((entry) => entry.where))].sort(), ["acts", "confirmation", "run"]);
  assert.ok(outer[0].call && outer.every((entry) => entry.call === outer[0].call), "one value for the whole call");
  const inner = seen.filter((entry) => entry.where === "inner");
  assert.ok(inner.length && inner.every((entry) => entry.call && entry.call !== outer[0].call), "a call made in turn has its own");
  seen.length = 0;
  await registry.execute("notes.call.inner", {}, app());
  assert.notEqual(seen[0].call, outer[0].call, "another call with the same request id has another");
});
