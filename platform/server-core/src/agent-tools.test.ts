import assert from "node:assert/strict";
import { test } from "node:test";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { agentRequest, agentTools, createResultStore } from "./agent-access.ts";
import { contextFor, createRegistry } from "./capabilities.ts";
import { textCost } from "./model-context.ts";

function fixture() {
  const registry = createRegistry();
  const caller = contextFor({ user: { id: "u1", name: "Ada" }, kind: "person", scopes: ["read", "write"],
    workspace: { id: "default", name: "Test", role: "member" } }, "mcp", "r1");
  let time = 1000;
  const results = createResultStore(undefined, () => time);
  const counters = { writes: 0, readable: true, version: 1 };
  const list: CapabilityDefinition = {
    id: "notes.note.list", version: 1, module: "notes", kind: "query", effect: "none",
    description: "Lists notes.", input: { type: "object", additionalProperties: false }, output: {},
    requires: { scopes: ["read"] }, channels: ["http", "mcp", "cli", "automation"],
    idempotent: true, openWorld: false, execution: "inline", acts: [{ act: "read", resource: "test.fixture" }],
  };
  registry.register([
    ...Array.from({ length: 150 }, (_, index) => ({
      definition: { ...list, id: "notes.item.n" + index }, run: () => index,
    })),
    { definition: list, run: () => Array.from({ length: 50 }, (_, at) => ({ at, text: "row-" + at, version: counters.version })) },
    {
      definition: { ...list, id: "notes.note.create", kind: "command", effect: "write", requires: { scopes: ["write"] },
        idempotent: false, acts: [{ act: "create", resource: "test.fixture" }] },
      run: () => { counters.writes++; return "A".repeat(10000) + "last"; },
      authorizeResult: () => { if (!counters.readable) throw Error("revoked"); },
    },
  ]);
  const invoke = (tool: string, args: object, context = caller) => agentRequest(registry, results, context, tool, args);
  return { caller, counters, invoke, expire: () => { time += 300001; } };
}

test("agent discovery is bounded, can reach a late tool and never broadens the caller's scopes", async () => {
  const { invoke, caller } = fixture();
  assert.equal(agentTools.length, 4);
  assert.ok(textCost(JSON.stringify(agentTools)) < 2400);
  const page = await invoke("find_workspace_tools", { query: "*", offset: 148, limit: 2 }) as { tools: { name: string }[]; next: number };
  assert.deepEqual(page.tools.map(item => item.name), ["notes_item_n148", "notes_item_n149"]);
  assert.equal(page.next, 150);
  assert.doesNotMatch(JSON.stringify(page), /inputSchema/);
  assert.match(JSON.stringify(await invoke("describe_workspace_tool", { name: "notes_item_n149" })), /inputSchema/);
  const readOnly = { ...caller, scopes: ["read" as const] };
  const name = "notes_note_create";
  assert.doesNotMatch(JSON.stringify(await invoke("find_workspace_tools", { query: name }, readOnly)), /notes_note_create/);
  await assert.rejects(invoke("call_workspace_tool", { name, input: {} }, readOnly), { code: "not_found" });
  await assert.rejects(invoke("read_workspace_context", { source: "skills", limit: 21 }), { code: "invalid_input" });
});

test("record pages apply time and keyword filters, isolate the caller and reject a changed query", async () => {
  const { invoke, caller, counters, expire } = fixture();
  const page = { from: 20, until: 23, query: "row-2", limit: 2 };
  const first = await invoke("call_workspace_tool", { name: "notes_note_list", input: {}, page }) as { items: string[]; next: number; source: string };
  assert.deepEqual(first.items.map(row => JSON.parse(row).at), [20, 21]);
  const args = { ...page, offset: first.next, source: first.source };
  const last = await invoke("read_workspace_context", args) as { items: string[] };
  assert.deepEqual(last.items.map(row => JSON.parse(row).at), [22]);
  await assert.rejects(invoke("read_workspace_context", args, { ...caller, workspace: "different" }), { code: "invalid_input" });
  await assert.rejects(invoke("read_workspace_context", args, { ...caller, channel: "cli" }), { code: "invalid_input" });
  counters.version++;
  await assert.rejects(invoke("read_workspace_context", args), { code: "conflict" });
  expire();
  await assert.rejects(invoke("read_workspace_context", args), { code: "invalid_input" });
});

test("a command is never repeated to page a result and access is checked on each read", async () => {
  const { counters, invoke } = fixture();
  const first = await invoke("call_workspace_tool", { name: "notes_note_create", input: {} }) as { source: string; next: number };
  assert.ok(first.source && first.next);
  assert.ok(textCost(JSON.stringify(first)) < 2400);
  const page = { source: first.source, offset: first.next };
  assert.match(JSON.stringify(await invoke("read_workspace_context", page)), /last/);
  counters.readable = false;
  await assert.rejects(invoke("read_workspace_context", page), /revoked/);
  assert.equal(counters.writes, 1);
});

test("long schemas and escaped text fit each agent page and reconstruct exactly", async () => {
  const { caller } = fixture();
  const registry = createRegistry();
  const results = createResultStore();
  const material = ('"\\\n' + "\u0000".repeat(40)).repeat(100);
  const input: CapabilityDefinition["input"] = { type: "object", properties: { message: { type: "string", description: material } } };
  registry.register([{
    definition: {
      id: "notes.note.read", version: 1, module: "notes", kind: "query", effect: "none",
      description: "Read a note.", input, output: {}, requires: { scopes: ["read"] }, channels: ["http", "mcp"],
      idempotent: true, openWorld: false, execution: "inline", acts: [{ act: "read", resource: "test.fixture" }],
    },
    run: () => material,
  }]);
  for (const describe of [true, false]) {
    let offset: number | undefined;
    let source = "";
    let text = "";
    do {
      const page = await (describe
        ? agentRequest(registry, results, caller, "describe_workspace_tool", { name: "notes_note_read", offset })
        : offset === undefined
          ? agentRequest(registry, results, caller, "call_workspace_tool", { name: "notes_note_read", input: {} })
          : agentRequest(registry, results, caller, "read_workspace_context", { source, offset })
      ) as { items: string[]; source?: string; next?: number };
      assert.ok(textCost(JSON.stringify(page)) <= 2400);
      assert.ok(page.items.length > 0);
      text += page.items.join("");
      source = page.source ?? source;
      offset = page.next;
    } while (offset !== undefined);
    if (describe) assert.deepEqual(JSON.parse(text).inputSchema, input);
    else assert.equal(text, material);
  }
});
