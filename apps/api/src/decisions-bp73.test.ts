import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, test, type TestContext } from "node:test";
import { flowDslVersion } from "@open-workspace/automation-server/flows";
import type { Session } from "@open-workspace/core/api";
import { toolName, type CatalogEntry } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  DECISION_CAPABILITIES,
  type DecisionOption,
  type DecisionRecommendation,
  type DecisionRecord,
} from "@open-workspace/core/decisions";
import { pendingChangeCapabilities as pcIds, type PendingChangeView } from "@open-workspace/core/pending-changes";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { DECISION_SOURCE_PORT, type DecisionSourcePort } from "@open-workspace/server-core/decisions";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";
import { finishedRecording } from "./transcription.testing.ts";

/*
 * BP73 — The Decision Object, Its Sources & Three Accumulation Paths (Part Z.1, Z.2, Z.12–Z.14, Z.17 E.2).
 *
 * Verified across BOTH SQLite and PostgreSQL over BOTH HTTP and MCP:
 *   - AC 1 (DEC-BP-AT-01): Expense approval request registers a structured decision with chain approvers
 *     without duplicating the approval; approving transitions it to decided; withdrawing marks it withdrawn.
 *   - AC 2 (DEC-BP-AT-02): Meeting minutes decision item creates a pending decision_proposal (never auto-decided);
 *     host confirming it marks it decided with pinned minutes material and publishes a bitemporal Decision entity
 *     with a `decidedIn` relation to the Meeting in Knowledge Graph.
 *   - AC 3 (DEC-BP-AT-03): Chat thread proposal leaves zero decisions while pending and after decline;
 *     confirming records the decision cleanly.
 *   - E.2 Option Versioning & Adoption Labels: updating summary/cost increments currentVersion while keeping
 *     immutable prior OptionVersion rows; classifyRecommendationAdoption computes adopted, modified_then_adopted,
 *     and not_adopted; reopen increments reopenCount; withdraw transitions cleanly.
 *   - Security & Isolation: cross-workspace isolation (404 / empty lists across orgs), unreadable Drive file
 *     attachment refusal (403/404), and live viewer-side material masking ("Restricted material" + stripped anchor
 *     + unreadable_material context gap).
 *   - AC 9 & AC 9a (DEC-BP-AT-09, DEC-BP-AT-09a): Model-free operation (Z.13 / P.3) — zero models configured,
 *     all 17 decisions.* capabilities ready in HTTP catalog & MCP tools/list, zero model calls, and all three
 *     model-free paths (structured approval, manual HTTP/MCP, outside_agent via OAuth MCP token with AI-labelled
 *     brief & proposed rationale where outside_agent is REFUSED on decisions.decide until human confirmation).
 *   - Z.2 Pending Changes (`accept_agent_change` with N.6 decision labels) & Flow decision step (`flow_step`).
 *   - AC 9b (DEC-BP-AT-09b): With a model configured (`model-stub.mjs`), Copilot run answering a decision
 *     question ("supplier A or supplier B for the Q1 order?") produces a `source.path: "model"` proposal with
 *     both options; declining leaves zero decisions recorded; confirming opens a `model`-sourced decision!
 */

const STUB_KEY = "stub-key-for-tests";
let stub: { port: number; url: string; stop(): void };

const BP73_CAPABILITY_IDS = [
  DECISION_CAPABILITIES.decisionCreate,
  DECISION_CAPABILITIES.decisionGet,
  DECISION_CAPABILITIES.decisionList,
  DECISION_CAPABILITIES.decisionUpdate,
  DECISION_CAPABILITIES.decisionWithdraw,
  DECISION_CAPABILITIES.decisionReopen,
  DECISION_CAPABILITIES.optionAdd,
  DECISION_CAPABILITIES.optionUpdate,
  DECISION_CAPABILITIES.optionRemove,
  DECISION_CAPABILITIES.materialAttach,
  DECISION_CAPABILITIES.materialDetach,
  DECISION_CAPABILITIES.recommend,
  DECISION_CAPABILITIES.decide,
  DECISION_CAPABILITIES.actionLink,
  "decisions.proposal.list",
  "decisions.proposal.confirm",
  "decisions.proposal.decline",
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
  if (pg) context.after(() => pg.stop());

  let decisionSources: DecisionSourcePort | undefined;
  const probe: ServerModule = {
    manifest: {
      id: "bp73probe",
      version: "0.1.0",
      platform: PLATFORM_API,
      testing: true,
      requires: [],
      optional: [{ ...DECISION_SOURCE_PORT, lookup: "on-use" }],
      provides: [],
    },
    start(_host, services) {
      queueMicrotask(() => {
        decisionSources = services.find(DECISION_SOURCE_PORT);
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
  );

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
  const listMcpTools = async (headers: Headers) => {
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const res = await harness.mcp("tools/list", cursor ? { cursor } : {}, headers);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const result = (res.body as { result: { tools: { name: string }[]; nextCursor?: string } }).result;
      names.push(...result.tools.map((t) => t.name));
      cursor = result.nextCursor;
    } while (cursor);
    return names;
  };

  return {
    ...harness,
    getDecisionSources: () => {
      assert.ok(decisionSources, "DECISION_SOURCE_PORT must be registered");
      return decisionSources;
    },
    callHttp,
    okHttp,
    callMcp,
    listMcpTools,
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
  test(`BP73 (${engine}): AC 1, 2, 3, 9, 9a, 9b, option versioning, Knowledge Graph, security isolation & all Z.2 sources over HTTP + MCP`, async (context) => {
    const {
      call,
      data,
      database,
      person,
      organization,
      app,
      getDecisionSources,
      callHttp,
      okHttp,
      callMcp,
      listMcpTools,
    } = await setupServer(context, engine);

    // Org A ("default"): Ada (owner + deployment admin) and Bob (member).
    // Org B ("org-b"): Cara (owner in isolated workspace).
    await organization("org-b", "Org B");
    const ada = await person("ada", "owner", "default");
    await database.accounts.addAdministrator("ada@example.com", Date.now());
    await database.accounts.claimAdministrator("ada@example.com", "ada");
    const bob = await person("bob", "member", "default");
    const cara = await person("cara", "owner", "org-b");

    const adaSession = (await call("GET", "/workspace-api/session", undefined, ada)).body as Session;
    const adaId = adaSession.principal!.user.id;
    const bobSession = (await call("GET", "/workspace-api/session", undefined, bob)).body as Session;
    const bobId = bobSession.principal!.user.id;

    // -------------------------------------------------------------------------
    // AC 9 & AC 9a: No-model baseline — ALL 17 decisions.* capabilities ready!
    // -------------------------------------------------------------------------
    assert.equal(adaSession.modelsConfigured, false, "No models configured at start");
    const connectionsBefore = await okHttp<unknown[]>("models.connection.list", {}, ada);
    assert.equal(connectionsBefore.length, 0, "Zero model connections configured");

    const catalogRes = await call("GET", "/workspace-api/capabilities", undefined, ada);
    assert.equal(catalogRes.status, 200);
    const catalog = catalogRes.body as CatalogEntry[];
    for (const id of BP73_CAPABILITY_IDS) {
      const entry = catalog.find((c) => c.id === id);
      assert.ok(entry, `Catalog must declare ${id}`);
      assert.equal(entry.availability.state, "ready", `${id} must be ready without any model`);
    }

    const outsideAgent = await app("DecisionBot", ada, "read write");
    const mcpTools = await listMcpTools(outsideAgent.headers);
    for (const id of BP73_CAPABILITY_IDS) {
      assert.ok(mcpTools.includes(toolName(id)), `MCP tools/list must include ${toolName(id)} without a model`);
    }

    // -------------------------------------------------------------------------
    // AC 1 (DEC-BP-AT-01): Expense approval registers structured decision & syncs
    // -------------------------------------------------------------------------
    const templateRes = await okHttp<{ id: string }>("approvals.template.create", {
      slug: "expense-exception",
      name: "Expense Exception",
      description: "Approval for above-policy expenses.",
      formSchema: {
        fields: [
          { id: "amount", label: "Amount", type: "number", required: true },
          { id: "justification", label: "Justification", type: "short_text", required: true },
        ],
      },
      chainSpec: {
        nodes: [
          {
            id: "step-1",
            kind: "step",
            label: "Budget Owner",
            mode: "any_one",
            target: { kind: "users", userIds: [adaId] },
          },
        ],
      },
    }, ada);
    await okHttp("approvals.template.publish", { id: templateRes.id }, ada);

    const reqRes = await okHttp<{ id: string; status: string }>("approvals.request.create", {
      templateId: templateRes.id,
      title: "Q1 Travel Exception — Conference Flight",
      formValues: { amount: 2400, justification: "Keynote speaking engagement" },
    }, bob);
    const approvalId = reqRes.id;

    // Decision is immediately registered with source.path === "structured", typeId === "expense-exception", deciderIds containing Ada
    const listAfterApproval = await okHttp<{ decisions: DecisionRecord[] }>("decisions.decision.list", {
      sourcePath: "structured",
      typeId: "expense-exception",
    }, ada);
    const approvalDecision = listAfterApproval.decisions.find((d) => d.source.sourceRef?.id === approvalId);
    assert.ok(approvalDecision, "Creating an approval request must register a structured decision");
    assert.equal(approvalDecision.source.path, "structured");
    assert.equal(approvalDecision.typeId, "expense-exception");
    assert.ok(approvalDecision.deciderIds.includes(adaId), "Chain approver Ada must be in deciderIds");
    assert.equal(approvalDecision.state, "ready");
    assert.ok(
      approvalDecision.actions.some((a) => a.kind === "approval" && a.resource?.id === approvalId),
      "Approval request must be linked as a decision action without duplicating the approval",
    );

    // Approving transitions the linked decision to decided!
    await okHttp("approvals.request.decide", {
      id: approvalId,
      decision: "approved",
      comment: "Approved within keynote travel budget.",
    }, ada);

    const approvalDecisionAfter = await okHttp<DecisionRecord>("decisions.decision.get", { id: approvalDecision.id }, ada);
    assert.equal(approvalDecisionAfter.state, "decided");
    assert.equal(approvalDecisionAfter.choice?.decidedBy, adaId);
    assert.match(approvalDecisionAfter.choice?.rationale ?? "", /keynote travel budget/i);

    // Withdrawing a second approval transitions its linked decision to withdrawn!
    const req2 = await okHttp<{ id: string }>("approvals.request.create", {
      templateId: templateRes.id,
      title: "Duplicate hotel request",
      formValues: { amount: 600, justification: "Cancelled trip" },
    }, bob);
    const listBeforeWithdraw = await okHttp<{ decisions: DecisionRecord[] }>("decisions.decision.list", {
      sourcePath: "structured",
    }, ada);
    const withdrawnLink = listBeforeWithdraw.decisions.find((d) => d.source.sourceRef?.id === req2.id);
    assert.ok(withdrawnLink, "Second approval must also link a structured decision");
    await okHttp("approvals.request.withdraw", { id: req2.id, reason: "Trip cancelled" }, bob);
    const withdrawnDecision = await okHttp<DecisionRecord>("decisions.decision.get", { id: withdrawnLink.id }, ada);
    assert.equal(withdrawnDecision.state, "withdrawn");

    // -------------------------------------------------------------------------
    // AC 2 (DEC-BP-AT-02): Meeting minutes decision item -> pending proposal ->
    // host confirms -> decided + pinned minutes + Knowledge Graph Decision + decidedIn!
    // -------------------------------------------------------------------------
    const sourcesPort = getDecisionSources();
    const { id: recordingId } = await finishedRecording(database, data, adaId, "default");
    const recRow = (await database.recordings.get("default", recordingId))!;
    const meetingId = recRow.call;
    const transcriptId = `tr-${randomUUID()}`;
    const minutesId = `minutes-${randomUUID()}`;
    const evidence = [{ transcriptRevision: 1, segmentId: "mic-1:0", startMs: 120_000, endMs: 135_000 }];
    await database.transcripts.add({
      workspace: "default",
      owner: adaId,
      call: meetingId,
      revision: 1,
      state: "ready",
      id: transcriptId,
      task: transcriptId,
      language: "en",
      completedTracks: ["mic-1"],
      recordingRef: { type: "recording.recording", workspace: "default", id: recordingId },
      sourceRevision: recRow.revision,
      segments: [{ segmentId: "mic-1:0", sourceTrack: "mic-1", startMs: 120_000, endMs: 135_000, speaker: {}, text: "Ship the API freeze on Friday at 17:00 UTC.", language: "en" }],
    });
    await database.minutes.add({
      workspace: "default",
      owner: adaId,
      call: meetingId,
      revision: 1,
      state: "ready",
      id: minutesId,
      task: minutesId,
      transcriptRef: { workspace: "default", type: "transcription.transcript", id: transcriptId },
      sourceRevision: 1,
      structuredResult: [{ kind: "decision", text: "Ship the API freeze on Friday at 17:00 UTC", evidence }],
    });

    const minutesAnchor = {
      resource: { workspace: "default", type: "minutes.summary", id: minutesId },
      anchor: {
        kind: "minutes" as const,
        item: 1,
        revision: 1,
        segmentId: "mic-1:0",
        startMs: 120_000,
        endMs: 135_000,
        href: `#/meet/minutes/${minutesId}#item=1`,
        quote: { exact: "Ship the API freeze on Friday at 17:00 UTC." },
      },
      revision: "1",
    };

    const minutesPreview = await sourcesPort.propose(makeCtx("default", adaId, "Ada"), {
      sourceKind: "minutes",
      sourceModule: "minutes",
      sourceRef: { workspace: "default", type: "minutes.summary", id: minutesId },
      sourcePath: "structured",
      question: "Ship the API freeze on Friday at 17:00 UTC",
      ownerId: adaId,
      deciderIds: [adaId],
      anchor: minutesAnchor,
      materials: [
        {
          kind: "minutes",
          title: "Weekly Architecture Sync Minutes",
          pinned: minutesAnchor,
          knownAt: new Date().toISOString(),
          sourcePath: "structured",
        },
      ],
      fields: { meetingId, confirmAsDecided: true },
      requiresConfirmation: true,
    });
    const minutesProposalId = minutesPreview.fields?.proposalId as string;
    assert.ok(minutesProposalId, "Minutes proposal must return proposalId");

    // Pending proposal MUST NOT appear in decisions.decision.list!
    const listBeforeConfirm = await okHttp<{ decisions: DecisionRecord[] }>("decisions.decision.list", {
      search: "API freeze on Friday",
    }, ada);
    assert.equal(listBeforeConfirm.decisions.length, 0, "Unconfirmed minutes proposal must NOT appear in decisions list");

    const pendingProposals = await okHttp<{ proposals: Array<{ id: string; sourceKind: string; status: string }> }>(
      "decisions.proposal.list",
      { status: "pending", sourceKind: "minutes" },
      ada,
    );
    assert.ok(pendingProposals.proposals.some((p) => p.id === minutesProposalId), "Minutes proposal must be pending");

    // Host Ada confirms the minutes proposal!
    const confirmedMinutes = await okHttp<{ proposal: { status: string; decisionId: string }; decision: DecisionRecord }>(
      "decisions.proposal.confirm",
      { id: minutesProposalId, rationale: "Agreed unanimously by architecture leads." },
      ada,
    );
    assert.equal(confirmedMinutes.proposal.status, "confirmed");
    assert.equal(confirmedMinutes.decision.state, "decided");
    assert.equal(confirmedMinutes.decision.choice?.decidedBy, adaId);
    assert.ok(
      confirmedMinutes.decision.materials.some((m) => m.kind === "minutes" && m.pinned?.anchor.kind === "minutes"),
      "Confirmed minutes decision must keep the minutes PassageAnchor pinned as material",
    );

    // Wait briefly for Knowledge Graph outbox ingestion and verify Decision entity + decidedIn relation!
    let foundDecisionEntity: { id: string; type: string; label?: string } | undefined;
    for (let i = 0; i < 60; i++) {
      const gotKg = await callHttp("knowledge.entity.get", {
        type: "Decision",
        resource: { workspace: "default", type: "decisions.decision", id: confirmedMinutes.decision.id },
      }, ada);
      if (gotKg.status === 200) {
        foundDecisionEntity = gotKg.body as { id: string; type: string; label?: string };
        break;
      }
      await new Promise((r) => setTimeout(r, 75));
    }
    assert.ok(foundDecisionEntity, "Decided decision must be projected as a Decision entity in Knowledge Graph");
    assert.equal(foundDecisionEntity.type, "Decision");

    const relatedKg = await okHttp<{
      entities: Array<{ id: string; type: string }>;
      relations: Array<{ type: string; from: string; to: string; sources?: Array<{ origin?: string }> }>;
    }>("knowledge.entity.related", { id: foundDecisionEntity.id }, ada);
    const decidedInRel = relatedKg.relations.find((r) => r.type === "decidedIn");
    assert.ok(decidedInRel, `Knowledge Graph must link Decision -> Meeting via decidedIn: ${JSON.stringify(relatedKg)}`);
    const meetingEntity = relatedKg.entities.find((e) => e.id === decidedInRel.to);
    assert.equal(meetingEntity?.type, "Meeting", `decidedIn target must be a Meeting entity: ${JSON.stringify(relatedKg)}`);
    assert.equal(decidedInRel.sources?.[0]?.origin, "module", "decidedIn relation must carry module provenance");
    // Bitemporal asOf check: before the decision existed, the entity & decidedIn relation are unavailable (404)!
    const pastKg = await callHttp(
      "knowledge.entity.related",
      { id: foundDecisionEntity.id, asOf: "2020-01-01T00:00:00.000Z" },
      ada,
    );
    assert.equal(pastKg.status, 404, "Decision entity & decidedIn must respect bitemporal validFrom");

    // -------------------------------------------------------------------------
    // AC 3 (DEC-BP-AT-03): Chat thread proposal -> decline leaves ZERO recorded;
    // confirm creates the decision!
    // -------------------------------------------------------------------------
    const chatDeclinePreview = await sourcesPort.propose(makeCtx("default", adaId, "Ada"), {
      sourceKind: "chat_thread",
      sourceModule: "chat",
      sourceRef: { workspace: "default", type: "chat.conversation", id: "conv-declined-1" },
      sourcePath: "manual",
      question: "Switch staging logs to verbose debug mode permanently",
      ownerId: adaId,
      deciderIds: [adaId, bobId],
      requiresConfirmation: true,
    });
    const chatDeclineId = chatDeclinePreview.fields?.proposalId as string;
    const declined = await okHttp<{ status: string }>("decisions.proposal.decline", {
      id: chatDeclineId,
      reason: "Just brainstorming in chat, not a decision.",
    }, ada);
    assert.equal(declined.status, "declined");
    const afterDeclineList = await okHttp<{ decisions: DecisionRecord[] }>("decisions.decision.list", {
      search: "verbose debug mode",
    }, ada);
    assert.equal(afterDeclineList.decisions.length, 0, "Declined chat proposal must leave ZERO decision recorded");

    const chatConfirmPreview = await sourcesPort.propose(makeCtx("default", adaId, "Ada"), {
      sourceKind: "chat_thread",
      sourceModule: "chat",
      sourceRef: { workspace: "default", type: "chat.conversation", id: "conv-confirmed-1" },
      sourcePath: "manual",
      question: "Adopt zero-downtime blue/green deploy window on Tuesdays",
      ownerId: adaId,
      deciderIds: [adaId, bobId],
      requiresConfirmation: true,
    });
    const chatConfirmId = chatConfirmPreview.fields?.proposalId as string;
    const chatConfirmed = await okHttp<{ proposal: { status: string }; decision: DecisionRecord }>(
      "decisions.proposal.confirm",
      { id: chatConfirmId },
      bob,
    );
    assert.equal(chatConfirmed.proposal.status, "confirmed");
    assert.equal(chatConfirmed.decision.state, "open");
    assert.equal(chatConfirmed.decision.source.path, "manual");

    // -------------------------------------------------------------------------
    // Path 2 (Manual) + E.2 Option Versioning + Adoption Labels + Reopen/Withdraw
    // -------------------------------------------------------------------------
    // Question-only quick draft works without requiring type/options upfront!
    const manualDraft = await okHttp<DecisionRecord>("decisions.decision.create", {
      question: "Select primary cloud backup vendor for EU region",
      deciderIds: [adaId, bobId],
    }, ada);
    assert.equal(manualDraft.source.path, "manual");
    assert.equal(manualDraft.state, "open");
    assert.equal(manualDraft.options.length, 0);

    // Add Option A (v1) and Option B (v1)
    const addedA = await okHttp<{ decision: DecisionRecord; option: DecisionOption }>("decisions.option.add", {
      decisionId: manualDraft.id,
      title: "Vendor Alpha",
      summary: "EU-sovereign object storage at $18k/yr",
      cost: "$18k/yr",
      risks: ["14-day onboarding"],
    }, ada);
    assert.equal(addedA.option.currentVersion, 1);
    assert.equal(addedA.option.versions.length, 1);

    const addedB = await okHttp<{ decision: DecisionRecord; option: DecisionOption }>("decisions.option.add", {
      decisionId: manualDraft.id,
      title: "Vendor Beta",
      summary: "Multi-region storage at $24k/yr",
      cost: "$24k/yr",
    }, ada);
    assert.equal(addedB.option.currentVersion, 1);

    // Recommend Option A at v1, and Option B at v1
    const recA = await okHttp<{ recommendation: DecisionRecommendation }>("decisions.recommend", {
      decisionId: manualDraft.id,
      optionId: addedA.option.id,
      confidence: 0.85,
      whatWouldChangeIt: "If Alpha raises pricing above $20k/yr",
    }, ada);
    assert.equal(recA.recommendation.optionVersion, 1);

    const recB = await okHttp<{ recommendation: DecisionRecommendation }>("decisions.recommend", {
      decisionId: manualDraft.id,
      optionId: addedB.option.id,
      confidence: 0.6,
    }, bob);
    assert.equal(recB.recommendation.optionVersion, 1);

    // Update Option A summary/cost -> increments currentVersion to 2 while keeping v1 immutable!
    const updatedA = await okHttp<{ decision: DecisionRecord; option: DecisionOption }>("decisions.option.update", {
      decisionId: manualDraft.id,
      optionId: addedA.option.id,
      summary: "EU-sovereign object storage with 99.99% SLA at $19k/yr",
      cost: "$19k/yr",
    }, ada);
    assert.equal(updatedA.option.currentVersion, 2);
    assert.equal(updatedA.option.versions.length, 2);
    assert.equal(updatedA.option.versions[0].version, 1);
    assert.equal(updatedA.option.versions[0].cost, "$18k/yr", "v1 must remain immutable");
    assert.equal(updatedA.option.versions[1].version, 2);
    assert.equal(updatedA.option.versions[1].cost, "$19k/yr");

    // Decide Option A (v2):
    // - Ada's recommendation on A v1 -> modified_then_adopted!
    // - Bob's recommendation on B v1 -> not_adopted!
    const decidedManual = await okHttp<DecisionRecord>("decisions.decide", {
      decisionId: manualDraft.id,
      optionId: addedA.option.id,
      rationale: "Adopted Alpha after negotiating the 99.99% SLA clause in v2.",
      conditions: ["Complete DPA review before go-live"],
      scope: "standing",
    }, ada);
    assert.equal(decidedManual.state, "decided");
    assert.equal(decidedManual.choice?.optionId, addedA.option.id);
    assert.equal(decidedManual.choice?.optionVersion, 2);
    const adaRecAfter = decidedManual.recommendations.find((r) => r.id === recA.recommendation.id);
    const bobRecAfter = decidedManual.recommendations.find((r) => r.id === recB.recommendation.id);
    assert.equal(adaRecAfter?.adoptionLabel, "modified_then_adopted");
    assert.equal(bobRecAfter?.adoptionLabel, "not_adopted");

    // Reopen -> reopenCount becomes 1; recommend v2 and decide v2 -> adoptionLabel === "adopted"!
    const reopened = await okHttp<DecisionRecord>("decisions.decision.reopen", {
      id: manualDraft.id,
      reason: "Re-confirming SLA addendum",
    }, ada);
    assert.equal(reopened.reopenCount, 1);
    assert.equal(reopened.state, "open");

    const recAv2 = await okHttp<{ recommendation: DecisionRecommendation }>("decisions.recommend", {
      decisionId: manualDraft.id,
      optionId: addedA.option.id,
      confidence: 0.95,
    }, ada);
    assert.equal(recAv2.recommendation.optionVersion, 2);

    const reDecided = await okHttp<DecisionRecord>("decisions.decide", {
      decisionId: manualDraft.id,
      optionId: addedA.option.id,
      rationale: "Re-confirmed v2 without changes.",
    }, ada);
    assert.equal(
      reDecided.recommendations.find((r) => r.id === recAv2.recommendation.id)?.adoptionLabel,
      "adopted",
    );

    // -------------------------------------------------------------------------
    // Security: Cross-workspace isolation & unreadable material enforcement/masking
    // -------------------------------------------------------------------------
    // Cara in Org B cannot read or list Org A's decisions or proposals!
    const caraGet = await callHttp("decisions.decision.get", { id: manualDraft.id }, cara);
    assert.equal(caraGet.status, 404, "Cross-workspace get must return 404");
    const caraList = await okHttp<{ decisions: DecisionRecord[] }>("decisions.decision.list", {}, cara);
    assert.equal(caraList.decisions.length, 0, "Org B must see zero Org A decisions");
    const caraProps = await okHttp<{ proposals: unknown[] }>("decisions.proposal.list", {}, cara);
    assert.equal(caraProps.proposals.length, 0, "Org B must see zero Org A proposals");

    // Ada creates a private doc NOT shared with Bob
    const privateDoc = await okHttp<{ id: string }>("office.document.create", {
      kind: "doc",
      name: "Confidential Pricing Memo",
    }, ada);

    // Bob cannot attach Ada's private doc to a decision!
    const bobDraft = await okHttp<DecisionRecord>("decisions.decision.create", {
      question: "Check pricing memo",
      deciderIds: [bobId, adaId],
    }, bob);
    const bobAttach = await callHttp("decisions.material.attach", {
      decisionId: bobDraft.id,
      kind: "document",
      title: "Confidential Pricing Memo",
      sourceResourceType: "drive.file",
      sourceResourceId: privateDoc.id,
    }, bob);
    assert.ok(bobAttach.status === 403 || bobAttach.status === 404, `Unauthorized attach must be refused (got ${bobAttach.status})`);

    // Ada attaches her private doc to the shared decision
    const adaAttach = await okHttp<{ id: string; title: string }>("decisions.material.attach", {
      decisionId: bobDraft.id,
      kind: "document",
      title: "Confidential Pricing Memo",
      sourceResourceType: "drive.file",
      sourceResourceId: privateDoc.id,
      pinned: {
        resource: { workspace: "default", type: "drive.file", id: privateDoc.id },
        anchor: { kind: "file" },
      },
    }, ada);
    assert.equal(adaAttach.title, "Confidential Pricing Memo");

    // Ada sees real title + pinned anchor; Bob sees masked "Restricted material" + stripped anchor + unreadable_material gap!
    const adaView = await okHttp<DecisionRecord>("decisions.decision.get", { id: bobDraft.id }, ada);
    const adaMat = adaView.materials.find((m) => m.id === adaAttach.id);
    assert.equal(adaMat?.title, "Confidential Pricing Memo");
    assert.ok(adaMat?.pinned, "Author with file access sees pinned anchor");

    const bobView = await okHttp<DecisionRecord>("decisions.decision.get", { id: bobDraft.id }, bob);
    const bobMat = bobView.materials.find((m) => m.id === adaAttach.id);
    assert.equal(bobMat?.title, "Restricted material", "Viewer without source access must see masked title");
    assert.equal(bobMat?.pinned, undefined, "Viewer without source access must not see pinned anchor");
    assert.ok(
      bobView.contextCompleteness.knownGaps.some((g) => g.kind === "unreadable_material"),
      "Context completeness must report unreadable_material gap for restricted viewer",
    );

    // -------------------------------------------------------------------------
    // AC 9a: Path 3 (outside_agent) over MCP with OAuth app token (NO MODEL!)
    // -------------------------------------------------------------------------

    // Outside agent creates decision, adds options, and recommends with AI-labelled brief & proposed rationale over MCP
    const mcpCreated = await callMcp("decisions_decision_create", {
      question: "Renew annual CDN contract with EdgeFast or switch to CloudEdge?",
      options: [
        { title: "Renew EdgeFast", summary: "Keep existing POPs at $42k/yr" },
        { title: "Switch to CloudEdge", summary: "Lower egress fees at $36k/yr, 2-week migration" },
      ],
    }, outsideAgent.headers);
    assert.equal(mcpCreated.isError, false, mcpCreated.text);
    const agentDecision = mcpCreated.body as DecisionRecord;
    assert.equal(agentDecision.source.path, "outside_agent", "MCP outside agent call must record source.path outside_agent");
    assert.ok(agentDecision.source.agentId, "Outside agent id must be recorded");
    assert.equal(agentDecision.source.onBehalfOf, adaId, "onBehalfOf must attribute the authorizing person");
    assert.equal(agentDecision.options.length, 2);

    const mcpRec = await callMcp("decisions_recommend", {
      decisionId: agentDecision.id,
      optionId: agentDecision.options[1].id,
      confidence: 0.78,
      whatWouldChangeIt: "If EdgeFast matches the $36k renewal tier",
      briefSummary: "CloudEdge saves $6k/yr with minimal migration risk during low-traffic January window.",
      proposedRationale: "Switching reduces annual CDN spend by 14% while preserving SLA parity.",
    }, outsideAgent.headers);
    assert.equal(mcpRec.isError, false, mcpRec.text);
    const recResult = mcpRec.body as { decision: DecisionRecord; recommendation: DecisionRecommendation };
    assert.equal(recResult.recommendation.byKind, "agent");
    assert.equal(recResult.recommendation.onBehalfOf, adaId);
    assert.equal((recResult.decision.fields?.agentBrief as { aiGenerated?: boolean })?.aiGenerated, true);
    assert.equal((recResult.decision.fields?.proposedRationale as { aiGenerated?: boolean })?.aiGenerated, true);

    // Outside agent MUST BE REFUSED when attempting to finalize `decided` directly!
    const mcpDecideBlocked = await callMcp("decisions_decide", {
      decisionId: agentDecision.id,
      optionId: agentDecision.options[1].id,
      rationale: "Agent trying to decide unilaterally",
    }, outsideAgent.headers);
    assert.equal(mcpDecideBlocked.isError, true, "Outside agent must be refused on decisions.decide without human confirmation");

    const httpDecideBlocked = await callHttp("decisions.decide", {
      decisionId: agentDecision.id,
      optionId: agentDecision.options[1].id,
      rationale: "Agent trying to decide over HTTP",
    }, outsideAgent.headers);
    assert.equal(httpDecideBlocked.status, 403, "Outside agent HTTP decisions.decide must return 403");

    // Signed-in human Ada confirms/decides -> succeeds!
    const humanConfirmed = await okHttp<DecisionRecord>("decisions.decide", {
      decisionId: agentDecision.id,
      optionId: agentDecision.options[1].id,
      rationale: "Approved switching to CloudEdge based on savings.",
      rationaleDraftedByAi: true,
    }, ada);
    assert.equal(humanConfirmed.state, "decided");
    assert.equal(humanConfirmed.choice?.decidedBy, adaId);
    assert.equal(humanConfirmed.choice?.decidedByKind, "person");

    // -------------------------------------------------------------------------
    // Z.2 Pending change (`accept_agent_change` with N.6 label) & Flow decision step
    // -------------------------------------------------------------------------
    await okHttp("admin.setting.change", { key: "features.worktree.enabled", value: true, expectedVersion: 0 }, ada);
    const sheet = await okHttp<{ id: string }>("office.document.create", {
      kind: "sheet",
      name: "Budget Forecast",
      rows: [["Item", "Amount"], ["Base", 10000]],
    }, ada);
    await okHttp("office.review.update", { id: sheet.id, expectedVersion: 0, enabled: true }, ada);

    // Outside agent writes to a review-required sheet -> creates a Pending Change AND structured decision (`accept_agent_change`)!
    const stagedWrite = await callMcp("office_sheet_write", {
      id: sheet.id,
      cell: "A3",
      rows: [["Q1 Budget", 50000]],
    }, outsideAgent.headers);
    assert.equal(stagedWrite.isError, false, stagedWrite.text);

    const pendingList = await okHttp<{ items: PendingChangeView[] }>(pcIds.list, { targetId: sheet.id }, ada);
    const pendingChange = pendingList.items[0];
    assert.ok(pendingChange, "Review-required outside agent edit must create a pending change");

    const pcDecisions = await okHttp<{ decisions: DecisionRecord[] }>("decisions.decision.list", {
      sourcePath: "structured",
      typeId: "accept_agent_change",
    }, ada);
    const pcDecision = pcDecisions.decisions.find((d) => d.source.sourceRef?.id === pendingChange.id);
    assert.ok(pcDecision, "Pending change must register a structured decision of type accept_agent_change");

    // Confirming pending change syncs the linked decision to decided with N.6 label metadata!
    await okHttp(pcIds.markOpened, { id: pendingChange.id }, ada);
    await okHttp(pcIds.confirm, { id: pendingChange.id, fromCard: false }, ada);
    const pcDecisionAfter = await okHttp<DecisionRecord>("decisions.decision.get", { id: pcDecision.id }, ada);
    assert.equal(pcDecisionAfter.state, "decided");
    assert.match(pcDecisionAfter.choice?.rationale ?? "", /N\.6 label:/i);

    // Flow decision step -> opens structured decision linked to flow run -> answering settles decision to decided!
    const createdFlow = await okHttp<{ id: string; draftRevision: number }>("automation.flow.create", {
      definition: {
        document: {
          dsl: flowDslVersion,
          namespace: "default",
          name: "release-gate-flow",
          version: "1.0.0",
          title: "Release Gate Flow",
        },
        do: [
          {
            gate: {
              call: "automation.decision.ask:1@default",
              with: {
                message: "Approve staging rollout to EU cluster?",
                approvers: [adaId],
              },
            },
          },
        ],
      },
    }, ada);
    await okHttp("automation.flow.turnon", { id: createdFlow.id, revision: createdFlow.draftRevision }, ada);
    const startedRun = await okHttp<{ run: string }>("automation.flow.run", { id: createdFlow.id, mode: "live" }, ada);
    const runId = startedRun.run;

    // Wait briefly for embedded worker to pause at the decide step
    let flowDecision: DecisionRecord | undefined;
    for (let i = 0; i < 60; i++) {
      const flowDecs = await okHttp<{ decisions: DecisionRecord[] }>("decisions.decision.list", {
        sourcePath: "structured",
        search: "staging rollout",
      }, ada);
      flowDecision = flowDecs.decisions[0];
      if (flowDecision) break;
      await new Promise((r) => setTimeout(r, 75));
    }
    assert.ok(flowDecision, "Flow decide step must register a structured decision");
    assert.ok(
      flowDecision.actions.some((a) => a.kind === "flow_run" && a.resource?.id === runId),
      "Flow decision must link the flow run as an action",
    );

    const waitingSteps = await okHttp<Array<{ id: string; run: string }>>(
      "automation.decision.list",
      {},
      ada,
    );
    const waitEntry = waitingSteps.find((w) => w.run === runId);
    assert.ok(waitEntry, "Flow must have a waiting decision entry");
    await okHttp("automation.decision.answer", {
      id: waitEntry.id,
      approved: true,
      note: "EU cluster green",
    }, ada);
    const flowDecisionAfter = await okHttp<DecisionRecord>("decisions.decision.get", { id: flowDecision.id }, ada);
    assert.equal(flowDecisionAfter.state, "decided");

    // Verify ZERO model calls occurred across the ENTIRE no-model phase (AC 9 / AC 9a)!
    const usageNoModel = await okHttp<unknown[]>("models.usage.list", {}, ada);
    assert.equal(usageNoModel.length, 0, "Zero model calls must occur while no model is configured");

    // -------------------------------------------------------------------------
    // AC 9b (DEC-BP-AT-09b): With a model configured -> Copilot offers `model`
    // decision proposal for "supplier A or supplier B for the Q1 order?"
    // Declining leaves nothing recorded; confirming opens a `model` decision!
    // -------------------------------------------------------------------------
    await fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" });
    const conn = await okHttp<{ id: string }>("models.connection.create", {
      preset: "openai-compatible",
      name: "BP73 Model Stub",
      address: stub.url,
      key: STUB_KEY,
    }, ada);
    await okHttp("models.connection.test", { id: conn.id }, ada);
    await okHttp("models.default.set", { kind: "chat", model: { connection: conn.id, model: "gpt-4.1" } }, ada);
    await turnOnWithDefaults((id, input) => callHttp(id, input, ada), ["copilot.assistant"]);

    const waitRunDone = async (targetRunId: string) => {
      for (let i = 0; i < 120; i++) {
        const got = await callHttp("copilot.run.read", { id: targetRunId }, ada);
        const runObj = got.body?.run as Record<string, unknown> | undefined;
        if (got.status === 200 && runObj && ["done", "failed", "cancelled"].includes(runObj.state as string)) {
          return runObj;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.fail(`Copilot run ${targetRunId} did not finish in time`);
    };

    const makeSurfaceCtx = () => ({
      schemaVersion: 1,
      contextId: `ctx-bp73-${randomUUID()}`,
      workspaceId: "default",
      moduleId: "drive",
      surfaceId: "drive:home",
      resources: [],
      capturedAt: Date.now(),
      providerId: "drive.surface",
    });

    // Run 1: Ask decision question -> model proposes decision -> DECLINE leaves zero recorded!
    await fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4.1",
        responses: [{ text: "Supplier A offers faster lead times while Supplier B is 8% cheaper. Would you like to turn this into a working decision?" }],
      }),
    });
    const run1Start = await okHttp<{ id: string }>("copilot.run.start", {
      prompt: "Should we choose supplier A or supplier B for the Q1 order?",
      context: makeSurfaceCtx(),
    }, ada);
    const run1 = await waitRunDone(run1Start.id);
    assert.equal(run1.state, "done", JSON.stringify(run1));

    const modelProps1 = await okHttp<{
      proposals: Array<{ id: string; sourcePath: string; question: string; options: Array<{ title: string }> }>;
    }>("decisions.proposal.list", { status: "pending" }, ada);
    const q1Prop1 = modelProps1.proposals.find((p) => p.sourcePath === "model" && /supplier A or supplier B/i.test(p.question));
    assert.ok(q1Prop1, `Copilot run must offer a model decision proposal: ${JSON.stringify(modelProps1.proposals)}`);
    assert.equal(q1Prop1.options.length, 2, "Model proposal must extract both Supplier A and Supplier B options");

    // Decline Run 1's proposal -> zero decisions recorded!
    await okHttp("decisions.proposal.decline", { id: q1Prop1.id }, ada);
    const afterModelDecline = await okHttp<{ decisions: DecisionRecord[] }>("decisions.decision.list", {
      sourcePath: "model",
    }, ada);
    assert.equal(afterModelDecline.decisions.length, 0, "Declining model decision proposal must leave zero model decisions recorded");

    // Run 2: Ask again -> CONFIRM opens a draft decision with source.path === "model" and both options!
    await fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4.1",
        responses: [{ text: "I can open a decision comparing Supplier A and Supplier B for the Q1 order." }],
      }),
    });
    const run2Start = await okHttp<{ id: string }>("copilot.run.start", {
      prompt: "Supplier A or Supplier B for the Q1 order?",
      context: makeSurfaceCtx(),
    }, ada);
    const run2 = await waitRunDone(run2Start.id);
    assert.equal(run2.state, "done", JSON.stringify(run2));

    const modelProps2 = await okHttp<{
      proposals: Array<{ id: string; sourcePath: string; question: string; options: Array<{ title: string }> }>;
    }>("decisions.proposal.list", { status: "pending" }, ada);
    const q1Prop2 = modelProps2.proposals.find((p) => p.sourcePath === "model" && /Q1 order/i.test(p.question));
    assert.ok(q1Prop2, "Second Copilot run must create a fresh pending model proposal");

    const confirmedModel = await okHttp<{ proposal: { status: string }; decision: DecisionRecord }>(
      "decisions.proposal.confirm",
      { id: q1Prop2.id },
      ada,
    );
    assert.equal(confirmedModel.proposal.status, "confirmed");
    assert.equal(confirmedModel.decision.source.path, "model");
    assert.equal(confirmedModel.decision.state, "open");
    assert.equal(confirmedModel.decision.options.length, 2);
  });
}
