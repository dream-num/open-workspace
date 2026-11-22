import assert from "node:assert/strict";
import { test } from "node:test";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { CatalogError } from "@open-workspace/core/files";
import { memoryAudit } from "./audit.ts";
import { contextFor, createRegistry, type Capability } from "./capabilities.ts";
import { memoryIdempotency } from "./idempotency.ts";

/* The rules of the catalog and the stages of the pipeline (capabilities.ts). */

const definition = (overrides: Partial<CapabilityDefinition> = {}): CapabilityDefinition => ({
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
  assert.deepEqual(seen, { workspace: "default", role: "member", actor: { id: "u1", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "mcp", requestId: "r1" });
});

test("the catalog refuses a capability that breaks its rules, with every reason", () => {
  const registry = createRegistry();
  assert.throws(() => registry.register([
    note({ definition: definition({ id: "Notes.Add" }) }),
    note({ definition: definition({ id: "other.note.add" }) }),
    note({ definition: definition({ kind: "query" }) }),
    note({ definition: definition({ input: { type: "object", properties: { text: { type: "text" } } } }) }),
  ]), (error: Error) => {
    assert.match(error.message, /Notes\.Add: an id is <module>\.<noun>\.<verb> in lower case/);
    assert.match(error.message, /other\.note\.add: the id must start with its module, notes/);
    assert.match(error.message, /a query changes nothing, so its effect is none/);
    assert.match(error.message, /its schema is not valid/);
    return true;
  });
  registry.register([note()]);
  assert.throws(() => registry.register([note()]), /notes\.note\.add: registered twice/);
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

test("a refusal says what is at fault, what to do next and whether to send it again (AGF-019)", async () => {
  const registry = createRegistry({ idempotency: memoryIdempotency() });
  registry.register([note(), note({ definition: definition({ id: "notes.note.share", channels: ["http"], leftOut: { mcp: "Sharing is the person's to do, never an agent's." } }) }),
    note({ definition: definition({ id: "notes.note.pin" }), availability: () => ({ state: "not_enabled", reason: "An administrator turned notes off here." }) })]);
  const advice = async (promise: Promise<unknown>) => {
    try { await promise; } catch (error) {
      if (error instanceof WorkspaceError) return { code: error.code, detail: error.detail, hint: error.hint, retryable: error.retryable, retryAfter: error.retryAfter };
      throw error;
    }
    assert.fail("it was not refused");
  };
  // The fields at fault, with the values one of them may take.
  assert.deepEqual(await advice(registry.execute("notes.note.add", { color: "green" }, person())), {
    code: "invalid_input", detail: { fields: ["text", "color"], allowed: { color: ["red", "blue"] } },
    hint: "Send it again with the fields fixed; the input's schema is in the catalog entry of `notes.note.add`.", retryable: undefined, retryAfter: undefined,
  });
  // The scope missing, and the reason a channel is left out.
  assert.deepEqual((await advice(registry.execute("notes.note.add", { text: "x" }, person(["read"]))))?.detail, { scopes: ["write"] });
  assert.equal((await advice(registry.execute("notes.note.share", { text: "x" }, person())))?.hint, "Sharing is the person's to do, never an agent's.");
  // A service turned off says who can turn it on.
  assert.deepEqual(await advice(registry.execute("notes.note.pin", { text: "x" }, person())), {
    code: "not_enabled", detail: { state: "not_enabled", resource: { type: "workspace.capability", id: "notes.note.pin" } },
    hint: "Ask an administrator of the organization to turn the service on (`workspace.module.turn`).", retryable: undefined, retryAfter: undefined,
  });
  // A call still running under a key is worth sending again, in a second.
  const slow = createRegistry({ idempotency: memoryIdempotency() });
  let finish: (value: { id: string }) => void = () => undefined;
  slow.register([note({ run: () => new Promise((resolve) => { finish = resolve; }) })]);
  const first = slow.execute("notes.note.add", { text: "x" }, { ...person(), idempotencyKey: "k" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(await advice(slow.execute("notes.note.add", { text: "x" }, { ...person(), idempotencyKey: "k" })), {
    code: "conflict", detail: { state: "pending" }, retryable: true, retryAfter: 1,
    hint: "Send the same call with the same key again in a moment: it answers with the first call's result once that has ended.",
  });
  finish({ id: "n1" });
  assert.deepEqual(await first, { id: "n1" });
  // An error of the implementation's own leaves the result of a command unknown, and says how to find out.
  const failing = createRegistry();
  failing.register([note({ run: () => { throw new Error("disk full"); } })]);
  assert.match((await advice(failing.execute("notes.note.add", { text: "x" }, person())))?.hint ?? "", /read back what it was to change/);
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
  registry.register([note({ run: (input) => {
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
