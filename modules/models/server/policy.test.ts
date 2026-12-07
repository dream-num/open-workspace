import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { loadDeployment } from "@open-workspace/server-core/config/loader";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import type { ModelUseDeclaration } from "@open-workspace/server-core/models";
import type { RegionPolicyService, ResidencyAction, ResidencyTarget } from "@open-workspace/server-core/region";
import type { Calls } from "./calls.ts";
import { memoryModels } from "./memory.ts";
import { policyCapabilitiesOf } from "./policies.ts";
import { createProcessOpsService, SandboxCapabilityDispatcher, SandboxSideEffectRecorder } from "./process-ops.ts";
import { memoryProcessOps } from "./process-ops-repository.ts";
import { memoryLearning } from "./learning-repository.ts";
import { budgetOf, monthStart, organizationPolicy, policyKeys, policySettings } from "./policy.ts";
import type { ModelConnection, ModelEntry } from "./repository.ts";

/* The organization's policy (A2) with its settings, the usage in memory and a stand-in for the region module. */

const context: ExecutionContext = { workspace: "default", role: "member", actor: { id: "grace", name: "Grace", kind: "person" }, scopes: ["read", "write"], channel: "page", requestId: "r1" };
const NOW = Date.UTC(2026, 10, 20, 12);
const connection = (id: string, more: Partial<ModelConnection> = {}): ModelConnection => ({
  id, name: id === "c1" ? "Cloud" : "Own", preset: "openai-compatible", address: "https://api.example.com/v1", private: false,
  limits: { concurrency: 1, timeoutMs: 1000 }, enabled: true, version: 1, createdAt: 1, changedAt: 1, changedBy: "olga", ...more,
});
const model: ModelEntry = { connection: "c1", model: "big", name: "Big", capabilities: ["chat"], corrected: false, enabled: true };
const use = (more: Partial<ModelUseDeclaration> = {}): ModelUseDeclaration => ({ id: "minutes.summary", kind: "chat", label: "Summaries", description: "Summarizes.", ...more });

function setUp(region?: RegionPolicyService) {
  const repository = memoryConfig();
  const configuration = createConfiguration({ definitions: policySettings, deployment: loadDeployment(policySettings, {}), repository, secrets: sealedSecrets(repository, Buffer.alloc(32)) });
  const models = memoryModels();
  const policy = organizationPolicy({ configuration, repository: models, region, now: () => NOW });
  const set = async (key: string, value: unknown) => {
    const own = await configuration.stored(key, "organization", { organization: "default" });
    await configuration.change(key, "organization", { organization: "default" }, { value, expectedVersion: own.version, actor: "hedy" });
  };
  const spend = (micros: number, actor = context.actor, at = NOW) => models.addUsage({
    id: crypto.randomUUID(), workspace: "default", at, actor, module: "minutes", use: "minutes.summary", connection: "c1", model: "big",
    operation: "generate", costMicros: micros, durationMs: 1, outcome: "done", requestId: "r", attempt: 0, meter: "service",
  });
  return { configuration, models, policy, set, spend };
}

test("a model the organization does not allow is refused, and so is data it keeps on its own servers", async () => {
  const { policy, set } = setUp();
  const candidate = { connection: connection("c1"), model };
  assert.equal(await policy.refuses(candidate, use(), context), undefined, "nothing set: every model is allowed");
  await set(policyKeys.allowedModels, ["c2/big"]);
  assert.match(await policy.refuses(candidate, use(), context) ?? "", /^Big is not among the models your organization allows/);
  await set(policyKeys.allowedModels, ["c1/big"]);
  await set(policyKeys.privateData, ["documents"]);
  assert.equal(await policy.refuses(candidate, use({ sends: ["typed"] }), context), undefined);
  assert.equal(await policy.refuses(candidate, use({ sends: ["documents"] }), context), "your organization keeps documents on its own servers, and Cloud is not one of them.");
  assert.ok(await policy.refuses(candidate, use(), context), "a use that does not say what it sends is held to every kind");
  assert.equal(await policy.refuses({ connection: connection("c1", { private: true }), model }, use({ sends: ["documents"] }), context), undefined);
  await assert.rejects(() => set(policyKeys.privateData, ["secrets"]), WorkspaceError);
  await assert.rejects(() => set(policyKeys.allowedModels, ["big"]), /<connection>\/<model>/);
});

test("the region module is asked to send to an outside host and to process in the connection's region, and records only a call about to be made", async () => {
  const asked: string[] = [];
  const region: RegionPolicyService = {
    async check(_context, action, target) {
      asked.push(`check ${action} ${target.region ?? "-"} ${target.destination ?? "-"}`);
      if (action === "process" && target.region === "us-east") throw new WorkspaceError("forbidden", "Not in us-east.");
    },
    async decide(_context, action: ResidencyAction, target: ResidencyTarget) {
      asked.push(`decide ${action} ${target.region ?? "-"} ${target.destination ?? "-"}`);
      const limited = action === "process";
      return { allowed: !(action === "process" && target.region === "us-east"), action, organizationRegion: "eu-central", limited, reason: "Not in us-east." };
    },
    async regionOf() { return "eu-central"; },
    declareProviders() {},
  };
  const { policy } = setUp(region);
  assert.equal(await policy.refuses({ connection: connection("c1", { region: "us-east" }), model }, use({ sends: ["typed"] }), context, { check: true }), "Not in us-east.");
  assert.equal(await policy.refuses({ connection: connection("c1", { region: "us-east" }), model }, use({ sends: ["typed"] }), context), "Not in us-east.");
  assert.equal(await policy.refuses({ connection: connection("c2", { private: true }), model }, use({ sends: ["typed"] }), context, { check: true }), undefined);
  // An outside connection that says nothing of its region is not let through where processing is limited.
  assert.match(await policy.refuses({ connection: connection("c1"), model }, use({ sends: ["typed"] }), context) ?? "", /^Cloud declares no region/);
  assert.deepEqual(asked, [
    "check send us-east api.example.com", "check process us-east -",
    "decide send us-east api.example.com", "decide process us-east -",
    "check process - -",
    "decide send - api.example.com", "decide process - -",
  ]);
});

test("a hard budget refuses batch work and warns interactive work as configured; the soft limit and a person's quota warn and stop", async () => {
  const { configuration, models, policy, set, spend } = setUp();
  assert.deepEqual([await policy.spent(use(), context, "batch"), await policy.warns!(use(), context, "batch")], [undefined, undefined], "no budget is set until someone sets one");
  await set(policyKeys.monthlyLimit, 10);
  await spend(8_999_999);
  await spend(5_000_000, context.actor, monthStart(NOW) - 1);
  assert.equal(await policy.warns!(use(), context, "batch"), undefined, "last month does not count");
  await spend(1);
  assert.equal(await policy.warns!(use(), context, "batch"), "Your organization's AI budget for this month is 90% used or more ($9.00 of $10.00).");
  assert.equal(await policy.spent(use(), context, "batch"), undefined);
  await spend(1_000_000);
  assert.match(await policy.spent(use(), context, "batch") ?? "", /^your organization's AI budget for this month is used up \(\$10\.00 of \$10\.00\)\. Background work start/);
  assert.equal(await policy.spent(use(), context, "interactive"), undefined);
  assert.match(await policy.warns!(use(), context, "interactive") ?? "", /Work you wait for goes on for now/);
  assert.equal(await policy.spent(use({ priority: "batch" }), context), await policy.spent(use(), context, "batch"), "a use's own priority holds when the call names none");
  await set(policyKeys.interactive, "refuse");
  assert.ok(await policy.spent(use(), context, "interactive"));

  // A person's quota: Grace reached hers, Hedy did not.
  await set(policyKeys.monthlyLimit, 100);
  await set(policyKeys.personMonthlyLimit, 5);
  assert.match(await policy.spent(use(), context, "batch") ?? "", /^your own AI quota for this month is used up/);
  const hedy = { ...context, actor: { id: "hedy", name: "Hedy", kind: "person" as const } };
  assert.equal(await policy.spent(use(), hedy, "batch"), undefined);
  const state = await budgetOf(configuration, models, hedy, NOW);
  assert.deepEqual([state.state, state.spentMicros, state.limitMicros, state.personSpentMicros, state.personLimitMicros], ["ok", 10_000_000, 100_000_000, 0, 5_000_000]);
});

test("the month's spend in models.policy.get is the sum of its lines, even when a call is recorded between two reads (AGP-073)", async () => {
  const { configuration, models, policy, spend } = setUp();
  await spend(1_000);
  await models.addUsage({ id: "talk", workspace: "default", at: NOW, actor: context.actor, module: "copilot", use: "copilot.chat", connection: "c1", model: "big",
    operation: "generate", costMicros: 2_500, durationMs: 1, outcome: "done", requestId: "r", attempt: 0, meter: "conversation" });
  // A call recorded after the total was read and before the lines were: the total read alone would not match them.
  const racing: typeof models = { ...models, spentByMeter: async (workspace, since) => {
    await spend(4_000);
    return models.spentByMeter(workspace, since);
  } };
  const get = policyCapabilitiesOf({ configuration, repository: racing, calls: {} as Calls, uses: new Map(), policy, now: () => NOW })
    .find((entry) => entry.definition.id === "models.policy.get")!;
  const { budget } = await get.run({}, { ...context, role: "owner" }) as { budget: { spentMicros: number; meters: Record<string, number> } };
  assert.deepEqual(budget.meters, { conversation: 2_500, onItsOwn: 0, meetingHost: 0, spaceAgent: 0, organizationAgent: 0, service: 5_000, replay: 0 });
  assert.equal(budget.spentMicros, 7_500);
});

test("meeting and space budgets limit each place on its own, and fall back to the appointer's agent budget when unset (AGH-031, HAT-17)", async () => {
  const { configuration, models, policy } = setUp();
  const use = { id: "copilot.callHost", kind: "chat" as const, label: "Call hosting", description: "", sends: ["messages" as const] };
  const callA = { type: "rtc.call" as const, id: "call-a" };
  const callB = { type: "rtc.call" as const, id: "call-b" };
  const spaceA = { type: "chat.conversation" as const, id: "space-a" };
  // Set per-meeting budget to $0.05 and per-space monthly budget to $0.10.
  await configuration.change(policyKeys.meetingLimit, "organization", { organization: "default" }, { value: 0.05, expectedVersion: 0, actor: "admin" });
  await configuration.change(policyKeys.spaceMonthlyLimit, "organization", { organization: "default" }, { value: 0.1, expectedVersion: 0, actor: "admin" });
  // Spend $0.05 in call-a: call-a is refused, call-b is still allowed.
  await models.addUsage({
    id: "m1", workspace: "default", at: NOW, actor: context.actor, module: "copilot", use: "copilot.callHost", connection: "c1", model: "big",
    operation: "generate", costMicros: 50_000, durationMs: 1, outcome: "done", requestId: "r1", attempt: 0, meter: "meetingHost", place: callA,
  });
  assert.match(await policy.spent(use, context, "interactive", "meetingHost", callA) ?? "", /meeting's agent budget/i);
  assert.equal(await policy.spent(use, context, "interactive", "meetingHost", callB), undefined);
  // Spend $0.10 in space-a: space-a is refused.
  await models.addUsage({
    id: "s1", workspace: "default", at: NOW, actor: context.actor, module: "chat", use: "chat.spaceSummaries", connection: "c1", model: "big",
    operation: "generate", costMicros: 100_000, durationMs: 1, outcome: "done", requestId: "r2", attempt: 0, meter: "spaceAgent", place: spaceA,
  });
  assert.match(await policy.spent(use, context, "batch", "spaceAgent", spaceA) ?? "", /space's monthly agent budget/i);
  // Unset meetingLimit and set ownWorkMonthlyLimit to $0.02: appointer's agent budget applies to call-b too.
  await configuration.change(policyKeys.meetingLimit, "organization", { organization: "default" }, { expectedVersion: 1, actor: "admin" });
  await configuration.change(policyKeys.ownWorkMonthlyLimit, "organization", { organization: "default" }, { value: 0.02, expectedVersion: 0, actor: "admin" });
  assert.match(await policy.spent(use, context, "interactive", "meetingHost", callB) ?? "", /monthly agent budget/i);
});

test("Part M.4 dedicated replay budget (`models.budget.replay`) limits replay calls independently of interactive warn mode", async () => {
  const { configuration, models, policy } = setUp();
  const use = { id: "copilot.chat", kind: "chat" as const, label: "Copilot", description: "", sends: ["messages" as const] };
  await configuration.change(policyKeys.replayLimit, "organization", { organization: "default" }, { value: 0.05, expectedVersion: 0, actor: "admin" });
  await configuration.change(policyKeys.interactive, "organization", { organization: "default" }, { value: "warn", expectedVersion: 0, actor: "admin" });
  assert.equal(await policy.spent(use, context, "interactive", "replay"), undefined);
  await models.addUsage({
    id: "rep1", workspace: "default", at: NOW, actor: context.actor, module: "copilot", use: "copilot.chat", connection: "c1", model: "big",
    operation: "generate", costMicros: 50_000, durationMs: 1, outcome: "done", requestId: "r-rep", attempt: 0, meter: "replay",
  });
  assert.match(await policy.spent(use, context, "interactive", "replay") ?? "", /monthly sandbox replay budget/i);
  // Regular conversation/service calls are untouched by the replay line, EVEN with a tiny org/person budget!
  await configuration.change(policyKeys.monthlyLimit, "organization", { organization: "default" }, { value: 0.01, expectedVersion: 0, actor: "admin" });
  await configuration.change(policyKeys.personMonthlyLimit, "organization", { organization: "default" }, { value: 0.01, expectedVersion: 0, actor: "admin" });
  await configuration.change(policyKeys.interactive, "organization", { organization: "default" }, { value: "refuse", expectedVersion: 1, actor: "admin" });
  assert.equal(await policy.spent(use, context, "interactive", "service"), undefined, "Replay spend must not count against interactive org/person budgets");
  assert.equal(await policy.spent(use, context, "batch", "service"), undefined, "Replay spend must not count against batch org/person budgets");
  // Atomic concurrent reservation on meter="replay" enforces { replay } hard cap cleanly and does not debit org/person totals!
  const month = Date.UTC(2026, 10, 1);
  assert.equal(await models.reserveBudget({
    id: "rep-atomic-1", workspace: "default", month, actor: context.actor.id, meter: "replay",
    at: NOW, expiresAt: NOW + 60_000, estimateMicros: 10_000,
  }, { replay: 50_000 }), "replay", "Concurrent replay hold exceeding models.budget.replay must be refused atomically");
  assert.equal(await models.reserveBudget({
    id: "svc-atomic-1", workspace: "default", month, actor: context.actor.id, meter: "service",
    at: NOW, expiresAt: NOW + 60_000, estimateMicros: 5_000,
  }, { organization: 10_000, person: 10_000 }), undefined, "Replay usage must not block interactive org/person reservations");
});

test("Part M.4 SandboxCapabilityDispatcher intercepts side effects, serves reads from frozen snapshot, and enforces connection allowlist", () => {
  const recorder = new SandboxSideEffectRecorder();
  const dispatcher = new SandboxCapabilityDispatcher({
    recorder,
    allowedConnections: ["conn-release-1"],
    registry: {
      definitions: () => [
        { id: "drive.file.get", effect: "none" } as never,
        { id: "mail.message.send", effect: "external" } as never,
        { id: "approvals.request.decide", effect: "write" } as never,
      ],
    } as never,
  });
  const snapshot = { caseId: "case-1", processSlug: "expense-claim", taskKey: "expense-claim.pre_review", prompt: "Expense $420" };

  // Side-effect capabilities (both dotted and underscore tool forms) & unknown capabilities fail closed into recorder
  const mailStub = dispatcher.dispatch("case-1", "mail_message_send", { to: "cfo@example.com" }, snapshot);
  assert.equal(mailStub.stubbed, true);
  assert.equal(mailStub.executed, false);
  assert.equal(mailStub.capability, "mail.message.send");

  const approvalStub = dispatcher.dispatch("case-1", "approvals.request.decide", { decision: "approve" }, snapshot);
  assert.equal(approvalStub.executed, false);

  const unknownStub = dispatcher.dispatch("case-1", "custom.external.mutate", { x: 1 }, snapshot);
  assert.equal(unknownStub.executed, false);
  assert.equal(recorder.count, 3);

  // Known read-only capability answers strictly from the frozen snapshot without touching live state
  const readStub = dispatcher.dispatch("case-1", "drive.file.get", { id: "file-99" }, snapshot);
  assert.equal(readStub.stubbed, true);
  assert.equal(readStub.executed, false);
  assert.equal(readStub.snapshot?.caseId, "case-1");
  assert.equal(dispatcher.readsServed.length, 1);
  assert.equal(recorder.count, 3);

  // Network connection restriction allows only release's declared connections
  assert.doesNotThrow(() => dispatcher.assertModelConnectionAllowed("conn-release-1"));
  assert.throws(() => dispatcher.assertModelConnectionAllowed("conn-unrelated"), /blocked network access/);
});

test("Part M.5 automated guardrail scheduler (`checkAllActiveRollouts`) respects Emergency Stop and rolls back on breach", async () => {
  const { configuration, models } = setUp();
  const repo = memoryProcessOps();
  const learningRepo = memoryLearning();
  let emergencyActive = true;
  let emergencyThrows = false;
  let nullDecisions = false;
  const alerted: string[] = [];
  const svc = createProcessOpsService({
    repository: repo,
    modelsRepository: models,
    learningRepository: learningRepo,
    rolesPort: {
      registerReleaseResolver: () => () => {},
      resolveBindingForCall: async () => ({ source: "none", roleKind: "chat", followsRole: true, fallbacks: [] }),
      listRoles: async () => [],
    },
    configuration,
    audit: { add: async () => {}, list: async () => [] } as never,
    notifications: {
      catalog: () => {},
      notify: async (_ctx, req) => { alerted.push(...req.recipients); return { told: req.recipients }; },
      withdraw: async () => {},
    },
    attentionMetrics: () => ({
      guardrailSummary: async () => ({
        p0PerPersonPerDay: 2.5,
        discardRate: 0.6,
        avgTimeToDecisionMs: nullDecisions ? null : 90_000,
        cardConfirmRate: nullDecisions ? null : 0.2,
        escalationRate: nullDecisions ? 0 : 0.5,
        detailOpenRate: nullDecisions ? null : 0.1,
        sampleCount: 20,
      }),
    }),
    emergencyStop: () => ({
      isActive: async () => {
        if (emergencyThrows) throw new Error("emergency stop read failed");
        return emergencyActive;
      },
      get: async () => ({ active: emergencyActive }) as never,
    }),
    declaredUses: new Map(),
    now: () => NOW,
  });

  await repo.putAiRelease({
    id: "rel-sched-1", workspace: "default", versionNumber: 1, name: "Sched Rel", description: "",
    status: "rolling_out",
    config: { roles: {}, useOverrides: {}, taskOverrides: {}, skills: {}, prompts: {}, secretaryRules: {}, pendingChangePolicy: {}, attentionPolicy: {}, softwareVersion: "0.1.0" },
    createdBy: "ada", createdAt: NOW - 10_000,
  });
  await repo.putReleaseRollout({
    id: "roll-sched-1", workspace: "default", releaseId: "rel-sched-1", mode: "department", departmentIds: ["dept-eng"],
    guardrails: { maxEscalationRate: 0.2, minCardConfirmRate: 0.7, minDetailOpenRate: 0.3 }, status: "active", startedBy: "ada", startedAt: NOW - 5_000,
  });

  // Under Emergency Stop (and when Emergency Stop read fails -> fail closed!), scheduler tick skips the workspace cleanly
  const paused = await svc.checkAllActiveRollouts();
  assert.equal(paused.checked, 0);
  assert.equal(paused.breached, 0);
  emergencyActive = false;
  emergencyThrows = true;
  const failedClosed = await svc.checkAllActiveRollouts();
  assert.equal(failedClosed.checked, 0, "Emergency Stop read failure must fail closed");
  assert.equal((await repo.getReleaseRollout("default", "roll-sched-1"))?.status, "active");

  // With 0 decided attention events (cardConfirmRate=null, detailOpenRate=null), minCardConfirmRate/minDetailOpenRate must NOT falsely roll back!
  emergencyThrows = false;
  nullDecisions = true;
  const zeroDec = await svc.checkAllActiveRollouts();
  assert.equal(zeroDec.checked, 1);
  assert.equal(zeroDec.breached, 0, "Null cardConfirmRate/detailOpenRate at 0 decisions must never trigger false rollback");
  assert.equal((await repo.getReleaseRollout("default", "roll-sched-1"))?.status, "active");

  // Once live decisions show a real K.9 breach, scheduler tick rolls back and sends P0 alert to ada!
  nullDecisions = false;
  const ran = await svc.checkAllActiveRollouts();
  assert.equal(ran.checked, 1);
  assert.equal(ran.breached, 1);
  assert.equal((await repo.getReleaseRollout("default", "roll-sched-1"))?.status, "rolled_back");
  assert.equal((await repo.getAiRelease("default", "rel-sched-1"))?.status, "rolled_back");
  assert.deepEqual(alerted, ["ada"]);
});

test("unset meeting/space budgets share ownWorkMonthlyLimit with onItsOwn across budgetOf and concurrent reserveBudget (AGH-031, B3)", async () => {
  const { configuration, models, policy } = setUp();
  const use = { id: "copilot.callHost", kind: "chat" as const, label: "Call hosting", description: "", sends: ["messages" as const] };
  const callPlace = { type: "rtc.call" as const, id: "call-shared" };
  const spacePlace = { type: "chat.conversation" as const, id: "space-shared" };
  const month = Date.UTC(2026, 10, 1);
  // Set ownWorkMonthlyLimit to $1.00; leave meetingLimit and spaceMonthlyLimit unset.
  await configuration.change(policyKeys.ownWorkMonthlyLimit, "organization", { organization: "default" }, { value: 1, expectedVersion: 0, actor: "admin" });

  // Reserve $0.60 concurrently on onItsOwn -> a concurrent $0.50 hold on meetingHost or spaceAgent must be refused on "line".
  assert.equal(await models.reserveBudget({
    id: "hold-own-1", workspace: "default", month, actor: context.actor.id, meter: "onItsOwn",
    at: NOW, expiresAt: NOW + 60_000, estimateMicros: 600_000,
  }, { line: 1_000_000 }), undefined);
  assert.equal(await models.reserveBudget({
    id: "hold-meet-1", workspace: "default", month, actor: context.actor.id, meter: "meetingHost",
    at: NOW, expiresAt: NOW + 60_000, estimateMicros: 500_000, place: callPlace,
  }, { line: 1_000_000 }), "line");
  assert.equal(await models.reserveBudget({
    id: "hold-space-1", workspace: "default", month, actor: context.actor.id, meter: "spaceAgent",
    at: NOW, expiresAt: NOW + 60_000, estimateMicros: 500_000, place: spacePlace,
  }, { line: 1_000_000 }), "line");
  // Conversation meter stays in its own independent bucket.
  assert.equal(await models.reserveBudget({
    id: "hold-conv-1", workspace: "default", month, actor: context.actor.id, meter: "conversation",
    at: NOW, expiresAt: NOW + 60_000, estimateMicros: 500_000,
  }, { line: 1_000_000 }), undefined);

  // Settle onItsOwn for the full $1.00: budgetOf and policy.spent must now block both meetingHost and spaceAgent.
  await models.settleBudget("hold-own-1", {
    id: "own-usage-1", workspace: "default", at: NOW, actor: context.actor, module: "copilot", use: "copilot.background",
    connection: "c1", model: "big", operation: "generate", costMicros: 1_000_000, durationMs: 1, outcome: "done", requestId: "r-own", attempt: 0, meter: "onItsOwn",
  });
  assert.equal((await budgetOf(configuration, models, context, NOW, "meetingHost", callPlace)).state, "reached");
  assert.equal((await budgetOf(configuration, models, context, NOW, "spaceAgent", spacePlace)).state, "reached");
  assert.match(await policy.spent(use, context, "interactive", "meetingHost", callPlace) ?? "", /monthly agent budget/i);
  assert.match(await policy.spent(use, context, "batch", "spaceAgent", spacePlace) ?? "", /monthly agent budget/i);
});
