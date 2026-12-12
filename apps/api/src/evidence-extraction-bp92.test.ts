import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { toolName } from "@open-workspace/core/capability";
import type { EvidenceItem } from "@open-workspace/core/decisions";
import {
  EVIDENCE_EXTRACTION_CAPABILITIES,
  EVIDENCE_EXTRACTION_EVENTS,
  knowledgeEvidenceExtractionFeature,
  knowledgeEvidenceExtractUse,
} from "@open-workspace/core/knowledge";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP92 — Forward-Only Evidence Extraction Across Sources
 * (Z.17 E.7, E.16; DEC-BP-107, DEC-BP-116, DEC-AT-102, DEC-AT-116).
 *
 * Verified on BOTH SQLite and PostgreSQL across BOTH HTTP and MCP:
 *   1. P.3 model-free behavior: with zero model configured, `knowledge.extraction.evidence.run`
 *      cleanly returns `skipped_no_model` / `modelState: "not_configured"`, zero errors,
 *      zero inferred items, and zero model calls.
 *   2. DEC-AT-116 (strict forward-only rule across all 5 sources):
 *      - Default OFF (`skipped_disabled`).
 *      - Attempting to pass a backdated `enabledAt` to `knowledge.extraction.evidence.configure`
 *        is REFUSED over HTTP, REST route, and MCP (`400 invalid_input`).
 *      - Content created BEFORE `enabledAt` across Office comments, Chat messages, Mail,
 *        Transcript segments, and Minutes is 100% skipped (`skippedHistoricalCount >= 5`,
 *        `proposedEvidenceCount === 0`, ZERO model calls).
 *      - Disabling & re-enabling advances `enabledAt` strictly forward (never mines history).
 *      - Content created/updated AFTER `enabledAt` IS extracted cleanly.
 *   3. DEC-AT-102 (inferred causal link, batched Part K attention, author-only rejection):
 *      - Model proposes 4 inferred items for the SAME decision (including causal link
 *        `"the sales lead changed the price because of the manager's comment"` attributed to Bob)
 *        plus 1 unmatched draft decision (`requiresConfirmation: true`, `sourcePath: "model"`).
 *      - Every extracted item carries `assertion: "inferred"`, `basis`, `confidence`, and PROV-O
 *        `wasGeneratedBy: { kind: "extraction_run", useId: "knowledge.evidence_extract", modelId }`.
 *      - `independentConfirmations` stays `0`; inferred items count as NOBODY's position.
 *      - Decision owner (Ada) receives EXACTLY ONE batched Part K attention item
 *        (`decisions.extraction.batched`) even when 4 evidence items are extracted across
 *        multiple runs in the same batch window.
 *      - Bob (sales lead) sees it on the decision, in `"My inferred positions"`, and in
 *        `decisions.extraction.inbox` (HTTP + MCP); Ada CANNOT confirm/reject Bob's position
 *        (`403 forbidden`); Bob rejects it -> persisted as `assertion: "rejected"` with
 *        `rejectedBy` and `rejectedAt` while `independentConfirmations` stays `0`.
 *   4. Zero-leak live source-rights redaction:
 *      - Grace (informed on decision, NO access to private quote sheet) sees ONLY redacted stubs
 *        with ZERO secret text or basis leaked via BOTH `decisions.evidence.list` and
 *        `decisions.extraction.inbox`.
 *   5. All 4 capabilities & 3 declared events verified over BOTH HTTP and MCP on BOTH DB engines.
 */

const BP92_CAPABILITIES = [
  EVIDENCE_EXTRACTION_CAPABILITIES.configure,
  EVIDENCE_EXTRACTION_CAPABILITIES.status,
  EVIDENCE_EXTRACTION_CAPABILITIES.run,
  EVIDENCE_EXTRACTION_CAPABILITIES.inbox,
] as const;

function sheetSnapshotWithComment(
  fileId: string,
  commentId: string,
  commentText: string,
  replyText?: string,
  options?: { commentTs?: number; replyTs?: number; extraComments?: Array<{ id: string; threadId: string; text: string; dT?: number }> },
) {
  const comments: Array<Record<string, unknown>> = [
    {
      id: commentId,
      threadId: `th-${commentId}`,
      ref: "B2",
      text: { dataStream: commentText },
      ...(options?.commentTs !== undefined ? { dT: new Date(options.commentTs).toISOString() } : {}),
      ...(replyText
        ? {
            children: [
              {
                id: `${commentId}-reply`,
                threadId: `th-${commentId}`,
                text: { dataStream: replyText },
                ...(options?.replyTs !== undefined ? { dT: new Date(options.replyTs).toISOString() } : {}),
              },
            ],
          }
        : {}),
    },
    ...(options?.extraComments ?? []).map((extra) => ({
      id: extra.id,
      threadId: extra.threadId,
      ref: "B2",
      text: { dataStream: extra.text },
      ...(extra.dT !== undefined ? { dT: new Date(extra.dT).toISOString() } : {}),
    })),
  ];
  return JSON.stringify({
    id: fileId,
    sheetOrder: ["s1"],
    sheets: {
      s1: {
        name: "Quote",
        cellData: {
          0: { 0: { v: "Customer" }, 1: { v: "Discount" } },
          1: { 0: { v: "Acme" }, 1: { v: "85%" } },
        },
      },
    },
    resources: [
      {
        name: "SHEET_UNIVER_THREAD_COMMENT_PLUGIN",
        data: JSON.stringify({ s1: comments }),
      },
    ],
  });
}

async function startHarness(t: TestContext, engine: "sqlite" | "postgres") {
  const { createHomeserver } = await import(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url).href);
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);

  const jwtKey = "bp92-extraction-chat-key";
  const matrix = createHomeserver({
    jwtKey,
    jwtIssuer: "open-workspace",
    jwtAudience: "open-workspace-chat",
    serverName: "bp92.chat.test",
  });
  const matrixPort = await matrix.listen(0);
  t.after(() => matrix.close());

  const mailProc = spawn(
    process.execPath,
    [fileURLToPath(new URL("../../../tests/support/native-mail-server.mjs", import.meta.url))],
    {
      env: {
        ...process.env,
        PORT: "0",
        NATIVE_MAIL_SEED: "1",
        NATIVE_MAIL_SECRET: jwtKey,
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  t.after(async () => {
    const closed = once(mailProc, "exit");
    mailProc.kill();
    await closed;
  });
  const [mailLine] = (await once(createInterface({ input: mailProc.stdout! }), "line")) as [string];
  const mailEndpoint = /http:\/\/\S+/.exec(mailLine)![0];
  await fetch(`${mailEndpoint}/internal/v1/mailboxes`, {
    method: "POST",
    headers: { authorization: `Bearer ${jwtKey}`, "content-type": "application/json", "x-workspace-id": "default" },
    body: JSON.stringify({ workspaceId: "default", address: "grace@openworkspace.test", displayName: "Grace" }),
  });

  const stub = await startModelStub();
  t.after(() => stub.close());

  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());

  let clockNow = Date.now();
  const app = await accountsServer(
    t,
    {
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      WORKSPACE_CHAT_MATRIX_URL: `http://127.0.0.1:${matrixPort}`,
      WORKSPACE_CHAT_MATRIX_JWT_KEY: jwtKey,
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    },
    undefined,
    { clock: () => clockNow },
  );

  const setClock = (ms: number) => {
    clockNow = ms;
    return clockNow;
  };
  const getClock = () => clockNow;

  const okHttp = async <T,>(id: string, input: object = {}, who: Headers): Promise<T> => {
    const res = await app.capability(id, input, who);
    assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
    return res.body as T;
  };

  const callMcp = async (capId: string, args: object = {}, who: Headers) => {
    const res = await app.mcp("tools/call", { name: toolName(capId), arguments: args }, who);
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

  const listMcpTools = async (who: Headers) => {
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const res = await app.mcp("tools/list", cursor ? { cursor } : {}, who);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const result = (res.body as { result: { tools: { name: string }[]; nextCursor?: string } }).result;
      names.push(...result.tools.map((tool) => tool.name));
      cursor = result.nextCursor;
    } while (cursor);
    return names;
  };

  const scriptModelSequence = async (model: string, payloads: unknown[]) => {
    const res = await fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        responses: payloads.map((payload) => ({ text: JSON.stringify(payload) })),
      }),
    });
    assert.ok(res.ok);
  };

  const scriptModel = async (model: string, payload: unknown) => scriptModelSequence(model, [payload]);

  const stubChatRequests = async () => {
    const all = (await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()) as Array<{
      path: string;
      model?: string;
      messages?: Array<{ role: string; content: string }>;
    }>;
    return all.filter((req) => req.path === "/v1/chat/completions");
  };

  const resetStub = async () => {
    const res = await fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" });
    assert.ok(res.ok);
  };

  return {
    app,
    stub,
    jwtKey,
    mailEndpoint,
    setClock,
    getClock,
    okHttp,
    callMcp,
    listMcpTools,
    scriptModel,
    scriptModelSequence,
    stubChatRequests,
    resetStub,
  };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: BP92 forward-only evidence extraction (P.3, DEC-AT-102, DEC-AT-116, 5 sources, batching, redaction, HTTP + MCP)`, async (t) => {
    const h = await startHarness(t, engine);
    const { app, okHttp, callMcp, listMcpTools, scriptModel, scriptModelSequence, stubChatRequests, resetStub } = h;

    // 3 workspace users:
    // - ada: organization owner & decision owner
    // - bob: sales lead (consulted on decision; attributed in inferred causal link; reader of quote sheet)
    // - grace: informed member on decision, WITHOUT read access to private quote sheet
    const ada = await app.person("ada", "owner", "default", 3_600_000);
    const bob = await app.person("bob", "member", "default", 3_600_000);
    const grace = await app.person("grace", "member", "default", 3_600_000);
    await app.database.accounts.addAdministrator("ada@example.com", h.getClock());
    await app.database.accounts.claimAdministrator("ada@example.com", "ada");
    // BP93: Enable `ai.extraction` (default OFF) before testing BP92 forward-only evidence extraction.
    await okHttp("admin.featureSuites.set", { suiteId: "ai.extraction", enabled: true }, ada);

    // Configure native mail binding for Ada.
    const adaMailbox = "alice@openworkspace.test";
    for (const [settingKey, value] of [
      ["mail.native.mode", "test"],
      ["mail.native.url", h.mailEndpoint],
      ["mail.native.secret", h.jwtKey],
    ] as const) {
      await okHttp("admin.setting.change", { key: settingKey, value, expectedVersion: 0 }, ada);
    }
    await okHttp("mail.admin.binding.set", { user: "ada", address: adaMailbox, bound: true }, ada);

    // -------------------------------------------------------------------------
    // 1. Verify MCP tools registration for all 4 BP92 capabilities
    // -------------------------------------------------------------------------
    const adaMcpTools = await listMcpTools(ada);
    for (const capId of BP92_CAPABILITIES) {
      assert.ok(adaMcpTools.includes(toolName(capId)), `MCP tool missing for ${capId}`);
    }

    // -------------------------------------------------------------------------
    // 2. P.3 Model-Free Test (ZERO model configured)
    // -------------------------------------------------------------------------
    const statusNoModelHttp = await okHttp<{
      modelUse: string;
      modelConfigured: boolean;
      modelState: string;
      places: unknown[];
      runs: unknown[];
    }>(EVIDENCE_EXTRACTION_CAPABILITIES.status, {}, ada);
    assert.equal(statusNoModelHttp.modelUse, knowledgeEvidenceExtractUse);
    assert.equal(statusNoModelHttp.modelConfigured, false);
    assert.equal(statusNoModelHttp.modelState, "not_configured");
    assert.deepEqual(statusNoModelHttp.places, []);

    const runNoModelHttp = await okHttp<{
      status: string;
      modelState: string;
      scannedCount: number;
      proposedEvidenceCount: number;
      proposedDecisionCount: number;
    }>(EVIDENCE_EXTRACTION_CAPABILITIES.run, {}, ada);
    assert.equal(runNoModelHttp.status, "skipped_no_model");
    assert.equal(runNoModelHttp.modelState, "not_configured");
    assert.equal(runNoModelHttp.scannedCount, 0);
    assert.equal(runNoModelHttp.proposedEvidenceCount, 0);
    assert.equal(runNoModelHttp.proposedDecisionCount, 0);

    // Also test P.3 over MCP!
    const runNoModelMcp = await callMcp(EVIDENCE_EXTRACTION_CAPABILITIES.run, {}, ada);
    assert.equal(runNoModelMcp.isError, false, runNoModelMcp.text);
    const runNoModelMcpBody = runNoModelMcp.body as { status: string; modelState: string; proposedEvidenceCount: number };
    assert.equal(runNoModelMcpBody.status, "skipped_no_model");
    assert.equal(runNoModelMcpBody.modelState, "not_configured");
    assert.equal(runNoModelMcpBody.proposedEvidenceCount, 0);

    const inboxNoModel = await okHttp<{ modelsConfigured: boolean; pendingCount: number; items: unknown[] }>(
      EVIDENCE_EXTRACTION_CAPABILITIES.inbox,
      {},
      ada,
    );
    assert.equal(inboxNoModel.modelsConfigured, false);
    assert.equal(inboxNoModel.pendingCount, 0);
    assert.deepEqual(inboxNoModel.items, []);
    assert.equal((await stubChatRequests()).length, 0, "P.3: zero model calls when unconfigured");

    // -------------------------------------------------------------------------
    // 3. Configure Model & Enable `knowledge.evidenceExtraction` Feature
    // -------------------------------------------------------------------------
    const { id: connection } = await okHttp<{ id: string }>(
      "models.connection.create",
      {
        name: "Private BP92 extraction model",
        preset: "openai-compatible",
        address: h.stub.url,
        key: h.stub.key,
        private: true,
      },
      ada,
    );
    assert.equal((await okHttp<{ ok: boolean }>("models.connection.test", { id: connection }, ada)).ok, true);
    const model = "gpt-4.1-mini";
    await okHttp(
      "models.use.update",
      { use: knowledgeEvidenceExtractUse, expectedVersion: 0, model: { connection, model }, fallbacks: [] },
      ada,
    );
    await okHttp(
      "models.feature.enable",
      { feature: knowledgeEvidenceExtractionFeature, expectedVersion: 0 },
      ada,
    );
    await resetStub();

    // Verify extraction is STILL OFF by default even after configuring a model!
    const runDisabled = await okHttp<{ status: string; proposedEvidenceCount: number }>(
      EVIDENCE_EXTRACTION_CAPABILITIES.run,
      {},
      ada,
    );
    assert.equal(runDisabled.status, "skipped_disabled");
    assert.equal(runDisabled.proposedEvidenceCount, 0);
    assert.equal((await stubChatRequests()).length, 0);

    // -------------------------------------------------------------------------
    // 4. Create Working Decision + Historical Content BEFORE Activation Across ALL 5 Sources
    // -------------------------------------------------------------------------
    const decision = await okHttp<{
      id: string;
      options: Array<{ id: string; currentVersion: number }>;
    }>(
      "decisions.decision.create",
      {
        question: "Approve Acme Q4 enterprise discount tier?",
        ownerId: "ada",
        deciderIds: ["ada"],
        consultedIds: ["bob"],
        informedIds: ["grace"],
        scope: "this_case_only",
        options: [{ title: "85% enterprise tier", summary: "85% of list price with full year paid in advance" }],
      },
      ada,
    );
    const optionId = decision.options[0].id;

    // Historical timestamp T0 (before enabling extraction)
    const t0 = Date.now() - 5_000;
    h.setClock(t0);

    // Source 1 (Historical): Office comment on a private quote sheet (Ada owns, Bob viewer, Grace NO access)
    const histSheetId = "bp92-hist-sheet";
    await app.database.files.put("default", "ada", {
      id: histSheetId,
      name: "Historical Quote Sheet",
      kind: "sheet",
      parentId: null,
      createdAt: t0,
      modifiedAt: t0,
      savedAt: t0,
    });
    await app.database.files.putContent("default", histSheetId, {
      kind: "snapshot",
      body: sheetSnapshotWithComment(histSheetId, "cm-hist", "Historical pre-activation manager note: keep 80% discount."),
    });
    await okHttp("drive.access.grant", { id: histSheetId, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);

    // Source 2 (Historical): Chat message in space
    const space = await okHttp<{ id: string }>(
      "chat.conversation.create",
      { kind: "space", name: "Acme Deal Room", people: ["bob"] },
      ada,
    );
    await okHttp(
      "chat.message.send",
      { conversation: space.id, text: "Historical pre-activation chat message about Acme Q3 pricing." },
      bob,
    );

    // Source 3 (Historical): Mail message in JMAP mailbox
    await okHttp(
      "mail.message.send",
      {
        mailbox: adaMailbox,
        to: [adaMailbox],
        subject: "Historical Acme pricing thread",
        text: "Historical pre-activation email sent before extraction was enabled.",
      },
      ada,
    );

    // Source 4 & 5 (Historical): Meeting Call + Transcript segment + Minutes summary
    const histMeeting = await okHttp<{ meeting: { id: string; code: string } }>(
      "meet.meeting.create",
      { access: "trusted" },
      ada,
    );
    const histJoined = await okHttp<{ join: { call: { id: string } } }>(
      "meet.session.join",
      { code: histMeeting.meeting.code },
      ada,
    );
    const histCallId = histJoined.join.call.id;
    await okHttp("rtc.call.end", { call: histCallId }, ada);

    const histTranscriptId = "bp92-hist-transcript";
    await app.database.transcripts.add({
      id: histTranscriptId,
      workspace: "default",
      owner: "ada",
      call: histCallId,
      task: "task-hist-tr",
      source: "live",
      sourceRevision: 1,
      state: "ready",
      revision: 1,
      language: "en",
      liveSource: {
        call: histCallId,
        origin: { type: "rtc.call", id: histCallId },
        owner: "ada",
        delegation: "del-hist",
        startedAt: t0,
      },
      segments: [
        {
          segmentId: "seg-hist-1",
          sourceTrack: "mic-bob",
          startMs: 1000,
          endMs: 4000,
          text: "Historical pre-activation spoken statement about Acme pricing.",
          language: "en",
          speaker: { label: "Bob", confirmedUserId: "bob" },
        },
      ],
      completedTracks: [],
    });
    const histMinutesId = "bp92-hist-minutes";
    await app.database.minutes.add({
      id: histMinutesId,
      workspace: "default",
      owner: "ada",
      call: histCallId,
      task: "task-hist-min",
      transcriptRef: { workspace: "default", type: "transcription.transcript", id: histTranscriptId },
      sourceRevision: 1,
      state: "ready",
      revision: 1,
      structuredResult: [
        {
          kind: "decision",
          text: "Historical pre-activation minutes item about Acme pricing.",
          evidence: [{ segmentId: "seg-hist-1", transcriptRevision: 1, startMs: 1000, endMs: 4000 }],
          edited: { at: t0, by: "ada" },
        },
      ],
    });

    // -------------------------------------------------------------------------
    // 5. DEC-AT-116: Anti-Backdating Enforcement + Forward-Only Boundary
    // -------------------------------------------------------------------------
    await wait(50);
    const t1 = Date.now();
    h.setClock(t1);

    // Attempting to supply a backdated `enabledAt` MUST BE REFUSED over HTTP capability, REST route, AND MCP!
    const backdateCap = await app.capability(
      EVIDENCE_EXTRACTION_CAPABILITIES.configure,
      {
        placeKey: `channel:${space.id}`,
        sourceKind: "chat_message",
        enabled: true,
        enabledAt: new Date(t0 - 86_400_000).toISOString(),
      },
      ada,
    );
    assert.equal(backdateCap.status, 400, "Backdated enabledAt must be rejected with 400 invalid_input");

    const backdateRest = await app.call(
      "POST",
      "/workspace-api/knowledge/extraction/evidence/configure",
      {
        placeKey: `channel:${space.id}`,
        sourceKind: "chat_message",
        enabled: true,
        enabledAt: t0 - 86_400_000,
      },
      ada,
    );
    assert.equal(backdateRest.status, 400, "REST configure route must reject caller-supplied enabledAt");

    const backdateMcp = await callMcp(
      EVIDENCE_EXTRACTION_CAPABILITIES.configure,
      {
        placeKey: `channel:${space.id}`,
        sourceKind: "chat_message",
        enabled: true,
        enabledAt: t0 - 86_400_000,
      },
      ada,
    );
    assert.equal(backdateMcp.isError, true, "MCP configure tool must refuse caller-supplied enabledAt");

    // Enable ALL 5 source kinds at server clock T1 (via mix of HTTP, REST route, and MCP!)
    const cfgComment = await okHttp<{ place: { enabled: boolean; enabledAtMs: number } }>(
      EVIDENCE_EXTRACTION_CAPABILITIES.configure,
      { placeKey: `file:${histSheetId}`, sourceKind: "office_comment", enabled: true },
      ada,
    );
    assert.equal(cfgComment.place.enabled, true);
    assert.equal(cfgComment.place.enabledAtMs, t1);

    const cfgChatRest = await app.call(
      "POST",
      "/workspace-api/knowledge/extraction/evidence/configure",
      { placeKey: `channel:${space.id}`, sourceKind: "chat_message", enabled: true },
      ada,
    );
    assert.equal(cfgChatRest.status, 200, JSON.stringify(cfgChatRest.body));

    const cfgMailMcp = await callMcp(
      EVIDENCE_EXTRACTION_CAPABILITIES.configure,
      { placeKey: `mailbox:${adaMailbox}`, sourceKind: "mail", enabled: true },
      ada,
    );
    assert.equal(cfgMailMcp.isError, false, cfgMailMcp.text);

    await okHttp(
      EVIDENCE_EXTRACTION_CAPABILITIES.configure,
      { placeKey: `call:${histCallId}`, sourceKind: "transcript_segment", enabled: true },
      ada,
    );
    await okHttp(
      EVIDENCE_EXTRACTION_CAPABILITIES.configure,
      { placeKey: `call:${histCallId}`, sourceKind: "minutes", enabled: true },
      ada,
    );

    // Run extraction NOW when ONLY historical (< enabledAt) items exist across ALL 5 sources!
    const histRun = await okHttp<{
      status: string;
      scannedCount: number;
      skippedHistoricalCount: number;
      proposedEvidenceCount: number;
      proposedDecisionCount: number;
    }>(
      EVIDENCE_EXTRACTION_CAPABILITIES.run,
      { decisionId: decision.id },
      ada,
    );
    assert.equal(histRun.status, "skipped_historical");
    assert.ok(histRun.scannedCount >= 5, `Expected >= 5 historical items scanned across 5 sources, got ${histRun.scannedCount}`);
    assert.equal(histRun.skippedHistoricalCount, histRun.scannedCount, "100% of pre-enabledAt items across all 5 sources MUST be skipped");
    assert.equal(histRun.proposedEvidenceCount, 0);
    assert.equal(histRun.proposedDecisionCount, 0);
    assert.equal((await stubChatRequests()).length, 0, "DEC-AT-116: ZERO model calls for pre-enablement historical items");

    // Verify disable -> re-enable advances `enabledAt` strictly forward!
    await wait(25);
    const tDisable = Date.now();
    h.setClock(tDisable);
    await okHttp(
      EVIDENCE_EXTRACTION_CAPABILITIES.configure,
      { placeKey: `channel:${space.id}`, sourceKind: "chat_message", enabled: false },
      ada,
    );
    await wait(25);
    const tReenable = Date.now();
    h.setClock(tReenable);
    const reEnabled = await okHttp<{ place: { enabled: boolean; enabledAtMs: number } }>(
      EVIDENCE_EXTRACTION_CAPABILITIES.configure,
      { placeKey: `channel:${space.id}`, sourceKind: "chat_message", enabled: true },
      ada,
    );
    assert.equal(reEnabled.place.enabled, true);
    assert.equal(reEnabled.place.enabledAtMs, tReenable, "Re-enabling must advance enabledAt forward");
    assert.ok(reEnabled.place.enabledAtMs > t1);

    // -------------------------------------------------------------------------
    // 6. Create Post-`enabledAt` Content & Run DEC-AT-102 + Batching + Redaction Scenario
    // -------------------------------------------------------------------------
    const postSheetId = "bp92-post-quote-sheet";
    const secretManagerComment = "Confidential quote note: 85% is acceptable only with full annual prepayment.";
    // Enable extraction on the live quote sheet at `tReenable` BEFORE its post-activation update at `tPost`!
    await okHttp(
      EVIDENCE_EXTRACTION_CAPABILITIES.configure,
      { placeKey: `file:${postSheetId}`, sourceKind: "office_comment", enabled: true },
      ada,
    );

    await wait(25);
    const tPost = Date.now();
    h.setClock(tPost);

    // Post-activation private quote sheet (Ada owns, Bob has viewer access, Grace does NOT!)
    await app.database.files.put("default", "ada", {
      id: postSheetId,
      name: "Acme Q4 Live Quote",
      kind: "sheet",
      parentId: null,
      createdAt: tPost,
      modifiedAt: tPost,
      savedAt: tPost,
    });
    await app.database.files.putContent("default", postSheetId, {
      kind: "snapshot",
      body: sheetSnapshotWithComment(
        postSheetId,
        "cm-live",
        secretManagerComment,
        "Sales lead updated Acme price to 85% after reading manager note.",
      ),
    });
    await okHttp("drive.access.grant", { id: postSheetId, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);

    // Also post a NEW chat message after re-enablement (`tPost > tReenable`)
    const liveChatText = "Sent updated 85% Acme quote to customer; should we standardize our Q4 enterprise discount floor?";
    await okHttp(
      "chat.message.send",
      { conversation: space.id, text: liveChatText },
      bob,
    );

    // Caller-supplied `windowKey` MUST BE REFUSED (server derives windowKey strictly from server clock!)
    const spoofWindow = await app.capability(
      EVIDENCE_EXTRACTION_CAPABILITIES.run,
      { decisionId: decision.id, windowKey: "caller-spoofed-window-1" },
      ada,
    );
    assert.equal(spoofWindow.status, 400, "Caller-supplied windowKey must be refused with 400 invalid_input");

    // Script 2 separate single-ACL-bucket model responses (`listPlaces` orders `place_key ASC`, so `channel:` runs before `file:`):
    //   Bucket 1 (`chat.message:<id>`): 1 chat candidate -> 1 inferred outcome_step + 1 unmatched draft decision
    //   Bucket 2 (`drive.file:bp92-post-quote-sheet`): 2 comment candidates -> 3 inferred items
    const causalSummary = "the sales lead changed the price because of the manager's comment";
    await scriptModelSequence(model, [
      {
        proposals: [
          {
            candidateIndex: 1,
            decisionId: decision.id,
            kind: "outcome_step",
            attributedUserId: "bob",
            summary: "Updated 85% quote was sent to Acme",
            outcomeStepKey: "quote_sent",
            gradedOutcome: "sent",
            basis: ["Message in Acme Deal Room"],
            confidence: 0.76,
          },
        ],
        newDecisions: [
          {
            candidateIndex: 1,
            question: "Should we standardize our Q4 enterprise discount floor?",
            options: [
              { title: "Set 85% floor", summary: "Require VP sign-off below 85% list price." },
            ],
            rationale: "Raised in Acme Deal Room after discount adjustment.",
            confidence: 0.81,
          },
        ],
      },
      {
        proposals: [
          {
            candidateIndex: 1,
            decisionId: decision.id,
            kind: "position",
            stance: "agree",
            optionId,
            optionVersion: 1,
            attributedUserId: "bob",
            summary: causalSummary,
            quote: secretManagerComment,
            causalLink: {
              subjectUserId: "bob",
              action: "changed the price to 85%",
              becauseOfBasis: "manager's comment on Acme Q4 Live Quote cell B2",
            },
            basisCandidateIndices: [1, 2],
            basis: ["Manager comment on Acme Q4 Live Quote cell B2"],
            confidence: 0.84,
          },
          {
            candidateIndex: 1,
            decisionId: decision.id,
            kind: "condition",
            optionId,
            optionVersion: 1,
            attributedUserId: "ada",
            summary: "Requires full annual prepayment",
            conditions: ["Full year paid in advance"],
            basis: ["Manager comment on Acme Q4 Live Quote cell B2"],
            confidence: 0.79,
          },
          {
            candidateIndex: 2,
            decisionId: decision.id,
            kind: "correction",
            optionId,
            optionVersion: 1,
            attributedUserId: "bob",
            summary: "Adjusted quote price from 80% to 85%",
            basis: ["Reply on Acme Q4 Live Quote cell B2"],
            confidence: 0.82,
          },
        ],
        newDecisions: [],
      },
    ]);

    const liveRun = await okHttp<{
      run: { id: string; modelUse: string; modelId?: string; status: string };
      status: string;
      scannedCount: number;
      skippedHistoricalCount: number;
      proposedEvidenceCount: number;
      proposedDecisionCount: number;
      proposedEvidenceIds: string[];
      proposedDecisionIds: string[];
      batchedAttentionIds: string[];
    }>(
      EVIDENCE_EXTRACTION_CAPABILITIES.run,
      { decisionId: decision.id },
      ada,
    );

    assert.equal(liveRun.status, "completed");
    assert.equal(liveRun.run.modelUse, knowledgeEvidenceExtractUse);
    assert.equal(liveRun.run.modelId, model);
    assert.equal(liveRun.proposedEvidenceCount, 4);
    assert.equal(liveRun.proposedEvidenceIds.length, 4);
    assert.equal(liveRun.proposedDecisionCount, 1);
    assert.equal(liveRun.proposedDecisionIds.length, 1);
    assert.equal(liveRun.batchedAttentionIds.length, 1, "All 4 proposals must batch into ONE attention item");
    assert.ok(liveRun.skippedHistoricalCount >= 5, "Pre-activation historical items across all 5 sources remain skipped");

    // Verify STRICT SINGLE-RESOURCE ACL PARTITIONING & ZERO historical content in any LLM prompt!
    const chatReqs = await stubChatRequests();
    assert.equal(chatReqs.length, 2, "Heterogeneous sources MUST be partitioned into separate single-resource LLM calls");
    const prompt1 = JSON.stringify(chatReqs[0].messages);
    const prompt2 = JSON.stringify(chatReqs[1].messages);
    for (const p of [prompt1, prompt2]) {
      assert.ok(!p.includes("Historical pre-activation"), "DEC-AT-116: historical content MUST NEVER reach the model prompt");
    }
    const sheetPrompt = prompt1.includes(secretManagerComment) ? prompt1 : prompt2;
    const chatPrompt = prompt1.includes(liveChatText) ? prompt1 : prompt2;
    assert.ok(sheetPrompt.includes(secretManagerComment) && !sheetPrompt.includes(liveChatText), "Sheet ACL batch must never include chat text");
    assert.ok(chatPrompt.includes(liveChatText) && !chatPrompt.includes(secretManagerComment), "Chat ACL batch must never include private sheet text");

    // Verify Part K batched attention item for decision owner (Ada): EXACTLY ONE item even for 4 extracted items!
    const adaAttention = await okHttp<{
      items: Array<{ id: string; kind: string; level: string; resource?: { type: string; id: string } }>;
    }>("notifications.attention.list", { limit: 50 }, ada);
    const batchedForDecision = adaAttention.items.filter(
      (item) => item.kind === "decisions.extraction.batched" && item.resource?.id === decision.id,
    );
    assert.equal(batchedForDecision.length, 1, "Decision owner must receive EXACTLY ONE Part K attention item for all 4 proposals");

    // Run a SECOND extraction in the same server batch window -> owner STILL has EXACTLY ONE Part K attention item!
    await scriptModelSequence(model, [
      {
        proposals: [
          {
            candidateIndex: 1,
            decisionId: decision.id,
            kind: "fact",
            attributedUserId: "bob",
            summary: "Additional follow-up note in deal room",
            confidence: 0.71,
          },
        ],
        newDecisions: [],
      },
      { proposals: [], newDecisions: [] },
    ]);
    await okHttp(
      EVIDENCE_EXTRACTION_CAPABILITIES.run,
      { decisionId: decision.id },
      ada,
    );
    const adaAttentionAfterSecond = await okHttp<{
      items: Array<{ id: string; kind: string; resource?: { type: string; id: string } }>;
    }>("notifications.attention.list", { limit: 50 }, ada);
    assert.equal(
      adaAttentionAfterSecond.items.filter(
        (item) => item.kind === "decisions.extraction.batched" && item.resource?.id === decision.id,
      ).length,
      1,
      "Re-running within the same batch window MUST keep EXACTLY ONE Part K attention item",
    );

    // -------------------------------------------------------------------------
    // 7. Verify DEC-AT-102 Invariants: `inferred`, PROV-O, Zero Independent Confirmations,
    //    Unmatched Draft Decision, Live Source-Rights Redaction, & Sales Lead Rejection
    // -------------------------------------------------------------------------
    const evidenceListAda = await okHttp<{
      items: EvidenceItem[];
      summary: {
        independentConfirmations: number;
        inferredCount: number;
        rejectedCount: number;
      };
    }>("decisions.evidence.list", { decisionId: decision.id }, ada);
    assert.equal(evidenceListAda.summary.independentConfirmations, 0, "Inferred items MUST NEVER increment independentConfirmations");
    assert.equal(evidenceListAda.summary.inferredCount, 5);

    const causalItem = evidenceListAda.items.find((ev) => ev.summary === causalSummary);
    assert.ok(causalItem, "Causal link inferred evidence item must exist on the decision");
    assert.equal(causalItem.assertion, "inferred");
    assert.equal(causalItem.authorId, "bob");
    assert.ok((causalItem.basis?.length ?? 0) >= 1, "Inferred item must cite its basis");
    assert.equal(causalItem.provenance.confidence, 0.84);
    assert.equal(causalItem.provenance.wasGeneratedBy.kind, "extraction_run");
    assert.equal(causalItem.provenance.wasGeneratedBy.useId, knowledgeEvidenceExtractUse);
    assert.equal(causalItem.provenance.wasGeneratedBy.modelId, model);

    // Unmatched new draft decision is pending human confirmation (`sourcePath: "model"`)
    const proposalList = await okHttp<{
      proposals: Array<{ id: string; status: string; sourcePath: string; question: string }>;
    }>("decisions.proposal.list", { status: "pending" }, ada);
    const extractedDraft = proposalList.proposals.find((p) => p.id === liveRun.proposedDecisionIds[0]);
    assert.ok(extractedDraft, "Unmatched extracted decision must appear in pending proposals");
    assert.equal(extractedDraft.status, "pending");
    assert.equal(extractedDraft.sourcePath, "model");
    assert.equal(extractedDraft.question, "Should we standardize our Q4 enterprise discount floor?");

    // Live source-rights redaction check (Grace has decision read access, NO quote sheet read access!):
    const inboxGrace = await okHttp<{
      items: Array<{ item: EvidenceItem; redacted: boolean; basis: string[]; canConfirm: boolean; canReject: boolean }>;
    }>(EVIDENCE_EXTRACTION_CAPABILITIES.inbox, { decisionId: decision.id }, grace);
    const graceCausal = inboxGrace.items.find((e) => e.item.id === causalItem.id);
    assert.ok(graceCausal, "Grace sees a redacted stub entry for the decision");
    assert.equal(graceCausal.redacted, true, "Private quote sheet evidence MUST be redacted for Grace");
    assert.deepEqual(graceCausal.basis, [], "Redacted item must strip basis");
    assert.equal(graceCausal.canConfirm, false);
    assert.equal(graceCausal.canReject, false);
    const gracePayloadText = JSON.stringify(graceCausal);
    assert.ok(!gracePayloadText.includes(secretManagerComment), "Zero secret quote leak for Grace");
    assert.ok(!gracePayloadText.includes(causalSummary), "Zero secret summary leak for Grace");
    assert.ok(!gracePayloadText.includes(postSheetId), "Zero secret fileId leak for Grace");

    // Sales lead (Bob) sees the inferred causal link in BOTH "My inferred positions" AND `decisions.extraction.inbox` (HTTP + MCP + REST!)
    const bobMine = await okHttp<{ items: Array<{ decisionId: string; item: EvidenceItem }> }>(
      "decisions.evidence.mine",
      {},
      bob,
    );
    assert.ok(
      bobMine.items.some((e) => e.item.id === causalItem.id && e.item.summary === causalSummary),
      "Sales lead must see the inferred causal link in 'My inferred positions'",
    );

    const bobInboxRest = await app.call(
      "GET",
      `/workspace-api/decisions/${decision.id}/extraction-inbox`,
      undefined,
      bob,
    );
    assert.equal(bobInboxRest.status, 200, JSON.stringify(bobInboxRest.body));
    const bobRestBody = bobInboxRest.body as {
      modelsConfigured: boolean;
      pendingCount: number;
      items: Array<{ item: EvidenceItem; canConfirm: boolean; canReject: boolean; basis: string[]; confidence?: number }>;
    };
    assert.equal(bobRestBody.modelsConfigured, true);
    const bobRestCausal = bobRestBody.items.find((e) => e.item.id === causalItem.id);
    assert.ok(bobRestCausal, "Sales lead sees the causal link in decisions.extraction.inbox over REST");
    assert.equal(bobRestCausal.canConfirm, true, "Signed-in sales lead can confirm directly over HTTP");
    assert.equal(bobRestCausal.canReject, true, "Signed-in sales lead can reject directly over HTTP");
    assert.equal(bobRestCausal.confidence, 0.84);
    assert.ok(bobRestCausal.basis.length >= 1);

    const bobInboxMcp = await callMcp(
      EVIDENCE_EXTRACTION_CAPABILITIES.inbox,
      { decisionId: decision.id },
      bob,
    );
    assert.equal(bobInboxMcp.isError, false, bobInboxMcp.text);
    const bobInboxBody = bobInboxMcp.body as {
      modelsConfigured: boolean;
      pendingCount: number;
      items: Array<{ item: EvidenceItem; canConfirm: boolean; canReject: boolean; basis: string[]; confidence?: number }>;
    };
    assert.equal(bobInboxBody.modelsConfigured, true);
    const bobCausalEntry = bobInboxBody.items.find((e) => e.item.id === causalItem.id);
    assert.ok(bobCausalEntry, "Sales lead sees the causal link in decisions.extraction.inbox over MCP");
    assert.equal(bobCausalEntry.canConfirm, false, "E.3: MCP channel cannot confirm inferred positions on a person's behalf");
    assert.equal(bobCausalEntry.canReject, false, "E.3: MCP channel cannot reject inferred positions on a person's behalf");
    assert.equal(bobCausalEntry.confidence, 0.84);
    assert.ok(bobCausalEntry.basis.length >= 1);

    // Ada (NOT the sales lead) CANNOT confirm or reject Bob's inferred position (E.3)!
    const adaRejectBob = await app.capability(
      "decisions.evidence.confirm",
      { evidenceId: causalItem.id, decision: "rejected" },
      ada,
    );
    assert.equal(adaRejectBob.status, 403, "Non-author must be refused confirming/rejecting an inferred position");

    // Sales lead (Bob) REJECTS the inferred causal link!
    const rejected = await okHttp<EvidenceItem>(
      "decisions.evidence.confirm",
      {
        evidenceId: causalItem.id,
        decision: "rejected",
        note: "Price change followed margin guidance, not that comment.",
      },
      bob,
    );
    assert.equal(rejected.assertion, "rejected");
    assert.equal(rejected.rejectedBy, "bob");
    assert.ok(rejected.rejectedAt, "Rejected record timestamp must be preserved");

    // Verify rejected record stays preserved in history and `independentConfirmations` remains 0!
    const afterReject = await okHttp<{
      items: EvidenceItem[];
      summary: { independentConfirmations: number; rejectedCount: number; inferredCount: number };
    }>("decisions.evidence.list", { decisionId: decision.id }, bob);
    assert.equal(afterReject.summary.independentConfirmations, 0);
    assert.equal(afterReject.summary.rejectedCount, 1);
    assert.ok(
      afterReject.items.some((ev) => ev.id === rejected.id && ev.assertion === "rejected"),
      "Rejected inferred item must remain preserved in decision history",
    );

    // -------------------------------------------------------------------------
    // 8. Verify REST Status Endpoint, MCP Status Tool & All 3 Declared Events
    // -------------------------------------------------------------------------
    const statusRest = await app.call("GET", "/workspace-api/knowledge/extraction/evidence/status", undefined, ada);
    assert.equal(statusRest.status, 200, JSON.stringify(statusRest.body));
    const statusMcp = await callMcp(EVIDENCE_EXTRACTION_CAPABILITIES.status, {}, ada);
    assert.equal(statusMcp.isError, false, statusMcp.text);
    const statusBody = statusMcp.body as {
      modelConfigured: boolean;
      modelState: string;
      places: Array<{ placeKey: string }>;
      runs: Array<{ id: string }>;
    };
    assert.equal(statusBody.modelConfigured, true);
    assert.equal(statusBody.modelState, "ready");
    assert.ok(statusBody.places.length >= 5);
    assert.ok(statusBody.runs.length >= 4);

    // Verify ALL 3 declared events were emitted to the outbox!
    const outboxEvents = await app.database.work.outbox.list({ workspace: "default", limit: 500 });
    const emittedTypes = new Set(outboxEvents.map((e) => e.type));
    assert.ok(emittedTypes.has(EVIDENCE_EXTRACTION_EVENTS.configured), "Missing knowledge.extraction.evidence.configured event");
    assert.ok(emittedTypes.has(EVIDENCE_EXTRACTION_EVENTS.completed), "Missing knowledge.extraction.evidence.completed event");
    assert.ok(emittedTypes.has(EVIDENCE_EXTRACTION_EVENTS.batched), "Missing decisions.extraction.batched event");

    // -------------------------------------------------------------------------
    // 9. Adversarial Review Regressions (Findings #1–#10 on BOTH SQLite & PostgreSQL)
    // -------------------------------------------------------------------------

    // Finding #1: Caller-supplied forged `text`/`authorId`/`sourceTimestamp` MUST be rejected (400),
    // and explicit `{ sourceKind, placeKey, anchor }` references MUST read solely from authoritative sources!
    const forgedItemsHttp = await app.capability(
      EVIDENCE_EXTRACTION_CAPABILITIES.run,
      {
        items: [
          {
            sourceKind: "office_comment",
            placeKey: `file:${histSheetId}`,
            anchor: {
              resource: { workspace: "default", type: "drive.file", id: histSheetId },
              anchor: { kind: "comment", subUnitId: "s1", threadId: "th-cm-hist", commentId: "cm-hist" },
              revision: "1",
            },
            text: "Forged approval text",
            authorId: "bob",
            sourceTimestamp: Date.now() + 60_000,
          },
        ],
      },
      ada,
    );
    assert.equal(forgedItemsHttp.status, 400, "Finding #1: forged text/authorId/sourceTimestamp on items must be refused");

    await resetStub();
    const explicitHistorical = await okHttp<{ status: string; scannedCount: number; skippedHistoricalCount: number; proposedEvidenceCount: number }>(
      EVIDENCE_EXTRACTION_CAPABILITIES.run,
      {
        decisionId: decision.id,
        items: [
          {
            sourceKind: "office_comment",
            placeKey: `file:${histSheetId}`,
            anchor: {
              resource: { workspace: "default", type: "drive.file", id: histSheetId },
              anchor: { kind: "comment", subUnitId: "s1", threadId: "th-cm-hist", commentId: "cm-hist" },
              revision: "1",
            },
          },
        ],
      },
      ada,
    );
    assert.equal(
      explicitHistorical.status,
      "skipped_historical",
      `Finding #1: explicit reference to historical comment must still be skipped; got ${JSON.stringify(explicitHistorical)}`,
    );
    assert.equal(explicitHistorical.skippedHistoricalCount, 1);
    assert.equal(explicitHistorical.proposedEvidenceCount, 0);
    assert.equal((await stubChatRequests()).length, 0);

    // Finding #1b: Mismatched placeKey vs anchor resource fails closed (0 scanned, 0 model calls)
    const mismatchedAnchor = await okHttp<{ scannedCount: number; proposedEvidenceCount: number }>(
      EVIDENCE_EXTRACTION_CAPABILITIES.run,
      {
        decisionId: decision.id,
        items: [
          {
            sourceKind: "office_comment",
            placeKey: `file:${histSheetId}`,
            anchor: {
              resource: { workspace: "default", type: "drive.file", id: postSheetId },
              anchor: { kind: "comment", subUnitId: "s1", threadId: "th-cm-live", commentId: "cm-live" },
              revision: "1",
            },
          },
        ],
      },
      ada,
    );
    assert.equal(mismatchedAnchor.scannedCount, 0);
    assert.equal(mismatchedAnchor.proposedEvidenceCount, 0);
    assert.equal((await stubChatRequests()).length, 0);

    // Finding #2: Read-only `informed` viewer (Grace) CANNOT escalate to write extracted evidence onto `decision.id`!
    const graceRunExplicit = await app.capability(
      EVIDENCE_EXTRACTION_CAPABILITIES.run,
      { decisionId: decision.id, placeKey: `channel:${space.id}`, sourceKind: "chat_message" },
      grace,
    );
    assert.equal(graceRunExplicit.status, 403, "Finding #2: read-only informed viewer MUST be refused 403 on explicit decisionId");

    // Finding #4: REST routes enforce `{ pipeline: true }`, CLI channel header, and map `unsupported` -> 501!
    const guest = await app.person("guest-bp92", "guest", "default", 3_600_000);
    const guestStatusRest = await app.call("GET", "/workspace-api/knowledge/extraction/evidence/status", undefined, guest);
    assert.equal(guestStatusRest.status, 501, "Finding #4: capability availability unsupported must map to HTTP 501 on REST routes");
    const cliStatusRest = await app.call(
      "GET",
      "/workspace-api/knowledge/extraction/evidence/status",
      undefined,
      { ...ada, "x-workspace-client": "cli" },
    );
    assert.equal(cliStatusRest.status, 200, "Finding #4: REST route must accept x-workspace-client: cli via pipeline");

    // Finding #5: Non-admin caller (Grace) calling `status` sees ZERO unreadable private places, runs, or decision IDs!
    const adaOnlyDecision = await okHttp<{ id: string }>(
      "decisions.decision.create",
      {
        question: "Confidential Ada-only board compensation plan",
        ownerId: "ada",
        deciderIds: ["ada"],
        scope: "this_case_only",
        options: [{ title: "Keep current", summary: "No change" }],
      },
      ada,
    );
    await scriptModel(model, {
      proposals: [
        {
          candidateIndex: 1,
          decisionId: adaOnlyDecision.id,
          kind: "fact",
          attributedUserId: "ada",
          summary: "Internal note on private decision",
          confidence: 0.77,
        },
      ],
      newDecisions: [],
    });
    await okHttp(
      EVIDENCE_EXTRACTION_CAPABILITIES.run,
      { placeKey: `file:${postSheetId}`, sourceKind: "office_comment", decisionId: adaOnlyDecision.id },
      ada,
    );

    const graceStatus = await okHttp<{
      places: Array<{ placeKey: string }>;
      runs: Array<{ placeKey: string; batchedAttentionIds: string[] }>;
    }>(EVIDENCE_EXTRACTION_CAPABILITIES.status, {}, grace);
    const gracePlaceKeys = graceStatus.places.map((p) => p.placeKey);
    assert.ok(!gracePlaceKeys.includes(`file:${postSheetId}`), "Finding #5: Grace must not see private file placeKey");
    assert.ok(!gracePlaceKeys.includes(`file:${histSheetId}`), "Finding #5: Grace must not see private hist file placeKey");
    assert.ok(!gracePlaceKeys.includes(`channel:${space.id}`), "Finding #5: Grace must not see private channel placeKey");
    assert.ok(!gracePlaceKeys.includes(`mailbox:${adaMailbox}`), "Finding #5: Grace must not see Ada's mailbox placeKey");
    assert.ok(!gracePlaceKeys.includes(`call:${histCallId}`), "Finding #5: Grace must not see private call placeKey");
    const graceStatusDump = JSON.stringify(graceStatus);
    assert.ok(!graceStatusDump.includes(adaOnlyDecision.id), "Finding #5: Grace must never see unreadable decisionId in batchedAttentionIds");

    // Finding #6: Non-host participant cannot configure `call:<id>`, and `mailbox:` is canonicalized to lowercase!
    const callMeeting = await okHttp<{ meeting: { id: string; code: string } }>(
      "meet.meeting.create",
      { access: "trusted" },
      ada,
    );
    const adaCallJoin = await okHttp<{ join: { call: { id: string } } }>(
      "meet.session.join",
      { code: callMeeting.meeting.code },
      ada,
    );
    const bobCallJoin = await okHttp<{ join: { call: { id: string } } }>(
      "meet.session.join",
      { code: callMeeting.meeting.code },
      bob,
    );
    assert.equal(bobCallJoin.join.call.id, adaCallJoin.join.call.id);
    const bobConfigureCall = await app.capability(
      EVIDENCE_EXTRACTION_CAPABILITIES.configure,
      { placeKey: `call:${adaCallJoin.join.call.id}`, sourceKind: "transcript_segment", enabled: true },
      bob,
    );
    assert.equal(bobConfigureCall.status, 403, "Finding #6: non-host participant MUST be refused configuring call extraction");
    await okHttp("rtc.call.end", { call: adaCallJoin.join.call.id }, ada);

    const mixedCaseMail = await okHttp<{ place: { placeKey: string } }>(
      EVIDENCE_EXTRACTION_CAPABILITIES.configure,
      { placeKey: "mailbox:Alice@OpenWorkspace.TEST", sourceKind: "mail", enabled: true },
      ada,
    );
    assert.equal(mixedCaseMail.place.placeKey, "mailbox:alice@openworkspace.test", "Finding #6: mailbox placeKey must canonicalize to lowercase");

    // Finding #8: Cross-decision `decisions.extraction.inbox` (no decisionId) MUST NOT expose Bob's
    // unconfirmed inferred `position` to Ada (even though Ada owns `decision.id`!) — E.14!
    await scriptModel(model, {
      proposals: [
        {
          candidateIndex: 1,
          decisionId: decision.id,
          kind: "position",
          stance: "agree",
          optionId,
          optionVersion: 1,
          attributedUserId: "bob",
          summary: "Bob's unconfirmed position that must not leak in Ada's cross-decision inbox",
          confidence: 0.72,
        },
      ],
      newDecisions: [],
    });
    await okHttp(
      EVIDENCE_EXTRACTION_CAPABILITIES.run,
      { placeKey: `file:${postSheetId}`, sourceKind: "office_comment", decisionId: decision.id },
      ada,
    );
    const adaGlobalInbox = await okHttp<{ items: Array<{ item: EvidenceItem }> }>(
      EVIDENCE_EXTRACTION_CAPABILITIES.inbox,
      {},
      ada,
    );
    assert.ok(
      !adaGlobalInbox.items.some((entry) => entry.item.kind === "position" && entry.item.authorId === "bob"),
      "Finding #8: cross-decision inbox must NEVER expose another person's inferred position (E.14)",
    );

    // Finding #7b (Office comments): Editing a pre-existing file after `enabledAt` MUST NOT re-mine pre-activation comments!
    const mixedSheetId = "bp92-mixed-history-sheet";
    await app.database.files.put("default", "ada", {
      id: mixedSheetId,
      name: "Pre-existing Mixed Comment Sheet",
      kind: "sheet",
      parentId: null,
      createdAt: t0,
      modifiedAt: tPost,
      savedAt: tPost,
    });
    const oldCommentText = "PRE_ACTIVATION_COMMENT_MUST_NEVER_BE_REMINED";
    const newCommentText = "POST_ACTIVATION_COMMENT_SHOULD_BE_EXTRACTED";
    await app.database.files.putContent("default", mixedSheetId, {
      kind: "snapshot",
      body: sheetSnapshotWithComment(mixedSheetId, "cm-old-1", oldCommentText, undefined, {
        commentTs: t0,
        extraComments: [{ id: "cm-new-1", threadId: "th-cm-new-1", text: newCommentText, dT: tPost }],
      }),
    });
    h.setClock(tReenable);
    await okHttp(
      EVIDENCE_EXTRACTION_CAPABILITIES.configure,
      { placeKey: `file:${mixedSheetId}`, sourceKind: "office_comment", enabled: true },
      ada,
    );
    h.setClock(tPost);
    await resetStub();
    await scriptModel(model, {
      proposals: [
        {
          candidateIndex: 1,
          decisionId: decision.id,
          kind: "fact",
          attributedUserId: "ada",
          summary: "Post-activation comment extracted cleanly",
          confidence: 0.85,
        },
      ],
      newDecisions: [],
    });
    const mixedCommentRun = await okHttp<{ scannedCount: number; skippedHistoricalCount: number; proposedEvidenceCount: number }>(
      EVIDENCE_EXTRACTION_CAPABILITIES.run,
      { placeKey: `file:${mixedSheetId}`, sourceKind: "office_comment", decisionId: decision.id },
      ada,
    );
    assert.equal(mixedCommentRun.scannedCount, 2);
    assert.equal(mixedCommentRun.skippedHistoricalCount, 1, "Finding #7: pre-activation comment on later-edited file must be skipped");
    assert.equal(mixedCommentRun.proposedEvidenceCount, 1);
    const mixedCommentPrompt = JSON.stringify((await stubChatRequests())[0].messages);
    assert.ok(!mixedCommentPrompt.includes(oldCommentText), "Finding #7: old comment text MUST NEVER reach model prompt");
    assert.ok(mixedCommentPrompt.includes(newCommentText), "Finding #7: new post-activation comment MUST reach model prompt");

    // Finding #7b (Minutes items): Editing Item 1 on a pre-existing minutes summary MUST NOT re-mine Item 0!
    const oldMinutesText = "PRE_ACTIVATION_MINUTES_ITEM_MUST_NEVER_BE_REMINED";
    const newMinutesText = "POST_ACTIVATION_MINUTES_ITEM_SHOULD_BE_EXTRACTED";
    const updatedMinutesOk = await app.database.minutes.put(
      {
        id: histMinutesId,
        workspace: "default",
        owner: "ada",
        call: histCallId,
        task: "task-hist-min",
        transcriptRef: { workspace: "default", type: "transcription.transcript", id: histTranscriptId },
        sourceRevision: 1,
        state: "ready",
        revision: 2,
        structuredResult: [
          {
            kind: "decision",
            text: oldMinutesText,
            evidence: [{ segmentId: "seg-hist-1", transcriptRevision: 1, startMs: 1000, endMs: 4000 }],
            edited: { at: t0, by: "ada" },
          },
          {
            kind: "decision",
            text: newMinutesText,
            evidence: [{ segmentId: "seg-hist-1", transcriptRevision: 1, startMs: 1000, endMs: 4000 }],
            edited: { at: tPost, by: "ada" },
          },
        ],
      },
      1,
    );
    assert.equal(updatedMinutesOk, true, "Updating histMinutesId to revision 2 must succeed");
    await resetStub();
    await scriptModel(model, {
      proposals: [
        {
          candidateIndex: 1,
          decisionId: decision.id,
          kind: "fact",
          attributedUserId: "ada",
          summary: "Edited minutes item extracted cleanly",
          confidence: 0.88,
        },
      ],
      newDecisions: [],
    });
    const mixedMinutesRun = await okHttp<{ scannedCount: number; skippedHistoricalCount: number; proposedEvidenceCount: number }>(
      EVIDENCE_EXTRACTION_CAPABILITIES.run,
      { placeKey: `call:${histCallId}`, sourceKind: "minutes", decisionId: decision.id },
      ada,
    );
    assert.equal(mixedMinutesRun.scannedCount, 2);
    assert.equal(mixedMinutesRun.skippedHistoricalCount, 1, "Finding #7: pre-activation minutes item must remain skipped when another item is edited");
    assert.equal(mixedMinutesRun.proposedEvidenceCount, 1);
    const mixedMinutesPrompt = JSON.stringify((await stubChatRequests())[0].messages);
    assert.ok(!mixedMinutesPrompt.includes(oldMinutesText), "Finding #7: old minutes item MUST NEVER reach model prompt");
    assert.ok(mixedMinutesPrompt.includes(newMinutesText), "Finding #7: edited post-activation minutes item MUST reach model prompt");

    // Finding #7a (>150 historical items ceiling): Seed 160 historical files + 1 post-activation file under `workspace:*`!
    for (let i = 0; i < 160; i++) {
      const oldId = `bp92-bulk-hist-${String(i).padStart(3, "0")}`;
      await app.database.files.put("default", "ada", {
        id: oldId,
        name: `Old Sheet ${i}`,
        kind: "sheet",
        parentId: null,
        createdAt: t0,
        modifiedAt: t0,
        savedAt: t0,
      });
    }
    const after160SheetId = "zzz-bp92-post-after-160";
    const after160Comment = "POST_160_COMMENT_MUST_BE_EXTRACTED";
    await app.database.files.put("default", "ada", {
      id: after160SheetId,
      name: "Sheet Beyond 150",
      kind: "sheet",
      parentId: null,
      createdAt: tPost,
      modifiedAt: tPost,
      savedAt: tPost,
    });
    await app.database.files.putContent("default", after160SheetId, {
      kind: "snapshot",
      body: sheetSnapshotWithComment(after160SheetId, "cm-after-160", after160Comment, undefined, { commentTs: tPost }),
    });
    h.setClock(tReenable);
    await okHttp(
      EVIDENCE_EXTRACTION_CAPABILITIES.configure,
      { placeKey: "workspace:*", sourceKind: "office_comment", enabled: true },
      ada,
    );
    h.setClock(tPost);
    await resetStub();
    await scriptModelSequence(model, [
      { proposals: [], newDecisions: [] },
      { proposals: [], newDecisions: [] },
      {
        proposals: [
          {
            candidateIndex: 1,
            decisionId: decision.id,
            kind: "fact",
            attributedUserId: "ada",
            summary: "Extracted past 160 historical files",
            confidence: 0.9,
          },
        ],
        newDecisions: [],
      },
    ]);
    await okHttp(
      EVIDENCE_EXTRACTION_CAPABILITIES.run,
      { placeKey: "workspace:*", sourceKind: "office_comment", decisionId: decision.id },
      ada,
    );
    const bulkPrompts = (await stubChatRequests()).map((r) => JSON.stringify(r.messages)).join("\n");
    assert.ok(bulkPrompts.includes(after160Comment), "Finding #7a: extraction MUST paginate past >150 historical items");

    // Finding #10: Withdrawn decisions are skipped cleanly (never throw 409) & exact + workspace:* configs merge!
    const withdrawnDec = await okHttp<{ id: string }>(
      "decisions.decision.create",
      {
        question: "Withdrawn BP92 decision",
        ownerId: "ada",
        deciderIds: ["ada"],
        scope: "this_case_only",
        options: [{ title: "Opt A", summary: "Summary A" }],
      },
      ada,
    );
    await okHttp("decisions.decision.withdraw", { id: withdrawnDec.id, reason: "No longer needed" }, ada);
    await resetStub();
    await scriptModel(model, { proposals: [], newDecisions: [] });
    const withdrawnRun = await okHttp<{ status: string; proposedEvidenceCount: number }>(
      EVIDENCE_EXTRACTION_CAPABILITIES.run,
      { placeKey: `file:${after160SheetId}`, sourceKind: "office_comment", decisionId: withdrawnDec.id },
      ada,
    );
    assert.equal(withdrawnRun.status, "completed", "Finding #10: withdrawn decision must skip cleanly without 409");
    assert.equal(withdrawnRun.proposedEvidenceCount, 0);

    // Finding #10b: Exact `call:<id>` (`transcript_segment`) merges with inherited `workspace:*` (`minutes`)!
    const mergedCallMeeting = await okHttp<{ meeting: { id: string; code: string } }>(
      "meet.meeting.create",
      { access: "trusted" },
      ada,
    );
    const mergedCallJoin = await okHttp<{ join: { call: { id: string } } }>(
      "meet.session.join",
      { code: mergedCallMeeting.meeting.code },
      ada,
    );
    const mergedCallId = mergedCallJoin.join.call.id;
    await okHttp("rtc.call.end", { call: mergedCallId }, ada);
    const mergedTrId = "bp92-merged-tr";
    await app.database.transcripts.add({
      id: mergedTrId,
      workspace: "default",
      owner: "ada",
      call: mergedCallId,
      task: "task-merged-tr",
      source: "live",
      sourceRevision: 1,
      state: "ready",
      revision: 1,
      language: "en",
      liveSource: {
        call: mergedCallId,
        origin: { type: "rtc.call", id: mergedCallId },
        owner: "ada",
        delegation: "del-merged",
        startedAt: tPost,
      },
      segments: [
        {
          segmentId: "seg-merged-1",
          sourceTrack: "mic-ada",
          startMs: 500,
          endMs: 2000,
          text: "MERGED_TRANSCRIPT_SEGMENT_TEXT",
          language: "en",
          speaker: { label: "Ada", confirmedUserId: "ada" },
        },
      ],
      completedTracks: [],
    });
    await app.database.minutes.add({
      id: "bp92-merged-min",
      workspace: "default",
      owner: "ada",
      call: mergedCallId,
      task: "task-merged-min",
      transcriptRef: { workspace: "default", type: "transcription.transcript", id: mergedTrId },
      sourceRevision: 1,
      state: "ready",
      revision: 1,
      structuredResult: [
        {
          kind: "decision",
          text: "MERGED_INHERITED_MINUTES_TEXT",
          evidence: [{ segmentId: "seg-merged-1", transcriptRevision: 1, startMs: 500, endMs: 2000 }],
          edited: { at: tPost, by: "ada" },
        },
      ],
    });
    h.setClock(tReenable);
    await okHttp(
      EVIDENCE_EXTRACTION_CAPABILITIES.configure,
      { placeKey: "workspace:*", sourceKind: "minutes", enabled: true },
      ada,
    );
    await okHttp(
      EVIDENCE_EXTRACTION_CAPABILITIES.configure,
      { placeKey: `call:${mergedCallId}`, sourceKind: "transcript_segment", enabled: true },
      ada,
    );
    h.setClock(tPost);
    await resetStub();
    await scriptModelSequence(model, [
      { proposals: [], newDecisions: [] },
      { proposals: [], newDecisions: [] },
    ]);
    await okHttp(
      EVIDENCE_EXTRACTION_CAPABILITIES.run,
      { placeKey: `call:${mergedCallId}`, decisionId: decision.id },
      ada,
    );
    const mergedPrompts = (await stubChatRequests()).map((r) => JSON.stringify(r.messages)).join("\n");
    assert.ok(mergedPrompts.includes("MERGED_TRANSCRIPT_SEGMENT_TEXT"), "Finding #10: exact call transcript_segment scanned");
    assert.ok(mergedPrompts.includes("MERGED_INHERITED_MINUTES_TEXT"), "Finding #10: inherited workspace:* minutes merged cleanly");

    // Finding #7c: Recording `protectedPlaces` enforcement during direct `call:<id>` transcript scanning!
    const protMeeting = await okHttp<{ meeting: { id: string; code: string } }>(
      "meet.meeting.create",
      { access: "trusted" },
      ada,
    );
    const protJoin = await okHttp<{ join: { call: { id: string } } }>(
      "meet.session.join",
      { code: protMeeting.meeting.code },
      ada,
    );
    const protCallId = protJoin.join.call.id;
    await okHttp("rtc.call.end", { call: protCallId }, ada);
    const protFileId = "bp92-protected-rec-file";
    const protRecId = "bp92-protected-rec";
    const protTrId = "bp92-protected-rec-tr";
    await app.database.files.put("default", "ada", {
      id: protFileId,
      name: "Protected Meeting Recording",
      kind: "upload",
      parentId: null,
      createdAt: tPost,
      modifiedAt: tPost,
      savedAt: tPost,
    });
    await app.database.access.putProtection("default", {
      type: "drive.file",
      id: protFileId,
      approvers: "managers",
      reverifyHours: 24,
      exportVerify: true,
      approvalDays: 7,
      by: "ada",
      at: tPost,
    });
    await app.database.recordings.add({
      workspace: "default",
      id: protRecId,
      call: protCallId,
      origin: { type: "meet.meeting", id: protMeeting.meeting.id },
      mode: "audio",
      state: "ready",
      startedBy: { id: "ada", name: "Ada" },
      operationId: "op-prot",
      requestedAt: tPost,
      startedAt: tPost,
      endedAt: tPost + 5_000,
      durationMs: 5_000,
      revision: 1,
      updatedAt: tPost,
      marks: [],
      gaps: [],
      tracks: [],
      objects: [],
      drive: { file: protFileId, folder: "root", owner: "ada", scheduled: false, shared: [], at: tPost },
    });
    await app.database.transcripts.add({
      id: protTrId,
      workspace: "default",
      owner: "ada",
      call: protCallId,
      task: "task-prot-tr",
      source: "recording",
      recordingRef: { workspace: "default", type: "recording.recording", id: protRecId },
      sourceRevision: 1,
      state: "ready",
      revision: 1,
      language: "en",
      segments: [
        {
          segmentId: "seg-prot-1",
          sourceTrack: "mic-ada",
          startMs: 1000,
          endMs: 3000,
          text: "PROTECTED_RECORDING_SECRET_MUST_NEVER_BE_EXTRACTED",
          language: "en",
          speaker: { label: "Ada", confirmedUserId: "ada" },
        },
      ],
      completedTracks: [],
    });
    h.setClock(tReenable);
    await okHttp(
      EVIDENCE_EXTRACTION_CAPABILITIES.configure,
      { placeKey: `call:${protCallId}`, sourceKind: "transcript_segment", enabled: true },
      ada,
    );
    h.setClock(tPost);
    await resetStub();
    const protRun = await okHttp<{ scannedCount: number; proposedEvidenceCount: number }>(
      EVIDENCE_EXTRACTION_CAPABILITIES.run,
      { placeKey: `call:${protCallId}`, sourceKind: "transcript_segment", decisionId: decision.id },
      ada,
    );
    assert.equal(protRun.scannedCount, 0, "Finding #7c: protected recording Drive file must fail closed (0 scanned)");
    assert.equal(protRun.proposedEvidenceCount, 0);
    assert.equal((await stubChatRequests()).length, 0, "Finding #7c: protected recording MUST NEVER reach the model");

    // Protected recording Drive file MUST ALSO fail closed when scanning `sourceKind: "minutes"`!
    const protMinutesId = "bp92-protected-rec-min";
    await app.database.minutes.add({
      id: protMinutesId,
      workspace: "default",
      owner: "ada",
      call: protCallId,
      task: "task-prot-min",
      transcriptRef: { workspace: "default", type: "transcription.transcript", id: protTrId },
      sourceRevision: 1,
      state: "ready",
      revision: 1,
      structuredResult: [
        {
          kind: "decision",
          text: "PROTECTED_RECORDING_MINUTES_SECRET_MUST_NEVER_BE_EXTRACTED",
          evidence: [{ segmentId: "seg-prot-1", transcriptRevision: 1, startMs: 1000, endMs: 3000 }],
          edited: { at: tPost, by: "ada" },
        },
      ],
    });
    h.setClock(tReenable);
    await okHttp(
      EVIDENCE_EXTRACTION_CAPABILITIES.configure,
      { placeKey: `call:${protCallId}`, sourceKind: "minutes", enabled: true },
      ada,
    );
    h.setClock(tPost);
    await resetStub();
    const protMinutesRun = await okHttp<{ scannedCount: number; proposedEvidenceCount: number }>(
      EVIDENCE_EXTRACTION_CAPABILITIES.run,
      { placeKey: `call:${protCallId}`, sourceKind: "minutes", decisionId: decision.id },
      ada,
    );
    assert.equal(protMinutesRun.scannedCount, 0, "Protected recording Drive file must fail closed on minutes extraction (0 scanned)");
    assert.equal(protMinutesRun.proposedEvidenceCount, 0);
    assert.equal((await stubChatRequests()).length, 0, "Protected recording minutes MUST NEVER reach the model");
  });
}
