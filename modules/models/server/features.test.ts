import { productLocalization } from "@open-workspace/server-core/localization";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { memoryAudit } from "@open-workspace/server-core/audit";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import { translateFeatures, type ModelFeatureDeclaration, type ModelUseDeclaration } from "@open-workspace/server-core/models";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { createCalls, type DeclaredUse } from "./calls.ts";
import { createFeatures, declaredFeatures } from "./features.ts";
import { memoryModels } from "./memory.ts";
import type { ModelsRepository } from "./repository.ts";

/*
 * Features (features.ts; decision 0054): the step that keeps on what an upgraded organization used (AI-10), the news of
 * a feature that came later, and the refusal a call of a use gets while its feature is off or withheld (AI-03). The
 * scenarios through HTTP and MCP on both databases are apps/api/src/ai-features.test.ts.
 */

const context: ExecutionContext = { workspace: "default", role: "owner", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "page", requestId: "r1" };
const use = (id: string, kind: ModelUseDeclaration["kind"]): ModelUseDeclaration => ({ id, kind, label: id, description: `The use ${id}.` });
const feature = (id: string, uses: string[], extra: Partial<ModelFeatureDeclaration> = {}): ModelFeatureDeclaration =>
  ({ id, name: `Feature ${id}`, description: "Does a thing.", uses, runs: "asked", ...extra });
const minutes = { id: "minutes", models: [use("minutes.summary", "chat"), use("minutes.title", "fast")], aiFeatures: [feature("minutes.notes", ["minutes.summary", "minutes.title"])] };
const chat = { id: "chat", models: [use("chat.voice", "transcription"), use("chat.voiceMessage", "transcription")],
  aiFeatures: [feature("chat.dictation", ["chat.voice"]), feature("chat.voiceTranscripts", ["chat.voiceMessage"], { runs: "itself" })] };
const later = { id: "sites", models: [use("sites.generate", "chat")], aiFeatures: [feature("sites.pages", ["sites.generate"])] };

async function setUp(repository: ModelsRepository, manifests: { id: string; models: ModelUseDeclaration[]; aiFeatures: ModelFeatureDeclaration[] }[], withheld: string[] = []) {
  const uses = new Map<string, DeclaredUse>(manifests.flatMap((manifest) => manifest.models.map((declaration) => [declaration.id, { declaration, module: manifest.id }] as const)));
  const configuration = { value: async () => withheld } as unknown as ConfigurationService;
  let gate: ReturnType<typeof createFeatures>["refusal"] = async () => undefined;
  const calls = createCalls({ repository, secrets: sealedSecrets(memoryConfig(), randomBytes(32)), tasks: createTasks({ repository: memoryTasks() }), uses, runsQueues: true, feature: (entry, context) => gate(entry, context) });
  const features = createFeatures({ repository, uses, features: declaredFeatures(manifests), configuration, calls, audit: memoryAudit(), now: () => 1000 });
  gate = features.refusal;
  return { features, calls, uses };
}

async function deployment(pending: string[]) {
  const repository = memoryModels({ pending });
  await repository.putConnection({ id: "c1", name: "Stand-in", preset: "openai-compatible", address: "http://127.0.0.1:9/v1", private: false, limits: { concurrency: 1, timeoutMs: 1000 }, enabled: true, version: 1, createdAt: 1, changedAt: 1, changedBy: "ada" });
  await repository.putModel({ connection: "c1", model: "big", name: "Big", capabilities: ["chat", "tools"], corrected: false, enabled: true });
  await repository.putModel({ connection: "c1", model: "ears", name: "Ears", capabilities: ["transcription"], corrected: false, enabled: true });
  await repository.putModel({ connection: "c1", model: "gone", name: "Gone", capabilities: ["transcription"], corrected: false, enabled: false });
  return repository;
}

test("AI-10: the upgrade keeps on, for each organization written down, the features whose uses were on and resolved, with the model written on the use", async () => {
  const repository = await deployment(["default", "other"]);
  await repository.putDefault({ kind: "chat", model: { connection: "c1", model: "big" }, changedAt: 1, changedBy: "ada" });
  // Chat's voice input names a model that is off: it did not resolve, so nothing of it starts. Transcripts were turned off.
  await repository.putUse({ workspace: "default", use: "chat.voice", enabled: true, model: { connection: "c1", model: "gone" }, fallbacks: [], version: 1, changedAt: 1, changedBy: "ada" });
  await repository.putUse({ workspace: "default", use: "chat.voiceMessage", enabled: false, model: { connection: "c1", model: "ears" }, fallbacks: [], version: 4, changedAt: 1, changedBy: "ada" });
  // The other organization turned its notes off.
  await repository.putUse({ workspace: "other", use: "minutes.summary", enabled: false, fallbacks: [], version: 2, changedAt: 1, changedBy: "bob" });
  const { features, calls } = await setUp(repository, [minutes, chat]);
  await features.introduce();

  const state = async (workspace: string) => (await repository.features(workspace)).map((entry) => `${entry.feature} ${entry.enabled} ${entry.changedBy}`);
  assert.deepEqual(await state("default"), ["minutes.notes true upgrade"]);
  // The summary resolved through the chat default, which is written down; the title had no fast default and holds none.
  assert.deepEqual((await repository.use("default", "minutes.summary"))?.model, { connection: "c1", model: "big" });
  assert.equal(await repository.use("default", "minutes.title"), undefined);
  assert.equal((await repository.use("default", "chat.voiceMessage"))?.version, 4, "a use turned off is left as it was");
  // The other organization's title had no model either, and its summary was off: nothing starts there.
  assert.deepEqual(await state("other"), []);
  assert.deepEqual(await repository.pendingMoves(), []);
  // What was on still answers with the model it used, and the kind's default changing afterwards changes nothing.
  assert.equal((await calls.service.available("minutes.summary", context)).state, "ready");
  await repository.putDefault({ kind: "chat", model: { connection: "c1", model: "ears" }, changedAt: 2, changedBy: "ada" });
  assert.deepEqual(await calls.candidates("minutes.summary", "default"), [{ connection: "c1", model: "big" }]);
  // Introduced once: a second start finds nobody pending and turns nothing on again.
  await repository.putFeature({ workspace: "default", feature: "minutes.notes", enabled: false, noticed: true, version: 2, changedAt: 3, changedBy: "ada" });
  await features.introduce();
  assert.deepEqual(await state("default"), ["minutes.notes false ada"]);
});

test("the upgrade keeps a feature that runs by itself on only where one of its uses was called before", async () => {
  const repository = await deployment(["default", "other"]);
  await repository.putDefault({ kind: "transcription", model: { connection: "c1", model: "ears" }, changedAt: 1, changedBy: "ada" });
  // Both organizations' voice messages resolve through the default; only the first organization's were ever transcribed.
  await repository.addUsage({ id: "u1", workspace: "default", at: 1, actor: context.actor, module: "chat", use: "chat.voiceMessage", connection: "c1", model: "ears", operation: "transcribe", durationMs: 10, outcome: "done", requestId: "r0", attempt: 1, meter: "service" });
  const { features } = await setUp(repository, [chat]);
  await features.introduce();
  const on = async (workspace: string) => (await repository.features(workspace)).filter((entry) => entry.enabled).map((entry) => entry.feature);
  assert.deepEqual(await on("default"), ["chat.dictation", "chat.voiceTranscripts"]);
  // Dictation runs when asked, so it is kept as the rule before features had it; transcripts never ran there and wait.
  assert.deepEqual(await on("other"), ["chat.dictation"]);
});

test("a new deployment starts with every feature off, and a feature that comes later is news until noticed", async () => {
  const repository = await deployment([]);
  await repository.putDefault({ kind: "chat", model: { connection: "c1", model: "big" }, changedAt: 1, changedBy: "ada" });
  const first = await setUp(repository, [minutes, chat]);
  await first.features.introduce();
  assert.deepEqual(await repository.features("default"), []);
  assert.deepEqual((await repository.arrivals()).map((entry) => `${entry.feature} ${entry.announced}`), ["chat.dictation false", "chat.voiceTranscripts false", "minutes.notes false"]);
  // The default alone serves nothing: the feature is off.
  assert.deepEqual(await first.calls.service.available("minutes.summary", context), {
    state: "not_enabled", reason: "Feature minutes.notes is turned off for your organization. An administrator can turn it on in Admin › Apps › AI models and policies › Features.",
  });

  const next = await setUp(repository, [minutes, chat, later]);
  await next.features.introduce();
  assert.deepEqual((await repository.arrivals()).filter((entry) => entry.announced).map((entry) => entry.feature), ["sites.pages"]);
  assert.deepEqual(await repository.features("default"), [], "a feature that came later is off");
});

test("AI-03: a feature the deployment withholds refuses its uses with the reason, even where an organization had turned it on", async () => {
  const repository = await deployment([]);
  await repository.putUse({ workspace: "default", use: "minutes.summary", enabled: true, model: { connection: "c1", model: "big" }, fallbacks: [], version: 1, changedAt: 1, changedBy: "ada" });
  await repository.putFeature({ workspace: "default", feature: "minutes.notes", enabled: true, noticed: true, version: 1, changedAt: 1, changedBy: "ada" });
  const { calls } = await setUp(repository, [minutes], ["minutes.notes"]);
  const refused = await calls.service.available("minutes.summary", context);
  assert.equal(refused.state, "not_enabled");
  assert.match(refused.reason!, /not offered by this deployment.*models\.features\.withheld/);
  const open = await setUp(repository, [minutes]);
  assert.equal((await open.calls.service.available("minutes.summary", context)).state, "ready");
});

test("a new module carries its own AI feature translations into models.feature.list without editing any central list", async () => {
  const repository = await deployment([]);
  const widgets = {
    id: "widgets",
    models: [use("widgets.draft", "chat")],
    aiFeatures: translateFeatures(
      [feature("widgets.assistant", ["widgets.draft"], { name: "Widget assistant", description: "Drafts widget copy." })],
      { "zh-CN": { "widgets.assistant": { name: "组件助手", description: "起草组件文案。" } } },
    ),
  };
  const { features, calls } = await setUp(repository, [widgets]);
  const reader = { ...context, localization: { ...productLocalization, uiLocale: "zh-CN" } };
  const [zh, en] = await Promise.all([calls.service.available("widgets.draft", reader), calls.service.available("widgets.draft", context)]);
  assert.equal(zh.state, "not_enabled");
  assert.match(zh.reason!, /尚未开启“组件助手”.*管理控制台/);
  assert.match(en.reason!, /^Widget assistant is turned off/);
  const withheld = await setUp(repository, [widgets], ["widgets.assistant"]);
  assert.match((await withheld.calls.service.available("widgets.draft", reader)).reason!, /未提供“组件助手”.*models.features.withheld/);
  const list = features.capabilities.find((entry) => entry.definition.id === "models.feature.list")!;
  const answer = await list.run({}, context) as { features: { id: string; translations?: Record<string, { name?: string; description?: string }> }[] };
  assert.deepEqual(answer.features.find((entry) => entry.id === "widgets.assistant")?.translations, {
    "zh-CN": { name: "组件助手", description: "起草组件文案。" },
  });
});

test("models.feature.list sorts features by core product value, then proposed, then asked before itself", async () => {
  const repository = await deployment([]);
  const manifests = [
    { id: "zeta", models: [use("zeta.run", "chat")], aiFeatures: [feature("zeta.work", ["zeta.run"])] },
    { id: "automation", models: [use("automation.flow", "chat")], aiFeatures: [feature("automation.flows", ["automation.flow"])] },
    { id: "office", models: [use("office.write", "chat"), use("office.bg", "chat")], aiFeatures: [
      feature("office.background", ["office.bg"], { runs: "itself" }),
      feature("office.writing", ["office.write"], { proposed: true }),
    ] },
    { id: "copilot", models: [use("copilot.chat", "chat"), use("copilot.auto", "chat")], aiFeatures: [
      feature("copilot.proactive", ["copilot.auto"], { runs: "itself" }),
      feature("copilot.assistant", ["copilot.chat"], { proposed: true }),
    ] },
    { id: "knowledge", models: [use("knowledge.ask", "chat")], aiFeatures: [feature("knowledge.qa", ["knowledge.ask"], { proposed: true })] },
  ];
  const { features } = await setUp(repository, manifests);
  const list = features.capabilities.find((entry) => entry.definition.id === "models.feature.list")!;
  const answer = await list.run({}, context) as { features: { id: string }[] };
  assert.deepEqual(answer.features.map((f) => f.id), [
    "copilot.assistant",
    "copilot.proactive",
    "knowledge.qa",
    "office.writing",
    "office.background",
    "automation.flows",
    "zeta.work",
  ]);
});

test("models.feature.enable reports exact missing capabilities when the configured role model lacks required capabilities", async () => {
  const repository = await deployment([]);
  await repository.putModel({ connection: "c1", model: "basic-chat", name: "Basic Chat", capabilities: ["chat"], corrected: false, enabled: true });
  await repository.putDefault({ kind: "chat", model: { connection: "c1", model: "basic-chat" }, changedAt: 1, changedBy: "ada" });
  const structuredManifest = {
    id: "office",
    models: [{ id: "office.plan", kind: "chat" as const, needs: ["structured-output" as const], label: "Presentation outline", description: "Generates structured outlines." }],
    aiFeatures: [feature("office.presentations", ["office.plan"], { name: "Office presentations" })],
  };
  const { features } = await setUp(repository, [structuredManifest]);
  const enable = features.capabilities.find((entry) => entry.definition.id === "models.feature.enable")!;
  await assert.rejects(
    async () => enable.run({ feature: "office.presentations", expectedVersion: 0 }, context),
    (err: unknown) => err instanceof Error
      && /Office presentations needs structured-output for Presentation outline, which the current chat model \(basic-chat\) does not declare/.test(err.message),
  );
});
