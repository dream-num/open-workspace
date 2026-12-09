import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import type { Session } from "@open-workspace/core/api";
import { toolName, type CatalogEntry } from "@open-workspace/core/capability";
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
 *   2. Non-admin members are refused (`403 forbidden`) on `admin.featureSuites.{list,set}`;
 *      `workspace.core` cannot be disabled (`400 invalid_input`).
 *   3. Surface 1 enforcement:
 *      - Disabled-suite capabilities (`decisions.stance.*`, `authorization.decisionRights.*`, `decisions.type.*`,
 *        `decisions.measures.*`, `decisions.governance.*`, `decisions.context.completeness`,
 *        `knowledge.extraction.evidence.*`, `decisions.extraction.inbox`,
 *        `models.learning.datasets.decisionTraces.*`) return `403 not_enabled` naming `Admin › Workspace › Feature suites`
 *        AND are cleanly omitted from BOTH HTTP `/workspace-api/capabilities` AND MCP `tools/list`.
 *      - `decisions.core` capabilities (`decisions.decision.*`, `decisions.evidence.*`, `decisions.outcome.*`,
 *        `decisions.review.*`) are ready out of the box in HTTP catalog and MCP `tools/list`.
 *   4. Toggling `decisions.governance` ON immediately unlocks governance/stance/rights/type/measures capabilities
 *      over HTTP & MCP, updates `/workspace-api/session` `enabledSuites`, and emits `admin.featureSuites.updated`.
 *   5. Dependency cascade integrity:
 *      - Turning OFF `decisions.core` cascades OFF `decisions.governance` and `ai.extraction` atomically.
 *      - Turning ON `decisions.governance` while `decisions.core` is OFF auto-enables `decisions.core`.
 *   6. Model-free P.3: enabling `ai.extraction` or `ai.operations` without a configured model keeps
 *      `effectiveVisible: false` and excludes them from `/workspace-api/session` `enabledSuites`.
 */

let pg: TestPostgres | undefined;
after(async () => {
  await pg?.stop();
});

async function setupHarness(t: TestContext, engine: "sqlite" | "postgres") {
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

  const ws = await accountsServer(
    t,
    {
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "off",
      ...dbEnv,
    },
    [...installed, observer],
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

  const listMcpTools = async (headers: Headers): Promise<Set<string>> => {
    const names = new Set<string>();
    let cursor: string | undefined;
    do {
      const res = await ws.mcp("tools/list", cursor ? { cursor } : {}, headers);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const result = (res.body as { result: { tools: { name: string }[]; nextCursor?: string } }).result;
      for (const tool of result.tools) names.add(tool.name);
      cursor = result.nextCursor;
    } while (cursor);
    return names;
  };

  return { ws, okHttp, listHttpCatalog, listMcpTools, capturedEvents };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`BP93 (${engine}): Feature Suites defaults, 403 not_enabled + HTTP/MCP omission, toggle unlock, dependency cascades & P.3 model-free auto-hide`, { timeout: 180_000 }, async (t) => {
    const { ws, okHttp, listHttpCatalog, listMcpTools, capturedEvents } = await setupHarness(t, engine);

    const admin = await ws.person("admin-bp93", "owner", "default");
    await ws.database.accounts.addAdministrator("admin-bp93@example.com", Date.now());
    await ws.database.accounts.claimAdministrator("admin-bp93@example.com", "admin-bp93");
    const member = await ws.person("member-bp93", "member", "default");
    const memberAgent = await ws.app("BP93MemberBot", member, "read write");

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
    assert.equal(suiteById(listed0, "decisions.core").enabled, true);
    assert.equal(suiteById(listed0, "decisions.governance").enabled, false);
    assert.equal(suiteById(listed0, "policies").enabled, false);
    assert.equal(suiteById(listed0, "ai.assistant").enabled, true);
    assert.equal(suiteById(listed0, "ai.assistant").effectiveVisible, false, "P.3: ai.assistant auto-hidden without model");
    assert.equal(suiteById(listed0, "ai.operations").enabled, false);
    assert.equal(suiteById(listed0, "ai.operations").effectiveVisible, false);
    assert.equal(suiteById(listed0, "ai.extraction").enabled, false);
    assert.equal(suiteById(listed0, "ai.extraction").effectiveVisible, false);

    // Non-admin member refused on admin.featureSuites.{list,set}; workspace.core cannot be turned off.
    assert.equal((await ws.capability(FEATURE_SUITE_CAPABILITIES.list, {}, member)).status, 403);
    assert.equal((await ws.capability(FEATURE_SUITE_CAPABILITIES.set, { suiteId: "decisions.governance", enabled: true }, member)).status, 403);
    const lockRefused = await ws.capability(FEATURE_SUITE_CAPABILITIES.set, { suiteId: "workspace.core", enabled: false }, admin);
    assert.equal(lockRefused.status, 400);

    // 2. Default-OFF suites return 403 not_enabled AND are omitted from HTTP catalog & MCP tools/list!
    const disabledByDefault: Array<{ id: string; input: object; suite: FeatureSuiteId }> = [
      { id: "decisions.stance.list", input: { decisionId: "dec-1" }, suite: "decisions.governance" },
      { id: "authorization.decisionRights.list", input: {}, suite: "decisions.governance" },
      { id: "decisions.type.list", input: {}, suite: "decisions.governance" },
      { id: "decisions.measures.summary", input: {}, suite: "decisions.governance" },
      { id: "decisions.governance.hold.list", input: {}, suite: "decisions.governance" },
      { id: "decisions.context.completeness", input: { decisionId: "dec-1" }, suite: "decisions.governance" },
      { id: "knowledge.extraction.evidence.status", input: {}, suite: "ai.extraction" },
      { id: "decisions.extraction.inbox", input: {}, suite: "ai.extraction" },
      { id: "models.learning.datasets.decisionTraces.preview", input: {}, suite: "ai.operations" },
    ];
    const catalog0 = await listHttpCatalog(admin);
    const mcp0 = await listMcpTools(memberAgent.headers);
    for (const check of disabledByDefault) {
      assert.equal(catalog0.has(check.id), false, `${check.id} must be omitted from HTTP catalog while ${check.suite} is OFF`);
      assert.equal(mcp0.has(toolName(check.id)), false, `${check.id} must be omitted from MCP tools/list while ${check.suite} is OFF`);
      const res = await ws.capability(check.id, check.input, admin);
      assert.equal(res.status, 403, `${check.id} must return 403 while ${check.suite} is OFF`);
      const body = res.body as { code?: string; message?: string };
      assert.equal(body.code, "not_enabled");
      assert.match(body.message ?? "", /Admin › Workspace › Feature suites/);
    }
    // Core decision capabilities ARE present by default in HTTP catalog & MCP tools/list.
    assert.equal(catalog0.has("decisions.decision.create"), true);
    assert.equal(mcp0.has(toolName("decisions.decision.create")), true);
    const created = await okHttp<{ id: string }>("decisions.decision.create", {
      question: "Adopt lightweight decisions core?",
      options: [{ title: "Yes, keep defaults clean", summary: "Keep default UI lightweight" }],
    }, member);
    assert.ok(created.id);

    // 3. Turning `decisions.governance` ON immediately unlocks governance capabilities & emits event!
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

    assert.ok(
      capturedEvents.some((ev) => ev.type === featureSuitesUpdatedEvent.type && (ev.data as { suiteId?: string }).suiteId === "decisions.governance"),
      "admin.featureSuites.updated must be emitted",
    );

    const catalog1 = await listHttpCatalog(admin);
    const mcp1 = await listMcpTools(memberAgent.headers);
    for (const id of [
      "decisions.stance.list",
      "decisions.type.list",
      "decisions.context.completeness",
      "authorization.decisionRights.delegation.list",
    ]) {
      assert.equal(catalog1.has(id), true, `${id} must appear in HTTP catalog after enabling decisions.governance`);
      assert.equal(mcp1.has(toolName(id)), true, `${id} must appear in MCP tools/list after enabling decisions.governance`);
    }
    await okHttp("authorization.decisionRights.list", {}, admin);
    await okHttp("decisions.type.list", {}, admin);
    await okHttp("decisions.measures.summary", {}, admin);
    await okHttp("decisions.stance.list", { decisionId: created.id }, member);

    // 4. Model-free P.3: turning ON `ai.extraction` & `ai.operations` without a model keeps effectiveVisible = false!
    await okHttp<ResolvedFeatureSuitesState>(FEATURE_SUITE_CAPABILITIES.set, { suiteId: "ai.extraction", enabled: true }, admin);
    const withAiOps = await okHttp<ResolvedFeatureSuitesState>(FEATURE_SUITE_CAPABILITIES.set, { suiteId: "ai.operations", enabled: true }, admin);
    assert.equal(suiteById(withAiOps, "ai.extraction").enabled, true);
    assert.equal(suiteById(withAiOps, "ai.extraction").effectiveVisible, false, "P.3: ai.extraction stays hidden without a model");
    assert.equal(suiteById(withAiOps, "ai.operations").enabled, true);
    assert.equal(suiteById(withAiOps, "ai.operations").effectiveVisible, false, "P.3: ai.operations stays hidden without a model");
    assert.equal(withAiOps.enabledSuites.includes("ai.extraction"), false);
    assert.equal(withAiOps.enabledSuites.includes("ai.operations"), false);

    // 5. Dependency cascade: turning OFF `decisions.core` cascades OFF `decisions.governance` AND `ai.extraction`!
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
    const mcp2 = await listMcpTools(memberAgent.headers);
    assert.equal(catalog2.has("decisions.decision.create"), false);
    assert.equal(mcp2.has(toolName("decisions.decision.create")), false);
    assert.equal(catalog2.has("decisions.stance.list"), false);
    assert.equal(catalog2.has("knowledge.extraction.evidence.status"), false);
    const coreOffRes = await ws.capability("decisions.decision.create", { question: "Should fail" }, member);
    assert.equal(coreOffRes.status, 403);
    assert.equal((coreOffRes.body as { code?: string }).code, "not_enabled");

    // 6. Turning `decisions.governance` ON while `decisions.core` is OFF auto-enables `decisions.core`!
    const autoCore = await okHttp<ResolvedFeatureSuitesState>(
      FEATURE_SUITE_CAPABILITIES.set,
      { suiteId: "decisions.governance", enabled: true },
      admin,
    );
    assert.equal(suiteById(autoCore, "decisions.core").enabled, true);
    assert.equal(suiteById(autoCore, "decisions.governance").enabled, true);
    assert.deepEqual(new Set(autoCore.changedSuites), new Set(["decisions.core", "decisions.governance"]));
  });
}
