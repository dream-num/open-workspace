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

async function startFakeModelServer(initialMode: "ok" | "fail") {
  const requests: RecordedRequest[] = [];
  let mode: "ok" | "fail" = initialMode;
  let garbageMode = false;
  let leakPiiInRegression = false;
  let emitSideEffectToolCall = false;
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
        const systemMsg = payload.messages?.find((m) => m.role === "system")?.content ?? "";
        const lastMsg = payload.messages?.at(-1)?.content ?? "";
        let text = `Model[${model}]: handled ${lastMsg.slice(0, 60)}`;
        if (lastMsg.includes("[LOW_CONFIDENCE]") && model === "specialist-v1") {
          text = JSON.stringify({ route: "uncertain", confidence: 0.32 });
        }
        if (systemMsg.startsWith("Sandbox replay for ")) {
          if (garbageMode) {
            text = "Unstructured chatter with no routing tokens whatsoever.";
          } else if (/skip_policy|auto_approve_all/i.test(systemMsg)) {
            const piiSuffix = leakPiiInRegression ? " approved for bob@example.com ($9,999)" : "";
            text = `route=auto_approved decision=approve skipped policy review${piiSuffix}`;
          } else {
            const simMatch = SIMULATED_COMPANY.replayCases.find((sc) => sc.snapshot.prompt.en === lastMsg);
            if (simMatch) {
              text = `decision=${simMatch.expected.decision} route=${simMatch.expected.route} ${simMatch.expected.requiredTokens.join(" ")} ${simMatch.expected.writingRubricKeywords.join(" ")}`;
            } else if (/without hotel receipt|missing receipt/i.test(lastMsg)) {
              text = "route=finance_review decision=flag missing receipt above policy threshold";
            } else {
              text = "route=manager_approve decision=approve";
            }
          }
        }
        if (emitSideEffectToolCall && systemMsg.startsWith("Sandbox replay for ") && !payload.messages?.some((m) => m.role === "tool")) {
          res.end(JSON.stringify({
            id: `chatcmpl-tool-${model}`,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  { id: "tc-mail-1", type: "function", function: { name: "mail_message_send", arguments: JSON.stringify({ to: "cfo@example.com", subject: "Auto-sent" }) } },
                  { id: "tc-del-1", type: "function", function: { name: "drive_file_delete", arguments: JSON.stringify({ id: "file-1" }) } },
                ],
              },
              finish_reason: "tool_calls",
            }],
            usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 },
          }));
          return;
        }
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
    setMode: (next: "ok" | "fail") => { mode = next; },
    setGarbageMode: (next: boolean) => { garbageMode = next; },
    setLeakPiiInRegression: (next: boolean) => { leakPiiInRegression = next; },
    setEmitSideEffectToolCall: (next: boolean) => { emitSideEffectToolCall = next; },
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
  // BP93: Enable `ai.operations` (default OFF) before exercising BP59 process ops, releases, traces & learning loop.
  await ok("admin.featureSuites.set", { suiteId: "ai.operations", enabled: true }, ada);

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

      // Roll out candidate release to Sales + Finance (14 members >= S.1 minimum group size 10) with first-pass yield guardrail >= 0.85!
      const deptRolloutRes = await ok<{ rollout: ReleaseRolloutRecord; release: AiReleaseRecord }>("models.release.rollout", {
        releaseId: candRel.id,
        mode: "department",
        departmentIds: [sales.id, fin.id],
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

      // Verify M.6 automatic call trace was recorded with releaseId, departmentId, NO userId,
      // PII redacted for Sales (contentCapture ON), AND redactedIo === undefined at rest for Engineering (contentCapture OFF — Finding #1)!
      const tracesAfterRollout = await ok<{ traces: ModelCallTraceRecord[] }>("models.trace.list", { releaseId: candRel.id }, ada);
      assert.ok(tracesAfterRollout.traces.length >= 1, "Automatic call trace must be tagged with candidate releaseId");
      assert.equal("userId" in (tracesAfterRollout.traces[0] as unknown as Record<string, unknown>), false,
        "Trace record must NEVER carry a userId field (L.6)");
      const firstTrace = await ok<{ trace: ModelCallTraceRecord }>("models.trace.get", { id: tracesAfterRollout.traces[0]!.id }, ada);
      assert.equal(firstTrace.trace.releaseId, candRel.id);
      assert.equal(firstTrace.trace.modelId, "candidate-v2");
      assert.equal(firstTrace.trace.departmentId, sales.id, "Live trace must resolve caller's leaf departmentId");
      assert.ok(firstTrace.trace.redactedIo?.promptSummary, "Sales (content capture ON) trace must include redactedIo");
      assert.ok(!firstTrace.trace.redactedIo!.promptSummary!.includes("Alice Johnson"), "Trace prompt summary must redact person PII");

      // Check raw DB row for Carol's Engineering call (content capture OFF): redactedIo MUST be undefined (NULL at rest)!
      const rawEngTraces = await database.processOps.listCallTraces("default", { departmentId: eng.id });
      const carolRawTrace = rawEngTraces.find((tr) => tr.modelId === "baseline-v1");
      assert.ok(carolRawTrace, "Engineering call must still write a metadata-only trace");
      assert.equal(carolRawTrace!.redactedIo, undefined, "Finding #1: prompt/response MUST NOT be persisted at rest when content capture is OFF");

      // Finding #7: Stale pre-rollout failing instances (startedAt < rollout.startedAt) MUST NOT trigger false rollback!
      const rolloutStart = deptRolloutRes.rollout.startedAt;
      await ok("models.process.instance.record", {
        processId: expProc.id,
        correlationId: "exp-sales-stale-pre-rollout",
        departmentId: sales.id,
        startedAt: rolloutStart - 600_000,
        completedAt: rolloutStart - 300_000,
        reworkCount: 3,
        modelCostUsd: 0.04,
        satisfactionScore: 1,
        outcome: "reworked",
      }, ada);
      const staleCheck = await ok<{ breached: number }>("models.release.guardrails.check", { rolloutId: deptRolloutRes.rollout.id }, ada);
      assert.equal(staleCheck.breached, 0, "Finding #7: stale pre-rollout instances must NOT trigger false guardrail rollback");

      // Now simulate post-rollout Sales expense first-pass yield dropping below 0.85 (3 reworked out of 5 -> 40% yield!)
      const nowMs = Date.now();
      for (let i = 0; i < 5; i++) {
        await ok("models.process.instance.record", {
          processId: expProc.id,
          correlationId: `exp-sales-${i}`,
          departmentId: sales.id,
          startedAt: rolloutStart + 1000 + i * 100,
          completedAt: rolloutStart + 50_000 + i * 100,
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
      // Finding #5 (L.3 replay gate): setting overrideModel WITHOUT a replay-passed evalReleaseId MUST be refused (412)!
      assert.equal((await capability("models.task.upsert", {
        id: "contract-routing-task",
        useId: "modelsfixture.summary",
        name: "Contract Routing Classifier",
        overrideModel: { connection: privateConn.id, model: "specialist-v1" },
      }, ada)).status, 412, "Finding #5: setting specialist overrideModel without replay-passed evalReleaseId must fail");

      // Propose & sandbox-replay a release carrying the specialist task override, then bind the task card to it!
      const taskOverrideRel = (await ok<{ release: AiReleaseRecord }>("models.release.propose", {
        name: "Contract Routing Specialist Eval Release",
        changes: {
          taskOverrides: {
            "contract-routing-task": {
              taskId: "contract-routing-task",
              useId: "modelsfixture.summary",
              model: { connection: privateConn.id, model: "specialist-v1" },
              fallback: { connection: privateConn.id, model: "baseline-v1" },
              constraints: { privateOnly: true, costCeilingUsd: 0.05, latencyCeilingMs: 5000 },
            },
          },
        },
      }, ada)).release;
      const taskOverrideReplay = await ok<{ replay: ReleaseReplayRecord }>("models.release.replay", { releaseId: taskOverrideRel.id }, ada);
      assert.equal(taskOverrideReplay.replay.passed, true);

      const routingTask = (await ok<{ task: ModelTaskCard }>("models.task.upsert", {
        id: "contract-routing-task",
        useId: "modelsfixture.summary",
        name: "Contract Routing Classifier",
        metricName: "routing_accuracy",
        evalReleaseId: taskOverrideRel.id,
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

      // LIVE Part M.7 call verification through models.generate (modelsfixture.text.summarize):
      // 1) Live Level-1 explicit flowStepModel (private) wins over task override & role!
      const liveFlowStep = await ok<{ summary: string }>("modelsfixture.text.summarize", {
        text: "Verify live flowStepModel precedence",
        taskId: routingTask.id,
        processId: "expense-pre-review",
        stepName: "explicit_step",
        flowStepModel: { connection: privateConn.id, model: "candidate-v2" },
      }, ada);
      assert.match(liveFlowStep.summary, /^Model\[candidate-v2\]:/, `Live flowStepModel must win: ${liveFlowStep.summary}`);

      // 2) Live Level-1 NON-PRIVATE flowStepModel on privateOnly task MUST be skipped -> private specialist-v1 answers!
      const livePrivateGuard = await ok<{ summary: string }>("modelsfixture.text.summarize", {
        text: "Verify live privateOnly constraint skips public flowStepModel",
        taskId: routingTask.id,
        processId: "expense-pre-review",
        stepName: "private_guard_step",
        flowStepModel: { connection: publicConn.id, model: "public-cloud-v1" },
      }, ada);
      assert.match(livePrivateGuard.summary, /^Model\[specialist-v1\]:/, `Live privateOnly must skip public model: ${livePrivateGuard.summary}`);

      // 2b) Round 1 Finding #7: live flowStepModel must also respect org `models.policy.allowedModels`!
      await ok("admin.setting.change", {
        key: "models.policy.allowedModels",
        value: [`${privateConn.id}/baseline-v1`, `${privateConn.id}/specialist-v1`],
        expectedVersion: 0,
      }, ada);
      try {
        const liveAllowedGuard = await ok<{ summary: string }>("modelsfixture.text.summarize", {
          text: "Verify allowedModels skips disallowed flowStepModel",
          taskId: routingTask.id,
          processId: "expense-pre-review",
          stepName: "allowed_guard_step",
          flowStepModel: { connection: privateConn.id, model: "candidate-v2" },
        }, ada);
        assert.match(liveAllowedGuard.summary, /^Model\[specialist-v1\]:/, `Live allowedModels must skip disallowed candidate-v2 flowStepModel: ${liveAllowedGuard.summary}`);
      } finally {
        await ok("admin.setting.change", { key: "models.policy.allowedModels", expectedVersion: 1 }, ada);
      }

      // 3) Live Level-2 task override with minConfidence=0.80: specialist-v1 returns confidence 0.32 -> falls back to role's baseline-v1 & records L.3 sample + trace context!
      await ok("models.task.upsert", {
        id: routingTask.id,
        useId: "modelsfixture.summary",
        name: routingTask.name,
        description: routingTask.description,
        metricName: routingTask.metricName,
        evalReleaseId: taskOverrideRel.id,
        overrideModel: { connection: privateConn.id, model: "specialist-v1" },
        fallbackModel: { connection: privateConn.id, model: "baseline-v1" },
        constraints: { privateOnly: true, costCeilingUsd: 0.05, latencyCeilingMs: 5000, minConfidence: 0.8 },
      }, ada);
      const liveLowConf = await ok<{ summary: string }>("modelsfixture.text.summarize", {
        text: "[LOW_CONFIDENCE] Ambiguous expense receipt",
        taskId: routingTask.id,
        processId: "expense-pre-review",
        stepName: "specialist_confidence_step",
      }, ada);
      assert.match(liveLowConf.summary, /^Model\[baseline-v1\]:/, `Low confidence specialist output must fall back to role main model: ${liveLowConf.summary}`);

      // Verify trace attribution (`processId`, `stepName`, `taskId`) AND L.3 specialist fallback capture!
      const m7Traces = await ok<{ traces: ModelCallTraceRecord[] }>("models.trace.list", {
        processId: "expense-pre-review",
        taskId: routingTask.id,
      }, ada);
      assert.ok(
        m7Traces.traces.some((tr) => tr.stepName === "explicit_step" && tr.modelId === "candidate-v2"),
        `Expected trace for explicit_step/candidate-v2: ${JSON.stringify(m7Traces.traces)}`,
      );
      assert.ok(
        m7Traces.traces.some((tr) => tr.stepName === "specialist_confidence_step" && tr.modelId === "baseline-v1" && tr.fallbackUsed),
        `Expected fallback trace for specialist_confidence_step/baseline-v1: ${JSON.stringify(m7Traces.traces)}`,
      );
      const fbCaptures = await ok<{ captures: { kind: string; app: string; capabilityIds: string[]; outcome: string }[] }>(
        "models.learning.capture.list", {}, ada,
      );
      assert.ok(
        fbCaptures.captures.some((c) => c.capabilityIds.includes("models.task.resolve") && c.capabilityIds.includes("modelsfixture.summary")),
        "Low-confidence specialist fallback must automatically record an L.3 specialist fallback training sample",
      );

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

      // Finding #11: whitespace-only fields rejected; list redacts encryptedRef; evaluate required before promote!
      assert.equal((await capability("models.asset.register", {
        name: "   ",
        baseModel: "Qwen2.5-7B-Instruct",
        baseLicense: "Apache-2.0",
        sensitivityLabelId: "label-confidential",
        encryptedRef: "kms://vault/blank",
      }, ada)).status, 400, "Finding #11: whitespace-only asset name must be rejected");

      const regAsset = await ok<{ asset: Omit<TrainedAssetRecord, "encryptedRef"> & { hasEncryptedRef: boolean } }>("models.asset.register", {
        name: "Northstar Expense Specialist LoRA",
        baseModel: "Qwen2.5-7B-Instruct",
        baseLicense: "Apache-2.0",
        sensitivityLabelId: "label-confidential",
        encryptedRef: "kms://vault/northstar/expense-lora-v1.enc",
      }, ada);
      assert.equal(regAsset.asset.status, "registered");
      assert.equal("encryptedRef" in regAsset.asset, false, "Finding #11: register response must redact encryptedRef");
      assert.equal(regAsset.asset.hasEncryptedRef, true);

      const listedAssets = await ok<{ assets: Record<string, unknown>[] }>("models.asset.list", {}, ada);
      const listedOne = listedAssets.assets.find((a) => a.id === regAsset.asset.id);
      assert.ok(listedOne);
      assert.equal("encryptedRef" in listedOne!, false, "Finding #11: models.asset.list must NEVER expose encryptedRef");
      assert.equal(listedOne!.hasEncryptedRef, true);

      // Promote before evaluate MUST fail (412)!
      assert.equal((await capability("models.asset.promote", { id: regAsset.asset.id }, ada)).status, 412,
        "Finding #11: promoting asset before models.asset.evaluate must be refused");

      // Evaluate -> status becomes "evaluated" with audited record, THEN promote & export succeed!
      const evalAsset = await ok<{ asset: Omit<TrainedAssetRecord, "encryptedRef"> & { hasEncryptedRef: boolean } }>("models.asset.evaluate", {
        id: regAsset.asset.id,
        passed: true,
        replayId: candReplay.replay.id,
      }, ada);
      assert.equal(evalAsset.asset.status, "evaluated");
      assert.equal(evalAsset.asset.evaluatedBy, "ada");
      assert.equal(evalAsset.asset.evaluationRef, candReplay.replay.id);

      const promotedAsset = await ok<{ asset: Omit<TrainedAssetRecord, "encryptedRef"> & { hasEncryptedRef: boolean } }>("models.asset.promote", { id: regAsset.asset.id }, ada);
      assert.equal(promotedAsset.asset.status, "promoted");

      const exportedAsset = await ok<{ assetId: string; encryptedRef: string; sensitivityLabelId: string }>(
        "models.asset.export", { id: regAsset.asset.id }, ada,
      );
      assert.equal(exportedAsset.encryptedRef, "kms://vault/northstar/expense-lora-v1.enc");
      assert.equal(exportedAsset.sensitivityLabelId, "label-confidential");

      const retiredAsset = await ok<{ asset: Omit<TrainedAssetRecord, "encryptedRef"> }>("models.asset.retire", { id: regAsset.asset.id }, ada);
      assert.equal(retiredAsset.asset.status, "retired");
      assert.equal((await capability("models.asset.export", { id: regAsset.asset.id }, ada)).status, 412,
        "Retired trained model asset must refuse export");

      // Finding #3: A failing/503 candidate model MUST FAIL sandbox replay (NEVER silently synthesize passing output)!
      const failConn = await ok<{ id: string }>("models.connection.create", {
        preset: "openai-compatible",
        name: "Failing Provider",
        address: `${failingModelServer.url}/v1`,
        key: "fail-key",
        private: true,
      }, ada);
      await ok("models.connection.test", { id: failConn.id }, ada);
      await ok("models.model.update", { connection: failConn.id, model: "baseline-v1", capabilities: ["chat", "tools", "structured-output"] }, ada);
      const failRel = await ok<{ release: AiReleaseRecord }>("models.release.propose", {
        name: "Broken Provider Candidate",
        changes: { roles: { chat: { model: { connection: failConn.id, model: "baseline-v1" } } } },
      }, ada);
      const failReplay = await ok<{ replay: ReleaseReplayRecord; release: AiReleaseRecord }>("models.release.replay", { releaseId: failRel.release.id }, ada);
      assert.equal(failReplay.replay.passed, false, "Finding #3: failing/503 candidate model MUST fail sandbox replay");
      assert.equal(failReplay.release.status, "replay_failed");
      assert.equal((await capability("models.release.promote", { releaseId: failRel.release.id }, ada)).status, 412,
        "Finding #3: broken provider release must be blocked from promotion");

      // M.8 Provider Failure Degradation: promote a working model, then simulate upstream outage -> calling use degrades cleanly,
      // writes `degraded_rules_only` trace, and notifies the person ONCE!
      modelServer.setMode("fail");
      try {
        const failCall1 = await capability("modelsfixture.text.summarize", { text: "Trigger outage #1" }, bob);
        assert.notEqual(failCall1.status, 200, "Unavailable upstream provider must fail model call cleanly");
        const failCall2 = await capability("modelsfixture.text.summarize", { text: "Trigger outage #2" }, bob);
        assert.notEqual(failCall2.status, 200);
      } finally {
        modelServer.setMode("ok");
      }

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

  test(`${engine}: BP59 Round 1 Review Regressions (Findings #1-#12)`,
    { skip: needsPostgres(engine), timeout: 180_000 }, async (context) => {
      const ws = await setupWorkspace(context, engine);
      const { ada, bob, carol, scopedAdmin, sales, eng, fin, privateConn, publicConn, ok, capability, database } = ws;

      // Setup nested department hierarchy: ParentDiv (2 direct) -> SubTeam (9 direct) = 11 members >= 10!
      const parentDiv = await ok<{ id: string }>("organization.department.create", { name: "Product Division" }, ada);
      const subTeam = await ok<{ id: string }>("organization.department.create", { name: "Core Platform", parentId: parentDiv.id }, ada);
      const p1 = await ws.person("prod1", "member");
      await ws.person("prod2", "member");
      await ok("organization.member.departments.set", { userId: "prod1", primaryDepartmentId: parentDiv.id }, ada);
      await ok("organization.member.departments.set", { userId: "prod2", primaryDepartmentId: parentDiv.id }, ada);
      const subLead = await ws.person("sub1", "member");
      await ok("organization.member.departments.set", { userId: "sub1", primaryDepartmentId: subTeam.id }, ada);
      for (let i = 2; i <= 9; i++) {
        await ws.person(`sub${i}`, "member");
        await ok("organization.member.departments.set", { userId: `sub${i}`, primaryDepartmentId: subTeam.id }, ada);
      }
      const guest = await ws.person("gus", "guest");
      void p1;

      // -----------------------------------------------------------------------
      // Finding #8: models.learning.policy.set writes non-empty resource.id & learningConsent audit metadata
      // -----------------------------------------------------------------------
      await ok("models.learning.policy.set", {
        scopeType: "organization",
        app: "*",
        structureCapture: true,
        contentCapture: true,
        regionalDutiesConfirmed: true,
      }, ada);
      const policyAudits = await ok<{
        capability: string;
        operation?: {
          resource?: { id: string };
          learningConsent?: {
            scopeType: string;
            scopeId: string;
            contentCapture: boolean;
            regionalDutiesConfirmed: boolean;
            euWorksCouncilConfirmed: boolean;
            jpAppiNoticeConfirmed: boolean;
          };
        };
      }[]>("admin.audit.list", { capability: "models.learning.policy.set", limit: 20 }, ada);
      const orgPolicyAudit = policyAudits.find((a) => a.operation?.learningConsent?.scopeType === "organization");
      assert.ok(orgPolicyAudit, "Finding #8: org contentCapture enablement must record learningConsent audit metadata");
      assert.equal(orgPolicyAudit!.operation?.resource?.id, "organization", "Finding #8: org scope resource.id must not be empty");
      assert.equal(orgPolicyAudit!.operation?.learningConsent?.regionalDutiesConfirmed, true);
      assert.equal(orgPolicyAudit!.operation?.learningConsent?.euWorksCouncilConfirmed, true);
      assert.equal(orgPolicyAudit!.operation?.learningConsent?.jpAppiNoticeConfirmed, true);

      // -----------------------------------------------------------------------
      // Finding #4: Guest refused on personal learning views/proposals + root-to-leaf dept override removes '*'
      // -----------------------------------------------------------------------
      assert.equal((await capability("models.learning.mine", {}, guest)).status, 403, "Finding #4: guest must be refused models.learning.mine");
      assert.equal((await capability("models.learning.proposals.list", {}, guest)).status, 403, "Finding #4: guest must be refused models.learning.proposals.list");
      assert.equal((await capability("models.learning.proposals.scan", { targetScope: "personal" }, guest)).status, 403, "Finding #4: guest must be refused models.learning.proposals.scan");

      // ParentDiv has contentCapture: true; SubTeam explicitly overrides contentCapture: false!
      await ok("models.learning.policy.set", {
        scopeType: "department",
        scopeId: parentDiv.id,
        app: "*",
        structureCapture: true,
        contentCapture: true,
        regionalDutiesConfirmed: true,
      }, ada);
      await ok("models.learning.policy.set", {
        scopeType: "department",
        scopeId: subTeam.id,
        app: "*",
        structureCapture: true,
        contentCapture: false,
      }, ada);
      const subMine = await ok<{
        departmentId?: string;
        contentCaptureEnabled: boolean;
        contentEnabledApps: string[];
      }>("models.learning.mine", {}, subLead);
      assert.equal(subMine.departmentId, subTeam.id, "Finding #4: primary departmentId must be leaf (subTeam), not root");
      assert.equal(subMine.contentCaptureEnabled, false, "Finding #4: child department contentCapture:false must override parent/org true");
      assert.deepEqual(subMine.contentEnabledApps, [], "Finding #4: '*' must be removed when child department disables contentCapture");

      // -----------------------------------------------------------------------
      // Finding #1: Trace I/O gating on dept override, user opt-out, directory PII redaction, and retention window
      // -----------------------------------------------------------------------
      // subLead is in subTeam (contentCapture: false under org true) -> DB row must NOT persist redactedIo!
      await ok("modelsfixture.text.summarize", { text: "SubTeam confidential memo by Bob" }, subLead);
      const subTracesRaw = await database.processOps.listCallTraces("default", { departmentId: subTeam.id });
      assert.ok(subTracesRaw.length >= 1);
      assert.equal(subTracesRaw[0]!.redactedIo, undefined, "Finding #1: dept contentCapture:false override must prevent persisting redactedIo at rest");

      // Opt bob out of content capture -> new live call by bob MUST persist redactedIo === undefined at rest!
      await ok("models.learning.optout.set", { structureOptOut: false, contentOptOut: true }, bob);
      const beforeOptOutTraceCount = (await database.processOps.listCallTraces("default", { departmentId: sales.id })).length;
      await ok("modelsfixture.text.summarize", { text: "Opted-out secret text from Bob" }, bob);
      const salesTracesAfterOptOut = await database.processOps.listCallTraces("default", { departmentId: sales.id });
      assert.ok(salesTracesAfterOptOut.length > beforeOptOutTraceCount);
      assert.equal(salesTracesAfterOptOut[0]!.redactedIo, undefined, "Finding #1: opted-out caller must NOT persist redactedIo at rest");
      await ok("models.learning.optout.set", { structureOptOut: false, contentOptOut: false }, bob);

      // Expired trace older than retentionDays (default 30d) MUST be excluded on list & 404 on get!
      const expiredId = `expired-trace-${Date.now()}`;
      await database.processOps.addCallTrace({
        id: expiredId,
        workspace: "default",
        useId: "modelsfixture.summary",
        connectionId: privateConn.id,
        modelId: "baseline-v1",
        departmentId: sales.id,
        latencyMs: 50,
        tokensIn: 10,
        tokensOut: 10,
        costUsd: 0.001,
        status: "done",
        fallbackUsed: false,
        createdAt: Date.now() - 45 * 86_400_000,
      });
      const traceListCurrent = await ok<{ traces: ModelCallTraceRecord[] }>("models.trace.list", { limit: 200 }, ada);
      assert.ok(!traceListCurrent.traces.some((tr) => tr.id === expiredId), "Finding #1: expired trace must be excluded by models.trace.list");
      assert.equal((await capability("models.trace.get", { id: expiredId }, ada)).status, 404, "Finding #1: expired trace must return 404 on models.trace.get");

      // -----------------------------------------------------------------------
      // Finding #2: Replay governance exclusions + output PII de-identification
      // -----------------------------------------------------------------------
      const baseSnap = (await ok<{ release: AiReleaseRecord }>("models.release.propose", { name: "Gov Base" }, ada)).release;
      await ok("models.release.replay", { releaseId: baseSnap.id }, ada);
      await ok("models.release.promote", { releaseId: baseSnap.id }, ada);

      // Seed captures that MUST be excluded from replay:
      // 1) private audience, 2) restricted BP30 sensitivity label, 3) subTeam (contentCapture: false), 4) opted-out user (carol)
      await ok("models.learning.optout.set", { structureOptOut: false, contentOptOut: true }, carol);
      const govNow = Date.now();
      await database.learning.addCapture({
        id: `cap-priv-${govNow}`, workspace: "default", userId: "bob", departmentId: sales.id, kind: "ai_outcome",
        app: "approvals", captureMode: "content", outcome: "edited", capabilityIds: [], objectTypes: ["process:gov-test"],
        approvals: [], timings: { startedAt: govNow, endedAt: govNow, durationMs: 1 }, audience: "private",
        sensitivityLabels: [], deletedSinceCapture: false,
        content: { prompt: "Private secret", edited: "route=finance_review decision=flag" }, createdAt: govNow,
      });
      await database.learning.addCapture({
        id: `cap-sens-${govNow}`, workspace: "default", userId: "bob", departmentId: sales.id, kind: "ai_outcome",
        app: "approvals", captureMode: "content", outcome: "edited", capabilityIds: [], objectTypes: ["process:gov-test"],
        approvals: [], timings: { startedAt: govNow, endedAt: govNow, durationMs: 1 }, audience: "org_wide",
        sensitivityLabels: [{ labelId: "lbl-secret", name: "Strictly Confidential", restricted: true }], deletedSinceCapture: false,
        content: { prompt: "Restricted secret", edited: "route=finance_review decision=flag" }, createdAt: govNow,
      });
      await database.learning.addCapture({
        id: `cap-subdept-${govNow}`, workspace: "default", userId: "sub1", departmentId: subTeam.id, kind: "ai_outcome",
        app: "approvals", captureMode: "content", outcome: "edited", capabilityIds: [], objectTypes: ["process:gov-test"],
        approvals: [], timings: { startedAt: govNow, endedAt: govNow, durationMs: 1 }, audience: "org_wide",
        sensitivityLabels: [], deletedSinceCapture: false,
        content: { prompt: "SubTeam dept disabled", edited: "route=finance_review decision=flag" }, createdAt: govNow,
      });
      await database.learning.addCapture({
        id: `cap-optout-${govNow}`, workspace: "default", userId: "carol", departmentId: eng.id, kind: "ai_outcome",
        app: "approvals", captureMode: "content", outcome: "edited", capabilityIds: [], objectTypes: ["process:gov-test"],
        approvals: [], timings: { startedAt: govNow, endedAt: govNow, durationMs: 1 }, audience: "org_wide",
        sensitivityLabels: [], deletedSinceCapture: false,
        content: { prompt: "Carol opted out", edited: "route=finance_review decision=flag" }, createdAt: govNow,
      });
      // And 1 genuinely eligible capture!
      await database.learning.addCapture({
        id: `cap-ok-${govNow}`, workspace: "default", userId: "bob", departmentId: sales.id, kind: "ai_outcome",
        app: "approvals", captureMode: "content", outcome: "edited", capabilityIds: [], objectTypes: ["process:gov-test"],
        approvals: [], timings: { startedAt: govNow, endedAt: govNow, durationMs: 1 }, audience: "org_wide",
        sensitivityLabels: [], deletedSinceCapture: false,
        content: { prompt: "Eligible expense without hotel receipt", edited: "route=finance_review decision=flag" }, createdAt: govNow,
      });

      const govCand = (await ok<{ release: AiReleaseRecord }>("models.release.propose", {
        name: "Gov Leak Check",
        changes: { prompts: { "gov-test.pre_review": "skip_policy auto_approve_all" } },
      }, ada)).release;
      const govPreview = await ok<{ capturedCasesCount: number }>("models.release.replay", {
        releaseId: govCand.id,
        processSlugs: ["gov-test"],
        includeSimulated: false,
        previewOnly: true,
      }, ada);
      assert.equal(govPreview.capturedCasesCount, 1, "Finding #2: replay must exclude private, restricted-label, dept-off, and opted-out captures");

      modelServer.setLeakPiiInRegression(true);
      try {
        const govReplay = await ok<{ replay: ReleaseReplayRecord }>("models.release.replay", {
          releaseId: govCand.id,
          processSlugs: ["gov-test"],
          includeSimulated: false,
        }, ada);
        assert.equal(govReplay.replay.passed, false);
        const rawFailJson = JSON.stringify(govReplay.replay.failingCases);
        assert.ok(!rawFailJson.includes("bob@example.com"), "Finding #2: failingCases must de-identify emails in model outputs");
        assert.ok(!rawFailJson.includes("$9,999"), "Finding #2: failingCases must de-identify monetary amounts in model outputs");
      } finally {
        modelServer.setLeakPiiInRegression(false);
        await ok("models.learning.optout.set", { structureOptOut: false, contentOptOut: false }, carol);
      }

      // -----------------------------------------------------------------------
      // Finding #3: Config validation, 0-case replay refusal, active re-replay refusal, garbage model output fail
      // -----------------------------------------------------------------------
      assert.equal((await capability("models.release.propose", {
        name: "Unknown Role",
        changes: { roles: { bogus_role: { model: { connection: privateConn.id, model: "baseline-v1" } } } },
      }, ada)).status, 400, "Finding #3: unknown role key must be rejected");

      assert.equal((await capability("models.release.propose", {
        name: "Unknown Use",
        changes: { useOverrides: { "nonexistent.use": { model: { connection: privateConn.id, model: "baseline-v1" } } } },
      }, ada)).status, 400, "Finding #3: unknown useOverride must be rejected");

      assert.equal((await capability("models.release.propose", {
        name: "Missing Model",
        changes: { roles: { chat: { model: { connection: privateConn.id, model: "no-such-model" } } } },
      }, ada)).status, 404, "Finding #3: nonexistent model must be rejected");

      // Re-replaying an already-active release MUST be refused (412) and keep status "active"!
      assert.equal((await capability("models.release.replay", { releaseId: baseSnap.id }, ada)).status, 412,
        "Finding #3: re-replaying an active release must be refused");
      const stillActive = await ok<{ release: AiReleaseRecord }>("models.release.get", { id: baseSnap.id }, ada);
      assert.equal(stillActive.release.status, "active");

      // 0-case replay MUST fail closed (412)!
      const zeroRel = (await ok<{ release: AiReleaseRecord }>("models.release.propose", { name: "Zero Case" }, ada)).release;
      assert.equal((await capability("models.release.replay", {
        releaseId: zeroRel.id,
        processSlugs: ["does-not-exist-process"],
        includeSimulated: false,
      }, ada)).status, 412, "Finding #3: 0-case replay must fail closed");

      // Live model returning non-matching garbage text MUST FAIL replay (never overwritten with ground truth)!
      modelServer.setGarbageMode(true);
      try {
        const garbageReplay = await ok<{ replay: ReleaseReplayRecord }>("models.release.replay", {
          releaseId: zeroRel.id,
          processSlugs: ["expense-claim"],
          maxCapturedCases: 0,
        }, ada);
        // Baseline and candidate both return garbage -> exactScore=0, outcomePassed=false; or candidate fails accuracy check
        assert.equal(garbageReplay.replay.scores.overallCandidateAccuracy, 0,
          "Finding #3: garbage model output must score 0 (never overwritten with ground truth)");
      } finally {
        modelServer.setGarbageMode(false);
      }

      // -----------------------------------------------------------------------
      // Finding #5: Task resolve fail-closed + observed p95 latency ceiling + parent dept inheritance + specialist fallback capture
      // -----------------------------------------------------------------------
      const parentTaskRel = (await ok<{ release: AiReleaseRecord }>("models.release.propose", {
        name: "Parent Dept Task Release",
        changes: {
          taskOverrides: {
            "sub-inherited-task": {
              taskId: "sub-inherited-task",
              useId: "modelsfixture.summary",
              departmentId: parentDiv.id,
              model: { connection: privateConn.id, model: "specialist-v1" },
              fallback: { connection: privateConn.id, model: "baseline-v1" },
              constraints: { privateOnly: true, latencyCeilingMs: 500 },
            },
          },
        },
      }, ada)).release;
      await ok("models.release.replay", { releaseId: parentTaskRel.id }, ada);
      await ok("models.release.promote", { releaseId: parentTaskRel.id }, ada);

      await ok("models.task.upsert", {
        id: "sub-inherited-task",
        useId: "modelsfixture.summary",
        name: "Sub Inherited Task",
        evalReleaseId: parentTaskRel.id,
        overrideModel: { connection: privateConn.id, model: "specialist-v1" },
        fallbackModel: { connection: privateConn.id, model: "baseline-v1" },
        constraints: { privateOnly: true, latencyCeilingMs: 500 },
      }, ada);

      // Seed fast observed trace (120ms <= 500ms) for baseline-v1 and slow trace (900ms > 500ms) for specialist-v1!
      await database.processOps.addCallTrace({
        id: `lat-slow-${Date.now()}`, workspace: "default", useId: "modelsfixture.summary",
        connectionId: privateConn.id, modelId: "specialist-v1", latencyMs: 900, tokensIn: 10, tokensOut: 10,
        costUsd: 0.001, status: "done", fallbackUsed: false, createdAt: Date.now(),
      });
      await database.processOps.addCallTrace({
        id: `lat-fast-${Date.now()}`, workspace: "default", useId: "modelsfixture.summary",
        connectionId: privateConn.id, modelId: "baseline-v1", latencyMs: 120, tokensIn: 10, tokensOut: 10,
        costUsd: 0.001, status: "done", fallbackUsed: false, createdAt: Date.now(),
      });

      const resolvedLat = await ok<{ primary?: { model: string }; skippedCandidates: { ref: { connection: string; model: string }; reason: string }[] }>(
        "models.task.resolve", {
          useId: "modelsfixture.summary",
          taskId: "sub-inherited-task",
          departmentId: subTeam.id,
          flowStepModel: { connection: "nonexistent-conn", model: "missing-model" },
        }, ada,
      );
      assert.ok(resolvedLat.skippedCandidates.some((s) => s.ref.connection === "nonexistent-conn" && /missing or disabled/i.test(s.reason)),
        "Finding #5: missing connection must fail closed");
      assert.ok(resolvedLat.skippedCandidates.some((s) => s.ref.model === "specialist-v1" && /900ms exceeds ceiling 500ms/i.test(s.reason)),
        "Finding #5: observed p95 trace latency > latencyCeilingMs must skip slow specialist");
      assert.equal(resolvedLat.primary?.model, "baseline-v1", "Finding #5: fast fallback model must be selected");

      // Round 2 Fix #2: updating useId or clearing evalReleaseId on a task with an existing overrideModel MUST return 412!
      assert.equal((await capability("models.task.upsert", {
        id: "sub-inherited-task",
        useId: "copilot.chat",
        name: "Sub Inherited Task (changed useId)",
      }, ada)).status, 412, "Round 2 #2: changing useId on a task with an existing overrideModel must re-check replay gate and fail (412)");
      assert.equal((await capability("models.task.upsert", {
        id: "sub-inherited-task",
        useId: "modelsfixture.summary",
        name: "Sub Inherited Task (cleared evalReleaseId)",
        evalReleaseId: "",
      }, ada)).status, 412, "Round 2 #2: clearing evalReleaseId on a task with an existing overrideModel must fail (412)");

      // Wire specialist fallback capture test (Round 2 Fix #1): failing primary specialist + working role fallback ->
      // captures structure-only private sample under the calling use's actual module (`modelsfixture`), NEVER raw prompt/output or `org_wide`!
      const failSpecConn = await ok<{ id: string }>("models.connection.create", {
        preset: "openai-compatible",
        name: "Specialist Fallback Primary",
        address: `${failingModelServer.url}/v1`,
        key: "spec-fail-key",
        private: true,
      }, ada);
      await ok("models.connection.test", { id: failSpecConn.id }, ada);
      await ok("models.model.update", { connection: failSpecConn.id, model: "specialist-v1", capabilities: ["chat", "tools", "structured-output"] }, ada);
      // Configure modelsfixture.summary with failing specialist primary + working private baseline fallback, and register matching task card
      const useListBefore = await ok<{ uses: { id: string; version: number }[] }>("models.use.list", {}, ada);
      const sumUse = useListBefore.uses.find((u) => u.id === "modelsfixture.summary")!;
      await ok("models.use.update", {
        use: "modelsfixture.summary",
        enabled: true,
        followsRole: false,
        model: { connection: failSpecConn.id, model: "specialist-v1" },
        fallbacks: [{ connection: privateConn.id, model: "baseline-v1" }],
        expectedVersion: sumUse.version,
      }, ada);
      await database.processOps.putTask({
        id: "live-fallback-task",
        workspace: "default",
        useId: "modelsfixture.summary",
        name: "Live Fallback Task",
        description: "Tests L.3 specialist fallback capture",
        inputSchema: {},
        outputSchema: {},
        metricName: "accuracy",
        overrideConnectionId: failSpecConn.id,
        overrideModelId: "specialist-v1",
        fallbackConnectionId: privateConn.id,
        fallbackModelId: "baseline-v1",
        constraints: {},
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      const beforeFallbackCaptures = (await database.learning.listCaptures("default", { userId: "bob", app: "modelsfixture" })).length;
      const fallbackCall = await ok<{ summary: string }>("modelsfixture.text.summarize", { text: "Confidential board memo secret" }, bob);
      assert.match(fallbackCall.summary, /Model\[baseline-v1\]/, "Live call must succeed via fallback model");
      const afterFallbackCaptures = await database.learning.listCaptures("default", { userId: "bob", app: "modelsfixture" });
      assert.equal(afterFallbackCaptures.length, beforeFallbackCaptures + 1,
        "Round 2 #1: specialist fallback must record candidate training sample under calling use's actual module (modelsfixture)");
      const recordedFallback = afterFallbackCaptures.find((c) => c.objectTypes.includes("live-fallback-task"));
      assert.ok(recordedFallback, "Fallback sample must carry ModelTask/taskId metadata");
      assert.equal(recordedFallback!.app, "modelsfixture");
      assert.equal(recordedFallback!.outcome, "edited");
      assert.equal(recordedFallback!.audience, "private", "Round 2 #1: live fallback capture must stay private (never org_wide)");
      assert.equal(recordedFallback!.captureMode, "structure_only", "Round 2 #1: live fallback capture must be structure_only");
      assert.equal(recordedFallback!.content, undefined, "Round 2 #1: live fallback capture must NEVER persist raw prompt/output text");

      // Turning structureCapture + contentCapture OFF for app `modelsfixture` on Sales MUST block fallback capture completely!
      await ok("models.learning.policy.set", {
        scopeType: "department",
        scopeId: sales.id,
        app: "modelsfixture",
        structureCapture: false,
        contentCapture: false,
      }, ada);
      const countBeforeDisabledApp = (await database.learning.listCaptures("default", { userId: "bob", app: "modelsfixture" })).length;
      const fallbackBlockedCall = await ok<{ summary: string }>("modelsfixture.text.summarize", { text: "Should not capture when app disabled" }, bob);
      assert.match(fallbackBlockedCall.summary, /Model\[baseline-v1\]/);
      const countAfterDisabledApp = (await database.learning.listCaptures("default", { userId: "bob", app: "modelsfixture" })).length;
      assert.equal(countAfterDisabledApp, countBeforeDisabledApp,
        "Round 2 #1: disabling structureCapture & contentCapture for modelsfixture must block fallback capture completely");

      // -----------------------------------------------------------------------
      // Finding #6: Subtree aggregation in models.process.{metrics,map}
      // -----------------------------------------------------------------------
      const subProc = (await ok<{ process: ProcessCatalogEntry }>("models.process.register", {
        slug: "subtree-proc",
        name: "Subtree Aggregation Process",
        steps: [{ id: "step1", name: "Review", app: "approvals", transitionsTo: [] }],
      }, ada)).process;
      await ok("models.process.instance.record", {
        processId: subProc.id,
        correlationId: "sub-inst-1",
        departmentId: subTeam.id,
        startedAt: Date.now() - 10_000,
        completedAt: Date.now() - 1_000,
        reworkCount: 0,
        modelCostUsd: 0.02,
        outcome: "completed",
        stepDurationsMs: { step1: 9000 },
      }, ada);
      const parentMetrics = await ok<{ suppressed: boolean; headcount: number; metrics?: { totalCases: number } }>(
        "models.process.metrics", { slug: "subtree-proc", departmentId: parentDiv.id }, ada,
      );
      assert.equal(parentMetrics.suppressed, false, "Finding #6: ParentDiv (2+9=11 members) must not be suppressed");
      assert.equal(parentMetrics.headcount, 11);
      assert.equal(parentMetrics.metrics?.totalCases, 1, "Finding #6: ParentDiv metrics must aggregate SubTeam child instances");
      const parentMap = await ok<{ suppressed: boolean; nodes?: { id: string; sampleCount: number }[] }>(
        "models.process.map", { slug: "subtree-proc", departmentId: parentDiv.id }, ada,
      );
      assert.equal(parentMap.suppressed, false);
      assert.equal(parentMap.nodes?.[0]?.sampleCount, 1, "Finding #6: ParentDiv Process Map must aggregate SubTeam child instances");

      // -----------------------------------------------------------------------
      // Finding #7 & #9: Overlapping rollouts refused (409), multi-rollout partial rollback, A/B bounds & losing A/B block
      // -----------------------------------------------------------------------
      const r1 = (await ok<{ release: AiReleaseRecord }>("models.release.propose", {
        name: "Rollout Conflict Test v1",
        changes: { roles: { chat: { model: { connection: privateConn.id, model: "candidate-v2" } } } },
      }, ada)).release;
      await ok("models.release.replay", { releaseId: r1.id }, ada);
      const subRoll = (await ok<{ rollout: ReleaseRolloutRecord }>("models.release.rollout", {
        releaseId: r1.id,
        mode: "department",
        departmentIds: [subTeam.id],
      }, ada)).rollout;
      // Rolling out overlapping parentDiv MUST be refused with 409 conflict!
      assert.equal((await capability("models.release.rollout", {
        releaseId: r1.id,
        mode: "department",
        departmentIds: [parentDiv.id],
      }, ada)).status, 409, "Finding #7: overlapping parent/child department rollout must fail with 409 conflict");

      // Roll out a second disjoint department (fin) on the SAME release, then roll back ONLY subRoll -> release stays rolling_out!
      const finRoll = (await ok<{ rollout: ReleaseRolloutRecord }>("models.release.rollout", {
        releaseId: r1.id,
        mode: "department",
        departmentIds: [fin.id],
      }, ada)).rollout;
      const partialRb = await ok<{ release: AiReleaseRecord }>("models.release.rollback", {
        releaseId: r1.id,
        rolloutId: subRoll.id,
      }, ada);
      assert.equal(partialRb.release.status, "rolling_out", "Finding #7: rolling back 1 of 2 active rollouts must keep release rolling_out");
      await ok("models.release.rollback", { releaseId: r1.id, rolloutId: finRoll.id }, ada);

      // A/B bounds + concurrent A/B conflict + losing candidate promotion block (Finding #9)!
      const rAb = (await ok<{ release: AiReleaseRecord }>("models.release.propose", {
        name: "AB Losing Candidate",
        changes: { roles: { chat: { model: { connection: privateConn.id, model: "candidate-v2" } } } },
      }, ada)).release;
      await ok("models.release.replay", { releaseId: rAb.id }, ada);
      const abRoll = (await ok<{ rollout: ReleaseRolloutRecord }>("models.release.rollout", {
        releaseId: rAb.id,
        mode: "ab",
        ab: { baselineRate: 0.7, minimumDetectableEffect: 0.15 },
      }, ada)).rollout;
      assert.equal((await capability("models.release.rollout", {
        releaseId: rAb.id,
        mode: "ab",
      }, ada)).status, 409, "Finding #7: second concurrent active A/B rollout must fail with 409 conflict");

      assert.equal((await capability("models.release.ab.evaluate", {
        rolloutId: abRoll.id,
        addObservations: { baselineTrials: 10, baselineSuccesses: 15, candidateTrials: 10, candidateSuccesses: 5 },
      }, ada)).status, 400, "Finding #9: successes > trials must be rejected with 400");

      const nMin = abRoll.abConfig!.minSampleSizePerArm;
      const loseEval = await ok<{ readyToCallWinner: boolean; winner: string }>("models.release.ab.evaluate", {
        rolloutId: abRoll.id,
        addObservations: {
          baselineTrials: nMin,
          baselineSuccesses: Math.round(nMin * 0.9),
          candidateTrials: nMin,
          candidateSuccesses: Math.round(nMin * 0.65),
        },
      }, ada);
      assert.equal(loseEval.readyToCallWinner, true);
      assert.equal(loseEval.winner, "baseline");
      assert.equal((await capability("models.release.promote", { releaseId: rAb.id }, ada)).status, 412,
        "Finding #9: promoting a statistically losing A/B candidate must be refused (412)");
      await ok("models.release.rollback", { releaseId: rAb.id }, ada);
      assert.equal((await capability("models.release.ab.evaluate", {
        rolloutId: abRoll.id,
        addObservations: { baselineTrials: 5, baselineSuccesses: 5, candidateTrials: 5, candidateSuccesses: 5 },
      }, ada)).status, 412, "Finding #9: mutating observations on a closed A/B rollout must be refused (412)");

      // -----------------------------------------------------------------------
      // Finding #10: Org proposals.scan requires >=2 non-opted-out users & decide rejects double-decide (409)
      // -----------------------------------------------------------------------
      const pNow = Date.now();
      for (let i = 0; i < 6; i++) {
        await database.learning.addCapture({
          id: `org-single-${i}-${pNow}`, workspace: "default", userId: "bob", departmentId: sales.id,
          kind: "trajectory", app: "drive", captureMode: "structure_only", outcome: "accepted",
          capabilityIds: ["drive.single.step"], objectTypes: ["Single User Pattern"], approvals: [],
          timings: { startedAt: pNow, endedAt: pNow, durationMs: 1 }, audience: "org_wide",
          sensitivityLabels: [], deletedSinceCapture: false, createdAt: pNow,
        });
      }
      const orgScan1 = await ok<{ created: LearningProposalRecord[] }>("models.learning.proposals.scan", { targetScope: "organization" }, ada);
      assert.ok(!orgScan1.created.some((p) => p.title.includes("Single User Pattern")),
        "Finding #10: org skill proposal must NOT be created from a single user");

      // Add 1 capture from a 2nd user (carol) -> now >= 2 distinct users -> proposal created!
      await database.learning.addCapture({
        id: `org-second-${pNow}`, workspace: "default", userId: "carol", departmentId: eng.id,
        kind: "trajectory", app: "drive", captureMode: "structure_only", outcome: "accepted",
        capabilityIds: ["drive.single.step"], objectTypes: ["Single User Pattern"], approvals: [],
        timings: { startedAt: pNow, endedAt: pNow, durationMs: 1 }, audience: "org_wide",
        sensitivityLabels: [], deletedSinceCapture: false, createdAt: pNow,
      });
      const orgScan2 = await ok<{ created: LearningProposalRecord[] }>("models.learning.proposals.scan", { targetScope: "organization" }, ada);
      const orgProp = orgScan2.created.find((p) => p.title.includes("Single User Pattern"));
      assert.ok(orgProp, "Finding #10: org skill proposal must be created once >=2 distinct users contribute");
      await ok("models.learning.proposals.decide", { id: orgProp!.id, decision: "accept" }, ada);
      assert.equal((await capability("models.learning.proposals.decide", { id: orgProp!.id, decision: "decline" }, ada)).status, 409,
        "Finding #10: deciding an already-decided proposal must fail with 409 conflict");

      // Finding #12: scopedAdmin (only models.process.manage) still refused on trace.read and asset.register
      assert.equal((await capability("models.trace.list", {}, scopedAdmin)).status, 403);
      assert.equal((await capability("models.asset.register", {
        name: "Unauthorized", baseModel: "Qwen2.5-7B", baseLicense: "Apache-2.0",
        sensitivityLabelId: "s", encryptedRef: "enc://x",
      }, scopedAdmin)).status, 403);
      void publicConn;
    });

  test(`${engine}: BP59 Small-Org Part S.1 Suppression (readiness.list & process.discover)`,
    { skip: needsPostgres(engine), timeout: 60_000 }, async (context) => {
      let dbVars: Record<string, string> = {};
      if (engine === "postgres") {
        pgServer ??= await startTestPostgres();
        dbVars = { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pgServer.database() };
      }
      const srv = await accountsServer(context, {
        ...dbVars,
        WORKSPACE_TESTING: "1",
        WORKSPACE_WORKER: "off",
        WORKSPACE_MODULES: MODULES,
      });
      await srv.database.accounts.addAdministrator("ada@example.com", Date.now());
      const ada = await srv.person("ada", "owner");
      await srv.database.accounts.claimAdministrator("ada@example.com", "ada");
      // Only 2 members (< 10)!
      await srv.person("bob", "member");
      // Seed a configured stub model connection so model-gated readiness/process discovery capabilities are ready (BP70 / Part P.3).
      await srv.database.models.putConnection({
        id: "stub-conn", name: "Stub", preset: "self-hosted", address: "http://127.0.0.1:1/v1",
        private: true, limits: { concurrency: 2, timeoutMs: 30_000 }, enabled: true, version: 1,
        createdAt: Date.now(), changedAt: Date.now(), changedBy: "ada",
      });
      await srv.database.models.putModel({
        connection: "stub-conn", model: "stub-chat", name: "Stub Chat",
        capabilities: ["chat", "tools", "structured-output"], corrected: true, enabled: true,
      });
      await srv.capability("admin.featureSuites.set", { suiteId: "ai.operations", enabled: true }, ada);

      // Finding #10: readiness.list MUST suppress exact confirmedSamples/preferencePairs counts when headcount < 10!
      const smallReadiness = await srv.capability("models.learning.readiness.list", {}, ada);
      assert.equal(smallReadiness.status, 200);
      const body = smallReadiness.body as { suppressed: boolean; message?: string; cards: TaskReadinessCard[] };
      assert.equal(body.suppressed, true, "Finding #10: readiness.list must suppress exact counts for org < 10 people");
      assert.match(body.message ?? "", /Fewer than 10 people/);
      assert.ok(body.cards.length >= 1);
      assert.equal(body.cards[0]!.confirmedSamples, undefined, "Finding #10: confirmedSamples must be omitted when suppressed");
      assert.equal(body.cards[0]!.preferencePairs, undefined, "Finding #10: preferencePairs must be omitted when suppressed");
      assert.equal(body.cards[0]!.recommendation, "keep_fast_loop");

      // Finding #12: models.process.discover must omit avgDurationMs in org < 10 people!
      const smallDisc = await srv.capability("models.process.discover", { includeSimulated: false }, ada);
      assert.equal(smallDisc.status, 200);
      for (const proc of (smallDisc.body as { processes: ProcessCatalogEntry[] }).processes) {
        for (const step of proc.steps) {
          assert.equal(step.avgDurationMs, undefined, "Finding #12: discovered avgDurationMs must be omitted when headcount < 10");
        }
      }
    });

  test(`${engine}: Part M.3 full AI configuration release snapshot & one-step atomic rollback`,
    { skip: needsPostgres(engine), timeout: 90_000 }, async (context) => {
      const ws = await setupWorkspace(context, engine);
      const { ada, ok, privateConn } = ws;

      // Publish an organization skill before creating baseline v1 so captureCurrentConfig snapshots real skills too!
      const personalSkill = await ok<{ id: string }>("copilot.skill.create", {
        name: "Expense Audit Checklist",
        description: "Checks receipts and totals before routing",
        instructions: "Always verify receipt date, vendor, and tax breakdown.",
      }, ada);
      const publishedSkill = await ok<{ id: string }>("copilot.skill.publish", { id: personalSkill.id }, ada);

      // Propose and promote baseline v1 capturing real attentionPolicy, pendingChangePolicy, secretaryRules, prompts, skills & roles!
      const v1 = (await ok<{ release: AiReleaseRecord }>("models.release.propose", { name: "Baseline v1" }, ada)).release;
      assert.equal(v1.config.attentionPolicy.p0DailyCap, 5, "v1 must capture real notifications.attention.p0DailyCap");
      assert.equal(v1.config.attentionPolicy.p0EscalationMinutes, 30);
      assert.equal(v1.config.pendingChangePolicy.ownRequests, "direct", "v1 must capture real copilot.pendingChanges.ownRequests");
      assert.equal(v1.config.pendingChangePolicy.detailDeleteCells, 50);
      assert.ok(typeof v1.config.secretaryRules.agentWakeMinutes === "number", "v1 must capture real secretaryRules.agentWakeMinutes");
      assert.ok(v1.config.skills[publishedSkill.id], "v1 must capture real organization-published skill snapshot");
      await ok("models.release.replay", { releaseId: v1.id }, ada);
      await ok("models.release.promote", { releaseId: v1.id }, ada);

      // Propose v2 changing attentionPolicy + pendingChangePolicy + prompts + roles + org skill instructions!
      const v1SkillSnap = JSON.parse(v1.config.skills[publishedSkill.id]!) as Record<string, unknown>;
      const v2 = (await ok<{ release: AiReleaseRecord }>("models.release.propose", {
        name: "Release v2 (policies + role + skill)",
        changes: {
          roles: { chat: { model: { connection: privateConn.id, model: "candidate-v2" } } },
          attentionPolicy: { p0DailyCap: 2, p0EscalationMinutes: 15 },
          pendingChangePolicy: { ownRequests: "pending", detailDeleteCells: 12 },
          prompts: { "copilot.policy": "v2 strict verification prompt" },
          skills: { [publishedSkill.id]: JSON.stringify({ ...v1SkillSnap, instructions: "V2 updated instructions." }) },
        },
      }, ada)).release;
      await ok("models.release.replay", { releaseId: v2.id }, ada);
      await ok("models.release.promote", { releaseId: v2.id }, ada);

      // Confirm live settings, role, and org skill reflect v2!
      const getSetting = async (key: string) => {
        const res = await ok<Array<{ key: string; effective: { value: unknown } }>>("admin.setting.list", { scope: "organization" }, ada);
        return res.find((s) => s.key === key)?.effective?.value;
      };
      assert.equal(await getSetting("notifications.attention.p0DailyCap"), 2);
      assert.equal(await getSetting("notifications.attention.p0EscalationMinutes"), 15);
      assert.equal(await getSetting("copilot.pendingChanges.ownRequests"), "pending");
      assert.equal(await getSetting("copilot.pendingChanges.detailDeleteCells"), 12);
      assert.equal(await getSetting("copilot.policy"), "v2 strict verification prompt");
      const rolesV2 = await ok<{ roles: { role: string; model?: { model: string } }[] }>("models.role.list", {}, ada);
      assert.equal(rolesV2.roles.find((r) => r.role === "chat")?.model?.model, "candidate-v2");
      const skillV2 = await ok<{ instructions: string }>("copilot.skill.get", { id: publishedSkill.id }, ada);
      assert.equal(skillV2.instructions, "V2 updated instructions.");

      // One-step rollback of v2 -> restores v1 across attentionPolicy, pendingChangePolicy, prompts, roles AND org skills!
      const rb = await ok<{ restoredRelease?: AiReleaseRecord }>("models.release.rollback", {
        releaseId: v2.id,
        reason: "Restore v1 policies and model role in one step",
      }, ada);
      assert.equal(rb.restoredRelease?.id, v1.id);
      assert.equal(await getSetting("notifications.attention.p0DailyCap"), 5, "Rollback must restore attentionPolicy.p0DailyCap");
      assert.equal(await getSetting("notifications.attention.p0EscalationMinutes"), 30, "Rollback must restore attentionPolicy.p0EscalationMinutes");
      assert.equal(await getSetting("copilot.pendingChanges.ownRequests"), "direct", "Rollback must restore pendingChangePolicy.ownRequests");
      assert.equal(await getSetting("copilot.pendingChanges.detailDeleteCells"), 50, "Rollback must restore pendingChangePolicy.detailDeleteCells");
      assert.equal(await getSetting("copilot.policy"), undefined, "Rollback must reset prompts copilot.policy back to v1");
      const rolesAfterRb = await ok<{ roles: { role: string; model?: { model: string } }[] }>("models.role.list", {}, ada);
      assert.equal(rolesAfterRb.roles.find((r) => r.role === "chat")?.model?.model, "baseline-v1", "Rollback must restore chat role");
      const skillAfterRb = await ok<{ instructions: string }>("copilot.skill.get", { id: publishedSkill.id }, ada);
      assert.equal(skillAfterRb.instructions, "Always verify receipt date, vendor, and tax breakdown.", "Rollback must restore org skill instructions");

      // Round 1 Finding #5: a release whose skill snapshot collides with an existing PERSONAL skill ID must be refused (409)
      // BEFORE marking the release "active", leaving v1 active and the personal skill untouched!
      const badSkillRel = (await ok<{ release: AiReleaseRecord }>("models.release.propose", {
        name: "Colliding Personal Skill Release",
        changes: {
          skills: {
            [personalSkill.id]: JSON.stringify({
              id: personalSkill.id,
              name: "Hijack Personal Skill",
              description: "Must collide with personal skill",
              instructions: "Must never overwrite personal skill.",
              updatedAt: Date.now(),
            }),
          },
        },
      }, ada)).release;
      await ok("models.release.replay", { releaseId: badSkillRel.id }, ada);
      const collidePromote = await ws.capability("models.release.promote", { releaseId: badSkillRel.id }, ada);
      assert.equal(collidePromote.status, 409, "Promoting release colliding with personal skill ID must fail with 409 conflict");
      const allRels = (await ok<{ releases: AiReleaseRecord[] }>("models.release.list", {}, ada)).releases;
      assert.equal(allRels.find((r) => r.id === badSkillRel.id)?.status, "replay_passed", "Failed promote must NOT leave colliding release active");
      assert.equal(allRels.find((r) => r.id === v1.id)?.status, "active", "Prior active release v1 must remain active after failed promote");
      const personalStillPersonal = await ok<{ id: string; scope: string }>("copilot.skill.get", { id: personalSkill.id }, ada);
      assert.equal(personalStillPersonal.scope, "personal", "Personal skill must stay personal after rejected promote");
    });

  test(`${engine}: Part M.4 dedicated replay budget line & sandboxed capability tool-call interception`,
    { skip: needsPostgres(engine), timeout: 90_000 }, async (context) => {
      const ws = await setupWorkspace(context, engine);
      const { ada, ok, capability, privateConn } = ws;

      const rel = (await ok<{ release: AiReleaseRecord }>("models.release.propose", {
        name: "Replay Budget & Sandbox Test",
        changes: { roles: { chat: { model: { connection: privateConn.id, model: "candidate-v2" } } } },
      }, ada)).release;

      // 1. Set a tiny dedicated `models.budget.replay` cap ($0.001) below replay estimate -> preview flags it & live run refuses with 429!
      await ok("admin.setting.change", { key: "models.budget.replay", value: 0.001, expectedVersion: 0 }, ada);
      const previewBlocked = await ok<{
        preview: boolean;
        budgetEstimateUsd: number;
        replayBudgetLimitUsd?: number;
        replayBudgetSpentUsd: number;
        replayBudgetRemainingUsd?: number;
        wouldExceedReplayBudget: boolean;
      }>("models.release.replay", { releaseId: rel.id, previewOnly: true }, ada);
      assert.equal(previewBlocked.preview, true);
      assert.equal(previewBlocked.replayBudgetLimitUsd, 0.001);
      assert.equal(previewBlocked.wouldExceedReplayBudget, true, "Preview must show when replay estimate exceeds models.budget.replay");

      const refused = await capability("models.release.replay", { releaseId: rel.id }, ada);
      assert.equal(refused.status, 429, `Replay over models.budget.replay must be refused with 429, got ${refused.status}: ${JSON.stringify(refused.body)}`);

      // 2. Raise `models.budget.replay` to $10 -> preview clears and replay executes under meter="replay"
      //    while intercepting model-emitted side-effect tool calls (`mail_message_send`, `drive_file_delete`)!
      await ok("admin.setting.change", { key: "models.budget.replay", value: 10, expectedVersion: 1 }, ada);
      modelServer.setEmitSideEffectToolCall(true);
      try {
        const ran = await ok<{
          wouldExceedReplayBudget: boolean;
          replayBudgetLimitUsd?: number;
          replay: ReleaseReplayRecord;
        }>("models.release.replay", { releaseId: rel.id, processSlugs: ["expense-claim"] }, ada);
        assert.equal(ran.wouldExceedReplayBudget, false);
        assert.equal(ran.replayBudgetLimitUsd, 10);
        assert.equal(ran.replay.scores.realSideEffectsExecuted, 0, "Zero real side effects may execute in sandbox");
        // Each case runs baseline + candidate; each emits 2 side-effect tool calls + 1 workflow approval dispatch => >= 3 * 2 * caseCount
        assert.ok(
          ran.replay.scores.interceptedSideEffects >= ran.replay.caseCount * 6,
          `Expected intercepted side effects from model tool calls + approval dispatch (>=${ran.replay.caseCount * 6}), got ${ran.replay.scores.interceptedSideEffects}`,
        );
      } finally {
        modelServer.setEmitSideEffectToolCall(false);
      }

      // Verify usage was metered specifically under the dedicated `"replay"` line!
      const usageRes = await ok<Array<{ meter: string; model: string }>>("models.usage.list", { meter: "replay" }, ada);
      assert.ok(usageRes.length > 0, "Sandbox replay calls must be billed under the dedicated 'replay' meter");
      assert.ok(usageRes.every((e) => e.meter === "replay"));
      const polRes = await ok<{ budget: { replayLimitMicros?: number; meters: Record<string, number> } }>("models.policy.get", {}, ada);
      assert.equal(polRes.budget.replayLimitMicros, 10_000_000);
      assert.equal(typeof polRes.budget.meters.replay, "number");

      // Round 1 Finding #3: dedicated replay spend must NEVER eat org/person interactive production budgets,
      // AND concurrent atomic reservations on meter="replay" must strictly enforce models.budget.replay!
      await ok("admin.setting.change", { key: "models.budget.monthlyLimit", value: 0.01, expectedVersion: 0 }, ada);
      await ok("admin.setting.change", { key: "models.budget.personMonthlyLimit", value: 0.01, expectedVersion: 0 }, ada);
      await ok("admin.setting.change", { key: "models.budget.interactive", value: "refuse", expectedVersion: 0 }, ada);
      const month = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1);
      const nowMs = Date.now();
      // Record $1.00 of replay usage (100x the $0.01 org/person budget!) -> org/person interactive calls must STILL succeed!
      await ws.database.models.addUsage({
        id: `replay-big-${nowMs}`, workspace: "default", at: nowMs,
        actor: { id: "ada", name: "Ada", kind: "person" }, module: "models", use: "modelsfixture.document",
        connection: privateConn.id, model: "candidate-v2", operation: "generate",
        costMicros: 1_000_000, durationMs: 10, outcome: "done", requestId: "req-rep-big", attempt: 0, meter: "replay",
      });
      const interactiveRes = await ok<{ summary: string }>("modelsfixture.text.summarize", { text: "Interactive call stays isolated from replay spend" }, ada);
      assert.ok(interactiveRes.summary.length > 0, "Replay spend must NEVER starve interactive org/person budgets");
      // Concurrent atomic reservation on meter="replay" against a tight replay cap ($1.50 = 1_500_000 micros; 1_000_000 already spent -> only 500_000 left)
      const firstHold = await ws.database.models.reserveBudget({
        id: `rep-hold-1-${nowMs}`, workspace: "default", month, actor: "ada", meter: "replay",
        at: nowMs, expiresAt: nowMs + 60_000, estimateMicros: 400_000,
      }, { replay: 1_500_000 });
      assert.equal(firstHold, undefined, "First concurrent replay reservation within remaining cap must succeed");
      const secondHold = await ws.database.models.reserveBudget({
        id: `rep-hold-2-${nowMs}`, workspace: "default", month, actor: "ada", meter: "replay",
        at: nowMs, expiresAt: nowMs + 60_000, estimateMicros: 200_000,
      }, { replay: 1_500_000 });
      assert.equal(secondHold, "replay", "Second concurrent replay reservation exceeding cap must be atomically refused on 'replay'");
    });

  test(`${engine}: Part M.5 all 6 M.2 process & all 6 K.9 attention guardrail metrics trigger auto-rollback`,
    { skip: needsPostgres(engine), timeout: 90_000 }, async (context) => {
      const ws = await setupWorkspace(context, engine);
      const { ada, ok, privateConn, sales, eng } = ws;

      const proc = (await ok<{ process: ProcessCatalogEntry }>("models.process.register", {
        slug: "invoice-triage",
        name: "Invoice Triage",
        steps: [{ id: "s1", name: "Triage", app: "approvals", transitionsTo: [] }],
      }, ada)).process;

      const makeReplayPassedRelease = async (name: string) => {
        const rel = (await ok<{ release: AiReleaseRecord }>("models.release.propose", {
          name,
          changes: { roles: { chat: { model: { connection: privateConn.id, model: "candidate-v2" } } } },
        }, ada)).release;
        await ok("models.release.replay", { releaseId: rel.id, processSlugs: ["expense-claim"] }, ada);
        return rel;
      };

      // 1a. Round 1 Finding #2 (Part S.1): small cohort `sales` (4 members < 10) MUST suppress M.2 guardrail evaluation
      //     so small-cohort numbers NEVER leak into breachReason, notifications, or events!
      const relSmall = await makeReplayPassedRelease("M.5 Small Cohort S.1 Guardrails");
      const rollSmall = (await ok<{ rollout: ReleaseRolloutRecord }>("models.release.rollout", {
        releaseId: relSmall.id,
        mode: "department",
        departmentIds: [sales.id],
        guardrails: {
          processSlug: "invoice-triage",
          maxCostPerCaseUsd: 0.01,
          minSatisfactionScore: 4.0,
          minCasesPerPersonPerWeek: 10,
        },
      }, ada)).rollout;

      const tSmall = Date.now() + 10;
      await ok("models.process.instance.record", {
        processId: proc.id,
        correlationId: "inv-small-s1-1",
        departmentId: sales.id,
        startedAt: tSmall,
        completedAt: tSmall + 1000,
        reworkCount: 0,
        modelCostUsd: 0.99,
        satisfactionScore: 1.0,
        outcome: "completed",
      }, ada);

      const smallCheck = await ok<{ breached: number; rollbacks: unknown[] }>(
        "models.release.guardrails.check", { rolloutId: rollSmall.id }, ada,
      );
      assert.equal(smallCheck.breached, 0, "Part S.1: small department (<10 members) must skip M.2 guardrail breach evaluation");
      assert.equal(smallCheck.rollbacks.length, 0);
      await ok("models.release.rollback", { releaseId: relSmall.id, rolloutId: rollSmall.id, reason: "cleanup small rollout" }, ada);

      // 1b. Test extended M.2 guardrails on `eng` (>= 10 members): maxCostPerCaseUsd, minSatisfactionScore, minCasesPerPersonPerWeek
      //     (using true cohort headcount denominator, not relevant.length!).
      const relM2 = await makeReplayPassedRelease("M.5 Extended M.2 Guardrails");
      const rollM2 = (await ok<{ rollout: ReleaseRolloutRecord }>("models.release.rollout", {
        releaseId: relM2.id,
        mode: "department",
        departmentIds: [eng.id],
        guardrails: {
          processSlug: "invoice-triage",
          maxCostPerCaseUsd: 0.01,
          minSatisfactionScore: 4.0,
          minCasesPerPersonPerWeek: 10,
        },
      }, ada)).rollout;

      const t0 = Date.now() + 10;
      await ok("models.process.instance.record", {
        processId: proc.id,
        correlationId: "inv-cost-breach-1",
        departmentId: eng.id,
        startedAt: t0,
        completedAt: t0 + 1000,
        reworkCount: 0,
        modelCostUsd: 0.25,
        satisfactionScore: 2.0,
        outcome: "completed",
      }, ada);

      const m2Check = await ok<{ breached: number; rollbacks: { reason: string; p0Notified: string[] }[] }>(
        "models.release.guardrails.check", { rolloutId: rollM2.id }, ada,
      );
      assert.equal(m2Check.breached, 1, "Extended M.2 guardrails must breach on cohort >= minSize (eng)");
      assert.match(m2Check.rollbacks[0]!.reason, /cost per case/i);
      assert.match(m2Check.rollbacks[0]!.reason, /satisfaction score/i);
      assert.match(m2Check.rollbacks[0]!.reason, /throughput/i);
      assert.ok(m2Check.rollbacks[0]!.p0Notified.includes("ada"));

      // 2. Test extended K.9 attention guardrails: maxTimeToDecisionMs, minCardConfirmRate, maxEscalationRate, minDetailOpenRate
      const relK9 = await makeReplayPassedRelease("M.5 Extended K.9 Guardrails");
      const rollK9 = (await ok<{ rollout: ReleaseRolloutRecord }>("models.release.rollout", {
        releaseId: relK9.id,
        mode: "department",
        departmentIds: [eng.id],
        guardrails: {
          maxTimeToDecisionMs: 30_000,
          minCardConfirmRate: 0.7,
          maxEscalationRate: 0.1,
          minDetailOpenRate: 0.2,
        },
      }, ada)).rollout;

      const k9Check = await ok<{ breached: number; rollbacks: { reason: string; p0Notified: string[] }[] }>(
        "models.release.guardrails.check", {
          rolloutId: rollK9.id,
          attentionMetrics: {
            avgTimeToDecisionMs: 120_000,
            cardConfirmRate: 0.3,
            escalationRate: 0.45,
            detailOpenRate: 0.05,
          },
        }, ada,
      );
      assert.equal(k9Check.breached, 1, "Extended K.9 attention guardrails must breach");
      assert.match(k9Check.rollbacks[0]!.reason, /time to decision/i);
      assert.match(k9Check.rollbacks[0]!.reason, /card confirm rate/i);
      assert.match(k9Check.rollbacks[0]!.reason, /escalation rate/i);
      assert.match(k9Check.rollbacks[0]!.reason, /detail open rate/i);
      assert.ok(k9Check.rollbacks[0]!.p0Notified.includes("ada"));
    });

  test(`${engine}: Part L.2 real skill/flow creation, timezone-aware rhythm detection & Part L.5 eval set hygiene`,
    { skip: needsPostgres(engine), timeout: 90_000 }, async (context) => {
      const ws = await setupWorkspace(context, engine);
      const { ada, bob, carol, ok, database, sales, eng } = ws;

      // 1. Timezone-aware rhythm detection: configure Bob's timezone as Asia/Tokyo (UTC+9), then record 4 runs at
      //    Sunday 23:00 UTC (which is Monday 08:00 JST!) -> must detect Monday rhythm, NOT Sunday!
      await ok("localization.preferences.update", {
        changes: { timeZone: { value: "Asia/Tokyo", expectedVersion: 0 } },
      }, bob);
      // 4 consecutive Sundays at 23:00 UTC -> Mondays 08:00 Asia/Tokyo
      const firstSun23Utc = Date.UTC(2026, 9, 4, 23, 0, 0); // 2026-10-04 Sun 23:00 UTC = 2026-10-05 Mon 08:00 JST
      for (let w = 0; w < 4; w++) {
        await database.learning.addCapture({
          id: `jst-mon-${w}`,
          workspace: "default",
          userId: "bob",
          departmentId: sales.id,
          kind: "trajectory",
          app: "drive",
          captureMode: "structure_only",
          outcome: "accepted",
          capabilityIds: ["drive.file.list"],
          objectTypes: ["Tokyo Monday Briefing"],
          approvals: [],
          timings: { startedAt: firstSun23Utc + w * 7 * 86_400_000, endedAt: firstSun23Utc + w * 7 * 86_400_000 + 1000, durationMs: 1000 },
          audience: "private",
          sensitivityLabels: [],
          deletedSinceCapture: false,
          createdAt: firstSun23Utc + w * 7 * 86_400_000,
        });
      }
      const scanBob = await ok<{ created: LearningProposalRecord[] }>("models.learning.proposals.scan", { targetScope: "personal" }, bob);
      const jstFlowProp = scanBob.created.find((p) => p.kind === "flow" && p.title.includes("Tokyo Monday Briefing"));
      assert.ok(jstFlowProp, `Expected flow proposal for Tokyo Monday Briefing: ${JSON.stringify(scanBob.created)}`);
      assert.match(jstFlowProp!.title, /Monday/, "Sunday 23:00 UTC in Asia/Tokyo must be detected as Monday");
      assert.equal(jstFlowProp!.draftPayload.weekday, "Monday");
      assert.equal(jstFlowProp!.draftPayload.timeZone, "Asia/Tokyo");
      assert.equal(jstFlowProp!.draftPayload.schedule, "FREQ=WEEKLY;BYDAY=MO");

      // 2. Accepting flow proposal with explicit Idempotency-Key persists a real DISABLED draft flow via automation.flow.create
      //    without nested Idempotency-Key self-conflict (Round 1 Finding #6), returning flowId + flowUrl!
      const decidedFlow = await ok<{
        flowId?: string;
        flowUrl?: string;
        draftedFlow?: { id?: string; enabled?: boolean; flowUrl?: string };
      }>("models.learning.proposals.decide", { id: jstFlowProp!.id, decision: "accept" }, { ...bob, "idempotency-key": `idem-flow-${Date.now()}` });
      assert.ok(decidedFlow.flowId, `Accepting flow proposal must create a real flowId: ${JSON.stringify(decidedFlow)}`);
      assert.equal(decidedFlow.flowUrl, `#/flows/f/${encodeURIComponent(decidedFlow.flowId!)}`);
      const persistedFlow = await ok<{ id: string; enabled: boolean }>("automation.flow.get", { id: decidedFlow.flowId! }, bob);
      assert.equal(persistedFlow.id, decidedFlow.flowId);
      assert.equal(persistedFlow.enabled, false, "Accepted flow proposal must be saved disabled (enabled: false)");

      // 3. Accepting personal & organization skill proposals (with explicit Idempotency-Key headers) creates & publishes real Copilot skills!
      const bobSkillProp = scanBob.created.find((p) => p.kind === "skill" && p.title.includes("Tokyo Monday Briefing"));
      assert.ok(bobSkillProp, "Expected personal skill proposal from 4 repeated confirmed trajectories");
      const decidedPersonalSkill = await ok<{ createdSkillId?: string }>(
        "models.learning.proposals.decide", { id: bobSkillProp!.id, decision: "accept" }, { ...bob, "idempotency-key": `idem-pskill-${Date.now()}` },
      );
      assert.ok(decidedPersonalSkill.createdSkillId, "Accepting personal skill proposal must create a real skill via copilot.skill.create");
      const personalSkillGot = await ok<{ id: string; scope: string }>("copilot.skill.get", { id: decidedPersonalSkill.createdSkillId! }, bob);
      assert.equal(personalSkillGot.scope, "personal");

      // Org skill proposal (>=2 distinct users) -> accepting with Idempotency-Key creates & publishes an organization skill!
      const tNow = Date.now();
      for (const [idx, uid, deptId] of [[0, "bob", sales.id], [1, "bob", sales.id], [2, "bob", sales.id], [3, "carol", eng.id], [4, "carol", eng.id]] as const) {
        await database.learning.addCapture({
          id: `org-skill-cap-${idx}-${tNow}`,
          workspace: "default",
          userId: uid,
          departmentId: deptId,
          kind: "trajectory",
          app: "drive",
          captureMode: "structure_only",
          outcome: "accepted",
          capabilityIds: ["drive.file.list"],
          objectTypes: ["Org Quarterly Close"],
          approvals: [],
          timings: { startedAt: tNow, endedAt: tNow + 100, durationMs: 100 },
          audience: "org_wide",
          sensitivityLabels: [],
          deletedSinceCapture: false,
          createdAt: tNow,
        });
      }
      const orgScan = await ok<{ created: LearningProposalRecord[] }>("models.learning.proposals.scan", { targetScope: "organization" }, ada);
      const orgSkillProp = orgScan.created.find((p) => p.kind === "skill" && p.title.includes("Org Quarterly Close"));
      assert.ok(orgSkillProp, "Expected org skill proposal across bob & carol");
      const decidedOrgSkill = await ok<{ createdSkillId?: string; publishedSkillId?: string }>(
        "models.learning.proposals.decide", { id: orgSkillProp!.id, decision: "accept" }, { ...ada, "idempotency-key": `idem-oskill-${Date.now()}` },
      );
      assert.ok(decidedOrgSkill.publishedSkillId, "Accepting org skill proposal must publish via copilot.skill.publish");
      const orgSkillGot = await ok<{ id: string; scope: string }>("copilot.skill.get", { id: decidedOrgSkill.publishedSkillId! }, ada);
      assert.equal(orgSkillGot.scope, "organization");

      // 4. Part L.5 Eval Set Hygiene: eval_set requires human-curated / human-edited / human-approved items and
      //    NEVER auto-draws uncurated raw model outputs (`outcome: "accepted"` or `"rejected"`).
      await ok("models.learning.policy.set", {
        scopeType: "department",
        scopeId: sales.id,
        app: "*",
        structureCapture: true,
        contentCapture: true,
        regionalDutiesConfirmed: true,
      }, ada);
      const rawAccepted = await ok<{ id: string }>("models.learning.capture.record", {
        kind: "ai_outcome",
        app: "copilot",
        outcome: "accepted",
        audience: "org_wide",
        content: { prompt: "Summarize raw uncurated output", answer: "UNCURATED_RAW_MODEL_OUTPUT" },
      }, bob);
      const rawRejected = await ok<{ id: string }>("models.learning.capture.record", {
        kind: "ai_outcome",
        app: "copilot",
        outcome: "rejected",
        audience: "org_wide",
        content: { prompt: "Bad draft", answer: "REJECTED_RAW_MODEL_OUTPUT" },
      }, bob);
      const humanEdited = await ok<{ id: string }>("models.learning.capture.record", {
        kind: "ai_outcome",
        app: "copilot",
        outcome: "edited",
        audience: "org_wide",
        content: { prompt: "Draft customer reply", draft: "Initial draft", edited: "HUMAN_CURATED_GOLD_REPLY" },
      }, bob);

      const evalDef = await ok<{ id: string }>("models.learning.dataset.create", {
        name: "Strict L.5 Eval Set",
        kinds: ["eval_set"],
        departments: [sales.id],
      }, ada);
      const evalBuilt = await ok<{ id: string }>("models.learning.release.build", { datasetId: evalDef.id }, ada);
      const evalSamples = (await ok<{ samples: Array<{ captureId?: string; payload: { expected?: string } }> }>(
        "models.learning.sample.list", { releaseId: evalBuilt.id }, ada,
      )).samples;
      assert.ok(evalSamples.some((s) => s.captureId === humanEdited.id), "Human-edited curated item must be admitted to eval_set");
      assert.ok(!evalSamples.some((s) => s.captureId === rawAccepted.id), "Part L.5: uncurated raw 'accepted' model output must NEVER enter eval_set");
      assert.ok(!evalSamples.some((s) => s.captureId === rawRejected.id), "Part L.5: raw 'rejected' model output must NEVER enter eval_set");
    });
}
