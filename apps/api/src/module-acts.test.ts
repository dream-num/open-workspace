import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { actTargetProblems, type CatalogEntry } from "@open-workspace/core/capability";
import { isFixtureGrantResourceKind, isGrantAct, isGrantResourceKind } from "@open-workspace/core/grant";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./server.ts";
import { accountsServer } from "./testing.ts";

// On Windows the native database releases its files when the process exits.
const data = process.env.WORKSPACE_ACTS_TEST_DATA;
if (process.platform === "win32" && !data) {
  test("registered grant declarations", async t => {
    const directory = await mkdtemp(join(tmpdir(), "workspace-acts-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    try {
      const { stdout } = await promisify(execFile)(process.execPath, ["--experimental-strip-types", "--test", "--test-concurrency=1",
        "--test-reporter=tap", fileURLToPath(import.meta.url)], { env: { ...process.env, NODE_TEST_CONTEXT: undefined, WORKSPACE_ACTS_TEST_DATA: directory } });
      t.diagnostic(stdout);
    } catch (error) {
      if (error && typeof error === "object" && "stdout" in error) t.diagnostic(String(error.stdout));
      throw error;
    }
  });
} else test("modules declare grant acts on their registered capabilities (AGP-024, AGP-025)", async t => {
  let registry!: CapabilityRegistry;
  const reader: ServerModule = {
    manifest: { id: "grantcheck", version: "0.0.0", platform: PLATFORM_API, requires: [CAPABILITIES] },
    start(_context, services) {
      registry = services.get(CAPABILITIES);
      return {};
    },
  };
  const { call, capability, person } = await accountsServer(t, { ...(data ? { WORKSPACE_DATA: data } : {}), WORKSPACE_AUTH: "accounts", WORKSPACE_TESTING: "1" }, [...installed, reader]);
  const definitions = registry.definitions();
  const fixtures = installed.filter(module => module.manifest.testing).map(module => module.manifest.id);
  const owner = await person("ada", "owner");
  const modules = await capability("workspace.module.list", {}, owner);
  assert.equal(modules.status, 200);
  const contacts = modules.body.find((module: { id: string }) => module.id === "contacts");
  assert.equal(contacts?.state, definitions.some(entry => entry.module === "contacts") ? "running" : "planned");
  const response = await call("GET", "/workspace-api/capabilities", undefined, owner);
  assert.equal(response.status, 200);
  const catalog = response.body as CatalogEntry[];
  const actsOf = (id: string) => {
    const definition = definitions.find(entry => entry.id === id);
    assert.ok(definition, id);
    return definition.acts;
  };
  for (const entry of catalog) assert.deepEqual(entry.acts, actsOf(entry.id), entry.id);
  const expected = [
    "admin", "authorization", "automation", "calendar", "chat", "copilot", "directoryfixture", "drive",
    "exchange", "flowsfixture", "identity", "knowledge", "localization", "mail", "mailfixture", "meet",
    "models", "modelsfixture", "nextcloud", "notifications", "notificationsfixture", "office", "organization",
    "outbound", "recording", "region", "regionfixture", "regiontarget", "rtc", "sites", "todos", "translation", "workspace",
  ];
  const registered = new Set(definitions.map(entry => entry.module));
  t.diagnostic(`Checked ${definitions.length} capabilities from ${registered.size} modules.`);
  for (const module of expected) assert.ok(registered.has(module), module);
  for (const module of registered) await t.test(module, () => {
    const entries = definitions.filter(entry => entry.module === module);
    for (const { id, input, acts } of entries) {
      assert.ok(acts?.length, id);
      assert.deepEqual(actTargetProblems(acts, input), [], id);
      const fixture = fixtures.includes(module);
      if (fixture) assert.equal(acts.length, 1, id);
      for (const { act, resource, when, undo } of acts) {
        assert.ok(isGrantAct(act), id);
        assert.ok(isGrantResourceKind(resource), id);
        assert.equal(isFixtureGrantResourceKind(resource), fixture, id);
        if (fixture) {
          assert.ok(act === "read" || act === "edit", id);
          assert.deepEqual(acts, [{ act, resource: "test.fixture" }], id);
        }
        if (when !== undefined) assert.ok(Object.hasOwn(input.properties ?? {}, when), id);
        if (undo) assert.ok(definitions.some(entry => entry.id === undo && entry.kind === "command"), id);
      }
    }
  });
  assert.deepEqual(actsOf("recording.recording.export"), [{ act: "export", resource: "recording.recording" }]);
  assert.deepEqual(actsOf("admin.audit.export"), [{ act: "export", resource: "admin.audit" }]);
  assert.deepEqual(actsOf("admin.setting.change"), [{ act: "change", resource: "workspace.setting" }]);
  assert.deepEqual(actsOf("workspace.module.turn"), [{ act: "turn", resource: "workspace.module" }]);
  const metered = [
    "automation.ai.ask", "automation.ai.extract", "automation.ai.summarize", "automation.ai.classify",
    "automation.ai.write", "automation.ai.decide", "automation.ai.document", "automation.ai.research", "automation.flow.draft",
    "copilot.run.start", "copilot.run.speak", "copilot.agent.wake", "copilot.agent.step", "copilot.skill.draft",
    "models.voice.tidy", "translation.document.create", "translation.message.translate",
  ];
  for (const id of metered) assert.deepEqual(actsOf(id)[1], { act: "spend", resource: "models.use" }, id);
  // These calls can succeed with an existing resource, assignment or setting.
  for (const id of [
    "drive.file.trash", "drive.file.restore", "drive.source.mount", "drive.drive.member.add", "drive.admin.drive.member.add", "chat.conversation.join",
    "chat.reaction.add", "chat.reaction.remove", "nextcloud.account.connect", "notifications.device.register",
    "organization.domain.add", "organization.group.add", "organization.group.remove", "organization.group.admin.add",
    "organization.group.admin.remove", "automation.flow.turnon", "automation.connector.connect", "automation.connector.finish",
    "models.feature.enable", "copilot.skill.turnon", "copilot.skill.turnoff", "copilot.skill.publish",
  ]) assert.ok(actsOf(id).every(act => act.undo === undefined), id);
  assert.equal(actsOf("drive.file.read")[0].act, "read");
  assert.deepEqual(actsOf("office.sheet.write"), [{ act: "edit", resource: "drive.file", target: "id" }]);
  assert.deepEqual(actsOf("office.tool.submit"), [{ act: "edit", resource: "drive.file" }]);
  assert.deepEqual(actsOf("office.page.render"), [{ act: "preview", resource: "office.input", reaches: ["outside"] }]);
  assert.deepEqual(actsOf("office.sheet.import.preview"), [{ act: "preview", resource: "office.input" }]);
  assert.deepEqual(actsOf("drive.file.update"), [
    { act: "edit", resource: "drive.file", target: "id" },
    { act: "move", resource: "drive.file", target: "id", when: "folder" },
  ]);
  assert.deepEqual(actsOf("drive.folder.create"), [
    { act: "create", resource: "drive.folder", target: "folder", undo: "drive.file.trash" },
    { act: "create", resource: "drive.drive", when: "project" },
  ]);
  assert.deepEqual(actsOf("drive.admin.owner.transfer"), [
    { act: "transfer_ownership", resource: "organization.member", target: "from", reaches: ["people"] },
  ]);
  assert.deepEqual(actsOf("mailfixture.provider.point"), [{ act: "edit", resource: "test.fixture" }]);
  const conditions = (id: string) => actsOf(id)
    .filter(entry => entry.when !== undefined).map(({ act, when }) => [act, when]);
  assert.deepEqual(conditions("chat.message.send"), [["reply", "thread"]]);
  assert.deepEqual(conditions("chat.voice.send"), []);
  assert.deepEqual(conditions("calendar.event.create"), [["change_guests", "attendees"], ["send_invitation", "attendees"]]);
  assert.deepEqual(conditions("calendar.event.update"), [
    ["change_guests", "attendees"], ["send_invitation", "attendees"], ["send_invitation", "time"], ["send_invitation", "recurrence"],
  ]);
  assert.deepEqual(conditions("calendar.event.delete"), []);
});
