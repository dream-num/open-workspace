import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { removeTestDirectory } from "../platform/database/src/testing/directory.ts";
import { applyLocale, getLocale, registerMessages } from "../platform/client-core/src/i18n/index.ts";
import { actionDescription, inputText } from "../modules/automation/client/labels.ts";
import { driveLabel, driveTarget } from "../modules/automation/client/drive-fields.ts";
import english from "../platform/client-core/src/i18n/messages.ts";
import chinese from "../platform/client-core/src/i18n/zh-CN.ts";
import flowsEnglish from "../modules/automation/client/messages.ts";
import flowsChinese from "../modules/automation/client/messages.zh-CN.ts";
import { capabilityProblems, checkCapabilities, eventProblems, loadCatalog } from "./capabilities.mjs";

/* What programs and agents need of every capability and event (scripts/capabilities.mjs, AGF-011, AGT-01). */

function checkInputs(schema, path, check, itemOf) {
  for (const [name, field] of Object.entries(schema.properties ?? {})) {
    const fieldPath = `${path}.${name}`;
    check(fieldPath, "label", name);
    checkInputs(field, fieldPath, check);
  }
  if (schema.description) check(itemOf ?? path, itemOf ? "itemHint" : "hint", schema.description);
  for (const value of schema.enum ?? []) check(itemOf ?? path, `option.${value}`, String(value));
  if (schema.const !== undefined) check(itemOf ?? path, `option.${schema.const}`, String(schema.const));
  if (schema.items) checkInputs(schema.items, `${path}.item`, check, path);
  if (typeof schema.additionalProperties === "object") checkInputs(schema.additionalProperties, `${path}.entry`, check);
  for (const variant of schema.anyOf ?? schema.oneOf ?? []) checkInputs(variant, path, check, itemOf);
}

test("Studio, agent and notification labels cover the installed registry in both languages (GLB-021)", async t => {
  const { capabilities, events, attentionKinds } = await loadCatalog();
  const initial = getLocale();
  t.after(() => applyLocale(initial));
  registerMessages("flows", {
    "en-US": () => import("../modules/automation/client/messages.ts"),
    "zh-CN": () => import("../modules/automation/client/messages.zh-CN.ts"),
  });
  for (const [locale, workspace, flows] of [["en-US", english, flowsEnglish], ["zh-CN", chinese, flowsChinese]]) {
    await applyLocale(locale);
    const missing = [];
    const token = /\b[a-z][\w-]*(?:\.[a-z][\w-]*){2,}\b/i;
    const check = (catalog, key, id) => {
      const label = catalog[key];
      if (!label || label === key || label === id || token.test(label) || (locale === "zh-CN" && !/\p{Script=Han}/u.test(label))) missing.push(key);
    };
    for (const capability of capabilities) {
      const { id, channels, description, input } = capability;
      check(workspace, `workspace.capability.${id}`, id);
      if (!channels.includes("automation") || id === "automation.approvals.step") continue;
      for (const [field, schema] of Object.entries(input.properties ?? {})) {
        const target = driveTarget(id, field);
        if (id.startsWith("office.") && ["id", "file", "folder", "sources", "sample", "sourceFileId", "attachments"].includes(field)
            && !["office.tool.result", "office.template.org.use", "office.template.org.cover"].includes(id)) assert.ok(target, `${id}.${field}`);
        if (!target) continue;
        check(flows, driveLabel(target, field, key => key), target);
        assert.ok([schema.type].flat().includes("string") || schema.items?.type === "string", `${id}.${field}`);
      }
      checkInputs(input, id, (path, part, source) => {
        const label = inputText(path, part, source);
        if (locale === "en-US" ? label !== source : label === source || !/\p{Script=Han}/u.test(label)) missing.push(`${path}.${part}`);
      });
      if (locale === "en-US") assert.equal(actionDescription(capability), description, id);
      else {
        const key = `flows.actionDescription.${id}`;
        check(flows, key, id);
        assert.notEqual(flows[key], description, id);
        assert.notEqual(flows[key], workspace[`workspace.capability.${id}`], id);
      }
    }
    for (const { type } of events) check(flows, `flows.event.${type}`, type);
    for (const { id } of attentionKinds) check(workspace, `workspace.attention.kindName.${id}`, id);
    assert.deepEqual(missing, [], locale);
  }
});

const script = fileURLToPath(new URL("./capabilities.mjs", import.meta.url));
const describedEnough = "Adds a note to the caller's notebook and answers with the note's id, which notes.note.get takes.";
const definition = (overrides = {}) => ({
  acts: [{ act: "edit", resource: "drive.file" }],
  id: "notes.note.add", version: 1, module: "notes", kind: "command", description: describedEnough,
  input: { type: "object", required: ["text"], properties: { text: { type: "string" }, value: { description: "Anything the note keeps beside its text." } } },
  output: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
  channels: ["http", "mcp", "cli"], leftOut: { automation: "A flow does not write notes: notes are a person's own." },
  requires: { scopes: ["write"] }, effect: "write", execution: "inline", idempotent: false, openWorld: false,
  ...overrides,
});
const event = (overrides = {}) => ({
  type: "notes.note.added", version: 1, description: "A note was added to someone's notebook.", data: { type: "object", properties: { id: { type: "string" } } },
  ...overrides,
});

test("a capability described for programs, with a reason for the channel it leaves out, passes", () => {
  assert.deepEqual(capabilityProblems(definition()), []);
  assert.deepEqual(capabilityProblems(definition({ kind: "query", effect: "none", idempotent: true, input: { type: "object", properties: {} } })), []);
  assert.deepEqual(capabilityProblems(definition({ effect: "external", openWorld: true, output: { type: "array", items: { type: "string" } } })), []);
});

test("a capability without a schema of its input or output is refused", () => {
  assert.deepEqual(capabilityProblems(definition({ input: { type: "object" } })),
    ["notes.note.add: the input is a JSON Schema of an object that names its fields in properties"]);
  assert.deepEqual(capabilityProblems(definition({ input: { type: "object", properties: { text: {} } } })),
    ["notes.note.add: the input's field text says nothing about its value: give it a type or a description"]);
  assert.deepEqual(capabilityProblems(definition({ output: {} })), ["notes.note.add: the output has no schema: say what it answers with"]);
  assert.deepEqual(capabilityProblems(definition({ output: { type: "object" } })), ["notes.note.add: the output is an object: name its fields in properties"]);
  assert.deepEqual(capabilityProblems(definition({ output: { type: "array" } })), ["notes.note.add: the output is a list: say what its items are"]);
});

test("acts is a nonempty list and a condition names a declared input field", () => {
  const add = { act: "create", resource: "drive.file" };
  const problems = acts => capabilityProblems(definition({ acts }));
  assert.deepEqual(problems([add, { ...add, when: "text" }]), []);
  for (const invalid of [undefined, add, [], [add, { act: "edit" }], [add, { ...add, when: false }], [{ ...add, target: 1 }]]) {
    assert.match(problems(invalid).join("\n"), /invalid acts declaration/);
  }
  assert.deepEqual(problems([add, { act: "drive.file.read", resource: "note" }]), [
    'notes.note.add: unknown grant act "drive.file.read"', 'notes.note.add: unknown grant resource kind "note"',
  ]);
  assert.deepEqual(problems([add, { ...add, when: "toString" }]), ['notes.note.add: acts.when "toString" must name a declared input property']);
});

test("an act's target names a declared input property that only allows strings", () => {
  const add = { act: "create", resource: "drive.folder" };
  const problems = (target, folder) => capabilityProblems(definition({
    acts: [add, { ...add, target }], input: { type: "object", properties: { folder } },
  }));
  for (const field of [
    { type: "string" }, { type: "string", format: "uuid" }, { type: ["string"] }, { enum: ["inbox", "archive"] }, { const: "root" },
    { anyOf: [{ const: "root" }, { type: "string" }] }, { allOf: [{ type: "string" }, { minLength: 1 }] },
  ]) assert.deepEqual(problems("folder", field), []);
  assert.deepEqual(problems("toString", { type: "string" }), ['notes.note.add: acts[1].target "toString" must name a declared string input property']);
  for (const field of [
    { type: "number" }, { type: ["string", "null"] }, { enum: ["inbox", null] }, { type: "string", nullable: true },
    { oneOf: [{ type: "string" }, { type: "null" }] }, { description: "A value of any type." },
  ]) assert.deepEqual(problems("folder", field), ['notes.note.add: acts[1].target "folder" must name a declared string input property']);
});

test("only a testing module may declare an act on a fixture resource", () => {
  for (const act of ["read", "edit"]) {
    const entry = definition({ acts: [{ act: "read", resource: "drive.file" }, { act, resource: "test.fixture", when: "text" }] });
    assert.deepEqual(capabilityProblems(entry), ["notes.note.add: test.fixture requires a module manifest marked testing"]);
    assert.deepEqual(capabilityProblems(entry, true), []);
  }
});

test("a description that is little more than a name is refused", () => {
  assert.match(capabilityProblems(definition({ description: "Adds a note." })).join("\n"), /notes\.note\.add: the description has 12 characters; it needs at least 80/);
  assert.equal(capabilityProblems(definition({ description: undefined })).length, 1);
});

test("the effect, idempotency and reach are said, never taken for granted, and agree with the kind", () => {
  const problems = (overrides) => capabilityProblems(definition(overrides)).map((problem) => problem.replace("notes.note.add: ", ""));
  assert.deepEqual(problems({ effect: "change" }), ["the effect is one of none, write, external, destructive"]);
  assert.deepEqual(problems({ effect: "none" }), ["a command changes something, so its effect is write, external or destructive"]);
  assert.deepEqual(problems({ kind: "query", idempotent: true }), ["a query changes nothing, so its effect is none"]);
  assert.deepEqual(problems({ kind: "query", effect: "none" }), ["a query changes nothing, so running it twice is running it once: idempotent is true"]);
  assert.deepEqual(problems({ idempotent: undefined }), ["idempotent says whether running it twice with the same input does what running it once does"]);
  assert.match(problems({ openWorld: undefined }).join(), /^openWorld says whether it reaches beyond the workspace/);
  assert.deepEqual(problems({ effect: "external" }), ["an external effect reaches beyond the workspace, so openWorld is true"]);
});

test("a channel left out without a reason is refused, and so is a reason for a channel it is served on (AGF-001)", () => {
  const problems = (overrides) => capabilityProblems(definition(overrides)).map((problem) => problem.replace("notes.note.add: ", ""));
  assert.deepEqual(problems({ leftOut: undefined }), ["it leaves out flows without saying why: give the reason in leftOut.automation"]);
  assert.deepEqual(problems({ channels: ["http"], leftOut: { mcp: "Not yet.", automation: "A flow does not write notes: notes are a person's own." } }), [
    "the reason for leaving out MCP is a sentence of at least 30 characters (leftOut.mcp)",
    "it leaves out the command line without saying why: give the reason in leftOut.cli",
  ]);
  assert.deepEqual(problems({ leftOut: { cli: "Typed by people, so it is not for scripts.", automation: "A flow does not write notes: notes are a person's own." } }),
    ["it is served on the command line and gives a reason for leaving it out (leftOut.cli)"]);
  assert.deepEqual(problems({ channels: ["http", "mcp", "cli", "fax"], leftOut: { automation: "A flow does not write notes: notes are a person's own.", pigeon: "Too slow for anyone." } }), [
    "fax is not a channel: they are http, mcp, cli, automation",
    "leftOut names pigeon, which is not a channel: they are http, mcp, cli, automation",
  ]);
  // The command line is made from the HTTP catalog.
  assert.deepEqual(problems({ channels: ["mcp", "cli"], leftOut: { http: "Kept for agents, which reach it over MCP.", automation: "A flow does not write notes: notes are a person's own." } }),
    ["the command line calls capabilities over HTTP, so one served on the command line is served on HTTP too"]);
});

test("an event without a schema of its data is refused", () => {
  assert.deepEqual(eventProblems(event()), []);
  assert.deepEqual(eventProblems(event({ data: undefined })), ["notes.note.added: the data is a JSON Schema of an object that names its fields in properties"]);
  assert.deepEqual(eventProblems(event({ data: { type: "object" } })), ["notes.note.added: the data is a JSON Schema of an object that names its fields in properties"]);
  assert.deepEqual(eventProblems(event({ data: { type: "object", properties: {} } })), ["notes.note.added: the data names no field: an event refers to what changed, at least by its id"]);
  assert.deepEqual(eventProblems(event({ data: { type: "object", properties: { id: {} } } })), ["notes.note.added: the data's field id says nothing about its value: give it a type or a description"]);
  assert.deepEqual(eventProblems(event({ version: 0, description: "Added." })), [
    "notes.note.added: the version is a whole number from 1",
    "notes.note.added: the description says what happened in at least 30 characters",
  ]);
});

test("a cleanup failure reports the directory and preserves the result of the rules", async (context) => {
  const output = context.mock.method(console, "log", () => {});
  const errors = context.mock.method(console, "error", () => {});
  const status = await checkCapabilities([], (directory) => {
    removeTestDirectory(directory);
    throw Error("fixture removal denied");
  });
  assert.equal(status, 1);
  // Reports may follow the summary line, so it is looked for among everything printed.
  assert.match(output.mock.calls.map((call) => String(call.arguments[0])).join("\n"), /Every capability and event is described for programs: \d+ capabilities, \d+ events/);
  const diagnostics = errors.mock.calls.map((call) => call.arguments[0]).join("\n");
  assert.match(diagnostics, /Could not remove .*workspace-capabilities-.*fixture removal denied/);
  assert.doesNotMatch(diagnostics, /server did not start/);
});

test("the check reads the server's own registry, and fails for a module whose capability is not described (AGT-01)", (context) => {
  const folder = mkdtempSync(join(tmpdir(), "workspace-capabilities-test-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const module = join(folder, "notes.mjs");
  const platform = pathToFileURL(fileURLToPath(new URL("../platform/server-core/src/module.ts", import.meta.url))).href;
  const helper = definition({ id: "helpers.note.add", module: "helpers", description: "Adds a note.", acts: [{ act: "edit", resource: "test.fixture" }] });
  writeFileSync(module, `import { PLATFORM_API } from ${JSON.stringify(platform)};
export const notes = {
  manifest: { id: "notes", version: "0.1.0", platform: PLATFORM_API, events: [{ type: "notes.note.added", version: 1, description: "A note was added.", data: { type: "object" } }] },
  start: () => ({ capabilities: [{
    definition: { id: "notes.note.add", version: 1, module: "notes", kind: "command", description: "Adds a note.", input: { type: "object" }, output: {},
      acts: [{ act: "edit", resource: "test.fixture" }],
      channels: ["http", "mcp"], requires: { scopes: ["write"] }, effect: "write", execution: "inline", idempotent: false },
    run: () => ({}),
  }] }),
};
export const helpers = {
  manifest: { id: "helpers", version: "0.1.0", platform: PLATFORM_API, testing: true },
  start: () => ({ capabilities: [{ definition: ${JSON.stringify(helper)}, run: () => ({}) }] }),
};
`);
  let output = "";
  assert.throws(() => execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script, module], { encoding: "utf8", stdio: "pipe" }), (error) => {
    output = `${error.stdout}${error.stderr}`;
    return error.status === 1;
  });
  for (const expected of [
    "notes.note.add: the input is a JSON Schema of an object that names its fields in properties",
    "notes.note.add: test.fixture requires a module manifest marked testing",
    "helpers.note.add: the description has 12 characters",
    "notes.note.add: the output has no schema: say what it answers with",
    "notes.note.add: the description has 12 characters",
    "notes.note.add: openWorld says whether it reaches beyond the workspace",
    "notes.note.add: it leaves out the command line without saying why",
    "notes.note.add: it leaves out flows without saying why",
    "notes.note.added: the data is a JSON Schema of an object that names its fields in properties",
    "notes.note.added: the description says what happened in at least 30 characters",
  ]) assert.ok(output.includes(expected), `${expected}\n\nin\n\n${output}`);
  assert.doesNotMatch(output, /helpers\.note\.add: test\.fixture/);
});
