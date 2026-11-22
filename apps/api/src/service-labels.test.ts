import assert from "node:assert/strict";
import { test } from "node:test";
import { accountsServer } from "./testing.ts";

test("module discovery carries the feature and service display names on HTTP and MCP", async (context) => {
  const { capability, app, mcp, person } = await accountsServer(context, {
    WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "files,organization,authorization,admin,models,modelsfixture",
  });
  const owner = await person("ada", "admin");
  const listed = await capability("workspace.module.list", {}, owner);
  assert.equal(listed.status, 200);
  type Service = { id: string; name: string; translations: Record<string, string> };
  const display = (items: Service[], id: string) => {
    const service = items.find((entry) => entry.id === id);
    assert.ok(service);
    return [service.name, service.translations["zh-CN"]];
  };
  assert.deepEqual(display(listed.body, "files"), ["Drive", "云端硬盘"]);
  assert.deepEqual(display(listed.body, "modelsfixture"), ["AI models test fixture", "AI 模型测试夹具"]);
  const client = await app("Catalog", owner, "read");
  const answer = await mcp("tools/call", { name: "workspace_module_list", arguments: {} }, client.headers);
  assert.equal(answer.status, 200);
  assert.ok(!answer.body.result.isError);
  assert.deepEqual(display(JSON.parse(answer.body.result.content[0].text), "modelsfixture"), display(listed.body, "modelsfixture"));
});
