import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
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
  await accountsServer(t, { ...(data ? { WORKSPACE_DATA: data } : {}), WORKSPACE_AUTH: "accounts", WORKSPACE_TESTING: "1" }, [...installed, reader]);
  const definitions = registry.definitions();
  const fixtures = installed.filter(module => module.manifest.testing).map(module => module.manifest.id);
  const modules = [
    "admin",
    "authorization",
    "automation",
    "copilot",
    "directoryfixture",
    "flowsfixture",
    "identity",
    "localization",
    "models",
    "modelsfixture",
    "nextcloud",
    "notifications",
    "notificationsfixture",
    "organization",
    "outbound",
    "region",
    "regionfixture",
    "regiontarget",
    "translation",
    "workspace",
  ];
  for (const module of modules) await t.test(module, () => {
    const entries = definitions.filter(entry => entry.module === module);
    assert.ok(entries.length, module);
    for (const { id, input, acts } of entries) {
      assert.ok(acts?.length, id);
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
  const actsOf = (id: string) => definitions.find(entry => entry.id === id)?.acts;
  assert.deepEqual(actsOf("admin.audit.export"), [{ act: "export", resource: "admin.audit" }]);
  assert.deepEqual(actsOf("admin.setting.change"), [{ act: "change", resource: "workspace.setting" }]);
  assert.deepEqual(actsOf("workspace.module.turn"), [{ act: "turn", resource: "workspace.module" }]);
  const metered = [
    "automation.ai.ask", "automation.ai.extract", "automation.ai.summarize", "automation.ai.classify",
    "automation.ai.write", "automation.ai.decide", "automation.ai.document", "automation.ai.research", "automation.flow.draft",
    "copilot.run.start", "copilot.run.speak", "copilot.agent.wake", "copilot.agent.step", "copilot.skill.draft",
    "models.voice.tidy", "translation.document.create", "translation.message.translate",
  ];
  for (const id of metered) assert.deepEqual(actsOf(id)?.[1], { act: "spend", resource: "models.use" }, id);
});
