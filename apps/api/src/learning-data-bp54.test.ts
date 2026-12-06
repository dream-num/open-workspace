import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import {
  openAiDpoToTrlPreference,
  type LearningEmployeeNotice, type LearningErasureRecord, type LearningExportJob,
  type LearningRelease, type LearningReleaseSample, type ModelEvaluationRecord, type ModelRolloutRule,
} from "@open-workspace/core/learning";
import type { OntologyGraphView } from "@open-workspace/core/knowledge";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { readZipArchive } from "@open-workspace/server-core/data-export";
import { validateLearningExportPackage } from "@open-workspace/models-server/learning-export-format";
import { accountsServer, PAGE, turnOnWithDefaults, type Headers } from "./testing.ts";

/*
 * BP54: Learning Data for Organization's Own Models + Ontology Graph View (Part D, D.1-D.6).
 *
 * Dual-DB (SQLite + PostgreSQL) acceptance suite verifying all 7 scenarios in D.6 over HTTP and MCP:
 * 1. Structure-only capture default ON (zero content); turning content capture ON for Sales captures content ONLY there;
 *    employee notice in Settings & self-service opt-out; Copilot run trajectory capture.
 * 2. Dataset build with ontology-type de-identification (Person, Money, Identifier -> placeholders), org-wide / structure-only
 *    audience filter (no restricted group/private facts), provider-terms exclusion, BP21 legal holds & deletions,
 *    BP30 sensitivity labels, all 5 dataset kinds, and mandatory human review queue before export.
 * 3. Standard queued export package (TRL JSONL + Croissant 1.0 & RAI 1.0 + HF Dataset Card + SHA256SUMS.txt)
 *    delivered via download ZIP, S3 connector store, private Hugging Face Hub API, and provider upload API + SSRF checks.
 * 4. Lossless preference release conversion to OpenAI-style DPO format and round-trip fidelity.
 * 5. Person erasure request lists affected & already-exported releases, generates admin notice, purges captures, and omits
 *    the person from all subsequent releases.
 * 6. Candidate model behind an OpenAI-compatible endpoint evaluated side-by-side against baseline on fixed eval release,
 *    rolled out to Sales department (verifying live routing difference vs Engineering), and instantly rolled back.
 * 7. Ontology Graph View (`knowledge.ontology.graph`) returning core, module, `org.` published and draft nodes + source
 *    and version filters over HTTP and MCP.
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
  // OpenAI-compatible server offering both baseline ("baseline-v1") and fine-tuned candidate ("org-finetuned-v2")
  // plus a provider file upload endpoint `/v1/files`.
  fakeModelServer = await startFakeHttpServer((req, res) => {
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

const MODULES = "files,drive,office,admin,organization,authorization,localization,knowledge,models,modelsfixture,copilot";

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

  const ok = async <T = Record<string, unknown>>(id: string, input: object, who: Headers): Promise<T> => {
    const res = await srv.capability(id, input, who);
    assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
    return res.body as T;
  };

  // Create Sales and Engineering departments, assign bob -> Sales, carol -> Engineering
  const sales = await ok<{ id: string }>("organization.department.create", { name: "Sales" }, ada);
  const eng = await ok<{ id: string }>("organization.department.create", { name: "Engineering" }, ada);
  await ok("organization.member.departments.set", { userId: "bob", primaryDepartmentId: sales.id }, ada);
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

  return { ...srv, ada, bob, carol, sales, eng, conn, ok, waitExportDone };
}

for (const engine of engines) {
  test(`${engine}: BP54 full lifecycle — capture defaults, department opt-in, governance safeguards, Croissant-RAI/TRL/OpenAI DPO export, erasure, eval/rollout/rollback, and Ontology Graph View (D.6 #1–#7)`,
    { skip: needsPostgres(engine), timeout: 120_000 }, async (context) => {
      const ws = await setupWorkspace(context, engine);
      const { ada, bob, carol, sales, eng, conn, ok, capability, mcp, server, waitExportDone } = ws;

      // =========================================================================
      // D.6 #1: Structure-only capture ON by default (no content); per-department content opt-in
      // =========================================================================
      const bobNoticeBefore = await ok<LearningEmployeeNotice>("models.learning.notice.get", {}, bob);
      assert.equal(bobNoticeBefore.structureCaptureEnabled, true);
      assert.equal(bobNoticeBefore.contentCaptureEnabled, false);
      assert.match(bobNoticeBefore.notice, /structure-only/i);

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

      const defaultCaptures = await ok<{ captures: { id: string; captureMode: string; content?: unknown }[] }>("models.learning.capture.list", {}, ada);
      for (const rec of defaultCaptures.captures) {
        assert.equal(rec.captureMode, "structure_only");
        assert.equal(rec.content, undefined, "Structure-only capture must NEVER store content");
      }

      // Real Copilot run as carol (Engineering) automatically leaves a structure-only trajectory capture via LEARNING_CAPTURE!
      await ok<{ id: string }>("copilot.run.start", { prompt: "Summarize my day without disclosing content." }, carol);
      let carolAutoCaptured = false;
      for (let i = 0; i < 100; i++) {
        const list = await ok<{ captures: { userId: string; kind: string; captureMode: string; content?: unknown }[] }>(
          "models.learning.capture.list", {}, ada);
        const match = list.captures.find((c) => c.userId === "carol" && c.kind === "trajectory");
        if (match) {
          assert.equal(match.captureMode, "structure_only");
          assert.equal(match.content, undefined, "Automatic Copilot capture in structure-only mode must store zero content");
          carolAutoCaptured = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(carolAutoCaptured, true, "Finished Copilot run must automatically push a structure-only trajectory capture");

      // Enable content capture ONLY for department Sales
      await ok("models.learning.policy.set", {
        scopeType: "department",
        scopeId: sales.id,
        app: "*",
        structureCapture: true,
        contentCapture: true,
      }, ada);

      const bobNoticeAfter = await ok<LearningEmployeeNotice>("models.learning.notice.get", {}, bob);
      const carolNoticeAfter = await ok<LearningEmployeeNotice>("models.learning.notice.get", {}, carol);
      assert.equal(bobNoticeAfter.contentCaptureEnabled, true, "Sales member sees content capture enabled");
      assert.equal(carolNoticeAfter.contentCaptureEnabled, false, "Engineering member keeps content capture OFF");

      // Record edited draft in Sales (bob) -> captures content! Record same in Engineering (carol) -> structure_only!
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

      // Also verify self-service opt-out stops content capture for bob, then re-enable for subsequent scenarios
      const optedOutNotice = await ok<LearningEmployeeNotice>("models.learning.optout.set", { contentOptOut: true, reason: "testing opt-out" }, bob);
      assert.equal(optedOutNotice.contentCaptureEnabled, false);
      const whileOptedOut = await ok<{ captured: boolean; captureMode: string }>("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "accepted", audience: "org_wide",
        content: { prompt: "Should be stripped", answer: "Stripped" },
      }, bob);
      assert.equal(whileOptedOut.captureMode, "structure_only");
      await ok("models.learning.optout.set", { contentOptOut: false, structureOptOut: false }, bob);

      // =========================================================================
      // D.6 #2: Dataset build safeguards — de-identification, audience filter,
      //         provider terms, BP21 holds & deletions, BP30 sensitivity labels, review queue
      // =========================================================================
      // Restricted group & private content captures (MUST be excluded from dataset!)
      await ok("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "edited", provider: "openai-compatible", audience: "group",
        content: { prompt: "Secret board plan", draft: "SECRET_GROUP_FACT draft", edited: "SECRET_GROUP_FACT final" },
      }, bob);
      await ok("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "edited", provider: "openai-compatible", audience: "private",
        content: { prompt: "Private HR note", draft: "SECRET_PRIVATE_FACT draft", edited: "SECRET_PRIVATE_FACT final" },
      }, bob);

      // Excluded provider capture (provider = "openai")
      await ok("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "edited", provider: "openai", audience: "org_wide",
        content: { prompt: "From OpenAI", draft: "EXCLUDED_PROVIDER_TEXT", edited: "EXCLUDED_PROVIDER_EDITED" },
      }, bob);

      // BP21 Legal Hold on a Drive file
      const heldFile = await ok<{ id: string }>("office.document.create", { name: "Held Contract", kind: "doc" }, ada);
      await ok("admin.retention.hold.create", {
        name: "Litigation Hold",
        app: "all",
        targetResources: [heldFile.id],
        reason: "Active litigation preservation",
      }, ada);
      await ok("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "edited", provider: "openai-compatible", audience: "org_wide",
        sourceResourceType: "drive.file", sourceResourceId: heldFile.id,
        content: { prompt: "Held doc", draft: "LEGAL_HOLD_DRAFT", edited: "LEGAL_HOLD_EDITED" },
      }, bob);

      // Deleted Drive file capture (BP21 deletion omission)
      const deletedFile = await ok<{ id: string }>("office.document.create", { name: "Trashed Spec", kind: "doc" }, ada);
      await ok("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "edited", provider: "openai-compatible", audience: "org_wide",
        sourceResourceType: "drive.file", sourceResourceId: deletedFile.id,
        content: { prompt: "Deleted doc", draft: "DELETED_FILE_DRAFT", edited: "DELETED_FILE_EDITED" },
      }, bob);
      await ok("drive.file.trash", { id: deletedFile.id }, ada);

      // BP30 Sensitivity label (Confidential / noDownload) on Drive file
      const labeledFile = await ok<{ id: string }>("office.document.create", { name: "Restricted Filing", kind: "doc" }, ada);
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

      // Org-wide cited_qa & org_style captures so all 5 dataset kinds are exercised!
      await ok("models.learning.capture.record", {
        kind: "cited_qa", app: "knowledge", outcome: "accepted", provider: "openai-compatible", audience: "org_wide",
        content: {
          question: "What is our standard approval threshold?",
          answer: "Approvals over $10,000 require Finance review.",
          citations: [{ resourceType: "drive.file", resourceId: "policy-1", quote: "Over $10,000 needs Finance." }],
        },
      }, bob);
      await ok("models.learning.capture.record", {
        kind: "org_style", app: "office", outcome: "accepted", provider: "openai-compatible", audience: "org_wide",
        content: { templateTitle: "Quarterly Memo", documentText: "Executive Summary prepared by Alice Johnson for $25,000 budget." },
      }, bob);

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

      // Build release #1
      const rel1 = await ok<LearningRelease>("models.learning.release.build", { datasetId: dataset.id }, ada);
      assert.equal(rel1.status, "in_review");
      assert.equal(rel1.ontologyVersion, ontoPub.published);
      assert.ok(rel1.stats.excludedByProvider >= 1, `Expected excludedByProvider >= 1, got ${JSON.stringify(rel1.stats)}`);
      assert.ok(rel1.stats.excludedByAudience >= 2, `Expected excludedByAudience >= 2, got ${JSON.stringify(rel1.stats)}`);
      assert.ok(rel1.stats.excludedByHoldOrDeletion >= 2, `Expected excludedByHoldOrDeletion >= 2, got ${JSON.stringify(rel1.stats)}`);
      assert.ok(rel1.stats.excludedBySensitivity >= 1, `Expected excludedBySensitivity >= 1, got ${JSON.stringify(rel1.stats)}`);
      assert.ok(rel1.stats.includedCount >= 4);

      const rel1Samples = (await ok<{ samples: LearningReleaseSample[] }>("models.learning.sample.list", { releaseId: rel1.id }, ada)).samples;
      const serializedAll = JSON.stringify(rel1Samples);
      // Verify NO restricted facts, held/deleted/sensitive docs, excluded providers, or raw PII survived!
      for (const leaked of [
        "SECRET_GROUP_FACT", "SECRET_PRIVATE_FACT", "EXCLUDED_PROVIDER", "LEGAL_HOLD_DRAFT",
        "DELETED_FILE_DRAFT", "SENSITIVE_LABEL_DRAFT", "Alice Johnson", "alice.johnson@acme.test", "$45,000", "EMP-77889",
      ]) {
        assert.ok(!serializedAll.includes(leaked), `Release leaked forbidden string "${leaked}"`);
      }
      // Verify deterministic placeholders are present!
      assert.ok(serializedAll.includes("[PERSON_1]"), "Expected [PERSON_1] placeholder");
      assert.ok(serializedAll.includes("[MONEY_1]"), "Expected [MONEY_1] placeholder");
      assert.ok(serializedAll.includes("[ID_1]"), "Expected [ID_1] placeholder");

      // Export MUST be refused before human review approval!
      const preReviewExport = await capability("models.learning.export.create", { releaseId: rel1.id, target: "download", format: "trl_jsonl" }, ada);
      assert.equal(preReviewExport.status, 409, "Export before human review must be refused");

      // Human reviewer inspects & approves samples, then approves the release
      for (const sample of rel1Samples) {
        await ok("models.learning.sample.review", { releaseId: rel1.id, sampleId: sample.id, decision: "approved", note: "Verified clean" }, ada);
      }
      const approvedRel1 = await ok<LearningRelease>("models.learning.release.approve", { id: rel1.id }, ada);
      assert.equal(approvedRel1.status, "approved");
      assert.equal(approvedRel1.reviewers.length, 1);

      // =========================================================================
      // D.6 #3 & #4: Standard export package (TRL + OpenAI DPO lossless + Croissant-RAI + HF Card + SHA256SUMS)
      //              across download, S3, Hugging Face Hub fake, Provider API fake + SSRF block
      // =========================================================================
      // Build a dedicated preference_pairs dataset to verify lossless TRL DPO <-> OpenAI DPO export!
      const prefDataset = await ok<{ id: string }>("models.learning.dataset.create", {
        name: "Sales Preference Pairs",
        kinds: ["preference_pairs"],
        departments: [sales.id],
        excludedProviders: ["openai"],
      }, ada);
      const prefRel = await ok<LearningRelease>("models.learning.release.build", { datasetId: prefDataset.id }, ada);
      const prefSamples = (await ok<{ samples: LearningReleaseSample[] }>("models.learning.sample.list", { releaseId: prefRel.id }, ada)).samples;
      assert.ok(prefSamples.length >= 1);
      for (const s of prefSamples) await ok("models.learning.sample.review", { releaseId: prefRel.id, sampleId: s.id, decision: "approved" }, ada);
      await ok("models.learning.release.approve", { id: prefRel.id }, ada);

      // 3a. Direct download export in TRL JSONL
      const expTrlCreated = await ok<LearningExportJob>("models.learning.export.create", { releaseId: prefRel.id, target: "download", format: "trl_jsonl" }, ada);
      const expTrl = await waitExportDone(expTrlCreated.id);
      assert.equal(expTrl.status, "completed");
      assert.ok(expTrl.downloadUrl);

      // Non-admin download refused (403); admin download succeeds (200) and ZIP passes strict Croissant-RAI + TRL validation!
      const bobDownload = await server.app.inject({ method: "GET", url: expTrl.downloadUrl!, headers: { host: new URL(PAGE).host, ...bob } });
      assert.equal(bobDownload.statusCode, 403);
      const adaDownload = await server.app.inject({ method: "GET", url: expTrl.downloadUrl!, headers: { host: new URL(PAGE).host, ...ada } });
      assert.equal(adaDownload.statusCode, 200);
      const trlFileMap = readZipArchive(adaDownload.rawPayload);
      assert.deepEqual(validateLearningExportPackage(trlFileMap, "trl_jsonl"), { valid: true, errors: [] });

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

      // 3b. S3 target export through BLOB_STORAGE / storage connector
      const expS3Created = await ok<LearningExportJob>("models.learning.export.create", {
        releaseId: rel1.id, target: "s3", format: "trl_jsonl", prefix: "org-datasets/rel1",
      }, ada);
      const expS3 = await waitExportDone(expS3Created.id);
      assert.equal(expS3.status, "completed");
      assert.match(expS3.deliveryLocation ?? "", /^s3:\/\//);

      // 3c. Private Hugging Face Hub upload against local fake server (+ SSRF check against cloud metadata IP!)
      const ssrfBlocked = await capability("models.learning.export.create", {
        releaseId: rel1.id, target: "huggingface", format: "trl_jsonl",
        repoId: "acme/private-ds", hubUrl: "http://169.254.169.254", token: "hf_secret_123",
      }, ada);
      assert.equal(ssrfBlocked.status, 400, "SSRF to link-local metadata address must be refused");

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

      // 3d. Provider upload API against fake server
      const expProvCreated = await ok<LearningExportJob>("models.learning.export.create", {
        releaseId: rel1.id, target: "provider_api", format: "trl_jsonl", connectionId: conn.id, uploadPath: "/files",
      }, ada);
      const expProv = await waitExportDone(expProvCreated.id);
      assert.equal(expProv.status, "completed");
      assert.ok(fakeModelServer.requests.some((r) => r.url === "/v1/files" && r.method === "POST"));

      // =========================================================================
      // D.6 #5: Erasure request lists affected & already-exported releases and excludes user from next release
      // =========================================================================
      const erasure = await ok<LearningErasureRecord>("models.learning.erasure.request", { reason: "GDPR erasure" }, bob);
      assert.equal(erasure.userId, "bob");
      assert.ok(erasure.affectedReleases.some((r) => r.releaseId === rel1.id), "Affected releases must include rel1");
      assert.ok(erasure.exportedReleases.some((r) => r.releaseId === rel1.id), "Exported releases must include exported rel1");
      assert.match(erasure.adminNotice, /cannot be untrained/i);
      assert.ok(erasure.capturesPurged >= 1);

      // Admin sees the erasure notice
      const erasuresListed = await ok<{ erasures: LearningErasureRecord[] }>("models.learning.erasure.list", {}, ada);
      assert.ok(erasuresListed.erasures.some((e) => e.id === erasure.id));

      // Subsequent capture attempt by erased bob is rejected, and release #2 leaves bob completely out!
      const postErasureCapture = await ok<{ captured: boolean; reason?: string }>("models.learning.capture.record", {
        kind: "ai_outcome", app: "copilot", outcome: "accepted", audience: "org_wide",
      }, bob);
      assert.equal(postErasureCapture.captured, false);
      assert.equal(postErasureCapture.reason, "erased");

      // Build release #2 after erasure -> ZERO samples from bob!
      const rel2 = await ok<LearningRelease>("models.learning.release.build", { datasetId: prefDataset.id }, ada);
      assert.equal(rel2.releaseNumber, 2);
      assert.equal(rel2.stats.includedCount, 0, "Next release must leave erased user completely out");

      // =========================================================================
      // D.6 #6: Side-by-side model evaluation, gradual rollout to Sales, live routing check, and instant rollback
      // =========================================================================
      const evalResult = await ok<ModelEvaluationRecord>("models.learning.evaluation.run", {
        name: "Org Fine-Tuned v2 vs Baseline",
        releaseId: rel1.id,
        useId: "modelsfixture.document",
        baselineModel: { connection: conn.id, model: "baseline-v1" },
        candidateModel: { connection: conn.id, model: "org-finetuned-v2" },
      }, ada);
      assert.equal(evalResult.status, "completed");
      assert.ok(evalResult.metrics && evalResult.metrics.totalItems >= 1);
      assert.ok(evalResult.metrics.candidateAvgScore > evalResult.metrics.baselineAvgScore,
        `Expected candidate (${evalResult.metrics.candidateAvgScore}) > baseline (${evalResult.metrics.baselineAvgScore})`);
      assert.ok(evalResult.metrics.candidateWins >= 1);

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
      // D.6 #7: Ontology Graph View (core, module, org., draft nodes, source & version filters, HTTP + MCP)
      // =========================================================================
      // Add an unpublished draft `org.Renewal` alongside published `org.Contract`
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

      // Filter by source = organization
      const orgOnlyGraph = await ok<OntologyGraphView>("knowledge.ontology.graph", { source: "organization" }, ada);
      assert.ok(orgOnlyGraph.nodes.every((n) => n.sourceGroup === "organization"));
      assert.ok(orgOnlyGraph.nodes.some((n) => n.id === "org.Contract"));

      // Filter by historical published version -> excludes unpublished draft org.Renewal!
      const v1Graph = await ok<OntologyGraphView>("knowledge.ontology.graph", { version: ontoPub.published }, ada);
      assert.ok(v1Graph.nodes.some((n) => n.id === "org.Contract" && n.status === "published"));
      assert.ok(!v1Graph.nodes.some((n) => n.id === "org.Renewal"), "Historical version must omit unpublished drafts");

      // Verify MCP access for both non-admin employee capability AND admin capabilities once mcpAdministration is enabled!
      const bobApp = await ws.app("Bob Assistant", bob);
      const mcpNoticeRes = await mcp("tools/call", { name: "models_learning_notice_get", arguments: {} }, bobApp.headers);
      assert.equal(mcpNoticeRes.status, 200);
      assert.notEqual(mcpNoticeRes.body.result.isError, true);

      await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada);
      const adaAdminApp = await ws.app("Ada Admin Tool", ada, "read write administer");
      const mcpGraphRes = await mcp("tools/call", { name: "knowledge_ontology_graph", arguments: { source: "organization" } }, adaAdminApp.headers);
      assert.equal(mcpGraphRes.status, 200);
      assert.notEqual(mcpGraphRes.body.result.isError, true);

      const mcpDatasetsRes = await mcp("tools/call", { name: "models_learning_dataset_list", arguments: {} }, adaAdminApp.headers);
      assert.equal(mcpDatasetsRes.status, 200);
      assert.notEqual(mcpDatasetsRes.body.result.isError, true);
    });
}
