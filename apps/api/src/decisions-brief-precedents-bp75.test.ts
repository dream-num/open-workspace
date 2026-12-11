import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, test, type TestContext } from "node:test";
import type { Session } from "@open-workspace/core/api";
import { toolName, type CatalogEntry } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { DecisionRecord } from "@open-workspace/core/decisions";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { DECISIONS_PORT, type DecisionsPort } from "@open-workspace/server-core/decisions";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { BITEMPORAL_KNOWLEDGE_PORT, type BitemporalKnowledgePort } from "@open-workspace/server-core/knowledge";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import type {
  DecisionBriefView,
  DecisionConditionView,
  DecisionPrecedentMatch,
  DecisionRationaleVersionView,
} from "@open-workspace/decisions-server/brief-repository";
import { installed } from "./modules.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";

/*
 * BP75 — Decision Brief (`decision-brief` Skill), Drafted/Required Rationale, Precedent Search
 * & Z.17 E.5 Scope Labels / Explicit Conditions (Z.4–Z.6, E.5, DEC-BP-030 to 032, DEC-BP-105,
 * DEC-BP-AT-05, DEC-AT-103).
 *
 * Verified across BOTH SQLite and PostgreSQL over BOTH HTTP and MCP:
 *   1. P.3 Model-free baseline: keyword/entity precedent search, manual rationale, required rationale,
 *      explicit watchable conditions, recurring exception counts, and outside-agent AI-labelled brief
 *      submission over MCP work 100% with ZERO models configured; model brief/rationale draft cleanly
 *      report `not_configured`.
 *   2. Z.5 Rationale: `rationaleRequired` blocks `decided` (400 invalid_input) until non-empty rationale
 *      is supplied; bitemporal rationale history (`asOf`, `knownAt`) preserves versions and clears the
 *      W.2 inline AI mark once a person edits model-drafted rationale.
 *   3. DEC-AT-103 Precedents & E.5: `decisions.precedent.search` enforces caller live rights & material
 *      redaction, labels `this_case_only` as `"one-off: this case only"` with `isStandingPolicy: false`
 *      and caution note, surfaces explicit watchable conditions (`"Full year paid in advance"`),
 *      respects bitemporal `knownAt`, and tracks recurring one-off exception counts per `policyId`!
 *   4. DEC-BP-AT-05 Decision Brief: one-page brief with trade-offs, recommendation + counter-argument
 *      + what would change it, cited precedents with one-off labels, policies in force, sources with
 *      `knownAt` + Part U knowledge conflict, partial outside-workspace banner, W AI label & X feedback
 *      `outputId`; sharing with a user lacking access to a confidential material or private precedent
 *      regenerates strictly under recipient live rights with ZERO leak, and refuses users who cannot
 *      read the decision itself!
 */

const STUB_KEY = "stub-key-for-tests";
let stub: { port: number; url: string; stop(): void };

const MODEL_FREE_BP75_CAPABILITIES = [
  "decisions.brief.get",
  "decisions.brief.list",
  "decisions.brief.share",
  "decisions.rationale.record",
  "decisions.rationale.history",
  "decisions.precedent.search",
  "decisions.precedent.exceptionCount",
  "decisions.condition.add",
  "decisions.condition.list",
] as const;

before(async () => {
  const stubPath = fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url));
  const child = spawn(process.execPath, [stubPath], { stdio: ["ignore", "pipe", "inherit"] });
  const rl = createInterface({ input: child.stdout });
  const line = await new Promise<string>((resolve) => rl.once("line", resolve));
  rl.close();
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});

after(() => {
  stub.stop();
});

async function setupServer(context: TestContext, engine: "sqlite" | "postgres") {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;

  let decisionsPort: DecisionsPort | undefined;
  let getKnowledgePort!: () => BitemporalKnowledgePort;
  const observedEvents: Array<{ type: string; data: Record<string, unknown> }> = [];

  const probe: ServerModule = {
    manifest: {
      id: "bp75probe",
      version: "0.1.0",
      platform: PLATFORM_API,
      testing: true,
      requires: [EVENTS, BITEMPORAL_KNOWLEDGE_PORT],
      optional: [{ ...DECISIONS_PORT, lookup: "on-use" }],
      provides: [],
    },
    start(_host, services) {
      getKnowledgePort = () => services.get(BITEMPORAL_KNOWLEDGE_PORT);
      const events: Events = services.get(EVENTS);
      const tracked = new Set([
        "decisions.brief.generated",
        "decisions.brief.shared",
        "decisions.rationale.recorded",
        "decisions.condition.added",
      ]);
      events.listen((env) => {
        if (tracked.has(env.type)) {
          observedEvents.push({ type: env.type, data: env.data as Record<string, unknown> });
        }
      });
      queueMicrotask(() => {
        decisionsPort = services.find(DECISIONS_PORT);
      });
      return {};
    },
  };

  const harness = await accountsServer(
    context,
    {
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    },
    [...installed, probe],
  ).finally(() => { if (pg) context.after(() => pg.stop()); });

  const callHttp = (id: string, input: object = {}, headers: Headers = {}) => harness.capability(id, input, headers);
  const okHttp = async <T,>(id: string, input: object = {}, headers: Headers = {}): Promise<T> => {
    const res = await harness.capability(id, input, headers);
    assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
    return res.body as T;
  };
  const callMcp = async (name: string, args: object = {}, headers: Headers = {}) => {
    const res = await harness.mcp("tools/call", { name, arguments: args }, headers);
    const parsed = res.body as { result?: { content?: { text: string }[]; isError?: boolean }; error?: unknown };
    const text = parsed.result?.content?.[0]?.text ?? JSON.stringify(parsed);
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return {
      status: res.status,
      isError: Boolean(parsed.result?.isError || parsed.error),
      text,
      body,
    };
  };

  return {
    ...harness,
    observedEvents,
    getKnowledgePort,
    getDecisionsPort: () => {
      assert.ok(decisionsPort, "DECISIONS_PORT must be registered");
      return decisionsPort;
    },
    callHttp,
    okHttp,
    callMcp,
  };
}

function makeCtx(workspace: string, userId: string, name: string): ExecutionContext {
  return {
    workspace,
    actor: { kind: "person", id: userId, name },
    role: "owner",
    scopes: ["read", "write", "admin"],
    channel: "http",
    requestId: randomUUID(),
    correlationId: randomUUID(),
  };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`BP75 (${engine}): DEC-BP-AT-05 brief & confidentiality, Z.5 rationale, DEC-AT-103 one-off precedents & conditions, P.3 model-free over HTTP + MCP`, async (context) => {
    const {
      call,
      database,
      person,
      organization,
      app,
      observedEvents,
      getDecisionsPort,
      getKnowledgePort,
      callHttp,
      okHttp,
      callMcp,
    } = await setupServer(context, engine);

    await organization("org-b", "Org B");
    const ada = await person("ada", "owner", "default");
    await database.accounts.addAdministrator("ada@example.com", Date.now());
    await database.accounts.claimAdministrator("ada@example.com", "ada");
    const bob = await person("bob", "member", "default");
    const dave = await person("dave", "member", "default");
    const cara = await person("cara", "owner", "org-b");

    const adaId = ((await call("GET", "/workspace-api/session", undefined, ada)).body as Session).principal!.user.id;
    const bobId = ((await call("GET", "/workspace-api/session", undefined, bob)).body as Session).principal!.user.id;
    const daveId = ((await call("GET", "/workspace-api/session", undefined, dave)).body as Session).principal!.user.id;
    const caraId = ((await call("GET", "/workspace-api/session", undefined, cara)).body as Session).principal!.user.id;

    // -------------------------------------------------------------------------
    // 1. Verify `decision-brief` skill is published in workspace.skills
    // -------------------------------------------------------------------------
    const skillRes = await okHttp<{ name: string; text: string }>("workspace.skills.get", { name: "decision-brief" }, ada);
    assert.equal(skillRes.name, "decision-brief");
    assert.match(skillRes.text, /one-off: this case only/i);
    assert.match(skillRes.text, /decisions\.brief\.share/);

    // -------------------------------------------------------------------------
    // 2. Part P.3 Model-free baseline
    // -------------------------------------------------------------------------
    const catalog = (await call("GET", "/workspace-api/capabilities", undefined, ada)).body as CatalogEntry[];
    for (const id of MODEL_FREE_BP75_CAPABILITIES) {
      const entry = catalog.find((c) => c.id === id);
      assert.ok(entry, `Catalog must declare ${id}`);
      assert.equal(entry.availability.state, "ready", `${id} must be ready without any model`);
    }
    const briefGenCatalog = catalog.find((c) => c.id === "decisions.brief.generate");
    const ratDraftCatalog = catalog.find((c) => c.id === "decisions.rationale.draft");
    assert.equal(briefGenCatalog?.availability.state, "not_configured", "Brief generate must be not_configured for human without model");
    assert.equal(ratDraftCatalog?.availability.state, "not_configured", "Rationale draft must be not_configured without model");

    // -------------------------------------------------------------------------
    // 3. Z.5 Required rationale & bitemporal history (model-free)
    // -------------------------------------------------------------------------
    const reqDec = await okHttp<DecisionRecord>("decisions.decision.create", {
      question: "Approve Q4 enterprise discount structure?",
      typeId: "pricing-exception",
      ownerId: adaId,
      deciderIds: [adaId],
      informedIds: [bobId],
      scope: "this_case_only",
      fields: { rationaleRequired: true, policyId: "pol-discount-2026" },
      options: [{ title: "85% renewal discount", summary: "Single-order 85% pricing tier." }],
    }, ada);
    const reqOptId = reqDec.options[0]!.id;

    // Attempting to decide without rationale MUST fail with 400 invalid_input!
    const blockedDecide = await callHttp("decisions.decide", {
      decisionId: reqDec.id,
      optionId: reqOptId,
      optionVersion: 1,
      rationale: "   ",
    }, ada);
    assert.equal(blockedDecide.status, 400, `Expected 400 when rationaleRequired is missing: ${JSON.stringify(blockedDecide.body)}`);
    assert.equal((blockedDecide.body as { code?: string }).code, "invalid_input");
    assert.match((blockedDecide.body as { message?: string }).message ?? "", /Rationale is required/i);

    // Model-free generateBrief and draftRationale MUST cleanly refuse with 503 not_configured!
    const noModelBrief = await callHttp("decisions.brief.generate", { decisionId: reqDec.id }, ada);
    assert.equal(noModelBrief.status, 503, `Brief generate without model must be 503: ${JSON.stringify(noModelBrief.body)}`);
    assert.equal((noModelBrief.body as { code?: string }).code, "not_configured");

    const noModelDraft = await callHttp("decisions.rationale.draft", { decisionId: reqDec.id }, ada);
    assert.equal(noModelDraft.status, 503, `Rationale draft without model must be 503: ${JSON.stringify(noModelDraft.body)}`);
    assert.equal((noModelDraft.body as { code?: string }).code, "not_configured");

    // DEC-BP-AT-09a: Outside agent over MCP CAN submit an AI-labelled brief even with ZERO models configured!
    const outsideAgent = await app("BriefBot", ada, "read write");
    const mcpOutsideBrief = await callMcp(
      toolName("decisions.brief.generate"),
      {
        decisionId: reqDec.id,
        generatedByKind: "outside_agent",
        submittedBrief: {
          modelId: "external-analyst-v2",
          recommendation: {
            optionId: reqOptId,
            optionVersion: 1,
            confidence: 0.78,
            summary: "85% tier preserves strategic logo while bounding risk to one order.",
            strongestArgumentAgainst: "Sets a lower anchor price if customer asks to renew at 85% next year.",
            whatWouldChangeIt: "If customer refuses full-year prepayment.",
          },
          unknowns: ["Whether procurement will sign before quarter close."],
        },
      },
      outsideAgent.headers,
    );
    assert.equal(mcpOutsideBrief.isError, false, mcpOutsideBrief.text);
    const outsideBriefView = mcpOutsideBrief.body as DecisionBriefView;
    assert.equal(outsideBriefView.generatedByKind, "outside_agent");
    assert.equal(outsideBriefView.aiLabeled, true);
    assert.equal(outsideBriefView.aiLabel, "AI-generated");
    assert.ok(outsideBriefView.outputId.startsWith("brief-"));

    // Decide WITH manual rationale -> succeeds and records v1 in bitemporal rationale history!
    const decidedReq = await okHttp<DecisionRecord>("decisions.decide", {
      decisionId: reqDec.id,
      optionId: reqOptId,
      optionVersion: 1,
      rationale: "Approved 85% for this order only because customer committed to annual prepayment.",
      conditions: ["Full year paid in advance"],
      scope: "this_case_only",
    }, ada);
    assert.equal(decidedReq.state, "decided");

    const afterV1Iso = new Date(Date.now() + 5).toISOString();
    await new Promise((r) => setTimeout(r, 20));

    // Edit rationale via HTTP (`decisions.rationale.record`) simulating edit of a model-drafted rationale -> W.2 mark clears!
    const v2ModelDraft = await okHttp<DecisionRationaleVersionView>("decisions.rationale.record", {
      decisionId: reqDec.id,
      rationaleText: "AI drafted rationale before human edit.",
      draftedByModel: true,
      editedByUser: false,
      outputId: "rat-out-test-1",
    }, ada);
    assert.equal(v2ModelDraft.version, 2);
    assert.equal(v2ModelDraft.showInlineAiMark, true);
    const decWithAiMark = await okHttp<DecisionRecord>("decisions.decision.get", { id: reqDec.id }, ada);
    assert.equal(decWithAiMark.choice?.rationaleDraftedByAi, true);

    // Finding #6: Outside agent / MCP client MUST NOT be allowed to clear W.2 inline AI mark (`editedByUser: true` refused 403)!
    const spoofedEditMcp = await callMcp(
      toolName("decisions.rationale.record"),
      {
        decisionId: reqDec.id,
        rationaleText: "Outside agent attempting to spoof human edit.",
        draftedByModel: true,
        editedByUser: true,
      },
      outsideAgent.headers,
    );
    assert.equal(spoofedEditMcp.isError, true, "Outside agent over MCP must be refused when setting editedByUser: true");

    // Outside agent recording rationale without editedByUser still keeps W.2 AI mark (`showInlineAiMark: true`).
    const agentRecordedMcp = await callMcp(
      toolName("decisions.rationale.record"),
      {
        decisionId: reqDec.id,
        rationaleText: "Outside agent refined draft text.",
        draftedByModel: false,
      },
      outsideAgent.headers,
    );
    assert.equal(agentRecordedMcp.isError, false, agentRecordedMcp.text);
    const agentRecordedView = agentRecordedMcp.body as DecisionRationaleVersionView;
    assert.equal(agentRecordedView.draftedByModel, true, "Outside agent rationale must remain marked draftedByModel");
    assert.equal(agentRecordedView.editedByUser, false, "Outside agent must never mark rationale editedByUser");
    assert.equal(agentRecordedView.showInlineAiMark, true, "W.2 inline AI mark must remain active for outside agent edits");

    // Signed-in human Ada editing the rationale clears the W.2 inline AI mark cleanly!
    const v4HumanEdited = await okHttp<DecisionRationaleVersionView>("decisions.rationale.record", {
      decisionId: reqDec.id,
      rationaleText: "Human-edited final rationale: approved 85% solely with full-year prepayment.",
      draftedByModel: true,
      editedByUser: true,
    }, ada);
    assert.equal(v4HumanEdited.version, 4);
    assert.equal(v4HumanEdited.draftedByModel, true);
    assert.equal(v4HumanEdited.editedByUser, true);
    assert.equal(v4HumanEdited.showInlineAiMark, false, "W.2 inline AI mark must clear when edited by signed-in person");
    const decAfterEdit = await okHttp<DecisionRecord>("decisions.decision.get", { id: reqDec.id }, ada);
    assert.equal(decAfterEdit.choice?.rationaleDraftedByAi, undefined, "Decision choice W.2 mark must clear after human edit");

    // Verify bitemporal rationale history: full history, `knownAt` after v1, AND Finding #10 valid-time `asOf` without `knownAt`!
    const fullHistory = await okHttp<{ versions: DecisionRationaleVersionView[] }>(
      "decisions.rationale.history",
      { decisionId: reqDec.id, includeSuperseded: true },
      ada,
    );
    assert.equal(fullHistory.versions.length, 4);
    const pastHistory = await okHttp<{ versions: DecisionRationaleVersionView[] }>(
      "decisions.rationale.history",
      { decisionId: reqDec.id, knownAt: afterV1Iso },
      ada,
    );
    assert.equal(pastHistory.versions.length, 1);
    assert.equal(pastHistory.versions[0]!.version, 1);

    const asOfV1History = await okHttp<{ versions: DecisionRationaleVersionView[] }>(
      "decisions.rationale.history",
      { decisionId: reqDec.id, asOf: afterV1Iso },
      ada,
    );
    assert.equal(asOfV1History.versions.length, 1, "Finding #10: valid-time asOf without knownAt must return historical v1");
    assert.equal(asOfV1History.versions[0]!.version, 1);

    // -------------------------------------------------------------------------
    // 4. DEC-AT-103: Explicit conditions, One-Off Precedent Search & Recurring Exceptions
    // -------------------------------------------------------------------------
    // Create a private confidential Drive sheet readable ONLY by Ada (Bob cannot read it!)
    const secretFile = await okHttp<{ id: string }>("office.document.create", {
      kind: "sheet",
      name: "Board Confidential Margin Model",
      rows: [["Customer", "Floor"], ["Acme", "82%"]],
    }, ada);
    // Attach secret file to `reqDec` (Bob can read `reqDec`, NOT `secretFile`)
    const material = await okHttp<DecisionRecord["materials"][number]>("decisions.material.attach", {
      decisionId: reqDec.id,
      kind: "sheet",
      title: "Board Confidential Margin Model",
      sourceResourceType: "drive.file",
      sourceResourceId: secretFile.id,
      knownAt: new Date().toISOString(),
    }, ada);
    assert.equal(material.sourceResourceType, "drive.file");
    assert.equal(material.sourceResourceId, secretFile.id);
    const decisionForBob = await okHttp<DecisionRecord>("decisions.decision.get", { id: reqDec.id }, bob);
    const restricted = decisionForBob.materials.find((item) => item.id === material.id);
    assert.ok(restricted);
    assert.equal(restricted.title, "Restricted material");
    assert.equal(restricted.sourceResourceType, undefined);
    assert.equal(restricted.sourceResourceId, undefined);

    // Add explicit structured condition via MCP with policyId -> auto-detected watchable!
    const addedCondMcp = await callMcp(
      toolName("decisions.condition.add"),
      {
        decisionId: reqDec.id,
        optionId: reqOptId,
        optionVersion: 1,
        conditionText: "Invoice settled within 15 days of signing",
        scope: "this_case_only",
        policyId: "pol-discount-2026",
      },
      outsideAgent.headers,
    );
    assert.equal(addedCondMcp.isError, false, addedCondMcp.text);
    const addedCond = addedCondMcp.body as DecisionConditionView;
    assert.equal(addedCond.watchable, true);
    assert.equal(addedCond.scope, "this_case_only");
    assert.equal(addedCond.scopeLabel, "one-off: this case only");

    const listedConds = await okHttp<{ conditions: DecisionConditionView[] }>(
      "decisions.condition.list",
      { decisionId: reqDec.id },
      ada,
    );
    assert.ok(listedConds.conditions.some((c) => /Full year paid in advance/i.test(c.conditionText)));
    assert.ok(listedConds.conditions.some((c) => /Invoice settled within 15 days/i.test(c.conditionText)));

    // Create 2 more one-off discount exceptions to reach threshold = 3 (one private to Ada, one visible to Bob)
    const ex2 = await okHttp<DecisionRecord>("decisions.decision.create", {
      question: "Approve BetaCorp Q4 discount exception 85%?",
      typeId: "pricing-exception",
      ownerId: adaId,
      deciderIds: [adaId],
      informedIds: [bobId],
      scope: "this_case_only",
      fields: { policyId: "pol-discount-2026" },
      options: [{ title: "85% BetaCorp one-off", summary: "Single-quarter 85% price" }],
    }, ada);
    await okHttp("decisions.condition.add", {
      decisionId: ex2.id,
      conditionText: "Full year paid in advance before March 31",
      scope: "this_case_only",
      policyId: "pol-discount-2026",
    }, ada);
    await okHttp("decisions.decide", {
      decisionId: ex2.id,
      optionId: ex2.options[0]!.id,
      rationale: "One-off exception for BetaCorp expansion.",
      scope: "this_case_only",
    }, ada);

    // Private decision ONLY for Ada (Bob is NOT a participant and must NEVER see it!)
    const adaPrivatePrecedent = await okHttp<DecisionRecord>("decisions.decision.create", {
      question: "Approve GammaCorp confidential strategic discount 85%?",
      typeId: "pricing-exception",
      ownerId: adaId,
      deciderIds: [adaId],
      scope: "this_case_only",
      fields: { policyId: "pol-discount-2026" },
      options: [{ title: "85% GammaCorp confidential", summary: "Confidential executive discount" }],
    }, ada);
    await okHttp("decisions.decide", {
      decisionId: adaPrivatePrecedent.id,
      optionId: adaPrivatePrecedent.options[0]!.id,
      rationale: "Private executive discount exception.",
      scope: "this_case_only",
    }, ada);

    // Isolated Org B decision (must NEVER appear in Org A search!)
    await okHttp<DecisionRecord>("decisions.decision.create", {
      question: "Org B discount 85% renewal?",
      ownerId: caraId,
      deciderIds: [caraId],
      scope: "this_case_only",
    }, cara);

    // Model-free precedent search over BOTH HTTP and MCP!
    const precAda = await okHttp<{ precedents: DecisionPrecedentMatch[]; rankingMode: string }>(
      "decisions.precedent.search",
      { query: "discount 85%", typeId: "pricing-exception" },
      ada,
    );
    assert.equal(precAda.rankingMode, "deterministic", "Model-free precedent search must use deterministic ranking");
    assert.equal(precAda.precedents.length, 3, "Ada sees all 3 Org A discount precedents (and ZERO Org B precedents)");
    const acmePrec = precAda.precedents.find((p) => p.decisionId === reqDec.id);
    assert.ok(acmePrec, "Acme discount precedent must be returned");
    assert.equal(acmePrec.scope, "this_case_only");
    assert.equal(acmePrec.scopeLabel, "one-off: this case only");
    assert.equal(acmePrec.isStandingPolicy, false);
    assert.match(acmePrec.cautionNote ?? "", /do not treat as standing policy/i);
    assert.ok(acmePrec.conditions.some((c) => /Full year paid in advance/i.test(c.conditionText)));

    // Bob's precedent search MUST exclude Ada's private GammaCorp decision and redact secret material!
    const precBob = await okHttp<{ precedents: DecisionPrecedentMatch[]; rankingMode: string }>(
      "decisions.precedent.search",
      { query: "discount 85%", typeId: "pricing-exception" },
      bob,
    );
    assert.equal(precBob.precedents.length, 2, "Bob must NOT see Ada's private GammaCorp precedent");
    assert.ok(!precBob.precedents.some((p) => p.decisionId === adaPrivatePrecedent.id));
    const bobAcme = precBob.precedents.find((p) => p.decisionId === reqDec.id);
    assert.ok((bobAcme?.redactedMaterialCount ?? 0) >= 1, "Bob must see redactedMaterialCount >= 1 for Ada's secret sheet");
    assert.ok(!JSON.stringify(precBob).includes("Board Confidential Margin Model"), "Secret sheet title must never leak to Bob");

    // Verify DECISIONS_PORT.searchPrecedents also returns E.5 scope labels!
    const portPrecs = await getDecisionsPort().searchPrecedents(makeCtx("default", adaId, "Ada"), {
      query: "discount 85%",
      typeId: "pricing-exception",
    });
    assert.ok(portPrecs.length >= 2);
    assert.equal((portPrecs[0] as DecisionPrecedentMatch).scopeLabel, "one-off: this case only");

    // Recurring one-off exception count over HTTP & MCP (`DEC-AT-103`)!
    const excHttp = await okHttp<{
      policyId: string;
      oneOffCount: number;
      threshold: number;
      reviewRecommended: boolean;
      proposalPrompt?: string;
    }>("decisions.precedent.exceptionCount", { policyId: "pol-discount-2026" }, ada);
    assert.equal(excHttp.oneOffCount, 3, "Ada sees 3 recurring one-off exceptions to pol-discount-2026");
    assert.equal(excHttp.reviewRecommended, true, "3 one-off exceptions must trigger policy review proposal");
    assert.match(excHttp.proposalPrompt ?? "", /Consider changing the policy/i);

    const excMcp = await callMcp(toolName("decisions.precedent.exceptionCount"), { policyId: "pol-discount-2026" }, outsideAgent.headers);
    assert.equal(excMcp.isError, false, excMcp.text);
    assert.equal((excMcp.body as { oneOffCount: number }).oneOffCount, 3);

    // Confirm ZERO model calls occurred across the ENTIRE model-free phase!
    const usageModelFree = await okHttp<unknown[]>("models.usage.list", {}, ada);
    assert.equal(usageModelFree.length, 0, "Zero model calls must occur while no model is configured");

    // -------------------------------------------------------------------------
    // 5. Configure Model Stub -> DEC-BP-AT-05 Brief, Drafted Rationale, W/X, Share Confidentiality
    // -------------------------------------------------------------------------
    await fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" });
    const conn = await okHttp<{ id: string }>("models.connection.create", {
      preset: "openai-compatible",
      name: "BP75 Model Stub",
      address: stub.url,
      key: STUB_KEY,
    }, ada);
    await okHttp("models.connection.test", { id: conn.id }, ada);
    await okHttp("models.default.set", { kind: "chat", model: { connection: conn.id, model: "gpt-4.1" } }, ada);
    await turnOnWithDefaults((id, input) => callHttp(id, input, ada), ["decisions.assistant", "copilot.assistant"]);

    // Semantic precedent search mode is now active!
    const precSemantic = await okHttp<{ precedents: DecisionPrecedentMatch[]; rankingMode: string }>(
      "decisions.precedent.search",
      { query: "discount renewal", typeId: "pricing-exception" },
      ada,
    );
    assert.equal(precSemantic.rankingMode, "semantic");
    assert.ok(precSemantic.precedents.length >= 2);

    // Create public Drive doc (shared with Bob) + create new discount decision with:
    //   - Public doc (readable by Ada & Bob) + Secret sheet (readable ONLY by Ada)
    //   - Part U open knowledge conflict on a shared entity
    //   - Partial outside-workspace discussion flag
    const publicDoc = await okHttp<{ id: string }>("office.document.create", {
      kind: "doc",
      name: "Q1 Discount Policy Guidelines",
      markdown: "# Q1 Discount Guidelines\nStandard tier cap is 80%.",
    }, ada);
    const publicDoc2 = await okHttp<{ id: string }>("office.document.create", {
      kind: "doc",
      name: "Q1 Sales Addendum",
      markdown: "# Q1 Sales Addendum\nProposed renewal cap is 85%.",
    }, ada);
    await okHttp("drive.access.grant", {
      id: publicDoc.id,
      subject: { kind: "user", id: bobId },
      role: "viewer",
    }, ada);
    await okHttp("drive.access.grant", {
      id: publicDoc2.id,
      subject: { kind: "user", id: bobId },
      role: "viewer",
    }, ada);

    // Record two competing Part U bitemporal facts from two distinct sources to create a real open KnowledgeConflict!
    const conflictFactKey = `org.Policy:discount-cap-q1:maxDiscountPercent`;
    await okHttp("knowledge.fact.record", {
      factKey: conflictFactKey,
      subject: { type: "Document", id: publicDoc.id, name: "Q1 Discount Policy Guidelines" },
      predicate: "maxDiscountPercent",
      value: "80%",
      source: { workspace: "default", type: "drive.file", id: publicDoc.id },
      validFrom: "2026-01-01",
      mode: "assert",
    }, ada);
    const conflictRes = await okHttp<{ conflict?: { id: string; status: string } }>("knowledge.fact.record", {
      factKey: conflictFactKey,
      subject: { type: "Document", id: publicDoc.id, name: "Q1 Discount Policy Guidelines" },
      predicate: "maxDiscountPercent",
      value: "85%",
      source: { workspace: "default", type: "drive.file", id: publicDoc2.id },
      validFrom: "2026-01-15",
      mode: "assert",
    }, ada);
    assert.equal(conflictRes.conflict?.status, "open", "Expected open Part U knowledge conflict");

    const targetDec = await okHttp<DecisionRecord>("decisions.decision.create", {
      question: "Should we approve DeltaCorp Q1 discount 85% renewal?",
      typeId: "pricing-exception",
      ownerId: adaId,
      deciderIds: [adaId],
      informedIds: [bobId],
      deadlineAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
      scope: "this_case_only",
      fields: { outsideDiscussion: true, outsideDiscussionNote: "Customer pricing call happened outside the workspace." },
      options: [
        { title: "80% standard renewal", summary: "Standard list discount with no special prepayment", cost: "$12k ARR concession", risks: ["Customer may churn"] },
        { title: "85% one-off with annual prepay", summary: "One-off 85% price conditional on full-year prepayment", cost: "$18k ARR concession", risks: ["Lower price anchor next year"] },
      ],
    }, ada);
    const optA = targetDec.options[0]!;
    const optB = targetDec.options[1]!;

    await okHttp("decisions.material.attach", {
      decisionId: targetDec.id,
      kind: "document",
      title: "Q1 Discount Policy Guidelines",
      sourceResourceType: "drive.file",
      sourceResourceId: publicDoc.id,
      knownAt: new Date().toISOString(),
      driftSummary: "Conflict: competing discount cap values (80% vs 85%).",
    }, ada);
    await okHttp("decisions.material.attach", {
      decisionId: targetDec.id,
      kind: "sheet",
      title: "Board Confidential Margin Model",
      sourceResourceType: "drive.file",
      sourceResourceId: secretFile.id,
      knownAt: new Date().toISOString(),
    }, ada);

    // Script stub response for `decisions.brief.generate` (Ada)
    await fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4.1",
        responses: [
          {
            text: JSON.stringify({
              optionsAndTradeoffs: [
                { optionId: optA.id, pros: ["Keeps standard 80% policy floor"], cons: ["High churn risk with DeltaCorp"] },
                { optionId: optB.id, pros: ["Secures full-year cash upfront"], cons: ["One-off exception risks setting lower renewal anchor"] },
              ],
              recommendation: {
                optionId: optB.id,
                optionVersion: 1,
                confidence: 0.82,
                summary: "Recommend 85% one-off strictly bounded to this renewal with full-year prepayment.",
                strongestArgumentAgainst: "Three prior one-off 85% exceptions risk eroding list-price discipline.",
                whatWouldChangeIt: "If DeltaCorp declines full-year prepayment or margin floor drops below 70%.",
              },
              unknowns: ["Whether legal approves the non-standard renewal clause before Friday."],
            }),
          },
          // Response for Bob's regenerated share brief (must NOT contain any confidential text!)
          {
            text: JSON.stringify({
              optionsAndTradeoffs: [
                { optionId: optA.id, pros: ["Follows standard Q1 guidelines"], cons: ["Churn risk"] },
                { optionId: optB.id, pros: ["Secures annual prepayment"], cons: ["Requires one-off exception"] },
              ],
              recommendation: {
                optionId: optB.id,
                optionVersion: 1,
                confidence: 0.76,
                summary: "Recommend 85% one-off conditional on annual prepayment based on readable guidelines.",
                strongestArgumentAgainst: "Exceptions may establish expectations in future renewals.",
                whatWouldChangeIt: "If annual prepayment is removed.",
              },
              unknowns: ["Restricted financial materials were omitted under recipient permissions."],
            }),
          },
          // Response for `decisions.rationale.draft`
          {
            text: "Approved the 85% one-off tier for DeltaCorp conditional on full-year prepayment to retain ARR while keeping the standard 80% policy intact.",
          },
        ],
      }),
    });

    // Generate brief as Ada (DEC-BP-AT-05)
    const historicalSearch = context.mock.method(getKnowledgePort(), "searchAsKnown");
    const adaBrief = await okHttp<DecisionBriefView>("decisions.brief.generate", { decisionId: targetDec.id }, ada);
    // SRC-014: expand from the reader's own materials and keep the original cutoff when regenerating a shared brief.
    const briefQuery = (reader: string) => {
      const call = historicalSearch.mock.calls.find(({ arguments: [who, input] }) =>
        who.actor.id === reader && input.query.includes(targetDec.question));
      assert.ok(call);
      const [, input] = call.arguments;
      assert.equal(input.expandEntities, true);
      assert.equal(input.knownAt, Date.parse(adaBrief.knownAt));
      return input.query;
    };
    assert.match(briefQuery(adaId), /Board Confidential Margin Model/);
    assert.equal(adaBrief.generatedByKind, "model");
    assert.equal(adaBrief.aiLabeled, true);
    assert.equal(adaBrief.aiLabel, "AI-generated");
    assert.ok(adaBrief.modelUse);
    assert.ok(adaBrief.modelId);
    assert.ok(adaBrief.outputId.startsWith("brief-"));
    assert.equal(adaBrief.brief.optionsAndTradeoffs.length, 2);
    assert.equal(adaBrief.brief.recommendation?.optionId, optB.id);
    assert.equal(adaBrief.brief.recommendation?.optionVersion, 1);
    assert.ok((adaBrief.brief.recommendation?.strongestArgumentAgainst ?? "").length > 10);
    assert.ok((adaBrief.brief.recommendation?.whatWouldChangeIt ?? "").length > 10);
    assert.ok(adaBrief.brief.citedPrecedents.length >= 2, "Ada's brief must cite >= 2 readable precedents");
    assert.ok(
      adaBrief.brief.citedPrecedents.every((p) => p.scope !== "this_case_only" || (p.scopeLabel === "one-off: this case only" && !p.isStandingPolicy)),
      "Every one-off precedent in brief must carry one-off label and isStandingPolicy: false",
    );
    assert.equal(adaBrief.brief.sourcesWithKnownAtAndConflicts.length, 2, "Ada reads both public doc and secret sheet");
    assert.ok(adaBrief.brief.sourcesWithKnownAtAndConflicts.every((s) => Boolean(s.knownAt)));
    assert.ok(
      adaBrief.brief.sourcesWithKnownAtAndConflicts.some((s) => s.inConflict),
      "Brief must surface open conflict on source",
    );
    assert.equal(adaBrief.brief.partialOutsideWorkspace, true);
    assert.match(adaBrief.brief.partialContextBanner ?? "", /Part of the discussion happened outside the workspace/i);

    // Requirement X feedback keyed to brief's `outputId`!
    const fbRes = await okHttp<{ id: string; verdict: string }>("copilot.feedback.submit", {
      outputId: adaBrief.outputId,
      outputKind: "auto_summary",
      level: 2,
      channel: "page",
      verdict: "good",
    }, ada);
    assert.equal(fbRes.verdict, "good");

    // Verify `decisions.brief.get` & `decisions.brief.list` over HTTP + MCP
    const fetchedAdaBrief = await okHttp<DecisionBriefView>("decisions.brief.get", { decisionId: targetDec.id, briefId: adaBrief.id }, ada);
    assert.equal(fetchedAdaBrief.id, adaBrief.id);
    const listedMcp = await callMcp(toolName("decisions.brief.list"), { decisionId: targetDec.id }, outsideAgent.headers);
    assert.equal(listedMcp.isError, false, listedMcp.text);
    assert.equal((listedMcp.body as { briefs: DecisionBriefView[] }).briefs.length, 1);

    // Confidentiality 1: Bob CANNOT read Ada's brief directly by ID!
    const bobDirectRead = await callHttp("decisions.brief.get", { decisionId: targetDec.id, briefId: adaBrief.id }, bob);
    assert.equal(bobDirectRead.status, 404, "Bob must never read Ada's reader-scoped brief directly");

    // Confidentiality 2: Sharing with Dave (NOT a decision participant) MUST be REFUSED!
    const shareDave = await callHttp("decisions.brief.share", {
      decisionId: targetDec.id,
      briefId: adaBrief.id,
      recipientUserId: daveId,
    }, ada);
    assert.equal(shareDave.status, 403, `Sharing brief with unauthorized user must fail 403: ${JSON.stringify(shareDave.body)}`);

    // Confidentiality 3 (Finding #1 & #16): Sharing with Bob regenerates strictly under Bob's live rights AND
    // returns ONLY confirmation metadata to Ada — NEVER leaking Bob's brief, private precedents, or redaction counts!
    const sharedBob = await okHttp<Record<string, unknown>>("decisions.brief.share", {
      decisionId: targetDec.id,
      briefId: adaBrief.id,
      recipientUserId: bobId,
      note: "Please review before Friday.",
    }, ada);
    assert.equal(sharedBob.recipientUserId, bobId);
    assert.equal(sharedBob.decisionId, targetDec.id);
    assert.equal(sharedBob.regeneratedForRecipient, true);
    assert.doesNotMatch(briefQuery(bobId), /Board Confidential Margin Model/);
    assert.equal(sharedBob.noteStored, true);
    assert.equal(typeof sharedBob.briefId, "string");
    assert.equal(typeof sharedBob.sharedAt, "string");
    assert.equal("brief" in sharedBob, false, "Finding #1: share response MUST NOT return recipient's regenerated brief to sharer");
    assert.equal("redactedMaterialCount" in sharedBob, false, "Finding #1: share response MUST NOT leak recipient redactedMaterialCount to sharer");
    assert.equal("omittedPrecedentCount" in sharedBob, false, "Finding #1: share response MUST NOT leak recipient omittedPrecedentCount to sharer");

    // Bob reads his regenerated brief under his own context -> sees shareNote, ZERO secret sheet, ZERO Ada private precedent!
    const bobReadOwn = await okHttp<DecisionBriefView>("decisions.brief.get", { decisionId: targetDec.id }, bob);
    assert.equal(bobReadOwn.id, sharedBob.briefId);
    assert.equal(bobReadOwn.generatedForUserId, bobId);
    assert.equal(bobReadOwn.brief.shareNote, "Please review before Friday.", "Finding #16: recipient must see persisted shareNote");
    assert.ok(bobReadOwn.brief.redactedMaterialCount >= 1, "Secret sheet must be counted in Bob's own redactedMaterialCount");
    assert.ok(!JSON.stringify(bobReadOwn).includes("Board Confidential Margin Model"), "Secret sheet MUST NOT leak in Bob's brief");
    assert.ok(
      !bobReadOwn.brief.citedPrecedents.some((p) => p.decisionId === adaPrivatePrecedent.id),
      "Ada's private precedent MUST NOT appear in Bob's brief",
    );
    assert.equal(bobReadOwn.brief.sourcesWithKnownAtAndConflicts.length, 1, "Bob sees only the public doc source");
    assert.match(
      bobReadOwn.brief.recommendation?.summary ?? "",
      /based on readable guidelines/i,
      "Cached LLM prose is returned while sourceAccessFingerprint matches",
    );

    // Finding #2: Revoke Bob's Drive access to publicDoc & publicDoc2 -> live sourceAccessFingerprint mismatch on read!
    // Subsequent `decisions.brief.get` and `decisions.brief.list` MUST strip cached LLM prose, revoked source, stale conflicts, and stale titles!
    await okHttp("drive.access.revoke", { id: publicDoc.id, subject: { kind: "user", id: bobId } }, ada);
    await okHttp("drive.access.revoke", { id: publicDoc2.id, subject: { kind: "user", id: bobId } }, ada);

    const bobAfterRevoke = await okHttp<DecisionBriefView>("decisions.brief.get", { decisionId: targetDec.id, briefId: bobReadOwn.id }, bob);
    assert.notEqual(
      bobAfterRevoke.sourceAccessFingerprint,
      bobReadOwn.sourceAccessFingerprint,
      "Finding #2: sourceAccessFingerprint must change after source access revocation",
    );
    assert.equal(bobAfterRevoke.brief.sourcesWithKnownAtAndConflicts.length, 0, "Revoked public doc must be omitted on cached brief read");
    assert.ok(bobAfterRevoke.brief.redactedMaterialCount >= 2, "Both restricted/revoked materials must be counted");
    assert.equal(
      /based on readable guidelines/i.test(bobAfterRevoke.brief.recommendation?.summary ?? ""),
      false,
      "Finding #2: cached LLM prose must NEVER be returned once live access narrows",
    );
    assert.equal(
      JSON.stringify(bobAfterRevoke.brief).includes("Q1 Discount Policy Guidelines"),
      false,
      "Finding #2: revoked material title must NEVER leak in rebuilt brief or gaps",
    );
    const bobListAfterRevoke = await okHttp<{ briefs: DecisionBriefView[] }>(
      "decisions.brief.list",
      { decisionId: targetDec.id },
      bob,
    );
    assert.equal(bobListAfterRevoke.briefs.length, 1);
    assert.equal(bobListAfterRevoke.briefs[0]!.brief.sourcesWithKnownAtAndConflicts.length, 0);
    assert.equal(
      /based on readable guidelines/i.test(bobListAfterRevoke.briefs[0]!.brief.recommendation?.summary ?? ""),
      false,
    );

    // Finding #9: Read-only `informed` viewer (Bob) MUST be refused 403 on `decisions.rationale.draft`!
    const bobDraftRefused = await callHttp("decisions.rationale.draft", {
      decisionId: targetDec.id,
      optionId: optB.id,
      optionVersion: 1,
    }, bob);
    assert.equal(bobDraftRefused.status, 403, `Read-only informed viewer must get 403 on rationale.draft: ${JSON.stringify(bobDraftRefused.body)}`);

    // Draft rationale with model configured as Ada (Z.5)
    const draftedRat = await okHttp<{
      rationaleText: string;
      draftedByModel: boolean;
      aiLabel: string;
      outputId: string;
    }>("decisions.rationale.draft", {
      decisionId: targetDec.id,
      optionId: optB.id,
      optionVersion: 1,
    }, ada);
    assert.equal(draftedRat.draftedByModel, true);
    assert.equal(draftedRat.aiLabel, "AI-generated");
    assert.match(draftedRat.rationaleText, /DeltaCorp|85%/i);
    assert.ok(draftedRat.outputId.startsWith("rationale-"));

    // -------------------------------------------------------------------------
    // 6. Adversarial Review Regression Suite (Findings #3, #4, #5, #7, #8)
    // -------------------------------------------------------------------------

    // Finding #3: Direct REST routes accept OAuth Bearer tokens (`{ pipeline: true }`)!
    const restPrecedents = await call("GET", "/workspace-api/decisions/precedents?query=discount", undefined, outsideAgent.headers);
    assert.equal(restPrecedents.status, 200, `OAuth REST GET /decisions/precedents failed: ${JSON.stringify(restPrecedents.body)}`);
    const restCondAdd = await call("POST", `/workspace-api/decisions/${encodeURIComponent(reqDec.id)}/conditions`, {
      conditionText: "Quarterly check-in scheduled within 30 days",
      scope: "this_case_only",
    }, outsideAgent.headers);
    assert.equal(restCondAdd.status, 200, `OAuth REST POST /conditions failed: ${JSON.stringify(restCondAdd.body)}`);
    const restCondList = await call("GET", `/workspace-api/decisions/${encodeURIComponent(reqDec.id)}/conditions`, undefined, outsideAgent.headers);
    assert.equal(restCondList.status, 200, `OAuth REST GET /conditions failed: ${JSON.stringify(restCondList.body)}`);
    const restRatHist = await call("GET", `/workspace-api/decisions/${encodeURIComponent(reqDec.id)}/rationale/history`, undefined, outsideAgent.headers);
    assert.equal(restRatHist.status, 200, `OAuth REST GET /rationale/history failed: ${JSON.stringify(restRatHist.body)}`);

    // Finding #5: Unauthorized workspace member (Dave) gets zero precedents & zero policy exceptions for Ada's decisions!
    const davePrecs = await okHttp<{ precedents: DecisionPrecedentMatch[] }>(
      "decisions.precedent.search",
      { query: "discount 85%" },
      dave,
    );
    assert.equal(davePrecs.precedents.length, 0, "Finding #5: non-participant Dave must see 0 precedents");
    const daveExc = await okHttp<{ oneOffCount: number }>(
      "decisions.precedent.exceptionCount",
      { policyId: "pol-discount-2026" },
      dave,
    );
    assert.equal(daveExc.oneOffCount, 0, "Finding #5: non-participant Dave must see 0 policy exceptions");

    // Finding #8: Source-evidence readability enforcement on `decision_conditions`!
    // Add an evidence item on `targetDec` anchored to Ada's restricted `secretFile` (Bob cannot read `secretFile`).
    const secretEvidence = await okHttp<{ id: string }>("decisions.evidence.add", {
      decisionId: targetDec.id,
      kind: "fact",
      optionId: optB.id,
      optionVersion: 1,
      anchor: {
        resource: { workspace: "default", type: "drive.file", id: secretFile.id },
        anchor: { kind: "cell", sheetId: "sheet-1", row: 1, column: 1, quote: { exact: "Margin floor 72%" } },
      },
      assertion: "stated",
      summary: "Confidential floor margin check",
    }, ada);

    // Nonexistent sourceEvidenceId MUST be rejected!
    const badEvCond = await callHttp("decisions.condition.add", {
      decisionId: targetDec.id,
      conditionText: "Invalid evidence ref",
      sourceEvidenceId: "ev-does-not-exist",
    }, ada);
    assert.equal(badEvCond.status, 404, "Referencing nonexistent sourceEvidenceId must fail 404");

    // Ada attaches a structured condition linked to secretEvidence -> Ada sees it, Bob NEVER sees it!
    const secretCondText = "Secret margin floor >= 72% verified in board model";
    await okHttp<DecisionConditionView>("decisions.condition.add", {
      decisionId: targetDec.id,
      optionId: optB.id,
      optionVersion: 1,
      conditionText: secretCondText,
      sourceEvidenceId: secretEvidence.id,
      scope: "this_case_only",
    }, ada);

    const adaConds = await okHttp<{ conditions: DecisionConditionView[] }>("decisions.condition.list", { decisionId: targetDec.id }, ada);
    assert.ok(adaConds.conditions.some((c) => c.conditionText === secretCondText), "Ada must see condition backed by readable secret evidence");

    const bobConds = await okHttp<{ conditions: DecisionConditionView[] }>("decisions.condition.list", { decisionId: targetDec.id }, bob);
    assert.equal(
      bobConds.conditions.some((c) => c.conditionText === secretCondText),
      false,
      "Finding #8: Bob must NOT see condition backed by unreadable sourceEvidenceId",
    );
    const bobDecGet = await okHttp<DecisionRecord>("decisions.decision.get", { id: targetDec.id }, bob);
    assert.equal(
      JSON.stringify(bobDecGet).includes(secretCondText),
      false,
      "Finding #8: source-evidence-backed condition must NOT leak via decision.conditions",
    );
    const bobPrecTarget = await okHttp<{ precedents: DecisionPrecedentMatch[] }>(
      "decisions.precedent.search",
      { query: "DeltaCorp" },
      bob,
    );
    assert.equal(
      JSON.stringify(bobPrecTarget).includes(secretCondText),
      false,
      "Finding #8: source-evidence-backed condition must NOT leak via precedent search",
    );

    // Finding #7: Bitemporal `knownAt` isolation in `decisions.precedent.search` & `decisions.condition.list`!
    const btDec = await okHttp<DecisionRecord>("decisions.decision.create", {
      question: "Bitemporal isolation test vendor contract?",
      typeId: "vendor-contract",
      ownerId: adaId,
      deciderIds: [adaId],
      informedIds: [bobId],
      scope: "this_case_only",
      options: [{ title: "Vendor Alpha", summary: "Standard SLA" }],
    }, ada);
    await new Promise((r) => setTimeout(r, 20));
    const t1Iso = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 25));

    // After T1: attach material, add condition, decide with post-T1 rationale!
    await okHttp("decisions.material.attach", {
      decisionId: btDec.id,
      kind: "document",
      title: "Post-T1 Addendum",
      knownAt: new Date().toISOString(),
    }, ada);
    await okHttp("decisions.condition.add", {
      decisionId: btDec.id,
      conditionText: "Post-T1 condition payment in 10 days",
      scope: "this_case_only",
    }, ada);
    await okHttp("decisions.decide", {
      decisionId: btDec.id,
      optionId: btDec.options[0]!.id,
      rationale: "Post-T1 rationale secret",
      conditions: ["Post-T1 legacy condition"],
      scope: "this_case_only",
    }, ada);

    const btSearchAtT1 = await okHttp<{ precedents: DecisionPrecedentMatch[] }>(
      "decisions.precedent.search",
      { query: "Bitemporal isolation test vendor contract", knownAt: t1Iso },
      ada,
    );
    const btMatchAtT1 = btSearchAtT1.precedents.find((p) => p.decisionId === btDec.id);
    assert.ok(btMatchAtT1, "Decision created before T1 must still be found at knownAt=T1");
    assert.equal(btMatchAtT1.state, "ready", "Finding #7: decision decided after T1 must report state='ready' at knownAt=T1");
    assert.equal(btMatchAtT1.decidedAt, undefined, "Finding #7: decidedAt must not leak before decision time");
    assert.equal(btMatchAtT1.rationale, undefined, "Finding #7: post-T1 rationale must not leak at knownAt=T1");
    assert.equal(btMatchAtT1.gradedOutcome, undefined, "Finding #7: post-T1 gradedOutcome must not leak when state='ready'");
    assert.equal(btMatchAtT1.conditions.length, 0, "Finding #7: post-T1 conditions must not leak at knownAt=T1");
    assert.equal(
      btMatchAtT1.contextCompleteness?.workspaceItemsCount,
      0,
      "Finding #7: post-T1 attached materials must not be counted at knownAt=T1",
    );

    const btCondsAtT1 = await okHttp<{ conditions: DecisionConditionView[] }>(
      "decisions.condition.list",
      { decisionId: btDec.id, knownAt: t1Iso },
      ada,
    );
    assert.equal(btCondsAtT1.conditions.length, 0, "Finding #7: decisions.condition.list must filter by knownAt");

    // Finding #4: `rationaleRequired` enforcement & bitemporal rationale/condition persistence in
    // `decisions.agent.decide` (both `with_review` and `without_review`) AND `decisions.agent.review`!
    // BP93: Enable `decisions.governance` (default OFF) before configuring decision-rights rules & `without_review`.
    await okHttp("admin.featureSuites.set", { suiteId: "decisions.governance", enabled: true }, ada);
    const agentRule = await okHttp<{ id: string; version: number }>("authorization.decisionRights.upsert", {
      decisionTypeId: "agent-rat-req",
      name: "Agent rationale-required test rule",
      priority: 10,
      deciders: [{ kind: "user", id: adaId }],
      agentDecision: "with_review",
    }, ada);
    const agentDelegation = await okHttp<{ id: string }>("authorization.decisionRights.delegation.grant", {
      agentId: outsideAgent.client,
      decisionTypeId: "agent-rat-req",
      maxAmount: 500,
      currency: "USD",
      allowWithoutReview: true,
    }, ada);

    // 4a. with_review path: empty rationale blocked with 400 invalid_input; valid rationale -> confirm persists history & conditions!
    const wrDec = await okHttp<DecisionRecord>("decisions.decision.create", {
      question: "Agent with_review rationale required test?",
      typeId: "agent-rat-req",
      state: "ready",
      ownerId: adaId,
      deciderIds: [adaId],
      fields: { rationaleRequired: true, amount: 200, currency: "USD" },
      options: [{ title: "Approve $200", summary: "Within limit" }],
    }, ada);

    const wrBlocked = await callHttp("decisions.agent.decide", {
      decisionId: wrDec.id,
      optionId: wrDec.options[0]!.id,
      delegationId: agentDelegation.id,
      rationale: "   ",
    }, outsideAgent.headers);
    assert.equal(wrBlocked.status, 400, `Finding #4: with_review agent decide must reject empty rationale (400): ${JSON.stringify(wrBlocked.body)}`);

    const wrProposed = await okHttp<{ outcome: string }>("decisions.agent.decide", {
      decisionId: wrDec.id,
      optionId: wrDec.options[0]!.id,
      delegationId: agentDelegation.id,
      rationale: "Agent proposed rationale within $500 bound.",
      conditions: ["Receipt uploaded within 7 days"],
      scope: "this_case_only",
    }, outsideAgent.headers);
    assert.equal(wrProposed.outcome, "pending_review");

    await okHttp("decisions.agent.review", {
      decisionId: wrDec.id,
      action: "confirm",
      rationale: "Human reviewer refined rationale upon confirmation.",
    }, ada);

    const wrRatHist = await okHttp<{ versions: DecisionRationaleVersionView[] }>(
      "decisions.rationale.history",
      { decisionId: wrDec.id, includeSuperseded: true },
      ada,
    );
    assert.equal(wrRatHist.versions.length, 1, "Finding #4: confirmed with_review agent decision must persist bitemporal rationale");
    assert.equal(wrRatHist.versions[0]!.editedByUser, true);
    assert.equal(wrRatHist.versions[0]!.showInlineAiMark, false);
    const wrConds = await okHttp<{ conditions: DecisionConditionView[] }>(
      "decisions.condition.list",
      { decisionId: wrDec.id },
      ada,
    );
    assert.ok(wrConds.conditions.some((c) => /Receipt uploaded within 7 days/i.test(c.conditionText)), "Finding #4: confirmed with_review decision must persist structured condition");

    // 4b. without_review path: empty rationale blocked BEFORE burning daily cap, valid rationale persists history & conditions!
    await okHttp("authorization.decisionRights.upsert", {
      id: agentRule.id,
      expectedVersion: agentRule.version,
      decisionTypeId: "agent-rat-req",
      name: "Agent rationale-required test rule (without review)",
      priority: 10,
      deciders: [{ kind: "user", id: adaId }],
      agentDecision: "without_review",
      agentWithoutReviewLimits: {
        maxAmount: 500,
        currency: "USD",
        dailyCap: 1,
        reopenWindowDays: 14,
      },
    }, ada);

    const worDec = await okHttp<DecisionRecord>("decisions.decision.create", {
      question: "Agent without_review rationale required test?",
      typeId: "agent-rat-req",
      state: "ready",
      ownerId: adaId,
      deciderIds: [adaId],
      fields: { rationaleRequired: true, amount: 150, currency: "USD" },
      options: [{ title: "Approve $150", summary: "Within limit" }],
    }, ada);

    const worBlocked = await callHttp("decisions.agent.decide", {
      decisionId: worDec.id,
      optionId: worDec.options[0]!.id,
      delegationId: agentDelegation.id,
      rationale: "",
    }, outsideAgent.headers);
    assert.equal(worBlocked.status, 400, `Finding #4: without_review agent decide must reject empty rationale (400): ${JSON.stringify(worBlocked.body)}`);

    // Now provide rationale -> MUST succeed (proving the rejected empty-rationale call did NOT burn dailyCap=1!)
    const worOk = await okHttp<{ outcome: string }>("decisions.agent.decide", {
      decisionId: worDec.id,
      optionId: worDec.options[0]!.id,
      delegationId: agentDelegation.id,
      rationale: "Routine $150 reimbursement within delegated limit.",
      conditions: ["Invoice settled within 10 days"],
      scope: "this_case_only",
    }, outsideAgent.headers);
    assert.equal(worOk.outcome, "decided");

    const worRatHist = await okHttp<{ versions: DecisionRationaleVersionView[] }>(
      "decisions.rationale.history",
      { decisionId: worDec.id, includeSuperseded: true },
      ada,
    );
    assert.equal(worRatHist.versions.length, 1, "Finding #4: without_review agent decision must persist bitemporal rationale");
    assert.equal(worRatHist.versions[0]!.draftedByModel, true);
    assert.equal(worRatHist.versions[0]!.showInlineAiMark, true);
    const worConds = await okHttp<{ conditions: DecisionConditionView[] }>(
      "decisions.condition.list",
      { decisionId: worDec.id },
      ada,
    );
    assert.ok(worConds.conditions.some((c) => /Invoice settled within 10 days/i.test(c.conditionText)), "Finding #4: without_review agent decision must persist structured condition");

    // Verify all 4 declared BP75 events were emitted AND briefShared contains zero recipient-private counts!
    const emittedTypes = new Set(observedEvents.map((e) => e.type));
    assert.ok(emittedTypes.has("decisions.brief.generated"), "decisions.brief.generated must be emitted");
    assert.ok(emittedTypes.has("decisions.brief.shared"), "decisions.brief.shared must be emitted");
    assert.ok(emittedTypes.has("decisions.rationale.recorded"), "decisions.rationale.recorded must be emitted");
    assert.ok(emittedTypes.has("decisions.condition.added"), "decisions.condition.added must be emitted");
    const sharedEvent = observedEvents.find((e) => e.type === "decisions.brief.shared");
    assert.ok(sharedEvent);
    assert.equal("redactedMaterialCount" in sharedEvent.data, false, "briefShared event must not leak recipient redactedMaterialCount");
    assert.equal("omittedPrecedentCount" in sharedEvent.data, false, "briefShared event must not leak recipient omittedPrecedentCount");
  });
}
