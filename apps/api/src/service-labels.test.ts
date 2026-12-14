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

test("admin.setting.list and models.feature.list serve module display names and module-owned translations without central catalogs", async (context) => {
  const { capability, person } = await accountsServer(context, {
    WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "files,office,organization,authorization,admin,models,modelsfixture",
  });
  const owner = await person("ada", "admin");

  const settings = await capability("admin.setting.list", { scope: "organization" }, owner);
  assert.equal(settings.status, 200);
  type SettingRow = {
    key: string; module: string; moduleDisplay?: { name: string; translations?: Record<string, string> };
    translations?: Record<string, { label?: string; description?: string }>;
  };
  const byKey = (key: string) => (settings.body as SettingRow[]).find((entry) => entry.key === key);

  const officeSetting = byKey("office.generation.maxSlides");
  assert.ok(officeSetting);
  assert.deepEqual(officeSetting.moduleDisplay, { name: "Document tools", translations: { "zh-CN": "文档工具" } });
  assert.equal(officeSetting.translations?.["zh-CN"]?.label, "生成的演示文稿的幻灯片数");

  const filesSetting = byKey("files.maxUploadMegabytes");
  assert.ok(filesSetting);
  assert.equal(filesSetting.moduleDisplay?.name, "Drive");
  assert.equal(filesSetting.moduleDisplay?.translations?.["zh-CN"], "云端硬盘");
  assert.equal(filesSetting.translations?.["zh-CN"]?.label, "最大上传文件");

  const serverSetting = byKey("workspace.mcpAdministration");
  assert.ok(serverSetting);
  assert.deepEqual(serverSetting.moduleDisplay, { name: "Server", translations: { "zh-CN": "服务器" } });
  assert.equal(serverSetting.translations?.["zh-CN"]?.label, "通过 MCP 管理");

  const features = await capability("models.feature.list", {}, owner);
  assert.equal(features.status, 200);
  type FeatureRow = { id: string; translations?: Record<string, { name?: string; description?: string }> };
  const featureById = (id: string) => (features.body as { features: FeatureRow[] }).features.find((entry) => entry.id === id);
  assert.equal(featureById("office.generation")?.translations?.["zh-CN"]?.name, "生成演示文稿");
  assert.equal(featureById("modelsfixture.summaries")?.translations?.["zh-CN"]?.name, "测试摘要");
});

test("Chat explains unavailable summaries in each reader's language (GLB-019, HAT-88)", async (context) => {
  const { capability, person, call } = await accountsServer(context, {
    WORKSPACE_MODULES: "files,drive,organization,authorization,admin,localization,chat,models",
  });
  const reader = await person("ada", "member");
  const other = await person("grace", "member");
  const updated = await capability("localization.preferences.update", {
    changes: { uiLocale: { value: "zh-CN", expectedVersion: 0 } },
  }, reader);
  assert.equal(updated.status, 200);
  async function reasons(headers: typeof reader) {
    const catalog = await call("GET", "/workspace-api/capabilities", undefined, headers);
    assert.equal(catalog.status, 200);
    return ["chat.agent.catchup", "chat.summary.create"].map(id =>
      catalog.body.find((entry: { id: string }) => entry.id === id)?.availability);
  }
  const reason = "你的组织尚未开启“聊天未读摘要”。管理员可以前往“管理控制台 › 应用 › AI 模型与策略 › 功能”开启。";
  const [chinese, english] = await Promise.all([reasons(reader), reasons(other)]);
  for (const entry of chinese) assert.deepEqual(entry, { state: "not_enabled", reason });
  for (const entry of english) assert.match(entry.reason, /^Catch-up in Chat is turned off/);
});
