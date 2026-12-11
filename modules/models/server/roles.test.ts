import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import { modelRoleOrder, type ModelFeatureDeclaration, type ModelUseDeclaration } from "@open-workspace/server-core/models";
import type { DeclaredUse } from "./calls.ts";
import { declaredFeatures } from "./features.ts";
import { memoryModels } from "./memory.ts";
import { createRoles } from "./roles.ts";

/*
 * Unit tests for model roles (Part R, BP61; decision 0078):
 * - Eight named roles, hiding Images in when Main model supports images-in (and revealing it otherwise).
 * - Impact preview with affected features, unaffected overrides, and 30-day estimated cost delta.
 * - Single-act role update emitting ONE models.use.changed event while preserving explicit overrides.
 * - Release-aware role resolution hook precedence (release_use > release_role > role; use_override preserved).
 * - Data-preserving upgrade reconciliation (introduce()).
 */

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

const adminContext: ExecutionContext = {
  workspace: "org-1",
  role: "owner",
  actor: { id: "ada", name: "Ada", kind: "person" },
  scopes: ["read", "write"],
  channel: "page",
  requestId: "req-1",
};

const memberContext: ExecutionContext = {
  ...adminContext,
  role: "member",
  actor: { id: "bob", name: "Bob", kind: "person" },
};

const useDecl = (id: string, kind: ModelUseDeclaration["kind"]): ModelUseDeclaration => ({
  id,
  kind,
  label: `Label ${id}`,
  description: `Description ${id}`,
});

const featureDecl = (id: string, name: string, uses: string[]): ModelFeatureDeclaration => ({
  id,
  name,
  description: `Feature ${name}`,
  uses,
  runs: "asked",
});

const manifests = [
  { id: "copilot", models: [useDecl("copilot.chat", "chat"), useDecl("copilot.imageRead", "vision")], aiFeatures: [featureDecl("copilot.assistant", "Copilot", ["copilot.chat"]), featureDecl("copilot.vision", "Copilot images", ["copilot.imageRead"])] },
  { id: "mail", models: [useDecl("mail.writing", "chat")], aiFeatures: [featureDecl("mail.writing", "Mail writing", ["mail.writing"])] },
  { id: "minutes", models: [{ ...useDecl("minutes.summary", "chat"), roleFallback: true }], aiFeatures: [featureDecl("minutes.meetings", "Meeting minutes", ["minutes.summary"])] },
  { id: "office", models: [useDecl("office.draft", "chat")], aiFeatures: [featureDecl("office.writing", "Office writing", ["office.draft"])] },
  {
    id: "translation",
    models: [
      { ...useDecl("translation.message", "translation"), priority: "interactive" as const },
      { ...useDecl("translation.document", "translation"), priority: "batch" as const },
    ],
    aiFeatures: [featureDecl("translation.all", "Translation", ["translation.message", "translation.document"])],
  },
];

async function fixture(pendingRoleMoves: string[] = [], allowedModels?: string[]) {
  const repository = memoryModels({ pendingRoleMoves });
  await repository.putConnection({
    id: "c1",
    name: "Primary Provider",
    preset: "openai-compatible",
    address: "http://127.0.0.1:9/v1",
    private: false,
    limits: { concurrency: 4, timeoutMs: 30_000 },
    enabled: true,
    version: 1,
    createdAt: 1,
    changedAt: 1,
    changedBy: "ada",
  });
  await repository.putConnection({
    id: "c-off",
    name: "Disabled Provider",
    preset: "openai-compatible",
    address: "http://127.0.0.1:9/v1",
    private: false,
    limits: { concurrency: 4, timeoutMs: 30_000 },
    enabled: false,
    version: 1,
    createdAt: 1,
    changedAt: 1,
    changedBy: "ada",
  });
  await repository.putModel({
    connection: "c1",
    model: "model-vision",
    name: "Model Vision",
    capabilities: ["chat", "tools", "structured-output", "images-in"],
    corrected: false,
    price: { input: 2, output: 8 },
    enabled: true,
  });
  await repository.putModel({
    connection: "c1",
    model: "model-vision-2",
    name: "Model Vision 2",
    capabilities: ["chat", "tools", "structured-output", "images-in"],
    corrected: false,
    price: { input: 3, output: 9 },
    enabled: true,
  });
  await repository.putModel({
    connection: "c1",
    model: "model-text",
    name: "Model Text Only",
    capabilities: ["chat", "tools", "structured-output"],
    corrected: false,
    price: { input: 1, output: 4 },
    enabled: true,
  });
  await repository.putModel({
    connection: "c1",
    model: "model-specialist",
    name: "Model Specialist",
    capabilities: ["chat", "tools", "structured-output"],
    corrected: false,
    price: { input: 5, output: 15 },
    enabled: true,
  });
  await repository.putModel({
    connection: "c1",
    model: "model-disabled",
    name: "Model Disabled",
    capabilities: ["chat", "tools"],
    corrected: false,
    enabled: false,
  });
  await repository.putModel({
    connection: "c-off",
    model: "model-on-disabled-conn",
    name: "Off Connection Model",
    capabilities: ["chat", "tools"],
    corrected: false,
    enabled: true,
  });
  await repository.putModel({
    connection: "c1",
    model: "model-audio",
    name: "Whisper",
    capabilities: ["transcription"],
    corrected: false,
    enabled: true,
  });

  const published: Array<{ type: string; data: Record<string, unknown>; subject?: string }> = [];
  const events = {
    async publish(_ctx: ExecutionContext, type: string, data: Record<string, unknown>, meta?: { subject?: string }) {
      published.push({ type, data, subject: meta?.subject });
    },
  } as unknown as Events;

  const configuration = allowedModels !== undefined
    ? ({ value: async () => allowedModels } as unknown as ConfigurationService)
    : undefined;

  const uses = new Map<string, DeclaredUse>(
    manifests.flatMap((m) => m.models.map((declaration) => [declaration.id, { declaration, module: m.id }] as const)),
  );
  const features = declaredFeatures(manifests);
  const roles = createRoles({ repository, uses, features, configuration, events, now: () => NOW });
  const run = async <T,>(id: string, input: Record<string, unknown> = {}, ctx: ExecutionContext = adminContext): Promise<T> => {
    const cap = roles.capabilities.find((entry) => entry.definition.id === id);
    assert.ok(cap, `capability ${id} not found`);
    return (await cap.run(input, ctx)) as T;
  };
  return { repository, roles, published, run };
}

test("models.role.list returns 8 roles, hides Images in when Main model has vision, and reveals it for text-only Main model", async () => {
  const { run } = await fixture();
  await run("models.role.update", { role: "chat", model: { connection: "c1", model: "model-vision" } });

  const withVision = await run<{ roles: Array<{ role: string; name: string; hidden: boolean; mainSupportsVision?: boolean; model?: { model: string } }> }>("models.role.list");
  assert.deepEqual(withVision.roles.map((r) => r.role), [...modelRoleOrder]);
  const chat = withVision.roles.find((r) => r.role === "chat")!;
  const vision = withVision.roles.find((r) => r.role === "vision")!;
  assert.equal(chat.name, "Main model");
  assert.equal(chat.mainSupportsVision, true);
  assert.equal(vision.name, "Images in");
  assert.equal(vision.hidden, true);
  assert.equal(vision.model?.model, "model-vision");

  // Switching Main model to a text-only model immediately reveals Images in.
  await run("models.role.update", { role: "chat", expectedVersion: 1, model: { connection: "c1", model: "model-text" } });
  const withoutVision = await run<{ roles: Array<{ role: string; hidden: boolean; mainSupportsVision?: boolean }> }>("models.role.list");
  assert.equal(withoutVision.roles.find((r) => r.role === "chat")?.mainSupportsVision, false);
  assert.equal(withoutVision.roles.find((r) => r.role === "vision")?.hidden, false);
});

test("models.role.preview computes affected features, unaffected overrides, and 30-day cost delta, and update emits one event", async () => {
  const { repository, published, run } = await fixture();
  await run("models.role.update", { role: "chat", model: { connection: "c1", model: "model-vision" } });
  published.length = 0;

  // Enable 3 features following chat + 1 explicit override feature.
  for (const feat of ["copilot.assistant", "mail.writing", "minutes.meetings", "office.writing"]) {
    await repository.putFeature({ workspace: "org-1", feature: feat, enabled: true, noticed: true, version: 1, changedAt: NOW - DAY, changedBy: "ada" });
  }
  for (const u of ["copilot.chat", "mail.writing", "minutes.summary"]) {
    await repository.putUse({ workspace: "org-1", use: u, enabled: true, followsRole: true, fallbacks: [], version: 1, changedAt: NOW - DAY, changedBy: "ada" });
  }
  await repository.putUse({
    workspace: "org-1",
    use: "office.draft",
    enabled: true,
    followsRole: false,
    model: { connection: "c1", model: "model-specialist" },
    overrideReason: "Specialist legal model",
    overrideBy: "ada",
    overrideAt: NOW - DAY,
    fallbacks: [],
    version: 1,
    changedAt: NOW - DAY,
    changedBy: "ada",
  });

  // Record 30-day usage: 1,000,000 input + 500,000 output tokens on copilot.chat under model-vision ($2 in, $8 out => $6 = 6,000,000 micros).
  await repository.addUsage({
    id: "u1",
    workspace: "org-1",
    at: NOW - 2 * DAY,
    actor: adminContext.actor,
    module: "copilot",
    use: "copilot.chat",
    connection: "c1",
    model: "model-vision",
    operation: "generate",
    inputTokens: 1_000_000,
    outputTokens: 500_000,
    costMicros: 6_000_000,
    durationMs: 120,
    outcome: "done",
    requestId: "r1",
    attempt: 0,
    meter: "conversation",
  });
  // Usage older than 30 days should be excluded from the 30-day preview.
  await repository.addUsage({
    id: "u-old",
    workspace: "org-1",
    at: NOW - 45 * DAY,
    actor: adminContext.actor,
    module: "copilot",
    use: "copilot.chat",
    connection: "c1",
    model: "model-vision",
    operation: "generate",
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    costMicros: 10_000_000,
    durationMs: 120,
    outcome: "done",
    requestId: "r0",
    attempt: 0,
    meter: "conversation",
  });

  // Preview switching chat to model-text ($1 in, $4 out => $3 = 3,000,000 micros => delta -3,000,000).
  const preview = await run<{
    affectedFeatureCount: number;
    affectedFeatures: Array<{ feature: string }>;
    unaffectedOverrideCount: number;
    unaffectedOverrides: Array<{ use: string; overrideReason?: string }>;
    currentCost30dMicros: number;
    projectedCost30dMicros?: number;
    estimatedDeltaMicros?: number;
    priceAvailable: boolean;
  }>("models.role.preview", { role: "chat", model: { connection: "c1", model: "model-text" } });

  assert.equal(preview.affectedFeatureCount, 3);
  assert.deepEqual(preview.affectedFeatures.map((f) => f.feature), ["copilot.assistant", "mail.writing", "minutes.meetings"]);
  assert.equal(preview.unaffectedOverrideCount, 1);
  assert.equal(preview.unaffectedOverrides[0].use, "office.draft");
  assert.equal(preview.unaffectedOverrides[0].overrideReason, "Specialist legal model");
  assert.equal(preview.priceAvailable, true);
  assert.equal(preview.currentCost30dMicros, 6_000_000);
  assert.equal(preview.projectedCost30dMicros, 3_000_000);
  assert.equal(preview.estimatedDeltaMicros, -3_000_000);

  // Execute the role update in one act with a fallback.
  const updated = await run<{ version: number; affectedUses?: string[]; fallback?: { model: string } }>("models.role.update", {
    role: "chat",
    expectedVersion: 1,
    model: { connection: "c1", model: "model-text" },
    fallback: { connection: "c1", model: "model-vision" },
  });
  assert.equal(updated.version, 2);
  assert.equal(updated.fallback?.model, "model-vision");
  assert.deepEqual(updated.affectedUses, ["copilot.chat", "mail.writing", "minutes.summary"]);
  assert.equal(published.length, 1);
  assert.equal(published[0].type, "models.use.changed");
  assert.deepEqual(published[0].data, {
    role: "chat",
    kind: "chat",
    affectedUses: ["copilot.chat", "mail.writing", "minutes.summary"],
    fields: ["model", "fallback"],
  });

  // Explicit override was untouched.
  const officeUse = await repository.use("org-1", "office.draft");
  assert.equal(officeUse?.followsRole, undefined);
  assert.equal(officeUse?.model?.model, "model-specialist");
});

test("models.role.update validates permissions, optimistic concurrency, model kind compatibility, and distinct fallback", async () => {
  const { run } = await fixture();
  await assert.rejects(() => run("models.role.list", {}, memberContext), /administrators/i);
  await assert.rejects(
    () => run("models.role.update", { role: "chat", model: { connection: "c1", model: "model-audio" } }),
    /cannot serve the Main model/i,
  );
  await assert.rejects(
    () => run("models.role.update", { role: "chat", model: { connection: "c1", model: "model-text" }, fallback: { connection: "c1", model: "model-text" } }),
    /must be different/i,
  );
  await run("models.role.update", { role: "chat", expectedVersion: 0, model: { connection: "c1", model: "model-text" } });
  await assert.rejects(
    () => run("models.role.update", { role: "chat", expectedVersion: 0, model: { connection: "c1", model: "model-vision" } }),
    /changed by someone else/i,
  );
});

test("resolveBindingForCall respects role fallback, explicit overrides, and release resolver hooks (department & A/B arms)", async () => {
  const { repository, roles, run } = await fixture();
  await run("models.role.update", {
    role: "chat",
    model: { connection: "c1", model: "model-vision" },
    fallback: { connection: "c1", model: "model-text" },
  });
  for (const u of ["copilot.chat", "mail.writing", "minutes.summary"]) {
    await repository.putUse({ workspace: "org-1", use: u, enabled: true, followsRole: true, fallbacks: [], version: 1, changedAt: NOW, changedBy: "ada" });
  }
  await repository.putUse({
    workspace: "org-1",
    use: "office.draft",
    enabled: true,
    followsRole: false,
    model: { connection: "c1", model: "model-specialist" },
    overrideReason: "Specialist model",
    fallbacks: [],
    version: 1,
    changedAt: NOW,
    changedBy: "ada",
  });

  // Baseline without release hook: following uses get chat primary + chat fallback; explicit override keeps its own.
  const baseCopilot = await roles.resolveBindingForCall("org-1", "copilot.chat");
  assert.equal(baseCopilot.source, "role");
  assert.equal(baseCopilot.primary?.model, "model-vision");
  assert.deepEqual(baseCopilot.fallbacks.map((f) => f.model), ["model-text"]);

  const baseOffice = await roles.resolveBindingForCall("org-1", "office.draft");
  assert.equal(baseOffice.source, "use_override");
  assert.equal(baseOffice.primary?.model, "model-specialist");

  // Register a release resolver that routes dept-sales (or arm B) chat role to model-text, and overrides office.draft only for arm-special.
  const deptByActor: Record<string, string> = { "sales-1": "dept-sales", "eng-1": "dept-eng" };
  let active = true;
  const unregister = roles.port.registerReleaseResolver((call) => {
    if (!active) return undefined;
    const actorId = call.context?.actor?.id;
    const dept = actorId ? deptByActor[actorId] : undefined;
    if (dept === "dept-sales") {
      return {
        releaseId: "rel-sales-v2",
        roles: { chat: { model: { connection: "c1", model: "model-text" }, fallback: { connection: "c1", model: "model-vision" } } },
      };
    }
    if (actorId === "special-1") {
      return {
        releaseId: "rel-narrow",
        uses: { "office.draft": { model: { connection: "c1", model: "model-text" } } },
      };
    }
    return undefined;
  });

  // Sales gets model-text across all chat-following uses; Engineering keeps model-vision; office.draft override stays untouched by role-only release.
  for (const useId of ["copilot.chat", "mail.writing", "minutes.summary"]) {
    const salesRes = await roles.resolveBindingForCall("org-1", useId, { workspace: "org-1", actor: { id: "sales-1", name: "Sal", kind: "person" } });
    assert.equal(salesRes.source, "release_role");
    assert.equal(salesRes.releaseId, "rel-sales-v2");
    assert.equal(salesRes.primary?.model, "model-text");
    assert.deepEqual(salesRes.fallbacks.map((f) => f.model), ["model-vision"]);

    const engRes = await roles.resolveBindingForCall("org-1", useId, { workspace: "org-1", actor: { id: "eng-1", name: "Eng", kind: "person" } });
    assert.equal(engRes.source, "role");
    assert.equal(engRes.primary?.model, "model-vision");
  }
  const salesOffice = await roles.resolveBindingForCall("org-1", "office.draft", { workspace: "org-1", actor: { id: "sales-1", name: "Sal", kind: "person" } });
  assert.equal(salesOffice.source, "use_override");
  assert.equal(salesOffice.primary?.model, "model-specialist");

  // Narrow release use override targets office.draft specifically.
  const specialOffice = await roles.resolveBindingForCall("org-1", "office.draft", { workspace: "org-1", actor: { id: "special-1", name: "Spec", kind: "person" } });
  assert.equal(specialOffice.source, "release_use");
  assert.equal(specialOffice.primary?.model, "model-text");

  // Instant 1-step rollback restores Sales to model-vision immediately.
  active = false;
  const afterRollback = await roles.resolveBindingForCall("org-1", "copilot.chat", { workspace: "org-1", actor: { id: "sales-1", name: "Sal", kind: "person" } });
  assert.equal(afterRollback.source, "role");
  assert.equal(afterRollback.primary?.model, "model-vision");
  unregister();

  await repository.putUse({ workspace: "org-1", use: "minutes.summary", enabled: true, followsRole: false,
    model: { connection: "c1", model: "model-specialist" }, fallbacks: [], version: 2, changedAt: NOW, changedBy: "ada" });
  const minutes = await roles.resolveBindingForCall("org-1", "minutes.summary");
  assert.equal(minutes.primary?.model, "model-specialist");
  assert.deepEqual(minutes.fallbacks.map(ref => ref.model), ["model-vision", "model-text"]);
  assert.deepEqual(baseOffice.fallbacks, []);
});

test("introduce() reconciles upgraded organizations with zero model changes: matching defaults follow role, custom binds stay overrides", async () => {
  const { repository, roles } = await fixture(["org-default-only", "org-with-override"]);
  await repository.putDefault({ kind: "chat", model: { connection: "c1", model: "model-vision" }, changedAt: 1, changedBy: "ada" });

  // Org A: all uses matched the chat default before upgrade.
  await repository.putUse({ workspace: "org-default-only", use: "copilot.chat", enabled: true, model: { connection: "c1", model: "model-vision" }, fallbacks: [], version: 1, changedAt: 1, changedBy: "ada" });
  await repository.putUse({ workspace: "org-default-only", use: "mail.writing", enabled: true, model: { connection: "c1", model: "model-vision" }, fallbacks: [], version: 1, changedAt: 1, changedBy: "ada" });

  // Org B: copilot.chat matched the chat default, while office.draft had a custom model.
  await repository.putUse({ workspace: "org-with-override", use: "copilot.chat", enabled: true, model: { connection: "c1", model: "model-vision" }, fallbacks: [], version: 1, changedAt: 1, changedBy: "ada" });
  await repository.putUse({ workspace: "org-with-override", use: "office.draft", enabled: true, model: { connection: "c1", model: "model-specialist" }, fallbacks: [], version: 2, changedAt: 1, changedBy: "bob" });

  await roles.introduce();
  assert.deepEqual(await repository.pendingRoleMoves(), []);

  // Org A: role seeded to model-vision; both uses now follow role with zero overrides.
  assert.equal((await repository.role("org-default-only", "chat"))?.model?.model, "model-vision");
  const orgACopilot = await repository.use("org-default-only", "copilot.chat");
  const orgAMail = await repository.use("org-default-only", "mail.writing");
  assert.equal(orgACopilot?.followsRole, true);
  assert.equal(orgACopilot?.model, undefined);
  assert.equal(orgAMail?.followsRole, true);
  assert.equal((await roles.resolveBindingForCall("org-default-only", "copilot.chat")).primary?.model, "model-vision");

  // Org B: copilot.chat follows role; office.draft remains an explicit override with model-specialist.
  const orgBCopilot = await repository.use("org-with-override", "copilot.chat");
  const orgBOffice = await repository.use("org-with-override", "office.draft");
  assert.equal(orgBCopilot?.followsRole, true);
  assert.equal(orgBOffice?.followsRole, undefined);
  assert.equal(orgBOffice?.model?.model, "model-specialist");
  assert.equal(orgBOffice?.overrideBy, "bob");
  assert.equal((await roles.resolveBindingForCall("org-with-override", "office.draft")).primary?.model, "model-specialist");
});

test("Finding #3 & #7: models.role.update/preview reject disabled connections/models, allowedModels violations, non-administer delegations, and non-admin service accounts", async () => {
  const { run } = await fixture([], ["c1/model-vision"]);

  // Disabled connection rejected on preview and update.
  await assert.rejects(
    () => run("models.role.preview", { role: "chat", model: { connection: "c-off", model: "model-on-disabled-conn" } }),
    /turned off/i,
  );
  await assert.rejects(
    () => run("models.role.update", { role: "chat", model: { connection: "c-off", model: "model-on-disabled-conn" } }),
    /turned off/i,
  );

  // Disabled model rejected on preview and update.
  await assert.rejects(
    () => run("models.role.preview", { role: "chat", model: { connection: "c1", model: "model-disabled" } }),
    /turned off/i,
  );
  await assert.rejects(
    () => run("models.role.update", { role: "chat", model: { connection: "c1", model: "model-disabled" } }),
    /turned off/i,
  );

  // Policy-disallowed model rejected on preview and update, while allowed model succeeds.
  await assert.rejects(
    () => run("models.role.preview", { role: "chat", model: { connection: "c1", model: "model-text" } }),
    /not among the models your organization allows/i,
  );
  await assert.rejects(
    () => run("models.role.update", { role: "chat", model: { connection: "c1", model: "model-text" } }),
    /not among the models your organization allows/i,
  );
  await run("models.role.update", { role: "chat", model: { connection: "c1", model: "model-vision" } });

  // Non-administer app delegation is refused even if the delegating person is owner.
  const nonAdminDelegation: ExecutionContext = {
    ...adminContext,
    delegation: { client: "ext-app", name: "Ext App", grant: "g1" },
  };
  await assert.rejects(() => run("models.role.list", {}, nonAdminDelegation), /does not allow administering/i);

  // Service account without deployment admin scope is refused even if role is owner.
  const serviceCaller: ExecutionContext = {
    ...adminContext,
    actor: { id: "svc-1", name: "Sync Service", kind: "service" },
    scopes: ["read", "write"],
  };
  await assert.rejects(() => run("models.role.list", {}, serviceCaller), /Service accounts/i);
});

test("Finding #5: switching Main model updates folded Images in (vision->vision) and includes broken vision uses in models.use.changed (vision->text-only)", async () => {
  const { repository, roles, published, run } = await fixture();
  // Seed both chat and a redundant matching vision binding, plus an enabled vision feature following vision.
  await repository.putRole({ workspace: "org-1", role: "chat", model: { connection: "c1", model: "model-vision" }, version: 1, updatedBy: "ada", updatedAt: NOW });
  await repository.putRole({ workspace: "org-1", role: "vision", model: { connection: "c1", model: "model-vision" }, version: 1, updatedBy: "ada", updatedAt: NOW });
  await repository.putFeature({ workspace: "org-1", feature: "copilot.vision", enabled: true, noticed: true, version: 1, changedAt: NOW, changedBy: "ada" });
  await repository.putUse({ workspace: "org-1", use: "copilot.imageRead", enabled: true, followsRole: true, fallbacks: [], version: 1, changedAt: NOW, changedBy: "ada" });

  // Transition 1: vision -> vision (model-vision -> model-vision-2). Redundant vision row must be cleared so vision switches cleanly!
  published.length = 0;
  const swapVision = await run<{ affectedUses?: string[] }>("models.role.update", {
    role: "chat",
    expectedVersion: 1,
    model: { connection: "c1", model: "model-vision-2" },
  });
  assert.deepEqual(swapVision.affectedUses, ["copilot.imageRead"]);
  assert.equal(await repository.role("org-1", "vision"), undefined, "redundant vision binding cleared");
  assert.equal((await roles.resolveBindingForCall("org-1", "copilot.imageRead")).primary?.model, "model-vision-2");
  assert.deepEqual(published[0].data.affectedUses, ["copilot.imageRead"]);

  // Transition 2: vision -> text-only (model-vision-2 -> model-text). Vision un-hides AND broken vision use is reported in affectedUses!
  published.length = 0;
  const swapText = await run<{ affectedUses?: string[] }>("models.role.update", {
    role: "chat",
    expectedVersion: 2,
    model: { connection: "c1", model: "model-text" },
  });
  assert.deepEqual(swapText.affectedUses, ["copilot.imageRead"]);
  assert.deepEqual(published[0].data.affectedUses, ["copilot.imageRead"]);
  assert.equal((await roles.effectiveRole("org-1", "vision")).hidden, false);
  assert.equal((await roles.resolveBindingForCall("org-1", "copilot.imageRead")).primary, undefined);
});

test("Finding #9: multi-resolver does not short-circuit unhidden vision, and unset translation inherits chat/fast release overrides", async () => {
  const { repository, roles, run } = await fixture();
  // Text-only chat so vision is NOT hidden; translation role left unset; fast set to model-text.
  await run("models.role.update", { role: "chat", model: { connection: "c1", model: "model-text" } });
  await run("models.role.update", { role: "fast", model: { connection: "c1", model: "model-text" } });
  await run("models.role.update", { role: "vision", model: { connection: "c1", model: "model-vision" } });
  for (const useId of ["copilot.imageRead", "translation.message", "translation.document"]) {
    await repository.putUse({ workspace: "org-1", use: useId, enabled: true, followsRole: true, fallbacks: [], version: 1, changedAt: NOW, changedBy: "ada" });
  }

  // Older resolver targets vision; newer resolver targets only chat & fast.
  const u1 = roles.port.registerReleaseResolver(() => ({
    releaseId: "rel-vision",
    roles: { vision: { model: { connection: "c1", model: "model-vision-2" } } },
  }));
  const u2 = roles.port.registerReleaseResolver(() => ({
    releaseId: "rel-chat-fast",
    roles: {
      chat: { model: { connection: "c1", model: "model-specialist" } },
      fast: { model: { connection: "c1", model: "model-vision" } },
    },
  }));

  // Because vision is NOT hidden, newer chat-only resolver must NOT short-circuit older vision resolver!
  const visionBound = await roles.resolveBindingForCall("org-1", "copilot.imageRead", adminContext);
  assert.equal(visionBound.source, "release_role");
  assert.equal(visionBound.releaseId, "rel-vision");
  assert.equal(visionBound.primary?.model, "model-vision-2");

  // Unset translation role propagates fast release (interactive) and chat release (batch).
  const interactiveTrans = await roles.resolveBindingForCall("org-1", "translation.message", adminContext);
  assert.equal(interactiveTrans.source, "release_role");
  assert.equal(interactiveTrans.primary?.model, "model-vision");

  const batchTrans = await roles.resolveBindingForCall("org-1", "translation.document", adminContext);
  assert.equal(batchTrans.source, "release_role");
  assert.equal(batchTrans.primary?.model, "model-specialist");

  u2();
  u1();
});

test("models.role.update persists and clears reasoningEffort, surfaces it in list/get/port, and threads it through resolveBindingForCall", async () => {
  const { repository, roles, published, run } = await fixture();
  await repository.putUse({ workspace: "org-1", use: "copilot.chat", enabled: true, followsRole: true, fallbacks: [], version: 1, changedAt: NOW, changedBy: "ada" });

  const updated = await run<{ version: number; reasoningEffort?: string }>("models.role.update", {
    role: "chat",
    model: { connection: "c1", model: "model-vision" },
    reasoningEffort: "high",
  });
  assert.equal(updated.reasoningEffort, "high");
  assert.ok((published.at(-1)?.data.fields as string[]).includes("reasoningEffort"));

  const listed = await run<{ roles: Array<{ role: string; reasoningEffort?: string }> }>("models.role.list");
  assert.equal(listed.roles.find((r) => r.role === "chat")?.reasoningEffort, "high");
  assert.equal((await roles.port.listRoles("org-1")).find((r) => r.role === "chat")?.reasoningEffort, "high");

  const resolvedFromRole = await roles.resolveBindingForCall("org-1", "copilot.chat");
  assert.equal(resolvedFromRole.reasoningEffort, "high");

  // Per-use reasoningEffort overrides role reasoningEffort.
  await repository.putUse({ workspace: "org-1", use: "copilot.chat", enabled: true, followsRole: true, reasoningEffort: "low", fallbacks: [], version: 2, changedAt: NOW, changedBy: "ada" });
  assert.equal((await roles.resolveBindingForCall("org-1", "copilot.chat")).reasoningEffort, "low");

  // Clearing reasoningEffort with null removes it from the role binding.
  const cleared = await run<{ reasoningEffort?: string }>("models.role.update", {
    role: "chat",
    expectedVersion: updated.version,
    reasoningEffort: null,
  });
  assert.equal(cleared.reasoningEffort, undefined);
  assert.equal((await repository.role("org-1", "chat"))?.reasoningEffort, undefined);
});
