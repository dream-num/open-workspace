import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import {
  openAiDpoToTrlPreference,
  type LearningEmployeeNotice, type LearningErasureRecord, type LearningExportJob,
  type LearningRelease, type LearningReleaseSample, type ModelEvaluationRecord, type ModelRolloutRule,
} from "@open-workspace/core/learning";
import type { KnowledgeSearchPage, OntologyGraphView } from "@open-workspace/core/knowledge";
import { serviceAccountCapabilities as saOps, type ServiceAccountIssue } from "@open-workspace/core/service-account";
import { teamDriveOperations } from "@open-workspace/core/team-drives";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { readZipArchive } from "@open-workspace/server-core/data-export";
import { validateLearningExportPackage } from "@open-workspace/models-server/learning-export-format";
import { accountsServer, bearer, PAGE, turnOnWithDefaults, type Headers } from "./testing.ts";

/*
 * BP54: Learning Data for Organization's Own Models + Ontology Graph View (Part D, D.1-D.6).
 *
 * Dual-DB (SQLite + PostgreSQL) acceptance + security regression suite verifying:
 * - All 7 scenarios in D.6 over HTTP and MCP;
 * - Security regressions:
 *   #1 S3 SSRF, bucket/prefix validation, external bucket credential requirement, safe local storage location
 *   #2 HF/Provider SSRF, repoId/uploadPath traversal, HTTP 302 redirect refusal
 *   #3 Export ZIP download route rejects delegated OAuth apps & sets CSP/CORP headers
 *   #4 Erasure supersedes unexported releases, blocks export/eval of erased contributors (409), notifies admins
 *   #5 BP21 folder-level holds, trashed ancestor folders, cited resource holds/labels, fail-closed governance
 *   #6 Guest & service-account access denial (403), strict schemas (400), admin-only cited_qa/org_style (403),
 *      Drive audience anti-spoofing, zero stored private/group content, capture.list content redaction
 *   #8 Evaluation status guard (409), org model policy enforcement (403), and usage metering
 *   #10 Copilot automatic capture records modelId & provider; provider normalization
 *   #11 Live Knowledge Graph cited_qa pull (org-wide Drive docs only; private docs never pulled)
 *   #12 Opt-out default contentOptOut=false, content-only opt-out reason, sub-department hierarchy inclusion
 *   #13 Post-export sample review blocked (409) & review on approved release reverts to in_review
 *   #14 Ontology graph filtered view has zero dangling edges
 *   #16 Dataset update / policy / rollout input & referential validation
 */

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

async function startFakeHttpServer(handler: (req: RecordedRequest, res: ServerResponse) => void) {
  const requests: RecordedRequest[] = [];
  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const recorded: RecordedRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(recorded);
      handler(recorded, res);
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

let fakeModelServer: Awaited<ReturnType<typeof startFakeHttpServer>>;
let fakeHubServer: Awaited<ReturnType<typeof startFakeHttpServer>>;
let pgServer: TestPostgres | undefined;

before(async () => {
  // OpenAI-compatible server offering baseline ("baseline-v1") and fine-tuned candidate ("org-finetuned-v2"),
  // a provider file upload endpoint `/v1/files`, and a `/v1/redirect` endpoint for redirect-refusal testing.
  fakeModelServer = await startFakeHttpServer((req, res) => {
    if (req.url === "/v1/redirect" && req.method === "POST") {
      res.statusCode = 302;
      res.setHeader("location", "http://169.254.169.254/latest/meta-data/");
      res.end();
      return;
    }
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/models" && req.method === "GET") {
      res.end(JSON.stringify({
        object: "list",
        data: [
          { id: "baseline-v1", object: "model", owned_by: "baseline", supported_parameters: ["tools", "structured_outputs"] },
          { id: "org-finetuned-v2", object: "model", owned_by: "org", supported_parameters: ["tools", "structured_outputs"] },
        ],
      }));
      return;
    }
    if (req.url === "/v1/files" && req.method === "POST") {
      res.end(JSON.stringify({ id: "file-ft-001", status: "uploaded" }));
      return;
    }
    if (req.url === "/v1/chat/completions" && req.method === "POST") {
      const payload = JSON.parse(req.body) as { model?: string; stream?: boolean; messages?: { role: string; content: string }[] };
      const model = payload.model ?? "baseline-v1";
      const text = model === "org-finetuned-v2"
        ? "Approved contract summary for [PERSON_1] at [MONEY_1] with reference [ID_1]."
        : "Generic baseline response with different phrasing.";
      if (payload.stream) {
        res.setHeader("content-type", "text/event-stream");
        const chunk1 = {
          id: `chatcmpl-${model}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model,
          choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
        };
        const chunk2 = {
          id: `chatcmpl-${model}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 18, completion_tokens: 14, total_tokens: 32 },
        };
        res.end(`data: ${JSON.stringify(chunk1)}\n\ndata: ${JSON.stringify(chunk2)}\n\ndata: [DONE]\n\n`);
        return;
      }
      res.end(JSON.stringify({
        id: `chatcmpl-${model}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
        usage: { prompt_tokens: 18, completion_tokens: 14, total_tokens: 32 },
      }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not_found" }));
  });

  // Fake private Hugging Face Hub commit endpoint
  fakeHubServer = await startFakeHttpServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "POST" && req.url.startsWith("/api/datasets/")) {
      res.end(JSON.stringify({ commitOid: "abc123def456", commitUrl: `${fakeHubServer.url}${req.url}` }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not_found" }));
  });
});

after(async () => {
  await fakeModelServer?.close();
  await fakeHubServer?.close();
  await pgServer?.stop();
});

const engines = ["sqlite", "postgres"] as const;
const needsPostgres = (engine: (typeof engines)[number]) =>
  engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires WORKSPACE_TEST_DATABASE_URL" : false;

const MODULES = "files,drive,office,admin,organization,authorization,localization,notifications,knowledge,models,modelsfixture,copilot";

const basicHeader = (id: string, secret: string): Headers => ({
  authorization: `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}`,
});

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
  const bob = await srv.person("bob", "member");
  const carol = await srv.person("carol", "member");
  const dave = await srv.person("dave", "member");
  const gary = await srv.person("gary", "guest");
  // Ensure 10 active non-guest members so Part S.1 minimum group size (default 10) allows org-level capture listing.
  for (let i = 1; i <= 6; i++) {
    await srv.person(`emp${i}`, "member");
  }

  const ok = async <T = Record<string, unknown>>(id: string, input: object, who: Headers): Promise<T> => {
    const res = await srv.capability(id, input, who);
    assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
    return res.body as T;
  };
  // BP93: Enable `ai.operations` (default OFF) before exercising BP54 learning data & export capabilities.
  await ok("admin.featureSuites.set", { suiteId: "ai.operations", enabled: true }, ada);

  // Create Sales -> Enterprise Sales hierarchy and Engineering department
  const sales = await ok<{ id: string }>("organization.department.create", { name: "Sales" }, ada);
  const entSales = await ok<{ id: string }>("organization.department.create", { name: "Enterprise Sales", parentId: sales.id }, ada);
  const eng = await ok<{ id: string }>("organization.department.create", { name: "Engineering" }, ada);
  await ok("organization.member.departments.set", { userId: "bob", primaryDepartmentId: sales.id }, ada);
  await ok("organization.member.departments.set", { userId: "dave", primaryDepartmentId: entSales.id }, ada);
  await ok("organization.member.departments.set", { userId: "carol", primaryDepartmentId: eng.id }, ada);

  // Register OpenAI-compatible connection with baseline-v1 & org-finetuned-v2
  const conn = await ok<{ id: string }>("models.connection.create", {
    preset: "openai-compatible",
    name: "Org vLLM",
    address: `${fakeModelServer.url}/v1`,
    key: "test-vllm-key",
    private: true,
  }, ada);
  await ok("models.connection.test", { id: conn.id }, ada);
  await ok("models.model.update", { connection: conn.id, model: "baseline-v1", capabilities: ["chat", "tools", "structured-output"] }, ada);
  await ok("models.model.update", { connection: conn.id, model: "org-finetuned-v2", capabilities: ["chat", "tools", "structured-output"] }, ada);
  await ok("models.default.set", { kind: "chat", model: { connection: conn.id, model: "baseline-v1" } }, ada);
  await turnOnWithDefaults((id, input) => srv.capability(id, input, ada));

  const waitExportDone = async (exportId: string): Promise<LearningExportJob> => {
    for (let i = 0; i < 120; i++) {
      const got = await ok<LearningExportJob>("models.learning.export.get", { id: exportId }, ada);
      if (got.status === "completed" || got.status === "failed") return got;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.fail(`Export job ${exportId} did not finish in time.`);
  };

  return { ...srv, ada, bob, carol, dave, gary, sales, entSales, eng, conn, ok, waitExportDone };
}

for (const engine of engines) {
  test(`${engine}: BP54 full lifecycle + security regressions (D.6 #1–#7 + Findings #1–#16)`,
    { skip: needsPostgres(engine), timeout: 180_000 }, async (context) => {
      const ws = await setupWorkspace(context, engine);
      const { ada, bob, carol, dave, gary, sales, entSales, eng, conn, ok, call, capability, database, mcp, server, waitExportDone } = ws;

      // =========================================================================
      // Finding #6: Guest & Service-Account access blocked on member self-service learning APIs
      // =========================================================================
      const saIssue = await ok<ServiceAccountIssue>(saOps.create.id, {
        name: "Learning Audit Bot", purpose: "Verify non-person guard", responsible: "ada",
      }, ada);
      const saTokenRes = await call("POST", "/workspace-api/oauth/token",
        new URLSearchParams({ grant_type: "client_credentials" }).toString(),
        { "content-type": "application/x-www-form-urlencoded", ...basicHeader(saIssue.account.id, saIssue.credential.secret!) });
      assert.equal(saTokenRes.status, 200);
      const saHeaders = bearer(saTokenRes.body.access_token as string);

      for (const [label, headers] of [["guest", gary], ["service account", saHeaders]] as const) {
        assert.equal((await capability("models.learning.notice.get", {}, headers)).status, 403, `${label} must not read learning notice`);
        assert.equal((await capability("models.learning.optout.set", { contentOptOut: true }, headers)).status, 403, `${label} must not change opt-out`);
        assert.equal((await capability("models.learning.capture.record", { kind: "ai_outcome", app: "copilot", outcome: "accepted" }, headers)).status, 403, `${label} must not record learning capture`);
        assert.equal((await capability("models.learning.erasure.request", {}, headers)).status, 403, `${label} must not request self-erasure`);
      }

      // =========================================================================
      // D.6 #1: Structure-only capture ON by default (no content); per-department content opt-in
      // =========================================================================
      const bobNoticeBefore = await ok<LearningEmployeeNotice>("models.learning.notice.get", {}, bob);
      assert.equal(bobNoticeBefore.structureCaptureEnabled, true);
      assert.equal(bobNoticeBefore.contentCaptureEnabled, false);
      assert.match(bobNoticeBefore.notice, /structure-only/i);

      // Finding #12: setting only structureOptOut must NOT default contentOptOut to true!
      const carolOptInitial = await ok<LearningEmployeeNotice>("models.learning.optout.set", { structureOptOut: false }, carol);
      assert.equal(carolOptInitial.optOut.contentOptOut, false, "Unspecified contentOptOut must default to false");

      // Finding #6: strict additionalProperties rejection on content and timings
      assert.equal((await capability("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "accepted",
        content: { prompt: "ok", smuggledSecret: "should fail" },
      }, bob)).status, 400, "Unknown content property must be rejected by strict schema");
      assert.equal((await capability("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "accepted",
        timings: { durationMs: 10, smuggled: "bad" },
      }, bob)).status, 400, "Unknown timings property must be rejected by strict schema");

      // Finding #6: non-admin members cannot directly submit cited_qa or org_style captures
      assert.equal((await capability("models.learning.capture.record", {
        kind: "cited_qa", app: "knowledge", outcome: "accepted", audience: "org_wide",
        content: { question: "Q?", answer: "A" },
      }, bob)).status, 403, "Non-admin member must not directly record cited_qa");
      assert.equal((await capability("models.learning.capture.record", {
        kind: "org_style", app: "office", outcome: "accepted", audience: "org_wide",
        content: { templateTitle: "T", documentText: "Body" },
      }, bob)).status, 403, "Non-admin member must not directly record org_style");

      // AI draft edited by bob and approved trajectory by bob BEFORE enabling content capture -> structure_only, NO content!
      const cap1 = await ok<{ captured: boolean; id: string; captureMode: string }>("models.learning.capture.record", {
        kind: "ai_outcome",
        app: "copilot",
        outcome: "edited",
        modelId: "baseline-v1",
        provider: "openai-compatible",
        capabilityIds: ["office.document.write"],
        objectTypes: ["Document"],
        audience: "org_wide",
        content: { prompt: "Write renewal", draft: "Initial draft", edited: "Edited draft" },
      }, bob);
      assert.equal(cap1.captured, true);
      assert.equal(cap1.captureMode, "structure_only");

      const cap2 = await ok<{ captured: boolean; id: string; captureMode: string }>("models.learning.capture.record", {
        kind: "trajectory",
        app: "copilot",
        outcome: "approved",
        modelId: "baseline-v1",
        provider: "openai-compatible",
        capabilityIds: ["drive.file.get", "office.document.read"],
        objectTypes: ["Contract"],
        approvals: [{ capability: "office.document.read", decision: "approved", at: Date.now() }],
        audience: "org_wide",
        content: { prompt: "Review contract", answer: "Reviewed." },
      }, bob);
      assert.equal(cap2.captured, true);
      assert.equal(cap2.captureMode, "structure_only");

      const defaultCaptures = await ok<{ captures: { id: string; captureMode: string; hasContent: boolean; content?: unknown }[] }>("models.learning.capture.list", {}, ada);
      for (const rec of defaultCaptures.captures) {
        assert.equal(rec.captureMode, "structure_only");
        assert.equal(rec.hasContent, false);
        assert.equal(rec.content, undefined, "Structure-only capture must NEVER store content");
      }

      // Real Copilot run as carol (Engineering) automatically leaves a structure-only trajectory capture with modelId & provider (Finding #10)!
      // Under Part S.1, `models.learning.capture.list` strips per-person `userId` AND strips `departmentId` of suppressed (< minSize) departments.
      await ok<{ id: string }>("copilot.run.start", { prompt: "Summarize my day without disclosing content." }, carol);
      let carolAutoCapture: { id: string; kind: string; departmentId?: string; captureMode: string; modelId?: string; provider?: string; hasContent: boolean; content?: unknown; userId?: unknown } | undefined;
      for (let i = 0; i < 100; i++) {
        const list = await ok<{ captures: { id: string; kind: string; departmentId?: string; captureMode: string; modelId?: string; provider?: string; hasContent: boolean; content?: unknown; userId?: unknown }[] }>(
          "models.learning.capture.list", {}, ada);
        const match = list.captures.find((c) => c.id !== cap2.id && c.kind === "trajectory");
        if (match) {
          carolAutoCapture = match;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(carolAutoCapture, "Finished Copilot run must automatically push a structure-only trajectory capture");
      assert.equal("userId" in carolAutoCapture, false, "models.learning.capture.list must never expose per-person userId (Part S.1)");
      assert.equal("departmentId" in carolAutoCapture, false, "models.learning.capture.list must strip departmentId for suppressed < minSize departments (Part S.1)");
      assert.equal(carolAutoCapture.captureMode, "structure_only");
      assert.equal(carolAutoCapture.hasContent, false);
      assert.equal(carolAutoCapture.content, undefined);
      assert.equal(carolAutoCapture.modelId, "baseline-v1", "Copilot trajectory must record actual producing modelId (Finding #10)");
      assert.equal(carolAutoCapture.provider, "openai-compatible", "Copilot trajectory must record actual producing provider (Finding #10)");

      // Finding #16: policy.set rejects nonexistent departmentId with 404
      assert.equal((await capability("models.learning.policy.set", {
        scopeType: "department", scopeId: "dept-does-not-exist", app: "*", structureCapture: true, contentCapture: true,
      }, ada)).status, 404);

      // Enable content capture ONLY for department Sales (covers child Enterprise Sales too!)
      await ok("models.learning.policy.set", {
        scopeType: "department",
        scopeId: sales.id,
        app: "*",
        structureCapture: true,
        contentCapture: true,
        regionalDutiesConfirmed: true,
      }, ada);

      const bobNoticeAfter = await ok<LearningEmployeeNotice>("models.learning.notice.get", {}, bob);
      const daveNoticeAfter = await ok<LearningEmployeeNotice>("models.learning.notice.get", {}, dave);
      const carolNoticeAfter = await ok<LearningEmployeeNotice>("models.learning.notice.get", {}, carol);
      assert.equal(bobNoticeAfter.contentCaptureEnabled, true, "Sales member sees content capture enabled");
      assert.equal(daveNoticeAfter.contentCaptureEnabled, true, "Sub-department Enterprise Sales member inherits Sales content capture");
      assert.equal(carolNoticeAfter.contentCaptureEnabled, false, "Engineering member keeps content capture OFF");

      // BP54 automatic Copilot content capture: when department content capture is ON (Sales) and Copilot run targets
      // an org-wide Drive file, `runs.ts` resolves `isFileOrgWide` via `LEARNING_GOVERNANCE` and captures `audience: "org_wide"`
      // with `captureMode: "content"`; targeting a private Drive file remains `audience: "private"` (`structure_only`).
      const orgWideDoc = await ok<{ id: string }>("office.document.create", {
        kind: "doc",
        name: "Sales Org-Wide Playbook",
        text: "Standard Acme Corp enterprise renewal playbook.",
      }, bob);
      await ok("drive.access.grant", {
        id: orgWideDoc.id,
        subject: { kind: "members" },
        role: "viewer",
      }, bob);
      const privateDoc = await ok<{ id: string }>("office.document.create", {
        kind: "doc",
        name: "Bob Private Scratchpad",
        text: "Private notes never shared org-wide.",
      }, bob);
      const waitCaptureForSource = async (sourceId: string) => {
        for (let i = 0; i < 120; i++) {
          const list = await ok<{ captures: { id: string; kind: string; captureMode: string; audience: string; sourceResourceId?: string; hasContent: boolean }[] }>(
            "models.learning.capture.list", {}, ada);
          const found = list.captures.find((c) => c.kind === "trajectory" && c.sourceResourceId === sourceId);
          if (found) return found;
          await new Promise((r) => setTimeout(r, 40));
        }
        return undefined;
      };
      await ok<{ id: string }>("copilot.run.start", {
        prompt: "Summarize this org-wide sales playbook.",
        context: {
          schemaVersion: 1,
          contextId: `ctx-orgwide-${Date.now()}`,
          workspaceId: "default",
          moduleId: "office",
          surfaceId: `doc:${orgWideDoc.id}`,
          resources: [{ workspace: "default", type: "drive.file", id: orgWideDoc.id }],
          capturedAt: Date.now(),
          providerId: "office.doc",
        },
      }, bob);
      const orgWideAutoCap = await waitCaptureForSource(orgWideDoc.id);
      assert.ok(orgWideAutoCap, "Copilot run on org-wide Drive file must produce an automatic trajectory capture");
      assert.equal(orgWideAutoCap.audience, "org_wide", "Org-wide Drive file target must resolve audience=org_wide");
      assert.equal(orgWideAutoCap.captureMode, "content", "Sales dept with content capture ON must capture org-wide Copilot trajectory content");
      assert.equal(orgWideAutoCap.hasContent, true);
      // Part L.5 regression: an automatic read-only Copilot run without human confirmation MUST NOT be marked outcome="approved"
      // and MUST NOT be auto-ingested into an `eval_set` dataset release!
      const rawOrgCap = await database.learning.getCapture("default", orgWideAutoCap.id);
      assert.ok(rawOrgCap, "Automatic org-wide Copilot capture must exist in repository");
      assert.equal(rawOrgCap!.outcome, "accepted", "Unconfirmed automatic Copilot run must record outcome='accepted', never 'approved'");
      assert.ok(rawOrgCap!.approvals.every((a) => a.decision === "auto"), "Unprompted read-only tool calls must record decision='auto'");
      const autoEvalDef = await ok<{ id: string }>("models.learning.dataset.create", {
        name: "Auto Copilot Eval Hygiene Check",
        kinds: ["eval_set"],
        departments: [sales.id],
      }, ada);
      const autoEvalRel = await ok<{ id: string }>("models.learning.release.build", { datasetId: autoEvalDef.id }, ada);
      const autoEvalSamples = (await ok<{ samples: Array<{ captureId?: string }> }>(
        "models.learning.sample.list", { releaseId: autoEvalRel.id }, ada,
      )).samples;
      assert.ok(
        !autoEvalSamples.some((s) => s.captureId === orgWideAutoCap.id),
        "Part L.5: automatic read-only Copilot run on an org-wide Drive file must NEVER auto-enter eval_set",
      );

      await ok<{ id: string }>("copilot.run.start", {
        prompt: "Summarize my private scratchpad.",
        context: {
          schemaVersion: 1,
          contextId: `ctx-private-${Date.now()}`,
          workspaceId: "default",
          moduleId: "office",
          surfaceId: `doc:${privateDoc.id}`,
          resources: [{ workspace: "default", type: "drive.file", id: privateDoc.id }],
          capturedAt: Date.now(),
          providerId: "office.doc",
        },
      }, bob);
      const privateAutoCap = await waitCaptureForSource(privateDoc.id);
      assert.ok(privateAutoCap, "Copilot run on private Drive file must still produce a structure-only trajectory capture");
      assert.equal(privateAutoCap.audience, "private", "Private Drive file target must keep audience=private");
      assert.equal(privateAutoCap.captureMode, "structure_only", "Private Drive file target must NEVER capture content even when dept content capture is ON");
      assert.equal(privateAutoCap.hasContent, false);

      // Record edited drafts in Sales (bob & sub-department dave) -> captures content; Engineering (carol) -> structure_only!
      const salesEdit = await ok<{ captured: boolean; id: string; captureMode: string }>("models.learning.capture.record", {
        kind: "ai_outcome",
        app: "copilot",
        outcome: "edited",
        modelId: "baseline-v1",
        provider: "openai-compatible",
        capabilityIds: ["office.document.write"],
        objectTypes: ["Document"],
        audience: "org_wide",
        content: {
          prompt: "Summarize contract for Alice Johnson (alice.johnson@acme.test) worth $45,000 with ID EMP-77889.",
          draft: "Verbose initial draft for Alice Johnson at $45,000.",
          edited: "Approved contract summary for Alice Johnson at $45,000 with reference EMP-77889.",
        },
      }, bob);
      assert.equal(salesEdit.captureMode, "content");

      // Sub-department (Enterprise Sales) capture by dave — verifies Finding #12 sub-department inclusion AND provides a clean non-bob eval sample!
      const entSalesEdit = await ok<{ captured: boolean; id: string; captureMode: string }>("models.learning.capture.record", {
        kind: "ai_outcome",
        app: "copilot",
        outcome: "edited",
        modelId: "baseline-v1",
        provider: "openai-compatible",
        capabilityIds: ["office.document.write"],
        objectTypes: ["Document"],
        audience: "org_wide",
        content: {
          prompt: "Summarize enterprise renewal for Alice Johnson worth $60,000 with ID EMP-99100.",
          draft: "Long enterprise draft for Alice Johnson at $60,000.",
          edited: "Approved contract summary for Alice Johnson at $60,000 with reference EMP-99100.",
        },
      }, dave);
      assert.equal(entSalesEdit.captureMode, "content");

      // Finding #6: capture.list MUST redact raw content (return hasContent: true, content: undefined)
      const listedWithContent = await ok<{ captures: { id: string; hasContent: boolean; content?: unknown }[] }>("models.learning.capture.list", {}, ada);
      const salesListRow = listedWithContent.captures.find((c) => c.id === salesEdit.id);
      assert.ok(salesListRow);
      assert.equal(salesListRow.hasContent, true);
      assert.equal(salesListRow.content, undefined, "capture.list must NOT expose raw un-deidentified content (Finding #6)");

      const engEdit = await ok<{ captured: boolean; id: string; captureMode: string }>("models.learning.capture.record", {
        kind: "ai_outcome",
        app: "copilot",
        outcome: "edited",
        modelId: "baseline-v1",
        provider: "openai-compatible",
        capabilityIds: ["office.document.write"],
        objectTypes: ["Document"],
        audience: "org_wide",
        content: { prompt: "Engineering doc", draft: "Eng draft", edited: "Eng edited" },
      }, carol);
      assert.equal(engEdit.captureMode, "structure_only");

      // Finding #12: content-only policy (structureCapture: false, contentCapture: true) with contentOptOut returns reason: "opted_out"
      await ok("models.learning.policy.set", { scopeType: "department", scopeId: sales.id, app: "contentonlyapp", structureCapture: false, contentCapture: true, regionalDutiesConfirmed: true }, ada);
      const optedOutNotice = await ok<LearningEmployeeNotice>("models.learning.optout.set", { contentOptOut: true, reason: "testing opt-out" }, bob);
      assert.equal(optedOutNotice.contentCaptureEnabled, false);
      const whileOptedOut = await ok<{ captured: boolean; captureMode?: string }>("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "accepted", audience: "org_wide",
        content: { prompt: "Should be stripped", answer: "Stripped" },
      }, bob);
      assert.equal(whileOptedOut.captureMode, "structure_only");
      const contentOnlyOptedOut = await ok<{ captured: boolean; reason?: string }>("models.learning.capture.record", {
        kind: "ai_outcome", app: "contentonlyapp", outcome: "accepted", audience: "org_wide",
        content: { prompt: "Content only", answer: "Blocked by opt-out" },
      }, bob);
      assert.equal(contentOnlyOptedOut.captured, false);
      assert.equal(contentOnlyOptedOut.reason, "opted_out");
      await ok("models.learning.optout.set", { contentOptOut: false, structureOptOut: false }, bob);

      // =========================================================================
      // D.6 #2 + Findings #5 & #6: Audience enforcement, anti-spoofing, provider normalization,
      //         BP21 holds (file + folder ancestor + citation), BP21 deletions (file + parent folder), BP30 labels
      // =========================================================================
      // Finding #6: group & private captures drop raw content AT CAPTURE TIME (captureMode === "structure_only")!
      const groupCap = await ok<{ captured: boolean; captureMode: string }>("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "edited", provider: "openai-compatible", audience: "group",
        content: { prompt: "Secret board plan", draft: "SECRET_GROUP_FACT draft", edited: "SECRET_GROUP_FACT final" },
      }, bob);
      assert.equal(groupCap.captureMode, "structure_only", "Group-audience capture must never store raw content");
      const privCap = await ok<{ captured: boolean; captureMode: string }>("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "edited", provider: "openai-compatible", audience: "private",
        content: { prompt: "Private HR note", draft: "SECRET_PRIVATE_FACT draft", edited: "SECRET_PRIVATE_FACT final" },
      }, bob);
      assert.equal(privCap.captureMode, "structure_only", "Private-audience capture must never store raw content");

      // Finding #6: unshared private Drive doc spoofing audience: "org_wide" is downgraded to private/structure_only!
      const unsharedDoc = await ok<{ id: string }>("office.document.create", { name: "Unshared Private Doc", kind: "doc" }, ada);
      const spoofedCap = await ok<{ captured: boolean; captureMode: string }>("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "edited", provider: "openai-compatible", audience: "org_wide",
        sourceResourceType: "drive.file", sourceResourceId: unsharedDoc.id,
        content: { prompt: "Spoofed org-wide", draft: "SPOOFED_PRIVATE_DOC_DRAFT", edited: "SPOOFED_PRIVATE_DOC_EDITED" },
      }, bob);
      assert.equal(spoofedCap.captureMode, "structure_only", "Unshared Drive file spoofing org_wide must drop content");

      // Round 2 #3: isFileOrgWide rejects restricted Team Drive (allowNonMembers=false), trashed Team Drive, and mounted external files!
      const restrictedTd = await ok<{ id: string }>(teamDriveOperations.create.id, { name: "Restricted Team Drive" }, ada);
      const tdRestrictedDoc = await ok<{ id: string }>("office.document.create", { name: "Restricted TD File", kind: "doc", folder: restrictedTd.id }, ada);
      await ok("drive.access.grant", { id: tdRestrictedDoc.id, subject: { kind: "members" }, role: "viewer" }, ada);
      await ok(teamDriveOperations.update.id, { id: restrictedTd.id, settings: { allowNonMembers: false }, expectedVersion: 0 }, ada);
      const tdRestrictedCap = await ok<{ captured: boolean; captureMode: string }>("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "edited", provider: "openai-compatible", audience: "org_wide",
        sourceResourceType: "drive.file", sourceResourceId: tdRestrictedDoc.id,
        content: { prompt: "Restricted TD", draft: "RESTRICTED_TD_DRAFT", edited: "RESTRICTED_TD_EDITED" },
      }, bob);
      assert.equal(tdRestrictedCap.captureMode, "structure_only", "File inside Team Drive with allowNonMembers=false must NOT be treated as org_wide");

      const trashedTd = await ok<{ id: string }>(teamDriveOperations.create.id, { name: "Trashed Team Drive" }, ada);
      const tdTrashedDoc = await ok<{ id: string }>("office.document.create", { name: "Trashed TD File", kind: "doc", folder: trashedTd.id }, ada);
      await ok("drive.access.grant", { id: tdTrashedDoc.id, subject: { kind: "members" }, role: "viewer" }, ada);
      await ok("drive.file.trash", { id: trashedTd.id }, ada);
      const tdTrashedCap = await ok<{ captured: boolean; captureMode: string }>("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "edited", provider: "openai-compatible", audience: "org_wide",
        sourceResourceType: "drive.file", sourceResourceId: tdTrashedDoc.id,
        content: { prompt: "Trashed TD", draft: "TRASHED_TD_DRAFT", edited: "TRASHED_TD_EDITED" },
      }, bob);
      assert.equal(tdTrashedCap.captureMode, "structure_only", "File inside trashed Team Drive must NOT be treated as org_wide");

      const mountedId = "mounted-nextcloud-doc-1";
      const mountedNow = Date.now();
      await database.files.put("default", "ada", {
        id: mountedId, name: "Mounted External Doc", kind: "doc", parentId: null, createdAt: mountedNow, modifiedAt: mountedNow,
        source: { provider: "nextcloud", id: "remote-1" },
      });
      await database.access.putGrant("default", {
        type: "drive.file", resource: mountedId, subject: { kind: "members" }, role: "viewer", grantedBy: "ada", grantedAt: mountedNow,
      });
      const mountedCap = await ok<{ captured: boolean; captureMode: string }>("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "edited", provider: "openai-compatible", audience: "org_wide",
        sourceResourceType: "drive.file", sourceResourceId: mountedId,
        content: { prompt: "Mounted file", draft: "MOUNTED_FILE_DRAFT", edited: "MOUNTED_FILE_EDITED" },
      }, bob);
      assert.equal(mountedCap.captureMode, "structure_only", "Mounted external file (found.source) must NOT be treated as org_wide");

      // Excluded provider capture with mixed casing/whitespace (Finding #10 provider normalization!)
      await ok("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "edited", provider: " OpenAI ", audience: "org_wide",
        content: { prompt: "From OpenAI", draft: "EXCLUDED_PROVIDER_TEXT", edited: "EXCLUDED_PROVIDER_EDITED" },
      }, bob);

      const shareOrgWide = (id: string) => ok("drive.access.grant", { id, subject: { kind: "members" }, role: "viewer" }, ada);

      // BP21 Legal Hold on an org-wide Drive file
      const heldFile = await ok<{ id: string }>("office.document.create", { name: "Held Contract", kind: "doc" }, ada);
      await shareOrgWide(heldFile.id);
      await ok("admin.retention.hold.create", {
        name: "Litigation Hold",
        app: "drive",
        targetResources: [heldFile.id],
        reason: "Active litigation preservation",
      }, ada);
      const heldCap = await ok<{ captureMode: string }>("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "edited", provider: "openai-compatible", audience: "org_wide",
        sourceResourceType: "drive.file", sourceResourceId: heldFile.id,
        content: { prompt: "Held doc", draft: "LEGAL_HOLD_DRAFT", edited: "LEGAL_HOLD_EDITED" },
      }, bob);
      assert.equal(heldCap.captureMode, "content");

      // Finding #5: Folder-level BP21 legal hold (`app: "drive"`, targetResources: [heldFolder.id]) excludes child Drive file!
      const heldFolder = await ok<{ id: string }>("drive.folder.create", { name: "Held Legal Folder" }, ada);
      await shareOrgWide(heldFolder.id);
      const childInHeldFolder = await ok<{ id: string }>("office.document.create", { name: "Child Held File", kind: "doc", folder: heldFolder.id }, ada);
      await ok("admin.retention.hold.create", {
        name: "Folder Litigation Hold",
        app: "drive",
        targetResources: [heldFolder.id],
        reason: "Folder-scoped preservation",
      }, ada);
      const folderHeldCap = await ok<{ captureMode: string }>("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "edited", provider: "openai-compatible", audience: "org_wide",
        sourceResourceType: "drive.file", sourceResourceId: childInHeldFolder.id,
        content: { prompt: "Child in held folder", draft: "FOLDER_HOLD_DRAFT", edited: "FOLDER_HOLD_EDITED" },
      }, bob);
      assert.equal(folderHeldCap.captureMode, "content");

      // Deleted Drive file capture (BP21 deletion omission)
      const deletedFile = await ok<{ id: string }>("office.document.create", { name: "Trashed Spec", kind: "doc" }, ada);
      await shareOrgWide(deletedFile.id);
      await ok("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "edited", provider: "openai-compatible", audience: "org_wide",
        sourceResourceType: "drive.file", sourceResourceId: deletedFile.id,
        content: { prompt: "Deleted doc", draft: "DELETED_FILE_DRAFT", edited: "DELETED_FILE_EDITED" },
      }, bob);
      await ok("drive.file.trash", { id: deletedFile.id }, ada);

      // Finding #5: Trashing an ancestor folder excludes child Drive file captures!
      const trashedFolder = await ok<{ id: string }>("drive.folder.create", { name: "Folder To Trash" }, ada);
      await shareOrgWide(trashedFolder.id);
      const childInTrashedFolder = await ok<{ id: string }>("office.document.create", { name: "Child In Trashed Folder", kind: "doc", folder: trashedFolder.id }, ada);
      await ok("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "edited", provider: "openai-compatible", audience: "org_wide",
        sourceResourceType: "drive.file", sourceResourceId: childInTrashedFolder.id,
        content: { prompt: "Child in trashed folder", draft: "TRASHED_PARENT_DRAFT", edited: "TRASHED_PARENT_EDITED" },
      }, bob);
      await ok("drive.file.trash", { id: trashedFolder.id }, ada);

      // BP30 Sensitivity label (Confidential / noDownload) on an org-wide Drive file
      const labeledFile = await ok<{ id: string }>("office.document.create", { name: "Restricted Filing", kind: "doc" }, ada);
      await shareOrgWide(labeledFile.id);
      const labelDef = await ok<{ id: string }>("drive.label.definition.create", {
        name: "Highly Confidential",
        description: "Restricted non-trainable classification",
        color: "red",
        rules: { noDownload: true, noExternalSharing: true },
      }, ada);
      await ok("drive.file.label.set", { id: labeledFile.id, labelId: labelDef.id, values: {} }, ada);
      await ok("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "edited", provider: "openai-compatible", audience: "org_wide",
        sourceResourceType: "drive.file", sourceResourceId: labeledFile.id,
        content: { prompt: "Confidential doc", draft: "SENSITIVE_LABEL_DRAFT", edited: "SENSITIVE_LABEL_EDITED" },
      }, bob);

      // Enable org-wide content capture for knowledge & office so admin ada can record org-wide cited_qa & org_style
      await ok("models.learning.policy.set", { scopeType: "organization", app: "knowledge", structureCapture: true, contentCapture: true, regionalDutiesConfirmed: true }, ada);
      await ok("models.learning.policy.set", { scopeType: "organization", app: "office", structureCapture: true, contentCapture: true, regionalDutiesConfirmed: true }, ada);

      // Finding #5: cited_qa capture citing a held Drive file is excluded!
      await ok("models.learning.capture.record", {
        kind: "cited_qa", app: "knowledge", outcome: "accepted", provider: "openai-compatible", audience: "org_wide",
        content: {
          question: "What does the held contract say?",
          answer: "CITED_HELD_ANSWER_MUST_NOT_LEAK.",
          citations: [{ resourceType: "drive.file", resourceId: heldFile.id, quote: "Held clause" }],
        },
      }, ada);

      // Clean org-wide cited_qa & org_style captures (recorded by admin ada) so all 5 dataset kinds are exercised!
      const cleanPolicyDoc = await ok<{ id: string }>("office.document.create", { name: "Finance Policy", kind: "doc" }, ada);
      await shareOrgWide(cleanPolicyDoc.id);
      await ok("models.learning.capture.record", {
        kind: "cited_qa", app: "knowledge", outcome: "accepted", provider: "openai-compatible", audience: "org_wide",
        content: {
          question: "What is our standard approval threshold?",
          answer: "Approvals over $10,000 require Finance review.",
          citations: [{ resourceType: "drive.file", resourceId: cleanPolicyDoc.id, quote: "Over $10,000 needs Finance." }],
        },
      }, ada);
      await ok("models.learning.capture.record", {
        kind: "org_style", app: "office", outcome: "accepted", provider: "openai-compatible", audience: "org_wide",
        content: { templateTitle: "Quarterly Memo", documentText: "Executive Summary prepared by Alice Johnson for $25,000 budget." },
      }, ada);

      // Finding #11 + Round 2 #4: Live Knowledge Graph citedQaCandidates pulls org-wide indexed Drive docs,
      // respects dataset.apps & period bounds, tracks contributorIds for erasure, and NEVER pulls private docs!
      const orgWideKgFolder = await ok<{ id: string }>("drive.folder.create", { name: "OrgWideKnowledgePolicyHandbook2026" }, ada);
      await shareOrgWide(orgWideKgFolder.id);
      const bobOrgWideKgFolder = await ok<{ id: string }>("drive.folder.create", { name: "BobOrgWidePlaybookKnowledgeNote2026" }, bob);
      await ok("drive.access.grant", { id: bobOrgWideKgFolder.id, subject: { kind: "members" }, role: "viewer" }, bob);
      const privateKgFolder = await ok<{ id: string }>("drive.folder.create", { name: "PrivateUnsharedExecutiveMemo2026" }, ada);
      for (const query of ["OrgWideKnowledgePolicyHandbook2026", "BobOrgWidePlaybookKnowledgeNote2026", "PrivateUnsharedExecutiveMemo2026"]) {
        const deadline = Date.now() + 25_000;
        let found = false;
        while (Date.now() < deadline) {
          const searchRes = await ok<KnowledgeSearchPage>("knowledge.search", { query }, ada);
          if (searchRes.passages.length > 0) { found = true; break; }
          await new Promise((r) => setTimeout(r, 60));
        }
        assert.ok(found, `Expected Knowledge Graph to index ${query}`);
      }
      const kgOnlyDataset = await ok<{ id: string }>("models.learning.dataset.create", {
        name: "Live Knowledge Graph Cited QA",
        kinds: ["cited_qa"],
        apps: ["drive"],
      }, ada);
      const kgRel = await ok<LearningRelease>("models.learning.release.build", { datasetId: kgOnlyDataset.id }, ada);
      const kgSamples = (await ok<{ samples: LearningReleaseSample[] }>("models.learning.sample.list", { releaseId: kgRel.id }, ada)).samples;
      const kgSerialized = JSON.stringify(kgSamples);
      assert.ok(kgSerialized.includes("OrgWideKnowledgePolicyHandbook2026"), "Live Knowledge Graph cited_qa must include org-wide indexed Drive resource (Finding #11)");
      assert.ok(kgSerialized.includes("BobOrgWidePlaybookKnowledgeNote2026"), "Live Knowledge Graph cited_qa must include bob's org-wide indexed Drive resource before erasure");
      assert.ok(!kgSerialized.includes("PrivateUnsharedExecutiveMemo2026"), "Live Knowledge Graph cited_qa must NEVER include unshared private Drive resource (Finding #11)");

      // Round 2 #4: dataset.apps=["chat"] skips live Knowledge/Drive citedQaCandidates, and out-of-period periodEnd excludes newer passages!
      const kgWrongAppDataset = await ok<{ id: string }>("models.learning.dataset.create", {
        name: "Chat Only Cited QA",
        kinds: ["cited_qa"],
        apps: ["chat"],
      }, ada);
      const kgWrongAppRel = await ok<LearningRelease>("models.learning.release.build", { datasetId: kgWrongAppDataset.id }, ada);
      assert.equal(kgWrongAppRel.stats.includedCount, 0, "dataset.apps=['chat'] must NOT pull Drive/Knowledge citedQaCandidates");

      const kgOldPeriodDataset = await ok<{ id: string }>("models.learning.dataset.create", {
        name: "Historical Period Cited QA",
        kinds: ["cited_qa"],
        apps: ["drive"],
        periodEnd: 1000,
      }, ada);
      const kgOldPeriodRel = await ok<LearningRelease>("models.learning.release.build", { datasetId: kgOldPeriodDataset.id }, ada);
      assert.equal(kgOldPeriodRel.stats.includedCount, 0, "dataset.periodEnd must filter out newer Knowledge Graph candidates");

      // Publish an ontology version so release records non-zero ontologyVersion!
      const ontoState0 = await ok<{ revision: number }>("knowledge.ontology.settings", {}, ada);
      const ontoDraft = await ok<{ revision: number }>("knowledge.ontology.change", {
        expectedWorkspace: "default",
        expectedRevision: ontoState0.revision,
        action: "draft",
        mappings: [{ id: "org.Contract", kind: "type", source: "Document", description: "Signed customer contract" }],
      }, ada);
      const ontoPub = await ok<{ revision: number; published: number }>("knowledge.ontology.change", {
        expectedWorkspace: "default",
        expectedRevision: ontoDraft.revision,
        action: "publish",
      }, ada);
      assert.ok(ontoPub.published >= 1);

      // Create dataset definition covering all 5 kinds and excluding "openai"
      const dataset = await ok<{ id: string }>("models.learning.dataset.create", {
        name: "Org Skills & Eval",
        description: "Full BP54 dataset",
        kinds: ["trajectories", "preference_pairs", "cited_qa", "org_style", "eval_set"],
        excludedProviders: ["openai"],
        deidentificationRules: { replacePerson: true, replaceMoney: true, replaceIdentifier: true },
      }, ada);

      // Finding #16: dataset.update rejects blank name and inverted periodStart > periodEnd
      assert.equal((await capability("models.learning.dataset.update", { id: dataset.id, name: "   " }, ada)).status, 400);
      assert.equal((await capability("models.learning.dataset.update", { id: dataset.id, periodStart: 2000, periodEnd: 1000 }, ada)).status, 400);

      // Build release #1
      const rel1 = await ok<LearningRelease>("models.learning.release.build", { datasetId: dataset.id }, ada);
      assert.equal(rel1.status, "in_review");
      assert.equal(rel1.ontologyVersion, ontoPub.published);
      assert.ok(rel1.stats.excludedByProvider >= 1, `Expected excludedByProvider >= 1, got ${JSON.stringify(rel1.stats)}`);
      assert.ok(rel1.stats.excludedByHoldOrDeletion >= 5, `Expected excludedByHoldOrDeletion >= 5 (file hold, folder hold, file trash, folder trash, held citation), got ${JSON.stringify(rel1.stats)}`);
      assert.ok(rel1.stats.excludedBySensitivity >= 1, `Expected excludedBySensitivity >= 1, got ${JSON.stringify(rel1.stats)}`);
      assert.ok(rel1.stats.includedCount >= 4);

      const rel1Samples = (await ok<{ samples: LearningReleaseSample[] }>("models.learning.sample.list", { releaseId: rel1.id }, ada)).samples;
      const serializedAll = JSON.stringify(rel1Samples);
      // Verify NO restricted facts, spoofed docs, held/deleted/sensitive docs, held citations, excluded providers, or raw PII survived!
      for (const leaked of [
        "SECRET_GROUP_FACT", "SECRET_PRIVATE_FACT", "SPOOFED_PRIVATE_DOC", "EXCLUDED_PROVIDER",
        "LEGAL_HOLD_DRAFT", "FOLDER_HOLD_DRAFT", "DELETED_FILE_DRAFT", "TRASHED_PARENT_DRAFT",
        "SENSITIVE_LABEL_DRAFT", "CITED_HELD_ANSWER_MUST_NOT_LEAK", "PrivateUnsharedExecutiveMemo2026",
        "Alice Johnson", "alice.johnson@acme.test", "$45,000", "EMP-77889",
      ]) {
        assert.ok(!serializedAll.includes(leaked), `Release leaked forbidden string "${leaked}"`);
      }
      assert.ok(serializedAll.includes("[PERSON_1]"), "Expected [PERSON_1] placeholder");
      assert.ok(serializedAll.includes("[MONEY_1]"), "Expected [MONEY_1] placeholder");
      assert.ok(serializedAll.includes("[ID_1]"), "Expected [ID_1] placeholder");

      // Export MUST be refused before human review approval!
      const preReviewExport = await capability("models.learning.export.create", { releaseId: rel1.id, target: "download", format: "trl_jsonl" }, ada);
      assert.equal(preReviewExport.status, 409, "Export before human review must be refused");

      // Human reviewer inspects & approves samples, then approves release #1
      for (const sample of rel1Samples) {
        await ok("models.learning.sample.review", { releaseId: rel1.id, sampleId: sample.id, decision: "approved", note: "Verified clean" }, ada);
      }
      const approvedRel1 = await ok<LearningRelease>("models.learning.release.approve", { id: rel1.id }, ada);
      assert.equal(approvedRel1.status, "approved");
      assert.equal(approvedRel1.reviewers.length, 1);

      // =========================================================================
      // D.6 #3 & #4 + Findings #1, #2, #3, #9, #12, #13:
      //   Standard export package, sub-dept filtering, post-export immutability,
      //   SSRF / traversal / redirect / credential / download header hardening
      // =========================================================================
      // Build a dedicated preference_pairs dataset filtered to parent `Sales` (Finding #12: includes bob in Sales AND dave in child Enterprise Sales!)
      const prefDataset = await ok<{ id: string }>("models.learning.dataset.create", {
        name: "Sales Preference Pairs",
        kinds: ["preference_pairs"],
        departments: [sales.id],
        excludedProviders: ["openai"],
      }, ada);
      const prefRel = await ok<LearningRelease>("models.learning.release.build", { datasetId: prefDataset.id }, ada);
      const prefSamples = (await ok<{ samples: LearningReleaseSample[] }>("models.learning.sample.list", { releaseId: prefRel.id }, ada)).samples;
      assert.ok(prefSamples.length >= 2, `Expected both Sales (bob) and child Enterprise Sales (dave) samples, got ${prefSamples.length}`);
      assert.ok(prefSamples.some((s) => s.sourceDepartmentId === entSales.id), "Parent Sales filter must include child Enterprise Sales samples (Finding #12)");

      for (const s of prefSamples) await ok("models.learning.sample.review", { releaseId: prefRel.id, sampleId: s.id, decision: "approved" }, ada);
      await ok("models.learning.release.approve", { id: prefRel.id }, ada);

      // Finding #13: reviewing a sample on an already-approved (unexported) release reverts status back to in_review!
      await ok("models.learning.sample.review", { releaseId: prefRel.id, sampleId: prefSamples[0].id, decision: "approved", note: "Re-checked" }, ada);
      const revertedPref = await ok<LearningRelease>("models.learning.release.get", { id: prefRel.id }, ada);
      assert.equal(revertedPref.status, "in_review", "Reviewing a sample on an approved release must revert status to in_review (Finding #13)");
      await ok("models.learning.release.approve", { id: prefRel.id }, ada);

      // Build a second unexported approved release containing bob to verify Finding #4 (erasure supersedes unexported releases!)
      const unexportedBobRel = await ok<LearningRelease>("models.learning.release.build", { datasetId: prefDataset.id }, ada);
      const unexportedSamples = (await ok<{ samples: LearningReleaseSample[] }>("models.learning.sample.list", { releaseId: unexportedBobRel.id }, ada)).samples;
      for (const s of unexportedSamples) await ok("models.learning.sample.review", { releaseId: unexportedBobRel.id, sampleId: s.id, decision: "approved" }, ada);
      await ok("models.learning.release.approve", { id: unexportedBobRel.id }, ada);

      // Enable MCP administration early so we can also test Finding #3 (delegated OAuth app blocked on ZIP download!)
      await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada);
      const adaAdminApp = await ws.app("Ada Admin Tool", ada, "read write administer");

      // 3a. Direct download export in TRL JSONL
      const expTrlCreated = await ok<LearningExportJob>("models.learning.export.create", { releaseId: prefRel.id, target: "download", format: "trl_jsonl" }, ada);
      const expTrl = await waitExportDone(expTrlCreated.id);
      assert.equal(expTrl.status, "completed");
      assert.ok(expTrl.downloadUrl);

      // Finding #13 + Round 2 #1: post-export sample review AND release.approve are rejected with 409!
      const postExportReview = await capability("models.learning.sample.review", {
        releaseId: prefRel.id, sampleId: prefSamples[0].id, decision: "rejected",
      }, ada);
      assert.equal(postExportReview.status, 409, "Post-export sample mutation must be rejected with 409 (Finding #13)");
      const postExportApprove = await capability("models.learning.release.approve", { id: prefRel.id }, ada);
      assert.equal(postExportApprove.status, 409, "Re-approving an already-exported release must be rejected with 409 (Round 2 #1)");

      // Finding #3: non-admin download refused (403); delegated OAuth app download refused (403); admin person succeeds with CSP + CORP!
      const bobDownload = await server.app.inject({ method: "GET", url: expTrl.downloadUrl!, headers: { host: new URL(PAGE).host, ...bob } });
      assert.equal(bobDownload.statusCode, 403);
      const delegatedDownload = await server.app.inject({ method: "GET", url: expTrl.downloadUrl!, headers: { host: new URL(PAGE).host, ...adaAdminApp.headers } });
      assert.equal(delegatedDownload.statusCode, 403, "Delegated OAuth app must not download learning export ZIP directly (Finding #3)");

      const adaDownload = await server.app.inject({ method: "GET", url: expTrl.downloadUrl!, headers: { host: new URL(PAGE).host, ...ada } });
      assert.equal(adaDownload.statusCode, 200);
      assert.equal(adaDownload.headers["content-security-policy"], "default-src 'none'; sandbox");
      assert.equal(adaDownload.headers["cross-origin-resource-policy"], "same-origin");
      const trlFileMap = readZipArchive(adaDownload.rawPayload);
      assert.deepEqual(validateLearningExportPackage(trlFileMap, "trl_jsonl"), { valid: true, errors: [] });

      // BP57A privilege integration: custom admin role with `models.learning.manage` can administer learning data & download exports,
      // while unrelated admin capabilities stay blocked and revocation takes immediate effect.
      assert.equal((await capability("models.learning.policy.list", {}, dave)).status, 403);
      assert.equal((await server.app.inject({ method: "GET", url: expTrl.downloadUrl!, headers: { host: new URL(PAGE).host, ...dave } })).statusCode, 403);
      const learningRole = await ok<{ id: string }>("admin.role.create", {
        name: "Learning Data Steward",
        description: "Manages learning data policies, datasets and exports only.",
        privileges: ["models.learning.manage"],
      }, ada);
      const learningAssign = await ok<{ id: string }>("admin.role.assignment.assign", {
        roleId: learningRole.id,
        principalKind: "user",
        principalId: "carol",
        scopeKind: "organization",
      }, ada);
      assert.equal((await capability("models.learning.policy.list", {}, carol)).status, 200, "delegated models.learning.manage holder can read learning policies");
      assert.equal((await server.app.inject({ method: "GET", url: expTrl.downloadUrl!, headers: { host: new URL(PAGE).host, ...carol } })).statusCode, 200,
        "delegated models.learning.manage holder can download learning export ZIP");
      assert.equal((await capability("admin.role.create", {
        name: "Unauthorized Role",
        privileges: ["models.learning.manage"],
      }, carol)).status, 403, "delegated models.learning.manage holder cannot exercise unrelated admin privileges");
      await ok("admin.role.assignment.revoke", { id: learningAssign.id }, ada);
      assert.equal((await server.app.inject({ method: "GET", url: expTrl.downloadUrl!, headers: { host: new URL(PAGE).host, ...carol } })).statusCode, 403,
        "revoking models.learning.manage immediately blocks learning export ZIP download");

      // 4. OpenAI DPO export on same preference release -> lossless round-trip check!
      const expOpenAiCreated = await ok<LearningExportJob>("models.learning.export.create", { releaseId: prefRel.id, target: "download", format: "openai_dpo" }, ada);
      const expOpenAi = await waitExportDone(expOpenAiCreated.id);
      assert.equal(expOpenAi.status, "completed");
      const openAiDownload = await server.app.inject({ method: "GET", url: expOpenAi.downloadUrl!, headers: { host: new URL(PAGE).host, ...ada } });
      assert.equal(openAiDownload.statusCode, 200);
      const openAiFileMap = readZipArchive(openAiDownload.rawPayload);
      assert.deepEqual(validateLearningExportPackage(openAiFileMap, "openai_dpo"), { valid: true, errors: [] });

      const trlLines = trlFileMap.get("train.jsonl")!.toString("utf8").trim().split("\n").map((l) => JSON.parse(l));
      const openAiLines = openAiFileMap.get("train.jsonl")!.toString("utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(openAiLines.length, trlLines.length);
      for (let i = 0; i < trlLines.length; i++) {
        assert.deepEqual(openAiDpoToTrlPreference(openAiLines[i]), trlLines[i], "OpenAI DPO conversion must be 100% lossless");
      }

      // Finding #1: S3 SSRF, bucket/prefix validation, external credentials check, and safe local storage:// location
      assert.equal((await capability("models.learning.export.create", {
        releaseId: rel1.id, target: "s3", format: "trl_jsonl", endpoint: "http://169.254.169.254", bucket: "valid-bucket", token: "ak:sk",
      }, ada)).status, 400, "S3 metadata endpoint SSRF must be blocked");
      assert.equal((await capability("models.learning.export.create", {
        releaseId: rel1.id, target: "s3", format: "trl_jsonl", bucket: "BAD_BUCKET..", token: "ak:sk",
      }, ada)).status, 400, "Invalid S3 bucket name must be rejected");
      assert.equal((await capability("models.learning.export.create", {
        releaseId: rel1.id, target: "s3", format: "trl_jsonl", prefix: "../escape",
      }, ada)).status, 400, "S3 prefix with .. traversal must be rejected");
      assert.equal((await capability("models.learning.export.create", {
        releaseId: rel1.id, target: "s3", format: "trl_jsonl", prefix: "/leading/slash",
      }, ada)).status, 400, "S3 prefix with leading slash must be rejected");
      assert.equal((await capability("models.learning.export.create", {
        releaseId: rel1.id, target: "s3", format: "trl_jsonl", bucket: "external-org-bucket",
      }, ada)).status, 400, "External S3 custom bucket without explicit credentials must be rejected");
      assert.equal((await capability("models.learning.export.create", {
        releaseId: rel1.id, target: "s3", format: "trl_jsonl", region: "us-east-1;invalid!",
      }, ada)).status, 400, "Invalid S3 region must be rejected (Round 2 #2)");

      // 3b. S3 target export through deployment BLOB_STORAGE fallback (safe storage:// location without host path!)
      const expS3Created = await ok<LearningExportJob>("models.learning.export.create", {
        releaseId: rel1.id, target: "s3", format: "trl_jsonl", prefix: "org-datasets/rel1",
      }, ada);
      const expS3 = await waitExportDone(expS3Created.id);
      assert.equal(expS3.status, "completed");
      assert.match(expS3.deliveryLocation ?? "", /^storage:\/\/learning-exports-s3\//, "Local storage fallback must never leak host path");

      // 3c. Finding #2: HF SSRF, repoId traversal, hubUrl query rejection
      assert.equal((await capability("models.learning.export.create", {
        releaseId: rel1.id, target: "huggingface", format: "trl_jsonl",
        repoId: "acme/private-ds", hubUrl: "http://169.254.169.254", token: "hf_secret_123",
      }, ada)).status, 400, "SSRF to link-local metadata address must be refused");
      assert.equal((await capability("models.learning.export.create", {
        releaseId: rel1.id, target: "huggingface", format: "trl_jsonl",
        repoId: "acme/../other", hubUrl: fakeHubServer.url, token: "hf_secret_123",
      }, ada)).status, 400, "HF repoId traversal must be rejected");
      assert.equal((await capability("models.learning.export.create", {
        releaseId: rel1.id, target: "huggingface", format: "trl_jsonl",
        repoId: "acme/private-ds", hubUrl: `${fakeHubServer.url}?evil=1`, token: "hf_secret_123",
      }, ada)).status, 400, "HF hubUrl with query string must be rejected");

      const hubBefore = fakeHubServer.requests.length;
      const expHfCreated = await ok<LearningExportJob>("models.learning.export.create", {
        releaseId: rel1.id, target: "huggingface", format: "trl_jsonl",
        repoId: "acme/private-ds", hubUrl: fakeHubServer.url, token: "hf_secret_test_token",
      }, ada);
      const expHf = await waitExportDone(expHfCreated.id);
      assert.equal(expHf.status, "completed");
      assert.equal(fakeHubServer.requests.length, hubBefore + 1);
      const hfReq = fakeHubServer.requests.at(-1)!;
      assert.equal(hfReq.headers.authorization, "Bearer hf_secret_test_token");
      assert.ok(hfReq.body.includes("croissant.json") && hfReq.body.includes("README.md") && hfReq.body.includes("SHA256SUMS.txt"));
      assert.ok(!JSON.stringify(expHf).includes("hf_secret_test_token"), "Raw HF token must NEVER appear in export job response");

      // 3d. Finding #2: Provider upload API traversal rejection + HTTP 302 redirect refusal + valid upload
      for (const badPath of ["/../../etc", "/files?q=1", "/@evil.com/files"]) {
        assert.equal((await capability("models.learning.export.create", {
          releaseId: rel1.id, target: "provider_api", format: "trl_jsonl", connectionId: conn.id, uploadPath: badPath,
        }, ada)).status, 400, `Bad uploadPath "${badPath}" must be rejected`);
      }
      const expRedirectCreated = await ok<LearningExportJob>("models.learning.export.create", {
        releaseId: rel1.id, target: "provider_api", format: "trl_jsonl", connectionId: conn.id, uploadPath: "/redirect",
      }, ada);
      const expRedirect = await waitExportDone(expRedirectCreated.id);
      assert.equal(expRedirect.status, "failed", "HTTP 302 redirect during external upload must be refused (Finding #2)");
      assert.match(expRedirect.error ?? "", /redirect/i);

      const expProvCreated = await ok<LearningExportJob>("models.learning.export.create", {
        releaseId: rel1.id, target: "provider_api", format: "trl_jsonl", connectionId: conn.id, uploadPath: "/files",
      }, ada);
      const expProv = await waitExportDone(expProvCreated.id);
      assert.equal(expProv.status, "completed");
      assert.ok(fakeModelServer.requests.some((r) => r.url === "/v1/files" && r.method === "POST"));

      // =========================================================================
      // D.6 #5 + Finding #4: Erasure supersedes unexported releases, blocks export/eval (409),
      //   sends active in-app admin notification, purges captures, and omits user from next release
      // =========================================================================
      const erasure = await ok<LearningErasureRecord>("models.learning.erasure.request", { reason: "GDPR erasure" }, bob);
      assert.equal(erasure.userId, "bob");
      assert.ok(erasure.affectedReleases.some((r) => r.releaseId === rel1.id), "Affected releases must include rel1");
      assert.ok(erasure.exportedReleases.some((r) => r.releaseId === rel1.id), "Exported releases must include exported rel1");
      assert.match(erasure.adminNotice, /cannot be untrained/i);
      assert.ok(erasure.capturesPurged >= 1);

      // Unexported release containing bob was superseded by erasure, AND kgRel (which pulled bob's org-wide Drive doc) is also superseded!
      const unexportedAfterErasure = await ok<LearningRelease>("models.learning.release.get", { id: unexportedBobRel.id }, ada);
      assert.equal(unexportedAfterErasure.status, "superseded", "Erasure must mark unexported releases containing the erased user as superseded (Finding #4)");
      const kgRelAfterErasure = await ok<LearningRelease>("models.learning.release.get", { id: kgRel.id }, ada);
      assert.equal(kgRelAfterErasure.status, "superseded", "Erasure must supersede unexported KG cited_qa release containing erased contributor (Round 2 #4)");

      // Round 2 #1: re-approving an erasure-superseded release is rejected with 409!
      assert.equal((await capability("models.learning.release.approve", { id: unexportedBobRel.id }, ada)).status, 409,
        "Re-approving an erasure-superseded release must be rejected with 409 (Round 2 #1)");

      // Round 2 #4: rebuilding KG cited_qa dataset after bob's erasure excludes bob's org-wide Drive resource!
      const kgPostErasureRel = await ok<LearningRelease>("models.learning.release.build", { datasetId: kgOnlyDataset.id }, ada);
      assert.ok(kgPostErasureRel.stats.excludedByOptOutOrErasure >= 1, "Rebuilt KG cited_qa release must exclude erased contributor passages (Round 2 #4)");
      const kgPostErasureSamples = (await ok<{ samples: LearningReleaseSample[] }>("models.learning.sample.list", { releaseId: kgPostErasureRel.id }, ada)).samples;
      assert.ok(!JSON.stringify(kgPostErasureSamples).includes("BobOrgWidePlaybookKnowledgeNote2026"), "Erased user's KG passage must never appear in post-erasure release");
      assert.ok(JSON.stringify(kgPostErasureSamples).includes("OrgWideKnowledgePolicyHandbook2026"), "Non-erased org-wide KG passage remains eligible");

      // Exporting either the superseded release or re-exporting rel1 (which has erased bob) is refused with 409!
      assert.equal((await capability("models.learning.export.create", { releaseId: unexportedBobRel.id, target: "download", format: "trl_jsonl" }, ada)).status, 409);
      assert.equal((await capability("models.learning.export.create", { releaseId: rel1.id, target: "download", format: "trl_jsonl" }, ada)).status, 409,
        "Re-exporting a release containing an erased contributor must be blocked with 409 (Finding #4)");
      // Evaluating rel1 (contains erased bob) is also refused with 409!
      assert.equal((await capability("models.learning.evaluation.run", {
        name: "Blocked Eval on Erased Contributor",
        releaseId: rel1.id,
        useId: "modelsfixture.document",
        baselineModel: { connection: conn.id, model: "baseline-v1" },
        candidateModel: { connection: conn.id, model: "org-finetuned-v2" },
      }, ada)).status, 409, "Evaluating a release containing an erased contributor must be refused (Finding #4)");

      // Admin receives active in-app notification for exported releases containing erased user!
      const adminNotifs = await ok<{ notifications: { app: string; title: string; body?: string }[] }>("notifications.notification.list", { limit: 50 }, ada);
      assert.ok(adminNotifs.notifications.some((n) => n.app === "models" && (n.body?.includes("bob") || n.title.toLowerCase().includes("erasure"))),
        `Expected admin in-app notification for learning erasure (Finding #4), got: ${JSON.stringify(adminNotifs.notifications)}`);

      // Admin sees the erasure notice
      const erasuresListed = await ok<{ erasures: LearningErasureRecord[] }>("models.learning.erasure.list", {}, ada);
      assert.ok(erasuresListed.erasures.some((e) => e.id === erasure.id));

      // Subsequent capture attempt by erased bob is rejected, and next release leaves bob completely out (only dave remains in Sales)!
      const postErasureCapture = await ok<{ captured: boolean; reason?: string }>("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "accepted", audience: "org_wide",
      }, bob);
      assert.equal(postErasureCapture.captured, false);
      assert.equal(postErasureCapture.reason, "erased");

      const postErasureRel = await ok<LearningRelease>("models.learning.release.build", { datasetId: prefDataset.id }, ada);
      assert.equal(postErasureRel.releaseNumber, 3);
      const postErasureSamples = (await ok<{ samples: LearningReleaseSample[] }>("models.learning.sample.list", { releaseId: postErasureRel.id }, ada)).samples;
      assert.ok(postErasureSamples.every((s) => s.captureId !== salesEdit.id), "Post-erasure release must leave erased user completely out");
      assert.ok(postErasureSamples.some((s) => s.captureId === entSalesEdit.id), "Non-erased Enterprise Sales member dave remains eligible");

      // =========================================================================
      // D.6 #6 + Findings #8 & #16: Side-by-side eval policy/status/metering, gradual rollout, live routing & rollback
      // =========================================================================
      // Build a clean eval release from remaining active captures (dave + ada)
      const evalDataset = await ok<{ id: string }>("models.learning.dataset.create", {
        name: "Clean Eval Suite",
        kinds: ["eval_set"],
        departments: [sales.id],
      }, ada);
      const evalRel = await ok<LearningRelease>("models.learning.release.build", { datasetId: evalDataset.id }, ada);
      const evalSamples = (await ok<{ samples: LearningReleaseSample[] }>("models.learning.sample.list", { releaseId: evalRel.id }, ada)).samples;
      assert.ok(evalSamples.length >= 1);

      // Finding #8: evaluation refused while release is still in_review (409)!
      assert.equal((await capability("models.learning.evaluation.run", {
        name: "Premature Eval",
        releaseId: evalRel.id,
        useId: "modelsfixture.document",
        baselineModel: { connection: conn.id, model: "baseline-v1" },
        candidateModel: { connection: conn.id, model: "org-finetuned-v2" },
      }, ada)).status, 409, "Evaluation on unapproved in_review release must be refused (Finding #8)");

      for (const s of evalSamples) await ok("models.learning.sample.review", { releaseId: evalRel.id, sampleId: s.id, decision: "approved" }, ada);
      await ok("models.learning.release.approve", { id: evalRel.id }, ada);

      // Finding #8: organization models.policy.allowedModels is enforced during evaluation!
      await ok("admin.setting.change", { key: "models.policy.allowedModels", value: [`${conn.id}/baseline-v1`], expectedVersion: 0 }, ada);
      const policyBlockedEval = await capability("models.learning.evaluation.run", {
        name: "Policy-Blocked Candidate Eval",
        releaseId: evalRel.id,
        useId: "modelsfixture.document",
        baselineModel: { connection: conn.id, model: "baseline-v1" },
        candidateModel: { connection: conn.id, model: "org-finetuned-v2" },
      }, ada);
      assert.equal(policyBlockedEval.status, 403, "Evaluation must enforce org models.policy.allowedModels (Finding #8)");
      await ok("admin.setting.change", {
        key: "models.policy.allowedModels",
        value: [`${conn.id}/baseline-v1`, `${conn.id}/org-finetuned-v2`],
        expectedVersion: 1,
      }, ada);

      const usageBefore = await ok<{ model: string }[]>("models.usage.list", { use: "modelsfixture.document" }, ada);
      const evalResult = await ok<ModelEvaluationRecord>("models.learning.evaluation.run", {
        name: "Org Fine-Tuned v2 vs Baseline",
        releaseId: evalRel.id,
        useId: "modelsfixture.document",
        baselineModel: { connection: conn.id, model: "baseline-v1" },
        candidateModel: { connection: conn.id, model: "org-finetuned-v2" },
      }, ada);
      assert.equal(evalResult.status, "completed");
      assert.ok(evalResult.metrics && evalResult.metrics.totalItems >= 1);
      assert.ok(evalResult.metrics.candidateAvgScore > evalResult.metrics.baselineAvgScore,
        `Expected candidate (${evalResult.metrics.candidateAvgScore}) > baseline (${evalResult.metrics.baselineAvgScore})`);
      assert.ok(evalResult.metrics.candidateWins >= 1);

      // Finding #8: evaluation calls are metered in models.usage.list!
      const usageAfter = await ok<{ model: string }[]>("models.usage.list", { use: "modelsfixture.document" }, ada);
      assert.ok(usageAfter.length >= usageBefore.length + 2, "Evaluation calls must be metered in models.usage.list (Finding #8)");
      assert.ok(usageAfter.some((u) => u.model === "org-finetuned-v2"));

      // Finding #16: rollout.create rejects unknown useId and nonexistent departmentId (404)
      assert.equal((await capability("models.learning.rollout.create", {
        useId: "unknown.nonexistent.use",
        departmentId: sales.id,
        candidateModel: { connection: conn.id, model: "org-finetuned-v2" },
        percentage: 100,
      }, ada)).status, 404);
      assert.equal((await capability("models.learning.rollout.create", {
        useId: "modelsfixture.document",
        departmentId: "dept-missing",
        candidateModel: { connection: conn.id, model: "org-finetuned-v2" },
        percentage: 100,
      }, ada)).status, 404);

      // Roll out org-finetuned-v2 to 100% of Sales for modelsfixture.document
      const rollout = await ok<ModelRolloutRule>("models.learning.rollout.create", {
        useId: "modelsfixture.document",
        departmentId: sales.id,
        baselineModel: { connection: conn.id, model: "baseline-v1" },
        candidateModel: { connection: conn.id, model: "org-finetuned-v2" },
        evaluationId: evalResult.id,
        percentage: 100,
      }, ada);
      assert.equal(rollout.status, "active");

      // Call real model use as bob (Sales) vs carol (Engineering): bob gets org-finetuned-v2, carol gets baseline-v1!
      const bobCall = await ok<{ summary: string }>("modelsfixture.document.summarize", { text: "Summarize renewal" }, bob);
      assert.match(bobCall.summary, /Approved contract summary/, "Sales member must route to rolled-out candidate model");
      const carolCall = await ok<{ summary: string }>("modelsfixture.document.summarize", { text: "Summarize renewal" }, carol);
      assert.match(carolCall.summary, /Generic baseline response/, "Engineering member must stay on baseline model");

      // Roll back immediately -> bob reverts to baseline-v1!
      const rolledBack = await ok<ModelRolloutRule>("models.learning.rollout.rollback", { id: rollout.id }, ada);
      assert.equal(rolledBack.status, "rolled_back");
      const bobAfterRollback = await ok<{ summary: string }>("modelsfixture.document.summarize", { text: "Summarize renewal" }, bob);
      assert.match(bobAfterRollback.summary, /Generic baseline response/, "Sales member must revert immediately to baseline after rollback");

      // =========================================================================
      // D.6 #7 + Finding #14: Ontology Graph View (core, module, org., draft, no dangling edges, HTTP + MCP)
      // =========================================================================
      await ok("knowledge.ontology.change", {
        expectedWorkspace: "default",
        expectedRevision: ontoPub.revision,
        action: "draft",
        mappings: [
          { id: "org.Contract", kind: "type", source: "Document", description: "Signed customer contract" },
          { id: "org.Renewal", kind: "type", source: "Document", description: "Annual renewal draft" },
        ],
      }, ada);

      const fullGraph = await ok<OntologyGraphView>("knowledge.ontology.graph", {}, ada);
      assert.ok(fullGraph.nodes.some((n) => n.sourceKind === "core" && n.id === "Person"), "Graph must contain core nodes");
      assert.ok(fullGraph.nodes.some((n) => n.id === "org.Contract" && n.status === "published"), "Graph must contain published org.Contract");
      assert.ok(fullGraph.nodes.some((n) => n.id === "org.Renewal" && n.status === "draft"), "Graph must contain draft org.Renewal");
      assert.ok(fullGraph.edges.some((e) => e.from === "org.Contract" && e.to === "Document"));

      // Filter by source = organization -> Finding #14: ZERO dangling edges (every edge endpoint is in returned nodes)!
      const orgOnlyGraph = await ok<OntologyGraphView>("knowledge.ontology.graph", { source: "organization" }, ada);
      assert.ok(orgOnlyGraph.nodes.every((n) => n.sourceGroup === "organization"));
      assert.ok(orgOnlyGraph.nodes.some((n) => n.id === "org.Contract"));
      const orgNodeIds = new Set(orgOnlyGraph.nodes.map((n) => n.id));
      for (const edge of orgOnlyGraph.edges) {
        assert.ok(orgNodeIds.has(edge.from) && orgNodeIds.has(edge.to),
          `Filtered ontology graph must not return dangling edge ${edge.from} -> ${edge.to} (Finding #14)`);
      }

      // Filter by historical published version -> excludes unpublished draft org.Renewal!
      const v1Graph = await ok<OntologyGraphView>("knowledge.ontology.graph", { version: ontoPub.published }, ada);
      assert.ok(v1Graph.nodes.some((n) => n.id === "org.Contract" && n.status === "published"));
      assert.ok(!v1Graph.nodes.some((n) => n.id === "org.Renewal"), "Historical version must omit unpublished drafts");

      // Verify MCP access for both non-admin employee capability AND admin capabilities!
      const bobApp = await ws.app("Bob Assistant", bob);
      const mcpNoticeRes = await mcp("tools/call", { name: "models_learning_notice_get", arguments: {} }, bobApp.headers);
      assert.equal(mcpNoticeRes.status, 200);
      assert.notEqual(mcpNoticeRes.body.result.isError, true);

      const mcpGraphRes = await mcp("tools/call", { name: "knowledge_ontology_graph", arguments: { source: "organization" } }, adaAdminApp.headers);
      assert.equal(mcpGraphRes.status, 200);
      assert.notEqual(mcpGraphRes.body.result.isError, true);

      const mcpDatasetsRes = await mcp("tools/call", { name: "models_learning_dataset_list", arguments: {} }, adaAdminApp.headers);
      assert.equal(mcpDatasetsRes.status, 200);
      assert.notEqual(mcpDatasetsRes.body.result.isError, true);

      // =========================================================================
      // BP57: Delegated `models.learning.manage` admin privilege & non-admin delegation guards
      // =========================================================================
      // Round 1 Finding #1: a non-admin delegated OAuth/MCP app authorized by org admin `ada` (without administer:true)
      // and a guest MUST be refused (403) on other-user erasure, cited_qa, org_style, and admin learning reads!
      const adaNonAdminApp = await ws.app("Ada Non-Admin Delegated App", ada);
      for (const [label, headers] of [["non-admin delegated app of org admin", adaNonAdminApp.headers], ["guest", gary]] as const) {
        assert.equal(
          (await capability("models.learning.erasure.request", { userId: "bob", reason: "bypass check" }, headers)).status,
          403,
          `${label} must be refused on models.learning.erasure.request for another user`,
        );
        assert.equal(
          (await capability("models.learning.capture.record", {
            kind: "cited_qa", app: "knowledge", outcome: "accepted", audience: "org_wide",
            content: { question: "Q?", answer: "A" },
          }, headers)).status,
          403,
          `${label} must be refused on cited_qa capture`,
        );
        assert.equal(
          (await capability("models.learning.capture.record", {
            kind: "org_style", app: "office", outcome: "accepted", audience: "org_wide",
            content: { templateTitle: "Memo", documentText: "Body" },
          }, headers)).status,
          403,
          `${label} must be refused on org_style capture`,
        );
        assert.equal(
          (await capability("models.learning.policy.list", {}, headers)).status,
          403,
          `${label} must be refused on admin models.learning.policy.list`,
        );
      }

      // Without `models.learning.manage`, carol is rejected from cited_qa / org_style & admin learning APIs.
      assert.equal((await capability("models.learning.capture.record", {
        kind: "cited_qa", app: "knowledge", outcome: "accepted", audience: "org_wide",
        content: { question: "What is our SLA?", answer: "99.9% uptime." },
      }, carol)).status, 403);
      assert.equal((await capability("models.learning.policy.list", {}, carol)).status, 403);

      // Grant carol a custom admin role with ONLY `models.learning.manage` (non-owner member).
      const learningAdminRole = await ok<{ id: string }>("admin.role.create", {
        name: "Delegated Learning Curator (BP57)",
        description: "Delegated models.learning.manage holder (BP57)",
        privileges: ["models.learning.manage"],
      }, ada);
      await ok("admin.role.assignment.assign", {
        roleId: learningAdminRole.id,
        principalKind: "user",
        principalId: "carol",
        scopeKind: "organization",
      }, ada);

      // Now carol CAN submit cited_qa & org_style captures and manage learning datasets & policies!
      const carolCitedQa = await ok<{ captured: boolean; id: string }>("models.learning.capture.record", {
        kind: "cited_qa", app: "knowledge", outcome: "accepted", audience: "org_wide",
        content: { question: "What is our SLA?", answer: "99.9% uptime." },
      }, carol);
      assert.equal(carolCitedQa.captured, true, "models.learning.manage holder must be allowed to submit cited_qa");
      const carolOrgStyle = await ok<{ captured: boolean; id: string }>("models.learning.capture.record", {
        kind: "org_style", app: "office", outcome: "accepted", audience: "org_wide",
        content: { templateTitle: "Quarterly Memo", documentText: "Concise executive summary." },
      }, carol);
      assert.equal(carolOrgStyle.captured, true, "models.learning.manage holder must be allowed to submit org_style");
      const carolPolicies = await ok<{ policies: unknown[] }>("models.learning.policy.list", {}, carol);
      assert.ok(Array.isArray(carolPolicies.policies), "models.learning.manage holder must be allowed to list policies");
      const carolAdminMe = await ok<{ privileges: string[]; isUnrestrictedAdmin: boolean }>("admin.me", {}, carol);
      assert.equal(carolAdminMe.isUnrestrictedAdmin, false);
      assert.ok(carolAdminMe.privileges.includes("models.learning.manage"));
    });
}
