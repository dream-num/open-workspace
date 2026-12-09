import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { slackStanceProposalRequest } from "@open-workspace/connector-slack";
import { mention, signed, testSecret } from "@open-workspace/connector-slack/testing";
import { routes, type Session } from "@open-workspace/core/api";
import { toolName, type CatalogEntry } from "@open-workspace/core/capability";
import { chatPlatformCapabilities } from "@open-workspace/core/chat-platform-installations";
import type { EventEnvelope } from "@open-workspace/core/event";
import {
  FEATURE_SUITE_CAPABILITIES,
  FEATURE_SUITE_IDS,
  featureSuitesUpdatedEvent,
  type FeatureSuiteId,
  type ResolvedFeatureSuitesState,
} from "@open-workspace/core/feature-suites";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { EVENTS } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP93 — Feature Suites, 4-Surface Enforcement & Progressive Decisions Convergence.
 *
 * Verified across BOTH SQLite and PostgreSQL over BOTH HTTP and MCP:
 *   1. Default state: `workspace.core`, `automation.flows`, `decisions.core` ON & visible;
 *      `decisions.governance`, `policies`, `ai.operations`, `ai.extraction` OFF;
 *      `ai.assistant` configured ON but auto-hidden (`effectiveVisible: false`, absent from `session.enabledSuites`)
 *      when no AI model is configured (Part P.3).
 *   2. Access control hardening:
 *      - Non-admin member, guest, and delegated OAuth/MCP token of an org admin WITHOUT `administer`
 *        are all refused (`403 forbidden`) on `admin.featureSuites.{list,set}`.
 *      - `workspace.core` cannot be disabled (`400 invalid_input`).
 *   3. Surface 1 enforcement:
 *      - Disabled-suite capabilities (`decisions.stance.*`, `authorization.decisionRights.*`, `decisions.type.*`,
 *        `decisions.measures.*`, `decisions.governance.*`, `decisions.context.completeness`,
 *        `decisions.evidence.explain`, `decisions.evidence.mine`,
 *        `knowledge.extraction.evidence.*`, `decisions.extraction.inbox`,
 *        `models.learning.*`, `models.asset.*`, `models.release.*`, `models.trace.*`, `models.task.*`, `models.process.*`)
 *        return `403 not_enabled` naming `Admin › Account › Feature suites`
 *        AND are cleanly omitted from BOTH HTTP `/workspace-api/capabilities` AND MCP `tools/list`.
 *      - Direct Fastify route `GET /workspace-api/models/learning/exports/:id/download` returns `403 not_enabled`
 *        when `ai.operations` is OFF.
 *      - `decisions.agent.decide` with `without_review` returns `403 not_enabled` over HTTP and MCP while
 *        `decisions.governance` is OFF.
 *      - `decisions.evidence.mine` unlocks when either `ai.extraction` OR `decisions.governance` is ON.
 *      - Toggling `automation.flows` OFF blocks `automation.*`/`approvals.*`/`forms.*` with `403 not_enabled`.
 *      - Toggling `ai.assistant` OFF blocks `copilot.*` with `403 not_enabled` while keeping `copilot.pendingchange.*` ready.
 *   4. Surface 4 external chat callback:
 *      - Signed Slack `block_actions` stance callback returns `403 not_enabled` while `decisions.governance` is OFF.
 *   5. Cross-workspace isolation:
 *      - Enabling `decisions.governance` in Workspace A does NOT affect Workspace B.
 *   6. Dependency cascade & model-free P.3 auto-hide integrity.
 */

const BOT_TOKEN = "fixture-only-bp93-slack-bot-token";
const ORIGIN = "https://workspace.example";

let pg: TestPostgres | undefined;
after(async () => {
  await pg?.stop();
});

async function until<T>(probe: () => Promise<T | false | undefined>, label: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function setupHarness(
  t: TestContext,
  engine: "sqlite" | "postgres",
  options: { worker?: "off" | "embedded"; workerInterval?: string; modules?: string } = {},
) {
  let dbEnv: Record<string, string> = {};
  if (engine === "postgres") {
    pg ??= await startTestPostgres();
    dbEnv = { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() };
  }
  const capturedEvents: EventEnvelope[] = [];
  const observer: ServerModule = {
    manifest: {
      id: "bp93probe",
      version: "0.1.0",
      platform: PLATFORM_API,
      testing: true,
      requires: [EVENTS],
    },
    start(_ctx, services) {
      const stop = services.get(EVENTS).listen((ev) => {
        capturedEvents.push(ev);
      });
      return { close() { stop(); } };
    },
  };

  const worker = options.worker ?? "off";
  const slackInvitations = new Map<string, string>();
  const ws = await accountsServer(
    t,
    {
      WORKSPACE_TESTING: "1",
      WORKSPACE_URL: ORIGIN,
      WORKSPACE_WORKER: worker,
      ...(worker === "embedded" ? { WORKSPACE_WORKER_INTERVAL: options.workerInterval ?? "200" } : {}),
      ...(options.modules ? { WORKSPACE_MODULES: options.modules } : {}),
      ...dbEnv,
    },
    [...installed, observer],
    {
      async outsideTransport(request) {
        assert.equal(request.headers.authorization, `Bearer ${BOT_TOKEN}`);
        const method = new URL(request.url).pathname;
        if (method === "/api/auth.test") {
          return { status: 200, body: JSON.stringify({ ok: true, user_id: "U0BP93BOT", bot_id: "B0BP93" }) };
        }
        const parsed = JSON.parse(request.body) as { user?: string; text?: string };
        const linkMatch =
          method === "/api/chat.postEphemeral" && parsed.text
            ? /#\/platform-link\/([\w-]{43})$/.exec(parsed.text)
            : null;
        if (linkMatch && parsed.user) {
          slackInvitations.set(parsed.user, linkMatch[1]!);
          return { status: 200, body: JSON.stringify({ ok: true, message_ts: "100.1" }) };
        }
        return { status: 200, body: JSON.stringify({ ok: true, ts: "1800000001.0001" }) };
      },
    },
  );

  const okHttp = async <T,>(id: string, input: object = {}, headers: Headers = {}): Promise<T> => {
    const res = await ws.capability(id, input, headers);
    assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
    return res.body as T;
  };

  const listHttpCatalog = async (headers: Headers): Promise<Set<string>> => {
    const res = await ws.call("GET", "/workspace-api/capabilities", undefined, headers);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return new Set((res.body as CatalogEntry[]).map((entry) => entry.id));
  };

  const listMcpTools = async (headers: Headers, toolsets = "all"): Promise<Set<string>> => {
    const names = new Set<string>();
    const path = `/workspace-api/mcp?toolsets=${toolsets}`;
    let cursor: string | undefined;
    do {
      const res = await ws.mcp("tools/list", cursor ? { cursor } : {}, headers, path);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const result = (res.body as { result: { tools: { name: string }[]; nextCursor?: string } }).result;
      for (const tool of result.tools) names.add(tool.name);
      cursor = result.nextCursor;
    } while (cursor);
    return names;
  };

  return { ws, okHttp, listHttpCatalog, listMcpTools, capturedEvents, slackInvitations };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`BP93 (${engine}): Feature Suites defaults, RBAC/delegation/workspace isolation, Surface 1 enforcement, cascades & P.3 auto-hide`, { timeout: 180_000 }, async (t) => {
    const { ws, okHttp, listHttpCatalog, listMcpTools, capturedEvents } = await setupHarness(t, engine, { worker: "off" });

    const admin = await ws.person("admin-bp93", "owner", "default");
    await ws.database.accounts.addAdministrator("admin-bp93@example.com", Date.now());
    await ws.database.accounts.claimAdministrator("admin-bp93@example.com", "admin-bp93");
    const member = await ws.person("member-bp93", "member", "default");
    const guest = await ws.person("guest-bp93", "guest", "default");
    const memberAgent = await ws.app("BP93MemberBot", member, "read write");
    // Delegated OAuth/MCP token of an org admin WITHOUT `administer`!
    const delegatedAdminApp = await ws.app("BP93DelegatedAdminNoAdminister", admin, "read write");
    // Second independent workspace for cross-workspace isolation verification.
    await ws.organization("org-b-bp93", "Org B BP93");
    const adminB = await ws.person("admin-bp93-orgb", "owner", "org-b-bp93");

    // 1. Default session & admin.featureSuites.list state (model-free P.3)
    const session0 = (await ws.call("GET", "/workspace-api/session", undefined, admin)).body as Session;
    assert.equal(session0.modelsConfigured, false);
    assert.deepEqual(session0.enabledSuites, ["workspace.core", "automation.flows", "decisions.core"]);

    const listed0 = await okHttp<ResolvedFeatureSuitesState>(FEATURE_SUITE_CAPABILITIES.list, {}, admin);
    assert.equal(listed0.modelsConfigured, false);
    assert.equal(listed0.suites.length, FEATURE_SUITE_IDS.length);
    assert.deepEqual(listed0.enabledSuites, ["workspace.core", "automation.flows", "decisions.core"]);

    const suiteById = (state: ResolvedFeatureSuitesState, id: FeatureSuiteId) => {
      const found = state.suites.find((s) => s.id === id);
      assert.ok(found, `Missing suite ${id}`);
      return found;
    };
    assert.equal(suiteById(listed0, "workspace.core").enabled, true);
    assert.equal(suiteById(listed0, "workspace.core").locked, true);
    assert.equal(suiteById(listed0, "automation.flows").enabled, true);
    assert.equal(suiteById(listed0, "decisions.core").enabled, true);
    assert.equal(suiteById(listed0, "decisions.governance").enabled, false);
    assert.equal(suiteById(listed0, "policies").enabled, false);
    assert.equal(suiteById(listed0, "ai.assistant").enabled, true);
    assert.equal(suiteById(listed0, "ai.assistant").effectiveVisible, false, "P.3: ai.assistant auto-hidden without model");
    assert.equal(suiteById(listed0, "ai.operations").enabled, false);
    assert.equal(suiteById(listed0, "ai.operations").effectiveVisible, false);
    assert.equal(suiteById(listed0, "ai.extraction").enabled, false);
    assert.equal(suiteById(listed0, "ai.extraction").effectiveVisible, false);

    // 2. Access control hardening: member, guest, AND delegated org-admin token without `administer` all get 403!
    for (const [label, hdrs] of [
      ["member", member],
      ["guest", guest],
      ["delegated org-admin without administer", delegatedAdminApp.headers],
    ] as const) {
      const listRes = await ws.capability(FEATURE_SUITE_CAPABILITIES.list, {}, hdrs);
      assert.equal(listRes.status, 403, `${label} must be refused admin.featureSuites.list, got ${listRes.status}`);
      const setRes = await ws.capability(
        FEATURE_SUITE_CAPABILITIES.set,
        { suiteId: "decisions.governance", enabled: true },
        hdrs,
      );
      assert.equal(setRes.status, 403, `${label} must be refused admin.featureSuites.set, got ${setRes.status}`);
    }
    const lockRefused = await ws.capability(FEATURE_SUITE_CAPABILITIES.set, { suiteId: "workspace.core", enabled: false }, admin);
    assert.equal(lockRefused.status, 400);

    // 3. Default-OFF suites return 403 not_enabled AND are omitted from HTTP catalog & MCP tools/list!
    const disabledByDefault: Array<{ id: string; input: object; suite: FeatureSuiteId }> = [
      { id: "decisions.stance.list", input: { decisionId: "dec-1" }, suite: "decisions.governance" },
      { id: "authorization.decisionRights.list", input: {}, suite: "decisions.governance" },
      { id: "decisions.type.list", input: {}, suite: "decisions.governance" },
      { id: "decisions.measures.summary", input: {}, suite: "decisions.governance" },
      { id: "decisions.governance.hold.list", input: {}, suite: "decisions.governance" },
      { id: "decisions.context.completeness", input: { decisionId: "dec-1" }, suite: "decisions.governance" },
      { id: "decisions.evidence.explain", input: { evidenceId: "ev-1" }, suite: "decisions.governance" },
      { id: "decisions.evidence.mine", input: {}, suite: "decisions.governance" },
      { id: "knowledge.extraction.evidence.status", input: {}, suite: "ai.extraction" },
      { id: "decisions.extraction.inbox", input: {}, suite: "ai.extraction" },
      { id: "models.learning.datasets.decisionTraces.preview", input: {}, suite: "ai.operations" },
      { id: "models.learning.policy.list", input: {}, suite: "ai.operations" },
      { id: "models.asset.list", input: {}, suite: "ai.operations" },
      { id: "models.release.list", input: {}, suite: "ai.operations" },
      { id: "models.trace.list", input: {}, suite: "ai.operations" },
      { id: "models.task.list", input: {}, suite: "ai.operations" },
      { id: "models.process.list", input: {}, suite: "ai.operations" },
      { id: "decisions.policy.inForce", input: {}, suite: "policies" },
      { id: "decisions.policy.mine", input: {}, suite: "policies" },
    ];
    const catalog0 = await listHttpCatalog(admin);
    const mcp0 = await listMcpTools(memberAgent.headers, "decisions,authorization,knowledge,models");
    for (const check of disabledByDefault) {
      assert.equal(catalog0.has(check.id), false, `${check.id} must be omitted from HTTP catalog while ${check.suite} is OFF`);
      assert.equal(mcp0.has(toolName(check.id)), false, `${check.id} must be omitted from MCP tools/list while ${check.suite} is OFF`);
      const res = await ws.capability(check.id, check.input, admin);
      assert.equal(res.status, 403, `${check.id} must return 403 while ${check.suite} is OFF`);
      const body = res.body as { code?: string; message?: string };
      assert.equal(body.code, "not_enabled");
      assert.match(body.message ?? "", /Admin › Account › Feature suites/);
    }

    // Direct Fastify HTTP route GET /workspace-api/models/learning/exports/:id/download returns 403 not_enabled while ai.operations is OFF!
    const exportDownloadOff = await ws.call("GET", "/workspace-api/models/learning/exports/export-bp93-test/download", undefined, admin);
    assert.equal(exportDownloadOff.status, 403, `Expected 403 on learning export download when ai.operations OFF, got ${exportDownloadOff.status}`);
    assert.equal((exportDownloadOff.body as { code?: string }).code, "not_enabled");

    // Core decision capabilities, BP83-Lite time capabilities, and BP80 model-free process standards ARE present by default in HTTP catalog & MCP tools/list.
    assert.equal(catalog0.has("decisions.decision.create"), true);
    assert.equal(mcp0.has(toolName("decisions.decision.create")), true);
    assert.equal(catalog0.has("decisions.time.checkDue"), true);
    assert.equal(mcp0.has(toolName("decisions.time.checkDue")), true);
    assert.equal(catalog0.has("models.process.standards.listImports"), true);
    assert.equal(catalog0.has("copilot.process.context"), true);

    // Toggling `policies` ON unlocks `decisions.policy.*`, then toggling back OFF blocks it again.
    await okHttp(FEATURE_SUITE_CAPABILITIES.set, { suiteId: "policies", enabled: true }, admin);
    const policyOnRes = await okHttp<{ policies: unknown[] }>("decisions.policy.inForce", {}, admin);
    assert.ok(Array.isArray(policyOnRes.policies));
    await okHttp(FEATURE_SUITE_CAPABILITIES.set, { suiteId: "policies", enabled: false }, admin);
    const policyOffAgain = await ws.capability("decisions.policy.inForce", {}, admin);
    assert.equal(policyOffAgain.status, 403);
    assert.equal((policyOffAgain.body as { code?: string }).code, "not_enabled");
    const created = await okHttp<{ id: string; options: Array<{ id: string }> }>("decisions.decision.create", {
      question: "Adopt lightweight decisions core?",
      options: [{ title: "Yes, keep defaults clean", summary: "Keep default UI lightweight" }],
    }, member);
    assert.ok(created.id);
    const optionId = created.options[0]!.id;

    // 4. decisions.agent.decide hitting `without_review` returns 403 not_enabled over BOTH HTTP & MCP while decisions.governance is OFF!
    // Seed a bounded `without_review` rule + delegation while governance is ON, then turn governance BACK OFF to verify runtime enforcement.
    await okHttp(FEATURE_SUITE_CAPABILITIES.set, { suiteId: "decisions.governance", enabled: true }, admin);
    await okHttp("authorization.decisionRights.upsert", {
      decisionTypeId: "expense-exception",
      name: "BP93 Expense exceptions (without review)",
      priority: 10,
      deciders: [{ kind: "user", id: "member-bp93" }],
      agentDecision: "without_review",
      agentWithoutReviewLimits: { maxAmount: 500, currency: "USD", dailyCap: 2, reopenWindowDays: 14 },
    }, admin);
    const agentDelegation = await okHttp<{ id: string }>("authorization.decisionRights.delegation.grant", {
      agentId: memberAgent.client,
      decisionTypeId: "expense-exception",
      maxAmount: 500,
      currency: "USD",
      allowWithoutReview: true,
    }, member);
    await okHttp(FEATURE_SUITE_CAPABILITIES.set, { suiteId: "decisions.governance", enabled: false }, admin);

    const expenseDecision = await okHttp<{ id: string; options: Array<{ id: string }> }>("decisions.decision.create", {
      question: "Reimburse $80 taxi?",
      typeId: "expense-exception",
      deciderIds: ["member-bp93"],
      fields: { amount: 80, currency: "USD" },
      options: [{ title: "Approve $80 taxi", summary: "Standard ground transport reimbursement" }],
    }, member);
    const withoutReviewInput = {
      decisionId: expenseDecision.id,
      optionId: expenseDecision.options[0]!.id,
      delegationId: agentDelegation.id,
      amount: 80,
      currency: "USD",
      rationale: "Autonomous choice should be blocked until decisions.governance is enabled.",
    };
    const withoutReviewHttp = await ws.capability("decisions.agent.decide", withoutReviewInput, memberAgent.headers);
    assert.equal(withoutReviewHttp.status, 403, `Expected 403 on without_review HTTP, got ${withoutReviewHttp.status}: ${JSON.stringify(withoutReviewHttp.body)}`);
    assert.equal((withoutReviewHttp.body as { code?: string }).code, "not_enabled");

    const withoutReviewMcp = await ws.mcp(
      "tools/call",
      { name: toolName("decisions.agent.decide"), arguments: withoutReviewInput },
      memberAgent.headers,
    );
    assert.equal(withoutReviewMcp.status, 200);
    const mcpResult = (withoutReviewMcp.body as { result?: { isError?: boolean; content?: Array<{ text?: string }> } }).result;
    assert.equal(mcpResult?.isError, true, `Expected MCP error on without_review while decisions.governance OFF: ${JSON.stringify(withoutReviewMcp.body)}`);
    assert.match(mcpResult?.content?.[0]?.text ?? "", /not_enabled|Decisions Governance/);

    // 5. Toggling `automation.flows` OFF blocks approvals/forms/automation; toggling `ai.assistant` OFF blocks copilot while keeping pendingchange!
    await okHttp(FEATURE_SUITE_CAPABILITIES.set, { suiteId: "automation.flows", enabled: false }, admin);
    const catalogFlowsOff = await listHttpCatalog(admin);
    const mcpFlowsOff = await listMcpTools(memberAgent.headers, "approvals,forms,automation");
    for (const id of ["approvals.request.list", "forms.form.list"]) {
      assert.equal(catalogFlowsOff.has(id), false, `${id} must be omitted when automation.flows is OFF`);
      assert.equal(mcpFlowsOff.has(toolName(id)), false, `${id} must be omitted from MCP when automation.flows is OFF`);
      const res = await ws.capability(id, {}, member);
      assert.equal(res.status, 403);
      assert.equal((res.body as { code?: string }).code, "not_enabled");
    }
    await okHttp(FEATURE_SUITE_CAPABILITIES.set, { suiteId: "automation.flows", enabled: true }, admin);

    await okHttp(FEATURE_SUITE_CAPABILITIES.set, { suiteId: "ai.assistant", enabled: false }, admin);
    const catalogAiOff = await listHttpCatalog(admin);
    const mcpAiOff = await listMcpTools(memberAgent.headers, "copilot");
    for (const id of ["copilot.session.list", "copilot.gem.list"]) {
      assert.equal(catalogAiOff.has(id), false, `${id} must be omitted when ai.assistant is OFF`);
      assert.equal(mcpAiOff.has(toolName(id)), false, `${id} must be omitted from MCP when ai.assistant is OFF`);
      const res = await ws.capability(id, {}, member);
      assert.equal(res.status, 403);
      assert.equal((res.body as { code?: string }).code, "not_enabled");
    }
    assert.equal(catalogAiOff.has("copilot.pendingchange.list"), true, "P.3 copilot.pendingchange.* must stay available when ai.assistant is OFF");
    await okHttp(FEATURE_SUITE_CAPABILITIES.set, { suiteId: "ai.assistant", enabled: true }, admin);

    // 7. `decisions.evidence.mine` unlocks when `ai.extraction` alone is ON (even while `decisions.governance` is OFF)!
    await okHttp(FEATURE_SUITE_CAPABILITIES.set, { suiteId: "ai.extraction", enabled: true }, admin);
    const catalogExtOnly = await listHttpCatalog(admin);
    assert.equal(catalogExtOnly.has("decisions.evidence.mine"), true, "decisions.evidence.mine must unlock when ai.extraction is ON");
    assert.equal(catalogExtOnly.has("decisions.evidence.explain"), false, "decisions.evidence.explain must stay gated by decisions.governance");
    await okHttp("decisions.evidence.mine", {}, member);
    await okHttp(FEATURE_SUITE_CAPABILITIES.set, { suiteId: "ai.extraction", enabled: false }, admin);

    // 8. Turning `decisions.governance` ON immediately unlocks governance capabilities & emits event —
    //    AND Workspace B stays completely isolated (decisions.governance remains OFF in Workspace B)!
    const enabledGov = await okHttp<ResolvedFeatureSuitesState>(
      FEATURE_SUITE_CAPABILITIES.set,
      { suiteId: "decisions.governance", enabled: true },
      admin,
    );
    assert.equal(suiteById(enabledGov, "decisions.governance").enabled, true);
    assert.equal(suiteById(enabledGov, "decisions.governance").effectiveVisible, true);
    assert.ok(enabledGov.enabledSuites.includes("decisions.governance"));

    const session1 = (await ws.call("GET", "/workspace-api/session", undefined, admin)).body as Session;
    assert.ok(session1.enabledSuites?.includes("decisions.governance"));

    // Cross-workspace isolation check: Workspace B is untouched!
    const listedOrgB = await okHttp<ResolvedFeatureSuitesState>(FEATURE_SUITE_CAPABILITIES.list, {}, adminB);
    assert.equal(suiteById(listedOrgB, "decisions.governance").enabled, false, "Workspace A toggle must NOT leak to Workspace B");
    assert.equal((await ws.capability("decisions.stance.list", { decisionId: "dec-b" }, adminB)).status, 403);

    assert.ok(
      capturedEvents.some((ev) => ev.type === featureSuitesUpdatedEvent.type && (ev.data as { suiteId?: string }).suiteId === "decisions.governance"),
      "admin.featureSuites.updated must be emitted",
    );

    const catalog1 = await listHttpCatalog(admin);
    const mcp1 = await listMcpTools(memberAgent.headers, "decisions,authorization");
    for (const id of [
      "decisions.stance.list",
      "decisions.type.list",
      "decisions.context.completeness",
      "decisions.evidence.explain",
      "decisions.evidence.mine",
      "authorization.decisionRights.delegation.list",
    ]) {
      assert.equal(catalog1.has(id), true, `${id} must appear in HTTP catalog after enabling decisions.governance`);
      assert.equal(mcp1.has(toolName(id)), true, `${id} must appear in MCP tools/list after enabling decisions.governance`);
    }
    await okHttp("authorization.decisionRights.list", {}, admin);
    await okHttp("decisions.type.list", {}, admin);
    await okHttp("decisions.measures.summary", {}, admin);
    await okHttp("decisions.stance.list", { decisionId: created.id }, member);
    await okHttp("decisions.evidence.mine", {}, member);

    // 9. Model-free P.3: turning ON `ai.extraction` & `ai.operations` without a model keeps effectiveVisible = false!
    await okHttp<ResolvedFeatureSuitesState>(FEATURE_SUITE_CAPABILITIES.set, { suiteId: "ai.extraction", enabled: true }, admin);
    const withAiOps = await okHttp<ResolvedFeatureSuitesState>(FEATURE_SUITE_CAPABILITIES.set, { suiteId: "ai.operations", enabled: true }, admin);
    assert.equal(suiteById(withAiOps, "ai.extraction").enabled, true);
    assert.equal(suiteById(withAiOps, "ai.extraction").effectiveVisible, false, "P.3: ai.extraction stays hidden without a model");
    assert.equal(suiteById(withAiOps, "ai.operations").enabled, true);
    assert.equal(suiteById(withAiOps, "ai.operations").effectiveVisible, false, "P.3: ai.operations stays hidden without a model");
    assert.equal(withAiOps.enabledSuites.includes("ai.extraction"), false);
    assert.equal(withAiOps.enabledSuites.includes("ai.operations"), false);

    // 10. Dependency cascade: turning OFF `decisions.core` cascades OFF `decisions.governance` AND `ai.extraction`!
    const disabledCore = await okHttp<ResolvedFeatureSuitesState>(
      FEATURE_SUITE_CAPABILITIES.set,
      { suiteId: "decisions.core", enabled: false },
      admin,
    );
    assert.equal(suiteById(disabledCore, "decisions.core").enabled, false);
    assert.equal(suiteById(disabledCore, "decisions.governance").enabled, false);
    assert.equal(suiteById(disabledCore, "ai.extraction").enabled, false);
    assert.deepEqual(
      new Set(disabledCore.changedSuites),
      new Set(["decisions.core", "decisions.governance", "ai.extraction"]),
    );

    const catalog2 = await listHttpCatalog(admin);
    const mcp2 = await listMcpTools(memberAgent.headers, "decisions,knowledge");
    assert.equal(catalog2.has("decisions.decision.create"), false);
    assert.equal(mcp2.has(toolName("decisions.decision.create")), false);
    assert.equal(catalog2.has("decisions.stance.list"), false);
    assert.equal(catalog2.has("knowledge.extraction.evidence.status"), false);
    const coreOffRes = await ws.capability("decisions.decision.create", { question: "Should fail" }, member);
    assert.equal(coreOffRes.status, 403);
    assert.equal((coreOffRes.body as { code?: string }).code, "not_enabled");

    // 10. Turning `decisions.governance` ON while `decisions.core` is OFF auto-enables `decisions.core`!
    const autoCore = await okHttp<ResolvedFeatureSuitesState>(
      FEATURE_SUITE_CAPABILITIES.set,
      { suiteId: "decisions.governance", enabled: true },
      admin,
    );
    assert.equal(suiteById(autoCore, "decisions.core").enabled, true);
    assert.equal(suiteById(autoCore, "decisions.governance").enabled, true);
    assert.deepEqual(new Set(autoCore.changedSuites), new Set(["decisions.core", "decisions.governance"]));
  });

  test(`BP93 (${engine}): Surface 4 external Slack onStance callback returns 403 not_enabled while decisions.governance is OFF`, { timeout: 120_000 }, async (t) => {
    const { ws, okHttp, slackInvitations } = await setupHarness(t, engine, {
      worker: "embedded",
      workerInterval: "200",
      modules: "admin,organization,authorization,region,localization,notifications,decisions,slack",
    });

    const admin = await ws.person("admin-bp93-s4", "owner", "default");
    await ws.database.accounts.addAdministrator("admin-bp93-s4@example.com", Date.now());
    await ws.database.accounts.claimAdministrator("admin-bp93-s4@example.com", "admin-bp93-s4");
    const member = await ws.person("member-bp93-s4", "member", "default");

    const created = await okHttp<{ id: string; options: Array<{ id: string }> }>("decisions.decision.create", {
      question: "Surface 4 Slack stance gate check?",
      options: [{ title: "Keep default governance off", summary: "Verify external stance callback refusal" }],
    }, member);
    const optionId = created.options[0]!.id;

    const createdSlack = await okHttp<{ installation: { id: string; requestUrl: string } }>(
      chatPlatformCapabilities.create.id,
      { platform: "slack", installation: mention.team_id, appName: "BP93 Stance Gate Bot" },
      admin,
    );
    await okHttp(
      chatPlatformCapabilities.update.id,
      { id: createdSlack.installation.id, credentials: { botToken: BOT_TOKEN, signingSecret: testSecret } },
      admin,
    );
    const slackTs = () => String(Math.floor(Date.now() / 1000));
    const slackPath = new URL(createdSlack.installation.requestUrl).pathname;
    const linkBody = JSON.stringify({
      ...mention,
      event_id: "EvBP93LinkMember",
      event: { ...mention.event, user: "UMEMBER93", text: "<@U0BP93BOT> link me" },
    });
    const linkRes = await ws.call("POST", slackPath, linkBody, {
      "content-type": "application/json",
      ...(signed(linkBody, slackTs()).headers as Headers),
    });
    assert.equal(linkRes.status, 200);
    const linkToken = await until(async () => slackInvitations.get("UMEMBER93"), "Slack link invitation");
    const preview = await ws.call("POST", routes.platformLinkRequest, { token: linkToken }, member);
    assert.equal(preview.status, 200);
    const confirmed = await ws.call(
      "POST",
      routes.platformLinkConfirm,
      { token: linkToken, selected: [{ index: 0, duration: "P7D" }] },
      { ...member, "if-match": String(preview.headers.etag) },
    );
    assert.equal(confirmed.status, 204);

    const slackReq = slackStanceProposalRequest(
      { conversation: mention.event.channel },
      {
        decisionId: created.id,
        optionId,
        optionVersion: 1,
        proposalId: "prop-bp93-1",
        question: "Surface 4 Slack stance gate check?",
        optionTitle: "Keep default governance off",
        deciderName: "Member",
      },
    );
    assert.equal(slackReq.kind, "request");
    const slackBlocks = (JSON.parse(slackReq.body) as { blocks: Array<{ type: string; elements?: Array<{ action_id?: string; value?: string }> }> }).blocks;
    const agreeBtn = slackBlocks.find((b) => b.type === "actions")!.elements!.find((e) => e.action_id === "ow_stance_agree")!;
    const slackActionPayload = JSON.stringify({
      type: "block_actions",
      trigger_id: "trig-bp93-stance-off",
      team: { id: mention.team_id },
      user: { id: "UMEMBER93", team_id: mention.team_id },
      channel: { id: mention.event.channel },
      message: { ts: "1800000001.0001" },
      actions: [{ block_id: "ow_stance", action_id: agreeBtn.action_id, value: agreeBtn.value, action_ts: "1800000002.0001" }],
    });
    const slackActionForm = new URLSearchParams({ payload: slackActionPayload }).toString();
    const slackOffRes = await ws.call("POST", slackPath, slackActionForm, {
      "content-type": "application/x-www-form-urlencoded",
      ...(signed(slackActionForm, slackTs()).headers as Headers),
    });
    assert.equal(slackOffRes.status, 403, `Expected 403 not_enabled on Slack onStance while decisions.governance OFF, got ${slackOffRes.status}: ${JSON.stringify(slackOffRes.body)}`);
    assert.equal((slackOffRes.body as { code?: string }).code, "not_enabled");
  });
}
