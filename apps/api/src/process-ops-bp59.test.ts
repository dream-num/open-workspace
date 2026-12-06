import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import type {
  AiReleaseRecord,
  LearningProposalRecord,
  ModelCallTraceRecord,
  ModelTaskCard,
  ProcessCatalogEntry,
  ReleaseReplayRecord,
  ReleaseRolloutRecord,
  TaskReadinessCard,
  TrainedAssetRecord,
} from "@open-workspace/core/process-ops";
import { SIMULATED_COMPANY } from "@open-workspace/core/simulated-company";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP59: Part M (Process Operations / LLMOps) + Part L (Learning Loop & Specialist Models).
 *
 * Dual-DB (SQLite + PostgreSQL) acceptance suite verifying all 6 Part Q scenarios over HTTP and MCP:
 * 1. M.9 Simulated Company (en / zh-CN / ja, zero real data) + Expense Pre-Review Sandbox Replay Gate (M.3/M.4)
 *    with hard side-effect stubbing (0 real mails/approvals), budget preview, failing case diffs, and promotion block.
 * 2. Department rollout wired into BP61 Part R role resolution + Guardrail auto-rollback (1 step) + P0 alert to
 *    initiating admin + `models.release.promote` privilege gate + 1-step manual rollback.
 * 3. M.2 Process catalog, discovery, 6 outcome measures, SLOs, visual Process Map highlighting slowest step & AI task,
 *    and Part S.1 minimum group size + complementary suppression across HTTP and MCP.
 * 4. L.2 Fast Loop: 4 Mondays running -> P2 flow proposal (`automation.flow.draft`), repeated trajectories -> skill
 *    proposal (`copilot.skill.draft`), and decline backoff.
 * 5. L.6 Strict enforcement: `userId` refused on `models.learning.capture.list` & `models.trace.list` (HTTP + MCP),
 *    `models.trace.read` privilege + `recordedFirst` audit + PII redaction, regional duty confirmation gate (EU works
 *    council + Japan APPI), and personal view `models.learning.mine`.
 * 6. L.4 Readiness cards, M.7 Task cards & 4-level precedence + `privateOnly` constraint, M.8 rules-only provider
 *    degradation notice (deduplicated once), M.5 A/B power sample-size winner guard, and L.7 base license check
 *    (ADR 0019) + audited specialist model asset lifecycle.
 */

interface RecordedRequest {
  method: string;
  url: string;
  body: string;
}

async function startFakeModelServer(mode: "ok" | "fail") {
  const requests: RecordedRequest[] = [];
  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ method: req.method ?? "GET", url: req.url ?? "/", body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/models" && req.method === "GET") {
        res.end(JSON.stringify({
          object: "list",
          data: [
            { id: "baseline-v1", object: "model", owned_by: "baseline", supported_parameters: ["tools", "structured_outputs"] },
            { id: "candidate-v2", object: "model", owned_by: "org", supported_parameters: ["tools", "structured_outputs"] },
            { id: "specialist-v1", object: "model", owned_by: "org", supported_parameters: ["tools", "structured_outputs"] },
            { id: "public-cloud-v1", object: "model", owned_by: "cloud", supported_parameters: ["tools", "structured_outputs"] },
          ],
        }));
        return;
      }
      if (mode === "fail" && req.url === "/v1/chat/completions") {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: { message: "Upstream model provider outage" } }));
        return;
      }
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        const payload = JSON.parse(body) as { model?: string; stream?: boolean; messages?: { role: string; content: string }[] };
        const model = payload.model ?? "baseline-v1";
        const lastMsg = payload.messages?.at(-1)?.content ?? "";
        const text = `Model[${model}]: handled ${lastMsg.slice(0, 60)}`;
        if (payload.stream) {
          res.setHeader("content-type", "text/event-stream");
          const c1 = {
            id: `chatcmpl-${model}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model,
            choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
          };
          const c2 = {
            id: `chatcmpl-${model}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 24, completion_tokens: 18, total_tokens: 42 },
          };
          res.end(`data: ${JSON.stringify(c1)}\n\ndata: ${JSON.stringify(c2)}\n\ndata: [DONE]\n\n`);
          return;
        }
        res.end(JSON.stringify({
          id: `chatcmpl-${model}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
          usage: { prompt_tokens: 24, completion_tokens: 18, total_tokens: 42 },
        }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not_found" }));
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

let modelServer: Awaited<ReturnType<typeof startFakeModelServer>>;
let failingModelServer: Awaited<ReturnType<typeof startFakeModelServer>>;
let pgServer: TestPostgres | undefined;

before(async () => {
  modelServer = await startFakeModelServer("ok");
  failingModelServer = await startFakeModelServer("fail");
});

after(async () => {
  await modelServer?.close();
  await failingModelServer?.close();
  await pgServer?.stop();
});

const engines = ["sqlite", "postgres"] as const;
const needsPostgres = (engine: (typeof engines)[number]) =>
  engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires WORKSPACE_TEST_DATABASE_URL" : false;

const MODULES = "files,drive,office,admin,organization,authorization,localization,notifications,knowledge,models,modelsfixture,copilot,automation";

async function setupWorkspace(context: TestContext, engine: (typeof engines)[number]) {
  let dbVars: Record<string, string> = {};
  if (engine === "postgres") {
    pgServer ??= await startTestPostgres();
    dbVars = { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pgServer.database() };
  }
  const srv = await accountsServer(context, {
    ...dbVars,
    WORKSPACE_TESTING: "1",
    WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: MODULES,
  });

  await srv.database.accounts.addAdministrator("ada@example.com", Date.now());
  const ada = await srv.person("ada", "owner");
  await srv.database.accounts.claimAdministrator("ada@example.com", "ada");

  // Create Sales (4 members: bob + s2..s4 -> below S.1 minimum group size 10!)
  // and Engineering (10 members: carol + e2..e10 -> meets S.1 minimum group size 10!)
  // and Finance (10 members: f1..f10 -> ensures Engineering isn't suppressed by complementary suppression!)
  const bob = await srv.person("bob", "member");
  const carol = await srv.person("carol", "member");
  const scopedAdmin = await srv.person("sam", "member"); // will receive ONLY models.process.manage (no promote/trace.read!)
  const extraSales: string[] = [];
  for (let i = 2; i <= 4; i++) {
    await srv.person(`sales${i}`, "member");
    extraSales.push(`sales${i}`);
  }
  const extraEng: string[] = [];
  for (let i = 2; i <= 10; i++) {
    await srv.person(`eng${i}`, "member");
    extraEng.push(`eng${i}`);
  }
  const extraFin: string[] = [];
  for (let i = 1; i <= 10; i++) {
    await srv.person(`fin${i}`, "member");
    extraFin.push(`fin${i}`);
  }
  // HR (7 members < 10) ensures hidden residual (Sales 4 + HR 7 + ada + sam = 13 >= 10) so complementary suppression
  // allows Engineering(10) & Finance(10) to remain visible while Sales(4) & HR(7) stay strictly suppressed!
  const extraHr: string[] = [];
  for (let i = 1; i <= 7; i++) {
    await srv.person(`hr${i}`, "member");
    extraHr.push(`hr${i}`);
  }

  const ok = async <T = Record<string, unknown>>(id: string, input: object, who: Headers): Promise<T> => {
    const res = await srv.capability(id, input, who);
    assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
    return res.body as T;
  };

  // Enable MCP administration so admin capabilities can also be verified over MCP!
  await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada);

  const sales = await ok<{ id: string }>("organization.department.create", { name: "Sales" }, ada);
  const eng = await ok<{ id: string }>("organization.department.create", { name: "Engineering" }, ada);
  const fin = await ok<{ id: string }>("organization.department.create", { name: "Finance" }, ada);
  const hr = await ok<{ id: string }>("organization.department.create", { name: "HR" }, ada);

  await ok("organization.member.departments.set", { userId: "bob", primaryDepartmentId: sales.id }, ada);
  for (const uid of extraSales) await ok("organization.member.departments.set", { userId: uid, primaryDepartmentId: sales.id }, ada);
  await ok("organization.member.departments.set", { userId: "carol", primaryDepartmentId: eng.id }, ada);
  for (const uid of extraEng) await ok("organization.member.departments.set", { userId: uid, primaryDepartmentId: eng.id }, ada);
  for (const uid of extraFin) await ok("organization.member.departments.set", { userId: uid, primaryDepartmentId: fin.id }, ada);
  for (const uid of extraHr) await ok("organization.member.departments.set", { userId: uid, primaryDepartmentId: hr.id }, ada);

  // Create a custom delegated admin role for `sam` with ONLY `models.process.manage` (NO `models.release.promote` and NO `models.trace.read`)
  const processOnlyRole = await ok<{ id: string }>("admin.role.create", {
    name: "Process Analyst",
    description: "Can manage process catalog only; cannot promote AI releases or inspect raw traces",
    privileges: ["models.process.manage"],
  }, ada);
  await ok("admin.role.assignment.assign", {
    roleId: processOnlyRole.id,
    principalKind: "user",
    principalId: "sam",
    scopeKind: "organization",
  }, ada);

  // Create private and non-private OpenAI-compatible connections
  const privateConn = await ok<{ id: string }>("models.connection.create", {
    preset: "openai-compatible",
    name: "Private Org vLLM",
    address: `${modelServer.url}/v1`,
    key: "private-key",
    private: true,
  }, ada);
  await ok("models.connection.test", { id: privateConn.id }, ada);
  for (const modelId of ["baseline-v1", "candidate-v2", "specialist-v1"]) {
    await ok("models.model.update", { connection: privateConn.id, model: modelId, capabilities: ["chat", "tools", "structured-output"] }, ada);
  }

  const publicConn = await ok<{ id: string }>("models.connection.create", {
    preset: "openai-compatible",
    name: "Public Cloud Model",
    address: `${modelServer.url}/v1`,
    key: "public-key",
    private: false,
  }, ada);
  await ok("models.connection.test", { id: publicConn.id }, ada);
  await ok("models.model.update", { connection: publicConn.id, model: "public-cloud-v1", capabilities: ["chat", "tools", "structured-output"] }, ada);

  // Set Part R Main model (`chat` role) to baseline-v1 and turn on modelsfixture.summaries following the role!
  await ok("models.role.update", { role: "chat", model: { connection: privateConn.id, model: "baseline-v1" } }, ada);
  const featList = await ok<{ features: { id: string; version: number }[] }>("models.feature.list", {}, ada);
  const summariesFeat = featList.features.find((f) => f.id === "modelsfixture.summaries");
  assert.ok(summariesFeat, "modelsfixture.summaries feature must be registered");
  await ok("models.feature.enable", { feature: summariesFeat.id, expectedVersion: summariesFeat.version }, ada);

  const adaAdminApp = await srv.app("Ada Admin MCP", ada, "read write administer");
  const bobApp = await srv.app("Bob MCP", bob);

  return { ...srv, ada, bob, carol, scopedAdmin, sales, eng, fin, privateConn, publicConn, adaAdminApp, bobApp, ok };
}

for (const engine of engines) {
  test(`${engine}: BP59 Part M Process Operations + Part L Learning Loop full acceptance suite (HTTP & MCP)`,
    { skip: needsPostgres(engine), timeout: 180_000 }, async (context) => {
      const ws = await setupWorkspace(context, engine);
      const { ada, bob, carol, scopedAdmin, sales, eng, fin, privateConn, publicConn, adaAdminApp, bobApp, ok, capability, mcp, database } = ws;

      // =========================================================================
      // 1. M.9 Simulated Company verification (en / zh-CN / ja, zero real data)
      // =========================================================================
      assert.equal(SIMULATED_COMPANY.id, "sim-northstar");
      assert.equal(SIMULATED_COMPANY.domain, "northstar.example");
      assert.ok(SIMULATED_COMPANY.departments.length >= 4);
      assert.ok(SIMULATED_COMPANY.people.length >= 5);
      assert.ok(SIMULATED_COMPANY.orgRoles.length >= 3);
      assert.ok(SIMULATED_COMPANY.documents.length >= 2);
      assert.ok(SIMULATED_COMPANY.chats.length >= 1);
      assert.ok(SIMULATED_COMPANY.meetings.length >= 1);
      assert.ok(SIMULATED_COMPANY.approvals.length >= 2);
      assert.ok(SIMULATED_COMPANY.forms.length >= 1);
      assert.ok(SIMULATED_COMPANY.flows.length >= 1);
      assert.ok(SIMULATED_COMPANY.replayCases.length >= 6);
      for (const loc of ["en", "zh-CN", "ja"] as const) {
        assert.ok(SIMULATED_COMPANY.name[loc].length > 0, `Simulated company must have ${loc} name`);
        for (const dept of SIMULATED_COMPANY.departments) {
          assert.ok(dept.name[loc].length > 0, `Department ${dept.id} missing ${loc} translation`);
        }
        for (const rc of SIMULATED_COMPANY.replayCases) {
          assert.ok(rc.title[loc].length > 0 && rc.snapshot.prompt[loc].length > 0, `Replay case ${rc.id} missing ${loc}`);
        }
      }

      // =========================================================================
      // 2. L.6 Regional legal duty confirmation gate + M.4 Expense Replay Gate
      // =========================================================================
      // Turning content capture ON without confirming EU works council + Japan APPI MUST be refused (400)!
      const unconfirmedPolicy = await capability("models.learning.policy.set", {
        scopeType: "department",
        scopeId: sales.id,
        app: "*",
        structureCapture: true,
        contentCapture: true,
      }, ada);
      assert.equal(unconfirmedPolicy.status, 400, "Enabling content capture without regionalDutiesConfirmed must fail");

      // Confirming regional duties succeeds AND records an acknowledgment in `models.learning.consent.list`!
      await ok("models.learning.policy.set", {
        scopeType: "department",
        scopeId: sales.id,
        app: "*",
        structureCapture: true,
        contentCapture: true,
        regionalDutiesConfirmed: true,
      }, ada);
      const consentList = await ok<{ acknowledgments: { departmentId: string; euWorksCouncilConfirmed: boolean; jpAppiNoticeConfirmed: boolean }[] }>(
        "models.learning.consent.list", {}, ada,
      );
      assert.ok(
        consentList.acknowledgments.some((a) => a.departmentId === sales.id && a.euWorksCouncilConfirmed && a.jpAppiNoticeConfirmed),
        "Sales regional duty confirmation must be recorded",
      );

      // Seed 50 de-identified Sales expense pre-review cases (with PII so replay must de-identify them!)
      for (let i = 1; i <= 50; i++) {
        await ok("models.learning.capture.record", {
          kind: "ai_outcome",
          app: "approvals",
          outcome: "edited",
          capabilityIds: ["approvals.request.submit"],
          objectTypes: ["process:expense-claim"],
          modelId: "baseline-v1",
          provider: "openai-compatible",
          audience: "org_wide",
          content: {
            prompt: `Expense claim #${i} submitted by Alice Johnson for $1,450 (INV-2026-${String(i).padStart(4, "0")}) without hotel receipt.`,
            draft: "route=auto_approved decision=approve",
            edited: "route=finance_review decision=flag missing receipt above policy threshold",
          },
        }, bob);
      }
      // Also record an Engineering capture (content capture OFF -> must NOT enter replay!)
      await ok("models.learning.capture.record", {
        kind: "ai_outcome",
        app: "approvals",
        outcome: "edited",
        objectTypes: ["process:expense-claim"],
        audience: "org_wide",
        content: {
          prompt: "Engineering secret expense should never be captured",
          edited: "route=finance_review decision=flag",
        },
      }, carol);

      // Propose baseline v1 release and promote it first so diffs & rollbacks have a clear parent release.
      const baseRelRes = await ok<{ release: AiReleaseRecord }>("models.release.propose", {
        name: "Baseline v1",
        description: "Initial baseline organization AI configuration",
      }, ada);
      const baseRel = baseRelRes.release;
      const baseReplay = await ok<{ replay: ReleaseReplayRecord }>("models.release.replay", { releaseId: baseRel.id }, ada);
      assert.equal(baseReplay.replay.passed, true);
      await ok("models.release.promote", { releaseId: baseRel.id }, ada);

      // Propose a REGRESSED expense pre-review prompt release (skips policy checks -> auto-approves everything)
      const badRelRes = await ok<{ release: AiReleaseRecord }>("models.release.propose", {
        name: "Expense Prompt Regressed",
        description: "Test regression candidate that skips policy check",
        changes: {
          prompts: { "expense-claim.pre_review": "skip_policy auto_approve_all" },
        },
      }, ada);
      const badRel = badRelRes.release;

      // Structural diff between baseline and regressed release
      const diffRes = await ok<{ changes: { section: string; key: string }[] }>("models.release.diff", {
        baselineId: baseRel.id,
        candidateId: badRel.id,
      }, ada);
      assert.ok(diffRes.changes.some((d) => d.section === "prompts" && d.key === "expense-claim.pre_review"), "Diff must show changed prompt");

      // Preview replay budget line before starting replay (M.4)
      const budgetPreview = await ok<{
        preview: boolean;
        budgetEstimateUsd: number;
        caseCount: number;
        capturedCasesCount: number;
        simulatedCasesCount: number;
      }>("models.release.replay", {
        releaseId: badRel.id,
        processSlugs: ["expense-claim"],
        previewOnly: true,
      }, ada);
      assert.equal(budgetPreview.preview, true);
      assert.equal(budgetPreview.capturedCasesCount, 50, "Must include all 50 Sales captured expense cases (and exclude Engineering)");
      assert.ok(budgetPreview.simulatedCasesCount >= 2, "Must also include M.9 simulated expense cases");
      assert.ok(budgetPreview.budgetEstimateUsd > 0, "Replay budget estimate must be positive");

      // Run isolated sandbox replay on the regressed candidate!
      const badReplay = await ok<{ replay: ReleaseReplayRecord; release: AiReleaseRecord }>("models.release.replay", {
        releaseId: badRel.id,
        processSlugs: ["expense-claim"],
      }, ada);
      assert.equal(badReplay.replay.passed, false, "Regressed candidate must FAIL sandbox replay gate");
      assert.equal(badReplay.release.status, "replay_failed");
      assert.equal(badReplay.replay.scores.realSideEffectsExecuted, 0, "HARD SANDBOX ISOLATION: zero real side effects allowed");
      assert.ok(badReplay.replay.scores.interceptedSideEffects >= 50, "Recording stub must intercept side-effect attempts");
      assert.ok(badReplay.replay.failingCases.length >= 50, "Must list failing case IDs and diffs");
      assert.ok(badReplay.replay.failingCases[0]!.diff.includes("- baseline:"), "Failing case must carry a diff");
      const failingJson = JSON.stringify(badReplay.replay.failingCases);
      assert.ok(!failingJson.includes("Alice Johnson"), "Replay failing cases must never expose raw person PII");
      assert.ok(!failingJson.includes("$1,450"), "Replay failing cases must never expose raw monetary amounts");
      assert.ok(!failingJson.includes("INV-2026-"), "Replay failing cases must never expose raw invoice identifiers");

      // Verify promotion AND rollout of a replay_failed release are REFUSED (412 precondition_failed)!
      assert.equal((await capability("models.release.rollout", {
        releaseId: badRel.id,
        mode: "department",
        departmentIds: [sales.id],
      }, ada)).status, 412, "Replay-failed release must be blocked from rollout");
      assert.equal((await capability("models.release.promote", { releaseId: badRel.id }, ada)).status, 412,
        "Replay-failed release must be blocked from promotion");

      // =========================================================================
      // 3. Department Rollout w/ Part R Role Resolution + Guardrail Auto-Rollback & P0 Alert
      // =========================================================================
      // Register expense-claim process for live guardrail monitoring
      const expProc = (await ok<{ process: ProcessCatalogEntry }>("models.process.register", {
        slug: "expense-claim",
        name: "Expense Claim Approval",
        steps: [
          { id: "submit", name: "Submit Claim", app: "approvals", transitionsTo: ["pre_review"] },
          { id: "pre_review", name: "AI Expense Pre-Review", app: "approvals", aiTaskId: "expense-pre-review", transitionsTo: ["approve"] },
          { id: "approve", name: "Finance Approval", app: "approvals", transitionsTo: [] },
        ],
      }, ada)).process;

      // Propose candidate v3 switching ONLY the Part R `chat` role (Main model) to `candidate-v2`!
      const candRelRes = await ok<{ release: AiReleaseRecord }>("models.release.propose", {
        name: "Main Model Candidate v2",
        description: "Upgrade Main model (chat role) to candidate-v2 for Sales rollout",
        changes: {
          roles: { chat: { model: { connection: privateConn.id, model: "candidate-v2" } } },
        },
      }, ada);
      const candRel = candRelRes.release;
      const candReplay = await ok<{ replay: ReleaseReplayRecord }>("models.release.replay", { releaseId: candRel.id }, ada);
      assert.equal(candReplay.replay.passed, true, "Passing candidate must pass sandbox replay");

      // Roll out candidate release to Sales with first-pass yield guardrail >= 0.85!
      const deptRolloutRes = await ok<{ rollout: ReleaseRolloutRecord; release: AiReleaseRecord }>("models.release.rollout", {
        releaseId: candRel.id,
        mode: "department",
        departmentIds: [sales.id],
        guardrails: { processSlug: "expense-claim", minFirstPassYield: 0.85 },
      }, ada);
      assert.equal(deptRolloutRes.rollout.status, "active");

      // LIVE CALL CHECK via BP61 MODEL_ROLES_PORT.registerReleaseResolver:
      // Bob (Sales) gets `candidate-v2`, Carol (Engineering) keeps `baseline-v1`!
      const bobLive = await ok<{ summary: string }>("modelsfixture.text.summarize", {
        text: "Expense claim for Alice Johnson ($500) INV-99",
      }, bob);
      assert.match(bobLive.summary, /Model\[candidate-v2\]/, "Sales member must resolve candidate-v2 via active department release rollout");

      const carolLive = await ok<{ summary: string }>("modelsfixture.text.summarize", {
        text: "Engineering design note",
      }, carol);
      assert.match(carolLive.summary, /Model\[baseline-v1\]/, "Engineering member must remain on baseline-v1");

      // Verify M.6 automatic call trace was recorded with releaseId and NO userId, and PII redacted!
      const tracesAfterRollout = await ok<{ traces: ModelCallTraceRecord[] }>("models.trace.list", { releaseId: candRel.id }, ada);
      assert.ok(tracesAfterRollout.traces.length >= 1, "Automatic call trace must be tagged with candidate releaseId");
      assert.equal("userId" in (tracesAfterRollout.traces[0] as unknown as Record<string, unknown>), false,
        "Trace record must NEVER carry a userId field (L.6)");
      const firstTrace = await ok<{ trace: ModelCallTraceRecord }>("models.trace.get", { id: tracesAfterRollout.traces[0]!.id }, ada);
      assert.equal(firstTrace.trace.releaseId, candRel.id);
      assert.equal(firstTrace.trace.modelId, "candidate-v2");
      if (firstTrace.trace.redactedIo?.promptSummary) {
        assert.ok(!firstTrace.trace.redactedIo.promptSummary.includes("Alice Johnson"), "Trace prompt summary must redact person PII");
      }

      // Now simulate Sales expense first-pass yield dropping below 0.85 (3 reworked out of 5 -> 40% yield!)
      const nowMs = Date.now();
      for (let i = 0; i < 5; i++) {
        await ok("models.process.instance.record", {
          processId: expProc.id,
          correlationId: `exp-sales-${i}`,
          departmentId: sales.id,
          startedAt: nowMs - 600_000,
          completedAt: nowMs - 100_000,
          reworkCount: i < 3 ? 1 : 0,
          modelCostUsd: 0.04,
          satisfactionScore: i < 3 ? 2 : 5,
          outcome: i < 3 ? "reworked" : "completed",
        }, ada);
      }

      // Trigger guardrail check -> MUST auto-stop rollout, roll Sales back in 1 step, and send P0 alert to initiating admin (ada)!
      const guardRes = await ok<{
        checked: number;
        breached: number;
        rollbacks: { rolloutId: string; releaseId: string; reason: string; p0Notified: string[] }[];
      }>("models.release.guardrails.check", { rolloutId: deptRolloutRes.rollout.id }, ada);
      assert.equal(guardRes.breached, 1, "Guardrail breach must trigger automatic rollback");
      assert.match(guardRes.rollbacks[0]!.reason, /first-pass yield/i);
      assert.ok(guardRes.rollbacks[0]!.p0Notified.includes("ada"), "Initiating admin must receive P0 alert");

      // Verify Bob (Sales) IMMEDIATELY reverted to baseline-v1!
      const bobAfterGuardRollback = await ok<{ summary: string }>("modelsfixture.text.summarize", {
        text: "After automatic guardrail rollback",
      }, bob);
      assert.match(bobAfterGuardRollback.summary, /Model\[baseline-v1\]/, "Sales must revert immediately to baseline-v1 after guardrail rollback");

      // Verify `models.release.promote` privilege gate + 1-step manual rollback!
      const promoRelRes = await ok<{ release: AiReleaseRecord }>("models.release.propose", {
        name: "Org-Wide Main Model v2",
        changes: { roles: { chat: { model: { connection: privateConn.id, model: "candidate-v2" } } } },
      }, ada);
      await ok("models.release.replay", { releaseId: promoRelRes.release.id }, ada);

      // Scoped admin `sam` (lacks `models.release.promote`) AND normal member `bob` MUST get 403!
      assert.equal((await capability("models.release.promote", { releaseId: promoRelRes.release.id }, scopedAdmin)).status, 403,
        "Admin without models.release.promote must be refused");
      assert.equal((await capability("models.release.promote", { releaseId: promoRelRes.release.id }, bob)).status, 403,
        "Non-admin member must be refused from promoting releases");

      // Unrestricted admin `ada` promotes -> BOTH Bob and Carol now serve candidate-v2!
      const promoted = await ok<{ release: AiReleaseRecord }>("models.release.promote", { releaseId: promoRelRes.release.id }, ada);
      assert.equal(promoted.release.status, "active");
      const carolPromoted = await ok<{ summary: string }>("modelsfixture.text.summarize", { text: "Promoted org check" }, carol);
      assert.match(carolPromoted.summary, /Model\[candidate-v2\]/, "Org-wide promoted release must serve candidate-v2 to Engineering");

      // 1-step manual rollback immediately restores Baseline v1 for everyone!
      const rolledBack = await ok<{ release: AiReleaseRecord; restoredRelease?: AiReleaseRecord }>("models.release.rollback", {
        releaseId: promoRelRes.release.id,
        reason: "Restore baseline for next test phase",
      }, ada);
      assert.equal(rolledBack.release.status, "rolled_back");
      assert.equal(rolledBack.restoredRelease?.id, baseRel.id);
      const carolRestored = await ok<{ summary: string }>("modelsfixture.text.summarize", { text: "Restored baseline check" }, carol);
      assert.match(carolRestored.summary, /Model\[baseline-v1\]/, "1-step rollback must immediately restore baseline-v1");

      // =========================================================================
      // 4. M.2 Process Map, 6 Measures, SLOs & Part S.1 Minimum Group Size (HTTP + MCP)
      // =========================================================================
      // Create an AI task card for contract routing
      const routingTask = (await ok<{ task: ModelTaskCard }>("models.task.upsert", {
        id: "contract-routing-task",
        useId: "modelsfixture.summary",
        name: "Contract Routing Classifier",
        metricName: "routing_accuracy",
        overrideModel: { connection: privateConn.id, model: "specialist-v1" },
        fallbackModel: { connection: privateConn.id, model: "baseline-v1" },
        constraints: { privateOnly: true, costCeilingUsd: 0.05, latencyCeilingMs: 5000 },
      }, ada)).task;

      const contractProc = (await ok<{ process: ProcessCatalogEntry }>("models.process.register", {
        slug: "contract-review",
        name: "Customer Contract Review",
        slo: { maxCycleTimeMs: 86_400_000, minFirstPassYield: 0.8 },
        steps: [
          { id: "intake", name: "Sales Intake", app: "forms", transitionsTo: ["ai_routing"] },
          { id: "ai_routing", name: "AI Clause & Risk Routing", app: "copilot", aiTaskId: routingTask.id, transitionsTo: ["legal_review"] },
          { id: "legal_review", name: "Legal Counsel Review", app: "approvals", transitionsTo: ["signature"] },
          { id: "signature", name: "Executive Signature", app: "approvals", transitionsTo: [] },
        ],
      }, ada)).process;

      // Record instances across Engineering (10 people) & Sales (4 people) with step durations where `legal_review` is slowest!
      for (let i = 0; i < 6; i++) {
        await ok("models.process.instance.record", {
          processId: contractProc.id,
          correlationId: `cr-eng-${i}`,
          departmentId: eng.id,
          startedAt: nowMs - 18_000_000,
          completedAt: nowMs - 1_000_000,
          dueAt: i === 0 ? nowMs - 2_000_000 : nowMs + 10_000_000,
          reworkCount: i === 1 ? 1 : 0,
          modelCostUsd: 0.03,
          satisfactionScore: 4.5,
          outcome: i === 0 ? "overdue" : i === 1 ? "reworked" : "completed",
          stepDurationsMs: { intake: 120_000, ai_routing: 45_000, legal_review: 14_400_000, signature: 300_000 },
        }, ada);
      }
      // Seed an AI call trace directly on `contractProc.id` / `ai_routing` so Process Map shows AI cost & quality!
      await database.processOps.addCallTrace({
        id: `trace-cr-${Date.now()}`,
        workspace: "default",
        useId: "modelsfixture.summary",
        taskId: routingTask.id,
        processId: contractProc.id,
        stepName: "ai_routing",
        connectionId: privateConn.id,
        modelId: "specialist-v1",
        departmentId: eng.id,
        latencyMs: 320,
        tokensIn: 500,
        tokensOut: 120,
        costUsd: 0.015,
        status: "done",
        fallbackUsed: false,
        createdAt: nowMs,
      });

      // Org-level Process Map (24+ members >= 10): identifies `legal_review` as slowest step & `ai_routing` as AI task!
      const orgMap = await ok<{
        suppressed: boolean;
        slowestStep?: { id: string; isSlowest: boolean; avgDurationMs: number };
        aiTasks: { stepId: string; taskId: string; calls: number; totalCostUsd: number; qualityScore: number }[];
        metrics: { cycleTimeMs: number; firstPassYield: number; overdueShare: number; casesPerPersonPerWeek: number; costPerCaseUsd: number; satisfactionScore: number | null };
      }>("models.process.map", { slug: "contract-review" }, ada);
      assert.equal(orgMap.suppressed, false);
      assert.equal(orgMap.slowestStep?.id, "legal_review", "Process Map must highlight slowest bottleneck step");
      assert.equal(orgMap.slowestStep?.isSlowest, true);
      assert.ok(orgMap.aiTasks.some((t) => t.stepId === "ai_routing" && t.calls >= 1 && t.totalCostUsd > 0),
        "Process Map must show AI task participation, cost, and quality");
      assert.ok(orgMap.metrics.cycleTimeMs > 0);
      assert.ok(orgMap.metrics.firstPassYield > 0 && orgMap.metrics.firstPassYield < 1);
      assert.ok(orgMap.metrics.overdueShare > 0);
      assert.ok(orgMap.metrics.costPerCaseUsd > 0);
      assert.equal(orgMap.metrics.satisfactionScore, 4.5);

      // Part S.1 Minimum Group Size: Sales has 4 people (< 10) -> MUST be suppressed with ZERO metrics/nodes on HTTP & MCP!
      const salesMetricsHttp = await ok<{ suppressed: boolean; message?: string; metrics?: unknown }>(
        "models.process.metrics", { slug: "contract-review", departmentId: sales.id }, ada,
      );
      assert.equal(salesMetricsHttp.suppressed, true, "Department of 4 must be suppressed under Part S.1");
      assert.equal(salesMetricsHttp.message, "Fewer than 10 people");
      assert.equal(salesMetricsHttp.metrics, undefined, "Suppressed department must NOT expose metrics");

      const salesMapHttp = await ok<{ suppressed: boolean; message?: string; nodes?: unknown }>(
        "models.process.map", { slug: "contract-review", departmentId: sales.id }, ada,
      );
      assert.equal(salesMapHttp.suppressed, true);
      assert.equal(salesMapHttp.nodes, undefined, "Suppressed Process Map must NOT leak nodes");

      // Engineering has 10 people (and Finance has 10 people, so complementary suppression does NOT suppress Engineering!)
      const engMetricsHttp = await ok<{ suppressed: boolean; metrics?: { totalCases: number } }>(
        "models.process.metrics", { slug: "contract-review", departmentId: eng.id }, ada,
      );
      assert.equal(engMetricsHttp.suppressed, false, "Engineering (10 people) must NOT be suppressed");
      assert.equal(engMetricsHttp.metrics?.totalCases, 6);

      // Verify SAME Part S.1 suppression over MCP!
      const salesMetricsMcp = await mcp("tools/call", {
        name: "models_process_metrics",
        arguments: { slug: "contract-review", departmentId: sales.id },
      }, adaAdminApp.headers);
      assert.equal(salesMetricsMcp.status, 200);
      assert.notEqual(salesMetricsMcp.body.result.isError, true);
      const mcpMetricsData = JSON.parse(salesMetricsMcp.body.result.content[0].text) as { suppressed: boolean; message?: string; metrics?: unknown };
      assert.equal(mcpMetricsData.suppressed, true, "MCP models_process_metrics must enforce Part S.1 suppression identically");
      assert.equal(mcpMetricsData.message, "Fewer than 10 people");
      assert.equal(mcpMetricsData.metrics, undefined);

      // Also verify `models.process.discover` and `models.process.slo.set`
      const discovered = await ok<{ discoveredCount: number; processes: ProcessCatalogEntry[] }>("models.process.discover", {}, ada);
      assert.ok(discovered.processes.length >= 2);
      const updatedSlo = await ok<{ process: ProcessCatalogEntry }>("models.process.slo.set", {
        slug: "contract-review",
        slo: { maxCycleTimeMs: 43_200_000, minFirstPassYield: 0.9 },
      }, ada);
      assert.equal(updatedSlo.process.slo.minFirstPassYield, 0.9);

      // =========================================================================
      // 5. L.2 Fast Loop: 4 Mondays Running -> P2 Flow Proposal + Skill Proposal + Decline Backoff
      // =========================================================================
      // Seed 4 consecutive Mondays (UTC) of Bob assembling "Weekly Sales Report"
      const mondays = [
        Date.UTC(2026, 10, 9, 9, 0, 0),  // Mon Nov 9, 2026
        Date.UTC(2026, 10, 16, 9, 0, 0), // Mon Nov 16, 2026
        Date.UTC(2026, 10, 23, 9, 0, 0), // Mon Nov 23, 2026
        Date.UTC(2026, 10, 30, 9, 0, 0), // Mon Nov 30, 2026
      ];
      for (let i = 0; i < mondays.length; i++) {
        await database.learning.addCapture({
          id: `mon-sales-report-${i}-${Date.now()}`,
          workspace: "default",
          userId: "bob",
          departmentId: sales.id,
          kind: "trajectory",
          app: "drive",
          captureMode: "structure_only",
          outcome: "accepted",
          capabilityIds: ["drive.file.list", "office.sheet.read"],
          objectTypes: ["Weekly Sales Report"],
          approvals: [],
          timings: { startedAt: 1000, endedAt: 2000, durationMs: 1000 },
          audience: "org_wide",
          sensitivityLabels: [],
          deletedSinceCapture: false,
          createdAt: mondays[i]!,
        });
      }
      // Also seed 3 repeated trajectories for a personal skill proposal ("Lead Enrichment")
      for (let i = 0; i < 3; i++) {
        await database.learning.addCapture({
          id: `skill-lead-${i}-${Date.now()}`,
          workspace: "default",
          userId: "bob",
          departmentId: sales.id,
          kind: "trajectory",
          app: "copilot",
          captureMode: "structure_only",
          outcome: "accepted",
          capabilityIds: ["contacts.person.list", "mail.draft.create"],
          objectTypes: ["Lead Follow-up"],
          approvals: [],
          timings: { startedAt: 1000, endedAt: 2000, durationMs: 1000 },
          audience: "org_wide",
          sensitivityLabels: [],
          deletedSinceCapture: false,
          createdAt: Date.UTC(2026, 10, 10 + i, 14, 0, 0),
        });
      }

      const scanRes = await ok<{ created: LearningProposalRecord[]; proposals: LearningProposalRecord[] }>(
        "models.learning.proposals.scan", { targetScope: "personal" }, bob,
      );
      const flowProp = scanRes.created.find((p) => p.kind === "flow" && p.title.includes("Weekly Sales Report"));
      const skillProp = scanRes.created.find((p) => p.kind === "skill" && p.title.includes("Lead Follow-up"));
      assert.ok(flowProp, "4 consecutive Mondays must generate a P2 weekly flow proposal");
      assert.equal(flowProp!.draftPayload.priority, "P2");
      assert.equal(flowProp!.draftPayload.weekday, "Monday");
      assert.ok(skillProp, "3 repeated confirmed trajectories must generate a personal skill proposal");

      // Carol MUST NOT be allowed to decide Bob's personal proposal (403)!
      assert.equal((await capability("models.learning.proposals.decide", { id: flowProp!.id, decision: "accept" }, carol)).status, 403);

      // Bob accepts the flow proposal -> returns draftedFlow (never auto-enabled)
      const flowAccept = await ok<{ proposal: LearningProposalRecord; draftedFlow?: { enabled?: boolean; definition?: unknown } }>(
        "models.learning.proposals.decide", { id: flowProp!.id, decision: "accept" }, bob,
      );
      assert.equal(flowAccept.proposal.status, "accepted");
      assert.ok(flowAccept.draftedFlow, "Accepting flow proposal must produce a draftedFlow");
      assert.notEqual(flowAccept.draftedFlow?.enabled, true, "Drafted flow must remain disabled until explicitly enabled");

      // Bob accepts the skill proposal -> returns draftedSkill
      const skillAccept = await ok<{ proposal: LearningProposalRecord; draftedSkill?: Record<string, unknown> }>(
        "models.learning.proposals.decide", { id: skillProp!.id, decision: "accept" }, bob,
      );
      assert.equal(skillAccept.proposal.status, "accepted");
      assert.ok(skillAccept.draftedSkill, "Accepting skill proposal must produce a draftedSkill");

      // Test decline backoff: seed 3 captures of a new skill pattern -> scan creates proposal -> Bob declines ->
      // threshold rises from 3 to 5, so seeding a 4th capture of a different pattern must NOT trigger yet!
      for (let i = 0; i < 3; i++) {
        await database.learning.addCapture({
          id: `decline-a-${i}-${Date.now()}`,
          workspace: "default",
          userId: "bob",
          departmentId: sales.id,
          kind: "trajectory",
          app: "copilot",
          captureMode: "structure_only",
          outcome: "accepted",
          capabilityIds: ["chat.message.list"],
          objectTypes: ["Chat Digest"],
          approvals: [],
          timings: { startedAt: 1000, endedAt: 2000, durationMs: 1000 },
          audience: "org_wide",
          sensitivityLabels: [],
          deletedSinceCapture: false,
          createdAt: Date.UTC(2026, 10, 11 + i, 15, 0, 0),
        });
      }
      const scan2 = await ok<{ created: LearningProposalRecord[] }>("models.learning.proposals.scan", { targetScope: "personal" }, bob);
      const chatDigestProp = scan2.created.find((p) => p.title.includes("Chat Digest"));
      assert.ok(chatDigestProp);
      await ok("models.learning.proposals.decide", { id: chatDigestProp!.id, decision: "decline" }, bob);

      for (let i = 0; i < 4; i++) {
        await database.learning.addCapture({
          id: `decline-b-${i}-${Date.now()}`,
          workspace: "default",
          userId: "bob",
          departmentId: sales.id,
          kind: "trajectory",
          app: "copilot",
          captureMode: "structure_only",
          outcome: "accepted",
          capabilityIds: ["calendar.event.list"],
          objectTypes: ["Calendar Digest"],
          approvals: [],
          timings: { startedAt: 1000, endedAt: 2000, durationMs: 1000 },
          audience: "org_wide",
          sensitivityLabels: [],
          deletedSinceCapture: false,
          createdAt: Date.UTC(2026, 10, 12 + i, 15, 0, 0),
        });
      }
      const scan3 = await ok<{ created: LearningProposalRecord[] }>("models.learning.proposals.scan", { targetScope: "personal" }, bob);
      assert.ok(!scan3.created.some((p) => p.title.includes("Calendar Digest")),
        "After declining a skill proposal, threshold must increase (3 -> 5) so 4 runs are not yet proposed");

      // =========================================================================
      // 6. L.6 Strict Anti-Surveillance Enforcement + Personal View (`models.learning.mine`)
      // =========================================================================
      // Per-person `userId`/`personId`/`actorId` filters MUST be strictly rejected on BOTH `models.learning.capture.list` and `models.trace.list`!
      assert.equal((await capability("models.learning.capture.list", { userId: "bob" }, ada)).status, 400,
        "HTTP models.learning.capture.list must reject userId query parameter (L.6)");
      assert.equal((await capability("models.learning.capture.list", { personId: "bob" }, ada)).status, 400,
        "HTTP models.learning.capture.list must reject personId query parameter (L.6)");
      assert.equal((await capability("models.trace.list", { userId: "bob" }, ada)).status, 400,
        "HTTP models.trace.list must reject userId query parameter (L.6)");
      assert.equal((await capability("models.trace.list", { actorId: "bob" }, ada)).status, 400,
        "HTTP models.trace.list must reject actorId query parameter (L.6)");

      // CLI capability catalog schema (GET /workspace-api/capabilities) MUST enforce additionalProperties:false and expose NO userId flag!
      const cliCatalog = await ws.call("GET", "/workspace-api/capabilities", undefined, ada);
      assert.equal(cliCatalog.status, 200);
      const catalogList = (Array.isArray(cliCatalog.body) ? cliCatalog.body : cliCatalog.body.capabilities) as {
        id: string;
        input?: { additionalProperties?: boolean; properties?: Record<string, unknown> };
      }[];
      for (const capId of ["models.learning.capture.list", "models.trace.list"]) {
        const entry = catalogList.find((c) => c.id === capId);
        assert.ok(entry, `CLI capability catalog must include ${capId}`);
        assert.equal(entry!.input?.additionalProperties, false, `${capId} CLI schema must reject undeclared flags`);
        for (const forbiddenKey of ["userId", "personId", "actorId"]) {
          assert.equal(forbiddenKey in (entry!.input?.properties ?? {}), false,
            `${capId} CLI schema must never declare ${forbiddenKey} (L.6)`);
        }
      }

      // Capture list must enforce Part S.1 suppression for Sales (4 members) AND strip userId on visible captures!
      const salesCaptures = await ok<{ suppressed?: boolean; message?: string; captures: Record<string, unknown>[] }>(
        "models.learning.capture.list", { departmentId: sales.id }, ada,
      );
      assert.equal(salesCaptures.suppressed, true, "Small department capture list must be suppressed under Part S.1");
      assert.equal(salesCaptures.captures.length, 0);
      const engCaptures = await ok<{ suppressed?: boolean; captures: Record<string, unknown>[] }>(
        "models.learning.capture.list", { departmentId: eng.id }, ada,
      );
      assert.notEqual(engCaptures.suppressed, true);
      assert.ok(engCaptures.captures.length >= 1);
      for (const row of engCaptures.captures) {
        assert.equal("userId" in row, false, "Learning capture list must strip userId from every row (L.6)");
      }

      const mcpCaptureUserId = await mcp("tools/call", {
        name: "models_learning_capture_list",
        arguments: { userId: "bob" },
      }, adaAdminApp.headers);
      assert.equal(mcpCaptureUserId.body.result.isError, true, "MCP models_learning_capture_list must reject userId (L.6)");

      const mcpTraceUserId = await mcp("tools/call", {
        name: "models_trace_list",
        arguments: { userId: "bob" },
      }, adaAdminApp.headers);
      assert.equal(mcpTraceUserId.body.result.isError, true, "MCP models_trace_list must reject userId (L.6)");

      // `models.trace.list` requires `models.trace.read` privilege (scopedAdmin lacks it -> 403!) AND is audited!
      assert.equal((await capability("models.trace.list", {}, scopedAdmin)).status, 403,
        "Admin without models.trace.read must be refused from reading traces");
      const traceListAudit = await ok<{ capability: string }[]>("admin.audit.list", { capability: "models.trace.list" }, ada);
      const traceGetAudit = await ok<{ capability: string }[]>("admin.audit.list", { capability: "models.trace.get" }, ada);
      assert.ok(traceListAudit.length >= 1, "models.trace.list must write an audit record");
      assert.ok(traceGetAudit.length >= 1, "models.trace.get must write an audit record");

      // Personal view `models.learning.mine` works for Bob over BOTH HTTP and MCP!
      const bobMineHttp = await ok<{
        departmentName?: string;
        structureCaptureEnabled: boolean;
        contentCaptureEnabled: boolean;
        ownSummary: { totalCaptures: number; contentCaptures: number; structureOnlyCaptures: number };
      }>("models.learning.mine", {}, bob);
      assert.match(bobMineHttp.departmentName ?? "", /Sales/);
      assert.equal(bobMineHttp.structureCaptureEnabled, true);
      assert.equal(bobMineHttp.contentCaptureEnabled, true);
      assert.ok(bobMineHttp.ownSummary.totalCaptures >= 50);

      const bobMineMcp = await mcp("tools/call", { name: "models_learning_mine", arguments: {} }, bobApp.headers);
      assert.equal(bobMineMcp.status, 200);
      assert.notEqual(bobMineMcp.body.result.isError, true);
      const bobMineMcpData = JSON.parse(bobMineMcp.body.result.content[0].text) as { departmentName?: string; contentCaptureEnabled: boolean };
      assert.match(bobMineMcpData.departmentName ?? "", /Sales/);
      assert.equal(bobMineMcpData.contentCaptureEnabled, true);

      // =========================================================================
      // 7. L.4 Readiness Cards, M.7 4-Level Precedence + Constraints, M.8 Degradation, M.5 A/B Power Guard, L.7 Assets
      // =========================================================================
      // L.4 Readiness cards (HTTP + MCP)
      const readinessRes = await ok<{ cards: TaskReadinessCard[] }>("models.learning.readiness.list", {}, ada);
      assert.ok(readinessRes.cards.length >= 1);
      const routingCard = readinessRes.cards.find((c) => c.taskId === routingTask.id);
      assert.ok(routingCard, "Readiness list must include task card for contract-routing-task");
      assert.equal(routingCard!.recommendation, "keep_fast_loop", "Low-volume org must be advised to stay on fast loop");
      assert.ok(typeof routingCard!.monthlyModelCostUsd === "number");
      assert.ok(typeof routingCard!.estimatedMonthlySavingUsd === "number");

      const mcpReadiness = await mcp("tools/call", { name: "models_learning_readiness_list", arguments: {} }, adaAdminApp.headers);
      assert.equal(mcpReadiness.status, 200);
      assert.notEqual(mcpReadiness.body.result.isError, true);

      // M.7 4-Level Binding Precedence + `privateOnly` Constraint Enforcement
      // Level 1: explicit flowStepModel (private) wins over task override!
      const lvl1 = await ok<{ level: string; primary?: { model: string } }>("models.task.resolve", {
        useId: "modelsfixture.summary",
        taskId: routingTask.id,
        flowStepModel: { connection: privateConn.id, model: "candidate-v2" },
      }, ada);
      assert.equal(lvl1.level, "flow_step");
      assert.equal(lvl1.primary?.model, "candidate-v2");

      // Level 1 with NON-PRIVATE flowStepModel when task has `privateOnly: true` -> MUST skip public candidate and pick private task override!
      const lvl1PrivateGuard = await ok<{ level: string; primary?: { model: string }; skippedCandidates: { reason: string }[] }>(
        "models.task.resolve", {
          useId: "modelsfixture.summary",
          taskId: routingTask.id,
          flowStepModel: { connection: publicConn.id, model: "public-cloud-v1" },
        }, ada,
      );
      assert.equal(lvl1PrivateGuard.primary?.model, "specialist-v1", "privateOnly task constraint must skip non-private flowStepModel");
      assert.ok(lvl1PrivateGuard.skippedCandidates.some((s) => s.reason.includes("privateOnly")));

      // Level 2: task override (without flowStepModel) wins over role!
      const lvl2 = await ok<{ level: string; primary?: { model: string } }>("models.task.resolve", {
        useId: "modelsfixture.summary",
        taskId: routingTask.id,
      }, ada);
      assert.equal(lvl2.level, "task_override");
      assert.equal(lvl2.primary?.model, "specialist-v1");

      // Level 4: without task override (and use follows role) -> resolves Part R role!
      const lvl4 = await ok<{ level: string; primary?: { model: string } }>("models.task.resolve", {
        useId: "modelsfixture.summary",
      }, ada);
      assert.equal(lvl4.level, "role");
      assert.equal(lvl4.primary?.model, "baseline-v1");

      // M.5 A/B Experiment Rollout + Statistical Power Sample-Size Guard!
      const abRelRes = await ok<{ release: AiReleaseRecord }>("models.release.propose", {
        name: "A/B Test Release",
        changes: { roles: { chat: { model: { connection: privateConn.id, model: "candidate-v2" } } } },
      }, ada);
      await ok("models.release.replay", { releaseId: abRelRes.release.id }, ada);
      const abRolloutRes = await ok<{ rollout: ReleaseRolloutRecord }>("models.release.rollout", {
        releaseId: abRelRes.release.id,
        mode: "ab",
        ab: {
          baselineRate: 0.7,
          minimumDetectableEffect: 0.15,
          candidatePercent: 50,
          armAssignments: { bob: "candidate", carol: "baseline" },
        },
      }, ada);
      const minPerArm = abRolloutRes.rollout.abConfig!.minSampleSizePerArm;
      assert.ok(minPerArm >= 100, `Expected power sample size >= 100, got ${minPerArm}`);

      // Verify deterministic A/B arm serving: bob -> candidate-v2, carol -> baseline-v1!
      const bobAbCall = await ok<{ summary: string }>("modelsfixture.text.summarize", { text: "AB check" }, bob);
      const carolAbCall = await ok<{ summary: string }>("modelsfixture.text.summarize", { text: "AB check" }, carol);
      assert.match(bobAbCall.summary, /Model\[candidate-v2\]/);
      assert.match(carolAbCall.summary, /Model\[baseline-v1\]/);

      // Before reaching minSampleSizePerArm -> refuses to call winner AND blocks promote (412)!
      const abEarly = await ok<{ readyToCallWinner: boolean; winner: string }>("models.release.ab.evaluate", {
        rolloutId: abRolloutRes.rollout.id,
        addObservations: { baselineTrials: 20, baselineSuccesses: 12, candidateTrials: 20, candidateSuccesses: 19 },
      }, ada);
      assert.equal(abEarly.readyToCallWinner, false);
      assert.equal(abEarly.winner, "inconclusive");
      assert.equal((await capability("models.release.promote", { releaseId: abRelRes.release.id }, ada)).status, 412,
        "A/B release must refuse promotion before minimum sample size is reached");

      // Reach minimum sample size with statistically significant candidate win -> readyToCallWinner: true & promote succeeds!
      const abEnough = await ok<{ readyToCallWinner: boolean; winner: string }>("models.release.ab.evaluate", {
        rolloutId: abRolloutRes.rollout.id,
        addObservations: {
          baselineTrials: minPerArm,
          baselineSuccesses: Math.round(minPerArm * 0.7),
          candidateTrials: minPerArm,
          candidateSuccesses: Math.round(minPerArm * 0.9),
        },
      }, ada);
      assert.equal(abEnough.readyToCallWinner, true);
      assert.equal(abEnough.winner, "candidate");
      const abPromoted = await ok<{ release: AiReleaseRecord }>("models.release.promote", { releaseId: abRelRes.release.id }, ada);
      assert.equal(abPromoted.release.status, "active");

      // L.7 Base Model License Check (ADR 0019) & Trained Specialist Asset Lifecycle
      assert.equal((await capability("models.asset.register", {
        name: "Illegal GPL Specialist",
        baseModel: "gpl-base-7b",
        baseLicense: "GPL-3.0",
        sensitivityLabelId: "label-confidential",
        encryptedRef: "kms://vault/gpl-model",
      }, ada)).status, 400, "GPL-3.0 base model license must be refused under ADR 0019 / L.7");

      assert.equal((await capability("models.asset.register", {
        name: "Non-Commercial Specialist",
        baseModel: "nc-base-7b",
        baseLicense: "CC-BY-NC-4.0",
        sensitivityLabelId: "label-confidential",
        encryptedRef: "kms://vault/nc-model",
      }, ada)).status, 400, "Non-commercial base model license must be refused under ADR 0019 / L.7");

      const regAsset = await ok<{ asset: TrainedAssetRecord }>("models.asset.register", {
        name: "Northstar Expense Specialist LoRA",
        baseModel: "Qwen2.5-7B-Instruct",
        baseLicense: "Apache-2.0",
        sensitivityLabelId: "label-confidential",
        encryptedRef: "kms://vault/northstar/expense-lora-v1.enc",
      }, ada);
      assert.equal(regAsset.asset.status, "registered");

      const promotedAsset = await ok<{ asset: TrainedAssetRecord }>("models.asset.promote", { id: regAsset.asset.id }, ada);
      assert.equal(promotedAsset.asset.status, "promoted");

      const exportedAsset = await ok<{ assetId: string; encryptedRef: string; sensitivityLabelId: string }>(
        "models.asset.export", { id: regAsset.asset.id }, ada,
      );
      assert.equal(exportedAsset.encryptedRef, "kms://vault/northstar/expense-lora-v1.enc");
      assert.equal(exportedAsset.sensitivityLabelId, "label-confidential");

      const retiredAsset = await ok<{ asset: TrainedAssetRecord }>("models.asset.retire", { id: regAsset.asset.id }, ada);
      assert.equal(retiredAsset.asset.status, "retired");
      assert.equal((await capability("models.asset.export", { id: regAsset.asset.id }, ada)).status, 412,
        "Retired trained model asset must refuse export");

      // M.8 Provider Failure Degradation: switch chat role to failing endpoint -> calling use degrades cleanly,
      // writes `degraded_rules_only` trace, and notifies the person ONCE!
      const failConn = await ok<{ id: string }>("models.connection.create", {
        preset: "openai-compatible",
        name: "Failing Provider",
        address: `${failingModelServer.url}/v1`,
        key: "fail-key",
        private: true,
      }, ada);
      await ok("models.connection.test", { id: failConn.id }, ada);
      await ok("models.model.update", { connection: failConn.id, model: "baseline-v1", capabilities: ["chat", "tools", "structured-output"] }, ada);
      // Roll back active release so role binding takes effect directly on failing connection
      await ok("models.release.rollback", { releaseId: abRelRes.release.id }, ada);
      const failRel = await ok<{ release: AiReleaseRecord }>("models.release.propose", {
        name: "Failing Provider Test Release",
        changes: { roles: { chat: { model: { connection: failConn.id, model: "baseline-v1" } } } },
      }, ada);
      await ok("models.release.replay", { releaseId: failRel.release.id }, ada);
      await ok("models.release.promote", { releaseId: failRel.release.id }, ada);

      const failCall1 = await capability("modelsfixture.text.summarize", { text: "Trigger outage #1" }, bob);
      assert.notEqual(failCall1.status, 200, "Unavailable upstream provider must fail model call cleanly");
      const failCall2 = await capability("modelsfixture.text.summarize", { text: "Trigger outage #2" }, bob);
      assert.notEqual(failCall2.status, 200);

      const degradedTraces = await ok<{ traces: ModelCallTraceRecord[] }>("models.trace.list", { status: "degraded_rules_only" }, ada);
      assert.ok(degradedTraces.traces.length >= 1, "Provider outage must record degraded_rules_only trace (M.8)");

      const bobNotifs = await ok<{ notifications: { app?: string; category?: string; title?: string }[] }>("notifications.notification.list", { app: "models" }, bob);
      const degradedNotifs = bobNotifs.notifications.filter((n) => n.category === "alert" && /rules-only|unavailable|degrad/i.test(n.title ?? ""));
      assert.equal(degradedNotifs.length, 1, `M.8 provider degradation must notify each person ONCE, got: ${JSON.stringify(bobNotifs.notifications)}`);

      // Final MCP parity sweep on admin tools
      for (const toolName of ["models_process_list", "models_release_list", "models_asset_list", "models_learning_consent_list"]) {
        const res = await mcp("tools/call", { name: toolName, arguments: {} }, adaAdminApp.headers);
        assert.equal(res.status, 200, `MCP ${toolName} failed`);
        assert.notEqual(res.body.result.isError, true, `MCP ${toolName} returned error: ${JSON.stringify(res.body)}`);
      }
    });
}
