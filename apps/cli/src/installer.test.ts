import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DEPLOYMENT_FILE, INSTALLATION_FILE, InstallerError, modulesOf, prepareStart, type Feature, type InstallerIo, type ServerEntry } from "./installer.ts";

/*
 * The installer's choices (FR1, SET-001): asked in the terminal the first time, or given as flags or a file, kept beside
 * the data, and turned into the server's variables. The person at the terminal is the test's, answering in turn.
 */

const feature = (id: string, extra: Partial<Feature> = {}): Feature => ({ id, name: id[0].toUpperCase() + id.slice(1), description: `The ${id}.`, order: 10, core: false, requires: [], planned: false, translations: {}, ...extra });
const catalog = [
  feature("identity", { core: true }), feature("admin", { core: true }), feature("drive", { core: true }),
  feature("office", { requires: ["drive"], order: 20 }), feature("mail", { order: 30 }), feature("models", { order: 147 }),
  feature("copilot", { requires: ["models"], order: 51 }), feature("contacts", { planned: true, order: 34 }),
];
const modules: ServerEntry[] = [
  { id: "admin", feature: "admin" }, { id: "files", feature: "drive" }, { id: "drive", feature: "drive" }, { id: "office", feature: "office" },
  { id: "exchange", feature: "office" }, { id: "mail", feature: "mail" }, { id: "models", feature: "models" }, { id: "copilot", feature: "copilot" },
  { id: "agui", feature: "copilot" }, { id: "contacts", feature: "contacts", planned: true }, { id: "modelsfixture", testing: true }, { id: "platformwork" },
];
function place(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "workspace-installer-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function person(answers: string[], interactive = true) {
  const said: string[] = [];
  const io: InstallerIo = { interactive, ask: async (question) => { said.push(question); return answers.shift() ?? ""; }, say: (line) => said.push(line), now: () => 1 };
  return { io, said };
}

test("default first start installs every built feature with zero prompts; --interactive asks in the terminal (SET-001)", async (context) => {
  // Default start: zero prompts even on an interactive TTY, installs all built features into defaultData.
  const defaultRoot = join(place(context), "default-ws");
  const quietTty = person([]);
  const full = await prepareStart({ defaultData: defaultRoot, locale: "en-US", env: {}, catalog, modules, io: quietTty.io });
  assert.equal(full.data, defaultRoot);
  assert.equal(full.first, true);
  assert.deepEqual(full.features, ["admin", "copilot", "drive", "identity", "mail", "models", "office"]);
  assert.ok(!quietTty.said.some((line) => line.endsWith("? ") || line.endsWith(": ")), "default start asks no prompts");

  // --without trims features and their dependents via command line, keeping core intact.
  const trimmedDir = join(place(context), "trimmed");
  const trimmed = await prepareStart({ data: trimmedDir, without: "models", env: {}, catalog, modules, io: quietTty.io });
  assert.deepEqual(trimmed.features, ["admin", "drive", "identity", "mail", "office"]);

  // Explicit interactive: true preserves the terminal prompt flow when requested.
  const data = join(place(context), "workspace");
  // Data where the person says, then the AI models unticked (the fourth), which takes Copilot with it.
  const { io, said } = person([data, "4", ""]);
  const started = await prepareStart({ defaultData: join(data, "suggested"), interactive: true, locale: "en-US", env: {}, catalog, modules, io });
  assert.equal(started.data, data);
  assert.equal(started.first, true);
  assert.deepEqual(started.features, ["admin", "drive", "identity", "mail", "office"]);
  assert.ok(said.some((line) => line.includes("The core is always installed: Identity, Admin, Drive")));
  assert.ok(!said.some((line) => line.includes("Contacts")), "a planned feature is not offered");
  assert.deepEqual(started.variables, { WORKSPACE_AUTH: "accounts", WORKSPACE_URL: "http://localhost:3010", WORKSPACE_MODULES: "admin,files,drive,office,exchange,mail,platformwork" });
  assert.deepEqual(JSON.parse(readFileSync(join(data, INSTALLATION_FILE), "utf8")).features, started.features);

  // A later start asks nothing, and the environment keeps what it says.
  const again = person([]);
  const later = await prepareStart({ data, env: { WORKSPACE_AUTH: "oidc", PORT: "3999" }, catalog, modules, io: again.io });
  assert.equal(later.first, false);
  assert.deepEqual(again.said, []);
  assert.deepEqual(later.variables, { WORKSPACE_URL: "http://localhost:3999", WORKSPACE_MODULES: "admin,files,drive,office,exchange,mail,platformwork" });
});

test("the same choices are flags and a file, and nothing is asked (SET-001, SUT-11)", async (context) => {
  const root = place(context);
  const quiet = person([]);
  const flagged = await prepareStart({ data: join(root, "a"), features: "office", env: {}, catalog, modules, io: quiet.io });
  assert.deepEqual(flagged.features, ["admin", "drive", "identity", "office"]);
  const proposed = await prepareStart({ data: join(root, "b"), yes: true, env: {}, catalog, modules, io: quiet.io });
  assert.deepEqual(proposed.features, ["admin", "copilot", "drive", "identity", "mail", "models", "office"]);
  const answers = join(root, "answers.json");
  writeFileSync(answers, JSON.stringify({ data: join(root, "c"), features: ["office", "copilot", "mail"], settings: { "workspace.mcpAdministration": true } }));
  const scripted = await prepareStart({ answers, env: {}, catalog, modules, io: quiet.io });
  assert.equal(scripted.data, join(root, "c"));
  assert.deepEqual(scripted.features, ["admin", "copilot", "drive", "identity", "mail", "models", "office"]);
  assert.equal(scripted.variables.WORKSPACE_CONFIG_FILE, join(root, "c", DEPLOYMENT_FILE));
  assert.deepEqual(JSON.parse(readFileSync(join(root, "c", DEPLOYMENT_FILE), "utf8")), { "workspace.mcpAdministration": true });
  const restart = { data: scripted.data, yes: true, env: {}, catalog, modules, io: quiet.io };
  assert.equal((await prepareStart(restart)).variables.WORKSPACE_CONFIG_FILE, scripted.variables.WORKSPACE_CONFIG_FILE);
  const env = { WORKSPACE_CONFIG_FILE: join(root, "operator.json") };
  assert.equal((await prepareStart({ ...restart, env })).variables.WORKSPACE_CONFIG_FILE, undefined, "the operator's explicit file keeps precedence");
  assert.ok(!quiet.said.some((line) => line.endsWith("? ") || line.endsWith(": ")), "nothing was asked");
  // Without a terminal and without flags, every built feature, as pnpm install does in CI.
  const unattended = person([], false);
  assert.deepEqual((await prepareStart({ data: join(root, "d"), env: {}, catalog, modules, io: unattended.io })).features, proposed.features);
  assert.ok(existsSync(join(root, "d", INSTALLATION_FILE)));
  await assert.rejects(prepareStart({ data: join(root, "e"), features: "office,video", env: {}, catalog, modules, io: quiet.io }), (error: unknown) => error instanceof InstallerError && /video is no feature/.test(error.message));
  await assert.rejects(prepareStart({ data: join(root, "e"), features: "contacts", env: {}, catalog, modules, io: quiet.io }), /planned and not built yet/);
});

test("a restart keeps a configured deployment link whose target is missing", { skip: process.platform === "win32" }, async (context) => {
  const data = place(context);
  const linked = join(data, DEPLOYMENT_FILE);
  symlinkSync(join(data, "offline-settings.json"), linked);
  const options = { data, yes: true, env: {}, catalog, modules, io: person([]).io };
  assert.equal((await prepareStart(options)).variables.WORKSPACE_CONFIG_FILE, linked);
  assert.equal((await prepareStart({ ...options, env: { WORKSPACE_CONFIG_FILE: "operator.json" } })).variables.WORKSPACE_CONFIG_FILE, undefined);
});

test("the address people open follows a network address the server listens on, this machine's for every address, and is localhost otherwise", async (context) => {
  const root = place(context);
  const quiet = person([]);
  assert.equal((await prepareStart({ data: join(root, "a"), yes: true, env: { HOST: "192.168.1.20", PORT: "4000" }, catalog, modules, io: quiet.io })).variables.WORKSPACE_URL, "http://192.168.1.20:4000");
  assert.equal((await prepareStart({ data: join(root, "b"), yes: true, env: { HOST: "0.0.0.0" }, catalog, modules, io: quiet.io, addresses: () => "10.0.0.7" })).variables.WORKSPACE_URL, "http://10.0.0.7:3010");
  assert.equal((await prepareStart({ data: join(root, "c"), yes: true, env: { HOST: "::" }, catalog, modules, io: quiet.io, addresses: () => undefined })).variables.WORKSPACE_URL, "http://localhost:3010");
  assert.equal((await prepareStart({ data: join(root, "d"), yes: true, env: {}, catalog, modules, io: quiet.io })).variables.WORKSPACE_URL, "http://localhost:3010");
});

test("a module of no feature is the platform's and always loads; fixtures and planned modules never do", () => {
  assert.deepEqual(modulesOf(modules, new Set(["admin", "drive"])), ["admin", "files", "drive", "platformwork"]);
});


test("the first-run terminal uses the messages locale for all choices and keeps feature IDs in answers", async (context) => {
  const root = place(context), data = join(root, "chosen");
  const translated = [feature("drive", { core: true, translations: { "zh-CN": { name: "云端硬盘" } } }),
    feature("office", { translations: { "zh-CN": { name: "办公套件", description: "编辑文件。" } } }), feature("mail")];
  const chinese = person([data, "99", ""]);
  const env = { LANG: "en_US.UTF-8", LC_MESSAGES: "zh_CN.UTF-8" };
  const run = await prepareStart({ defaultData: join(root, "suggested"), interactive: true, env, catalog: translated, modules, io: chinese.io });
  assert.deepEqual(run.features, ["drive", "mail", "office"]);
  assert.ok(chinese.said[0].includes("工作区数据保存在哪里？"));
  assert.ok(chinese.said.some(line => line.includes("核心功能会自动安装：云端硬盘")));
  assert.ok(chinese.said.some(line => line.includes("办公套件：编辑文件。")));
  assert.ok(chinese.said.some(line => line.includes("Mail：The mail.")));
  assert.ok(chinese.said.some(line => line.includes("输入编号以选中或取消选中")));
  assert.ok(chinese.said.includes("列表中没有编号 99，请输入列表中的编号。"));
  assert.equal(chinese.said.at(-1), `正在将 3 项功能安装到 ${data}：drive、mail、office。`);
  assert.deepEqual(JSON.parse(readFileSync(join(data, INSTALLATION_FILE), "utf8")).features, run.features);
  await assert.rejects(prepareStart({ data, features: "unknown", env, catalog: translated, modules, io: chinese.io }), /没有这些功能：unknown/);

  for (const setting of ["C", "en_US.UTF-8", "it_IT.UTF-8", "zh-Hant-CN"]) {
    const english = person([""]);
    await prepareStart({ data: join(root, setting), interactive: true, env: { ...env, LC_ALL: setting }, catalog: translated, modules, io: english.io });
    assert.match(english.said[0], /^Choose the features .* Drive\./);
    assert.ok(english.said.some(line => line.includes("Office: The office.")));
  }
});
