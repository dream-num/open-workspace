import assert from "node:assert/strict";
import { test } from "node:test";
import { contextFor, createRegistry, type ResourceUse } from "@open-workspace/server-core/capabilities";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { queuedTools } from "./queue.ts";
import { rangeTools } from "./range.tools.ts";

test("queued submission checks the selected tool's document and access before running it", async () => {
  let uses: ResourceUse[] = [];
  const registry = createRegistry({ authorize: (_context, _definition, resources) => { uses = resources; } });
  const tasks = createTasks({ repository: memoryTasks() });
  const unused = () => assert.fail("Checking submission should not open a document.");
  const documents = { find: unused, read: unused, create: unused, upload: unused, save: unused, allowed: unused,
    capabilities: unused, entry: unused, mirror: unused };
  const tools = rangeTools({ fileOf: unused, read: unused, change: unused });
  registry.register(queuedTools(tools, registry, tasks, documents, undefined));
  const caller = contextFor({ user: { id: "ada", name: "Ada" }, kind: "person", scopes: ["read", "write"],
    workspace: { id: "sales", name: "Sales", role: "member" } }, "mcp");
  async function check(capability: string, input: Record<string, unknown>) {
    const result = await registry.check("office.tool.submit", { capability, input }, caller);
    assert.equal(result.refusal, undefined);
    return uses;
  }

  assert.deepEqual(await check("office.range.read", { id: "quote-A", sheet: "tab", name: "costs" }),
    [{ resource: { workspace: "sales", type: "drive.file", id: "quote-A" }, action: "read" }]);
  assert.deepEqual(await check("office.range.append", { id: "quote-B", sheet: "tab", table: "sales" }),
    [{ resource: { workspace: "sales", type: "drive.file", id: "quote-B" }, action: "edit" }]);
  assert.deepEqual(await check("office.range.read", { sheet: "quote-A" }), []);
  assert.deepEqual(await check("uninstalled.tool.run", { id: "quote-A" }), []);
});
