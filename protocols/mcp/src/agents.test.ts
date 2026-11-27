import assert from "node:assert/strict";
import { test } from "node:test";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import { createRegistry } from "@open-workspace/server-core/capabilities";
import { createResultStore, resultCapabilities, RESULT_LIMIT } from "./results.ts";
import { frontmatterOf, serverSkills } from "@open-workspace/server-core/server-skills";
import { loadInstructions, mcpSkills, skillCapabilities, skillEntry } from "./skills.ts";
import { chosenToolsets, listedIn, toolsetsOf, UnknownToolset } from "./toolsets.ts";
import { inputSchemaOf, refusalOf } from "./tools.ts";

/* What agents get from the endpoint (X7): toolsets, skills, refusals they can act on, and answers that fit. */

const definition = (id: string, overrides: Partial<CapabilityDefinition> = {}): CapabilityDefinition => ({
  acts: [{ act: "read", resource: "test.fixture" }], id, version: 1, module: id.split(".")[0], kind: "query", description: `About ${id}.`, input: { type: "object", properties: {} }, output: {},
  channels: ["http", "mcp"], requires: { scopes: ["read"] }, effect: "none", execution: "inline", idempotent: true, openWorld: false, ...overrides,
});

test("a tool is in its module's toolset, admin when it administers, core when people's work is what it finds, reads or writes (AGF-017)", () => {
  assert.deepEqual([...toolsetsOf(definition("drive.file.list"))].sort(), ["core", "drive"]);
  assert.deepEqual([...toolsetsOf(definition("drive.drive.member.add"))], ["drive"]);
  assert.deepEqual([...toolsetsOf(definition("admin.setting.list", { administrative: true }))].sort(), ["admin"]);
  assert.deepEqual([...toolsetsOf(definition("chat.room.create", { toolsets: ["core"] }))].sort(), ["chat", "core"]);
  const known = ["drive", "office", "automation", "admin", "workspace"];
  assert.deepEqual(chosenToolsets(undefined, known), new Set(["core"]));
  assert.deepEqual(chosenToolsets(", ", known), new Set(["core"]));
  assert.deepEqual(chosenToolsets("core, files,FLOWS", known), new Set(["core", "drive", "automation"]));
  assert.equal(chosenToolsets("core,all", known), "all");
  assert.throws(() => chosenToolsets("core,mail", known), (error: UnknownToolset) => {
    assert.equal(error.message, "This server has no toolset mail. It has admin, all, automation, core, documents, drive, files, flows, office, workspace.");
    return true;
  });
  assert.equal(listedIn(definition("automation.flow.create"), new Set(["core"])), false);
  assert.equal(listedIn(definition("automation.flow.create"), new Set(["automation"])), true);
  assert.equal(listedIn(definition("automation.flow.create"), "all"), true);
});

/** The registry as the server makes it, with this adapter's skills added as every part adds its own. */
function registryOf(version: string) {
  const skills = serverSkills(version);
  skills.add("mcp", mcpSkills);
  return skills;
}
const member = { role: "member" as const, scopes: ["read" as const] };

test("the skills are read with the server's version in place, and served with the digest of the bytes MCP reads (AGF-018)", () => {
  const instructions = loadInstructions("7.8.9");
  const skills = registryOf("7.8.9").for(member);
  assert.match(instructions, /^Open Workspace 7\.8\.9:/);
  assert.deepEqual(skills.map((skill) => skill.name), ["core", "documents", "sheets"]);
  const core = skills.find((skill) => skill.name === "core")!;
  assert.deepEqual(core.frontmatter.metadata, { version: "7.8.9", audience: "everyone" });
  assert.match(core.text, /This is Open Workspace 7\.8\.9\./);
  assert.ok(!/\{\{version\}\}/.test(core.text));
  const entry = skillEntry(core);
  assert.equal(entry.uri, "skill://open-workspace/core/SKILL.md");
  assert.match(entry.resources[0].digest, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(frontmatterOf("---\nname: x\ndescription: \"A: b\"\nmetadata:\n  version: \"1\"\n---\nbody"), { name: "x", description: "A: b", metadata: { version: "1" } });
});

test("a skill names tools over MCP and capabilities over HTTP, from the one file", async () => {
  const registry = createRegistry();
  registry.register(skillCapabilities(registryOf("1.0.0"), "1.0.0"));
  const as = (channel: "mcp" | "http") => ({ workspace: "w", actor: { id: "u", name: "Ada", kind: "person" as const }, scopes: ["read" as const], channel, requestId: "r" });
  const overMcp = await registry.execute("workspace.skills.get", { name: "core" }, as("mcp")) as { text: string; version: string };
  const overHttp = await registry.execute("workspace.skills.get", { name: "core" }, as("http")) as { text: string };
  assert.equal(overMcp.version, "1.0.0");
  assert.match(overMcp.text, /`drive_file_list` lists files/);
  assert.match(overHttp.text, /`drive\.file\.list` lists files/);
  await assert.rejects(registry.execute("workspace.skills.get", { name: "nope" }, as("mcp")), (error: WorkspaceError) => {
    assert.deepEqual(error.toBody().detail, { fields: ["name"], allowed: { name: ["core", "documents", "sheets"] } });
    return true;
  });
});

test("a command's tool takes an idempotency key, and a refusal is structured with its hint in the tool's terms (AGF-019)", () => {
  assert.deepEqual(Object.keys(inputSchemaOf(definition("drive.folder.create", { kind: "command", effect: "write" })).properties as object), ["idempotencyKey"]);
  assert.deepEqual(Object.keys(inputSchemaOf(definition("drive.file.list")).properties as object), []);
  const refused = refusalOf(new WorkspaceError("not_found", 'There is no sheet named "Nope".', { detail: { fields: ["sheet"], allowed: { sheet: ["Sheet1"] } }, hintCapabilities: ["office.sheet.read"], hint: "Read the workbook with `office.sheet.read` first." }));
  assert.deepEqual(refused, {
    isError: true,
    content: [{ type: "text", text: 'There is no sheet named "Nope".\n\nHint: Read the workbook with `office_sheet_read` first.' }],
    structuredContent: { code: "not_found", message: 'There is no sheet named "Nope".', detail: { fields: ["sheet"], allowed: { sheet: ["Sheet1"] } }, hintCapabilities: ["office.sheet.read"], hint: "Read the workbook with `office_sheet_read` first.", retryable: false },
  });
  assert.deepEqual(refusalOf({ code: "unavailable", message: "Down." }).structuredContent, { code: "unavailable", message: "Down.", retryable: true });
});

test("an answer longer than the limit is cut with a cursor, and continued part by part to its end (AGF-020)", async () => {
  let time = 0;
  const results = createResultStore(undefined, () => time);
  const as = { workspace: "w", actor: { id: "u", name: "Ada", kind: "person" as const }, scopes: ["read" as const], channel: "mcp" as const, requestId: "r" };
  let body = "a".repeat(RESULT_LIMIT + 5);
  const registry = createRegistry();
  registry.register([
    { definition: definition("notes.note.read"), run: async () => body },
    ...resultCapabilities(() => registry, results),
  ]);
  const opening = await results.offer(body, "query", "notes.note.read", {}, as, registry);
  assert.ok("cursor" in opening && opening.cursor);
  assert.equal(opening.text.length, RESULT_LIMIT);
  assert.deepEqual(await registry.execute("workspace.result.continue", { cursor: opening.cursor }, as), { text: "aaaaa", length: body.length, truncated: false });
  await assert.rejects(results.next(opening.cursor, { ...as, workspace: "other" }, registry), /invalid or has expired/);
  body = "b".repeat(RESULT_LIMIT + 5);
  await assert.rejects(results.next(opening.cursor, as, registry), /answer has changed/);
  time += 300_001;
  await assert.rejects(results.next(opening.cursor, as, registry), /expired/);
});
