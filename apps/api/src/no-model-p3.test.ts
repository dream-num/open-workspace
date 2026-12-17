import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { routes, type Session } from "@open-workspace/core/api";
import { crc32 } from "@open-workspace/core/ai-disclosure";
import { aiopsCapabilities, type IncidentDiagnosisResult, type PatrolRun } from "@open-workspace/core/aiops";
import type { AttentionItemView } from "@open-workspace/core/attention";
import { flowDslVersion } from "@open-workspace/automation-server/flows";
import { toolName, type CatalogEntry } from "@open-workspace/core/capability";
import type { BitemporalFact, FactsListResult } from "@open-workspace/core/knowledge";
import { pendingChangeCapabilities as pcIds, type PendingChangeView } from "@open-workspace/core/pending-changes";
import { MINIMUM_GROUP_SIZE_SETTING_KEY } from "@open-workspace/core/privacy";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { embedAiProvenance } from "@open-workspace/server-core/ai-disclosure";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP70 — Addition to Second Supplement, Part P: P.3 Without a model (dual-DB SQLite + PostgreSQL, HTTP & MCP).
 *
 * Extends AP7's rule ("the workspace works with no model configured") across every part of both supplements
 * and Supplementary Requirements U, V, W, and X (plus Decision 0054 point 7):
 *   - Shared plumbing: GET /workspace-api/session reports `modelsConfigured: false` for owners and members when
 *     no enabled connection+model exists, flips to `true` when one is configured, and returns to `false` on removal.
 *   - Part K (Attention): approval due today appears as a P0 attention item; detail/open/snooze/delegate/act work.
 *   - Part N (Pending changes): all 7 `copilot.pendingchange.*` capabilities and `workspace.request.*` stay ready;
 *     outside agent staged sheet edit -> pending change -> markopened -> confirm -> undo -> discard without any model.
 *   - Part O (AIOps / Incidents): certificate near expiry opens an incident; `admin.incident.diagnose` runs
 *     deterministic read-only checks and reports `modelConfigured: false`, `secretaryDiagnosisAvailable: false`,
 *     and a clear deterministic note that secretary diagnosis is absent because no model is configured.
 *   - Parts L, M, R, Learning Dashboard & Requirement X: every model-dependent capability in learning, learning-loop,
 *     process-ops, roles, briefings, and skills reports `not_configured`, is absent from MCP `tools/list`, and refuses
 *     direct invocation with `503 not_configured`, while connection/model/policy/usage/feature/disclosure management
 *     stays unconditionally `ready`.
 *   - Part S: minimum group size setting works; zero `models.*`/`copilot.*` background tasks queued or failed.
 *   - Part U: bitemporal module facts keep `validFrom`/`validTo`/`recordedAt` while extracted facts are absent and
 *     zero `knowledge.resource.extract` tasks queue or fail.
 *   - Requirement V: outside connections, non-AI flows, and outside agents keep working while Copilot's use is absent.
 *   - Requirement W: nothing is generated or marked by this workspace (`models.disclosure.audit.list` has 0 generated),
 *     while reading C2PA & GB 45438 marks on incoming files (direct inspect + Drive upload over HTTP & MCP) still works!
 */

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.byteLength, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.byteLength, crc32(out.subarray(4, 8 + data.byteLength)), false);
  return out;
}

function makeSolidPng(width: number, height: number): Uint8Array {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width, false);
  v.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = 1 + width * 4;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x++) {
      const p = y * stride + 1 + x * 4;
      raw[p] = 220;
      raw[p + 1] = 232;
      raw[p + 2] = 248;
      raw[p + 3] = 255;
    }
  }
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const parts = [sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", new Uint8Array(deflateSync(raw))), pngChunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

const GATED_PREFIXES = [
  "models.learning.",
  "models.asset.",
  "models.process.",
  "models.release.",
  "models.trace.",
  "models.task.",
  "models.role.",
  "copilot.briefing.",
  "copilot.skill.",
  "copilot.feedback.",
  "copilot.feedbackRequest.",
] as const;

const ALWAYS_READY_IDS = [
  "models.connection.list",
  "models.model.list",
  "models.preset.list",
  "models.policy.get",
  "models.usage.list",
  "models.feature.list",
  "models.disclosure.inspect",
  "models.disclosure.policy.get",
  "models.disclosure.audit.list",
  "models.process.standards.export",
  "models.process.standards.import",
  "models.process.standards.listImports",
  "copilot.process.context",
  pcIds.list,
  pcIds.get,
  pcIds.markOpened,
  pcIds.confirm,
  pcIds.requestChanges,
  pcIds.discard,
  pcIds.undo,
  "workspace.request.list",
  "workspace.request.decide",
] as const;

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: BP70 Part P.3 without a model — all parts K, N, O, L/M/R/X, S, U, V, W across HTTP and MCP`, { timeout: 300_000 }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());

    let currentNow = Date.UTC(2026, 11, 7, 9, 0, 0); // 2026-12-07T09:00:00Z
    const api = await accountsServer(t, {
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      WORKSPACE_DATABASE: engine,
      ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, undefined, { clock: () => currentNow });

    await api.database.accounts.addAdministrator("ada@example.com", currentNow);
    const ada = await api.person("ada", "owner");
    await api.database.accounts.claimAdministrator("ada@example.com", "ada");
    const bob = await api.person("bob", "member");
    const carol = await api.person("carol", "member");

    const ok = async <T = any>(id: string, input: object = {}, who: Headers = ada): Promise<T> => {
      const answer = await api.capability(id, input, who);
      assert.equal(answer.status, 200, `${id}: ${answer.status} ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };

    const listMcpTools = async (who: Headers): Promise<string[]> => {
      const names: string[] = [];
      let cursor: string | undefined;
      do {
        const res = await api.mcp("tools/list", cursor ? { cursor } : {}, who);
        assert.equal(res.status, 200);
        const result = res.body.result as { tools: { name: string }[]; nextCursor?: string };
        names.push(...result.tools.map((tool) => tool.name));
        cursor = result.nextCursor;
      } while (cursor);
      return names;
    };

    const callMcp = async <T = any>(id: string, args: object, who: Headers): Promise<{ isError: boolean; value: T }> => {
      const res = await api.mcp("tools/call", { name: toolName(id), arguments: args }, who);
      assert.equal(res.status, 200);
      assert.ok(res.body.result, JSON.stringify(res.body.error));
      const text = res.body.result.content[0].text as string;
      let parsed: unknown = text;
      try { parsed = JSON.parse(text); } catch { /* plain text */ }
      return { isError: Boolean(res.body.result.isError), value: (res.body.result.isError ? (res.body.result.structuredContent ?? parsed) : parsed) as T };
    };

    const outsideAgent = await api.app("Outside MCP Agent", ada, "read write");

    // -------------------------------------------------------------------------
    // 1. Shared plumbing: GET /workspace-api/session reports modelsConfigured
    // -------------------------------------------------------------------------
    await t.test("shared plumbing: session reports modelsConfigured=false when empty and toggles live on connection add/remove", async () => {
      const adaSession = (await api.call("GET", routes.session, undefined, ada)).body as Session;
      const bobSession = (await api.call("GET", routes.session, undefined, bob)).body as Session;
      assert.equal(adaSession.modelsConfigured, false, "owner session must report modelsConfigured=false");
      assert.equal(bobSession.modelsConfigured, false, "regular member session must report modelsConfigured=false without calling admin endpoints");

      // Adding a connection with no models keeps modelsConfigured=false.
      const emptyConn = await ok<{ id: string }>("models.connection.create", {
        preset: "self-hosted",
        name: "Empty Stub",
        address: "http://127.0.0.1:1/v1",
        private: true,
      }, ada);
      assert.equal(((await api.call("GET", routes.session, undefined, bob)).body as Session).modelsConfigured, false);
      await ok("models.connection.remove", { id: emptyConn.id }, ada);

      // Adding an enabled connection with an enabled model flips modelsConfigured=true for everyone.
      const liveConn = await ok<{ id: string; version: number }>("models.connection.create", {
        preset: "self-hosted",
        name: "Live Stub",
        address: "http://127.0.0.1:1/v1",
        models: ["stub-chat"],
        private: true,
      }, ada);
      assert.equal(((await api.call("GET", routes.session, undefined, ada)).body as Session).modelsConfigured, true);
      assert.equal(((await api.call("GET", routes.session, undefined, bob)).body as Session).modelsConfigured, true);

      // Edge case (a): disabled connection with enabled model -> modelsConfigured=false.
      const disabledConn = await ok<{ id: string; version: number }>("models.connection.update", {
        id: liveConn.id,
        expectedVersion: liveConn.version,
        enabled: false,
      }, ada);
      assert.equal(((await api.call("GET", routes.session, undefined, ada)).body as Session).modelsConfigured, false);
      assert.equal(((await api.call("GET", routes.session, undefined, bob)).body as Session).modelsConfigured, false);
      const reenabledConn = await ok<{ id: string; version: number }>("models.connection.update", {
        id: liveConn.id,
        expectedVersion: disabledConn.version,
        enabled: true,
      }, ada);
      assert.equal(((await api.call("GET", routes.session, undefined, ada)).body as Session).modelsConfigured, true);

      // Edge case (b): enabled connection with disabled model -> modelsConfigured=false.
      await ok("models.model.update", { connection: liveConn.id, model: "stub-chat", enabled: false }, ada);
      assert.equal(((await api.call("GET", routes.session, undefined, ada)).body as Session).modelsConfigured, false);
      assert.equal(((await api.call("GET", routes.session, undefined, bob)).body as Session).modelsConfigured, false);
      await ok("models.model.update", { connection: liveConn.id, model: "stub-chat", enabled: true }, ada);
      assert.equal(((await api.call("GET", routes.session, undefined, bob)).body as Session).modelsConfigured, true);

      // Removing the connection returns the workspace to a clean no-model state.
      assert.ok(reenabledConn.version >= 1);
      await ok("models.connection.remove", { id: liveConn.id }, ada);
      assert.equal(((await api.call("GET", routes.session, undefined, ada)).body as Session).modelsConfigured, false);
      assert.equal(((await api.call("GET", routes.session, undefined, bob)).body as Session).modelsConfigured, false);
    });

    // -------------------------------------------------------------------------
    // 2. Parts L, M, R, Learning Dashboard & Requirement X gated when no model
    // -------------------------------------------------------------------------
    await t.test("Parts L, M, R & X: model-dependent capabilities are not_configured and absent from MCP while management & disclosure stay ready", async () => {
      // BP93: Enable `ai.operations` (default OFF) so model-free Part P.3 `not_configured` gating is exercised on all L/M/X capabilities.
      await ok("admin.featureSuites.set", { suiteId: "ai.operations", enabled: true }, ada);
      const catalog = (await api.call("GET", routes.capabilities, undefined, ada)).body as CatalogEntry[];
      const byId = new Map(catalog.map((entry) => [entry.id, entry]));

      const gatedEntries = catalog.filter(
        (entry) =>
          GATED_PREFIXES.some((prefix) => entry.id.startsWith(prefix)) &&
          !entry.id.startsWith("models.process.standards."),
      );
      assert.ok(gatedEntries.length >= 95, `expected >= 95 gated L/M/R/X/Skills/Briefing capabilities, found ${gatedEntries.length}`);
      const feedbackEntries = catalog.filter((entry) => entry.id.startsWith("copilot.feedback.") || entry.id.startsWith("copilot.feedbackRequest."));
      assert.ok(feedbackEntries.length >= 14, `expected >= 14 gated Requirement X feedback capabilities, found ${feedbackEntries.length}`);
      for (const entry of gatedEntries) {
        assert.equal(entry.availability.state, "not_configured", `${entry.id} must be not_configured without a model`);
        assert.match(entry.availability.reason ?? "", /Admin › Apps › AI models/, `${entry.id} reason must guide admin`);
      }

      for (const id of ALWAYS_READY_IDS) {
        const entry = byId.get(id);
        assert.ok(entry, `expected ${id} in capability catalog`);
        assert.equal(entry.availability.state, "ready", `${id} must stay unconditionally ready without a model`);
      }

      // Direct invocation over HTTP refuses with 503 not_configured across every gated area.
      for (const [id, input] of [
        ["models.role.list", {}],
        ["models.learning.mine", {}],
        ["models.learning.policy.list", {}],
        ["models.learning.readiness.list", {}],
        ["models.process.list", {}],
        ["models.release.list", {}],
        ["models.trace.list", {}],
        ["models.task.list", {}],
        ["models.asset.list", {}],
        ["copilot.briefing.list", {}],
        ["copilot.skill.list", {}],
        ["copilot.feedback.list", {}],
        ["copilot.feedback.stats", {}],
        ["copilot.feedback.submit", { outputId: "out-no-model", verdict: "good" }],
        ["copilot.feedbackRequest.list", {}],
        ["copilot.feedbackRequest.next", { outputId: "out-no-model", outputKind: "copilot_answer" }],
      ] as const) {
        const refused = await api.capability(id, input, ada);
        assert.equal(refused.status, 503, `${id} should return 503 not_configured, got ${refused.status}: ${JSON.stringify(refused.body)}`);
        assert.equal(refused.body.code, "not_configured", `${id}: ${JSON.stringify(refused.body)}`);
      }

      // MCP tools/list excludes every gated capability while keeping pending changes, disclosure inspect, and Office/Drive ready.
      const mcpTools = await listMcpTools(outsideAgent.headers);
      for (const prefix of GATED_PREFIXES) {
        const mcpPrefix = prefix.replace(/\./g, "_");
        const leaked = mcpTools.filter((name) => name.startsWith(mcpPrefix));
        assert.deepEqual(leaked, [], `MCP tools/list must exclude ${prefix}* when no model is configured`);
      }
      for (const expectedCap of [pcIds.list, pcIds.get, "models.disclosure.inspect", "office.sheet.write", "office.sheet.read"]) {
        assert.ok(mcpTools.includes(toolName(expectedCap)), `MCP tools/list must include ${expectedCap}`);
      }
    });

    // -------------------------------------------------------------------------
    // 3. Part K (Attention): approval due today appears as a P0 card without a model
    // -------------------------------------------------------------------------
    await t.test("Part K: approval due today appears as a P0 attention item and detail/open/snooze/delegate work without a model", async () => {
      const tpl = await ok<{ id: string }>("approvals.template.create", {
        name: "Urgent Budget Sign-off",
        category: "finance",
        formSchema: { fields: [{ id: "amount", label: "Amount", type: "short_text", required: true }] },
        chainSpec: {
          nodes: [{ id: "s1", kind: "step", label: "Owner sign-off", mode: "any_one", target: { kind: "users", userIds: ["ada"] } }],
        },
        specialCases: { timeouts: { escalateAfterHours: 1 } },
        publish: true,
      }, ada);

      const viewer = await api.person("dora", "member");
      const req = await ok<{ id: string }>("approvals.request.create", {
        templateId: tpl.id,
        title: "P0 Approval Due Today",
        copyToUserIds: ["dora"],
        formValues: { amount: "$4,200" },
      }, bob);

      const attention = await ok<{ items: AttentionItemView[] }>("notifications.attention.list", {
        status: "todo",
        kind: "approvals.request.assigned",
      }, ada);
      const card = attention.items.find((item) => item.resource?.id === req.id);
      assert.ok(card, `expected P0 attention card for approval ${req.id}`);
      assert.equal(card.level, "P0", "approval due today must keep its declared P0 level without a model");
      assert.match(card.levelReason ?? "", /due today|overdue/i);

      // Detail panel load + mark open + hand over to carol all work cleanly without a model.
      await ok("notifications.attention.open", { id: card.id }, ada);
      const detail = await ok<{ item: AttentionItemView; history: unknown[] }>("notifications.attention.get", { id: card.id }, ada);
      assert.equal(detail.item.level, "P0");
      assert.ok(detail.history.length >= 1);

      const handover = { id: card.id, actionId: "hand_over", via: "panel", delegateUserId: "carol", note: "Please cover while I am offline" };
      // A handover cannot bypass the approval chain or consume the original decision on failure.
      assert.equal((await api.capability("notifications.attention.act", handover, ada)).status, 403);
      const copy = await ok<{ canDecide: boolean }>("approvals.request.get", { id: req.id }, viewer);
      assert.equal(copy.canDecide, false);
      assert.equal((await api.capability("notifications.attention.act", { ...handover, delegateUserId: "dora" }, ada)).status, 403);
      const pending = await ok<{ items: AttentionItemView[] }>("notifications.attention.list", { status: "todo" }, ada);
      assert.ok(pending.items.some(item => item.id === card.id));
      await ok("approvals.approver.add", { id: req.id, userId: "carol", position: "current_step" }, ada);
      const delegated = await ok<{ item: AttentionItemView }>("notifications.attention.act", handover, ada);
      assert.equal(delegated.item.state, "decided");
      const carolAttention = await ok<{ items: AttentionItemView[] }>("notifications.attention.list", { status: "todo" }, carol);
      assert.ok(carolAttention.items.some((item) => item.onBehalfOfUserId === "ada" && item.resource?.id === req.id), "delegated item must reach Carol");
    });

    // -------------------------------------------------------------------------
    // 4. Part N (Pending changes): outside agent staged sheet edit -> review/confirm/undo/discard without a model
    // -------------------------------------------------------------------------
    await t.test("Part N: outside agent staged sheet edit goes to a pending change; owner inspects, confirms, undoes, and discards without a model", async () => {
      await ok("admin.setting.change", { key: "features.worktree.enabled", value: true, expectedVersion: 0 }, ada);
      const sheet = await ok<{ id: string }>("office.document.create", {
        kind: "sheet",
        name: "No-Model Forecast",
        rows: [["Quarter", "Amount"], ["Q1", 100]],
      }, ada);
      await ok("office.review.update", { id: sheet.id, expectedVersion: 0, enabled: true }, ada);

      // Outside agent writes via MCP -> staged in pending change, main sheet untouched.
      const stagedWrite = await callMcp("office.sheet.write", { id: sheet.id, cell: "A3", rows: [["Q2", 250]] }, outsideAgent.headers);
      assert.equal(stagedWrite.isError, false, JSON.stringify(stagedWrite.value));
      const mainBefore = await ok<{ values: unknown[][] }>("office.sheet.read", { id: sheet.id }, ada);
      assert.doesNotMatch(JSON.stringify(mainBefore.values), /250/, "main sheet must remain untouched until owner confirms");

      // Owner inspects pending change over HTTP and MCP, marks opened, confirms, and verifies main sheet updates.
      const mcpList = await callMcp<{ items: PendingChangeView[] }>(pcIds.list, { targetId: sheet.id }, outsideAgent.headers);
      assert.equal(mcpList.isError, false);
      assert.equal(mcpList.value.items.length, 1);

      const [pending] = (await ok<{ items: PendingChangeView[] }>(pcIds.list, { targetId: sheet.id }, ada)).items;
      assert.ok(pending, "outside agent edit must create a pending change");
      assert.ok(pending.worktreeId);

      await ok(pcIds.markOpened, { id: pending.id }, ada);
      const confirmed = await ok<{ status: string }>(pcIds.confirm, { id: pending.id, fromCard: false }, ada);
      assert.equal(confirmed.status, "confirmed");
      const mainAfter = await ok<{ values: unknown[][] }>("office.sheet.read", { id: sheet.id }, ada);
      assert.match(JSON.stringify(mainAfter.values), /250/, "main sheet must contain confirmed outside-agent edit");

      // Owner undoes confirmed pending change -> restores previous state.
      await ok(pcIds.undo, { id: pending.id, kind: "pending_change" }, ada);
      const mainUndone = await ok<{ values: unknown[][] }>("office.sheet.read", { id: sheet.id }, ada);
      assert.doesNotMatch(JSON.stringify(mainUndone.values), /250/, "undo must restore main sheet");

      // Second staged edit -> owner discards cleanly.
      const secondWrite = await callMcp("office.sheet.write", { id: sheet.id, cell: "A3", rows: [["Q2", 999]] }, outsideAgent.headers);
      assert.equal(secondWrite.isError, false);
      const [pending2] = (await ok<{ items: PendingChangeView[] }>(pcIds.list, { targetId: sheet.id, statuses: ["pending"] }, ada)).items;
      assert.ok(pending2);
      await ok(pcIds.discard, { id: pending2.id }, ada);
      const afterDiscard = (await ok<{ item: PendingChangeView }>(pcIds.get, { id: pending2.id }, ada)).item;
      assert.equal(afterDiscard.status, "discarded");
    });

    // -------------------------------------------------------------------------
    // 5. Part O (AIOps / Incidents): certificate near expiry opens incident & deterministic diagnosis runs without a model
    // -------------------------------------------------------------------------
    await t.test("Part O: certificate near expiry opens incident and deterministic diagnosis explains secretary diagnosis is absent", async () => {
      const patrol = await ok<PatrolRun>(aiopsCapabilities.patrolRun.id, {
        certificateDaysRemaining: 2,
      }, ada);
      assert.ok(patrol.incidentsOpened >= 1, `expected patrol to open certificate incident: ${JSON.stringify(patrol)}`);

      const incidents = await ok<{ id: string; component: string; runbookSkill: string; state: string }[]>(
        aiopsCapabilities.incidentList.id,
        { component: "certificates" },
        ada,
      );
      assert.ok(incidents.length >= 1, "expected open certificates incident");
      const certIncident = incidents[0]!;
      assert.equal(certIncident.runbookSkill, "ops-certificates");

      const diagnosis = await ok<IncidentDiagnosisResult>(aiopsCapabilities.incidentDiagnose.id, { id: certIncident.id }, ada);
      assert.equal(diagnosis.modelConfigured, false);
      assert.equal(diagnosis.secretaryDiagnosisAvailable, false);
      assert.match(diagnosis.secretaryDiagnosisNote ?? "", /secretary diagnosis is absent because no AI model is configured/i);
      assert.ok(diagnosis.readOnlyChecks.length > 0, "deterministic read-only checks must still run without a model");
      assert.ok(diagnosis.proposedPlan.length > 0, "deterministic runbook remediation plan must still be returned");

      await ok(aiopsCapabilities.incidentAcknowledge.id, { id: certIncident.id, note: "Renewing manually" }, ada);
      await ok(aiopsCapabilities.incidentResolve.id, { id: certIncident.id, summary: "Renewed cert" }, ada);
    });

    // -------------------------------------------------------------------------
    // 6. Part S: minimum group size setting works with zero failed tasks
    // -------------------------------------------------------------------------
    await t.test("Part S: minimum group size works without a model", async () => {
      const privacy = await ok<{ minimumGroupSize: number }>("organization.privacy.get", {}, ada);
      assert.equal(privacy.minimumGroupSize, 10);
      await ok("admin.setting.change", { key: MINIMUM_GROUP_SIZE_SETTING_KEY, value: 12, expectedVersion: 0 }, ada);
      const updated = await ok<{ minimumGroupSize: number }>("organization.privacy.get", {}, ada);
      assert.equal(updated.minimumGroupSize, 12);
    });

    // -------------------------------------------------------------------------
    // 7. Part U: bitemporal module facts keep validFrom/validTo/recordedAt; zero extracted facts or extract tasks
    // -------------------------------------------------------------------------
    await t.test("Part U: bitemporal module facts work while extracted facts and extraction tasks are absent", async () => {
      const doc = await ok<{ id: string }>("office.document.create", {
        kind: "doc",
        name: "Price Policy Effective Oct",
        text: "Standard tier is $40 per seat effective 1 January 2026.",
      }, ada);
      const recorded = await ok<{ fact: BitemporalFact }>("knowledge.fact.record", {
        factKey: "Policy:nomodel:price",
        subject: { type: "Topic", id: "policy:nomodel", name: "No-Model Price" },
        predicate: "price",
        value: "$40",
        source: { workspace: "default", type: "drive.file", id: doc.id },
        validFrom: "2026-01-01",
        extracted: false,
        mode: "assert",
      }, ada);
      assert.equal(recorded.fact.validFrom, Date.UTC(2026, 0, 1));
      assert.equal(recorded.fact.validTo, null);
      assert.ok(recorded.fact.recordedAt > 0);
      assert.equal(recorded.fact.extracted, false);

      const queried = await ok<FactsListResult>("knowledge.facts.list", {
        factKey: "Policy:nomodel:price",
        asOf: "2026-06-01",
      }, ada);
      assert.equal(queried.facts.length, 1);
      assert.equal(queried.facts[0]!.value, "$40");
      assert.equal(queried.facts[0]!.extracted, false);

      const allTasks = await api.database.work.tasks.list({ workspace: "default", limit: 500 });
      assert.deepEqual(
        allTasks.filter((task) => task.kind === "knowledge.resource.extract"),
        [],
        "no knowledge.resource.extract task may be queued without a model",
      );
    });

    // -------------------------------------------------------------------------
    // 8. Requirement V: outside connections, non-AI flows, and outside agents keep working while Copilot use is absent
    // -------------------------------------------------------------------------
    await t.test("Requirement V: outside connections, non-AI flows, and outside agents work while Copilot use is absent", async () => {
      const conn = await ok<{ id: string }>("automation.admin.connector.create", {
        presetId: "tavily",
        kind: "http",
        name: "No-Model Search Connection",
        address: "http://127.0.0.1:1/search",
        audience: { everyone: true },
        apiKey: "secret-key",
      }, ada);
      assert.ok(conn.id);

      const flow = await ok<{ id: string; draftRevision: number }>("automation.flow.create", {
        definition: {
          document: { dsl: flowDslVersion, namespace: "default", name: "no-model-list-files", version: "1.0.0", title: "Non-AI File List Flow" },
          do: [{ list: { call: "drive.file.list:1@default", with: {} } }],
        },
      }, ada);
      assert.ok(flow.id);
      const checked = await ok<{ findings: { severity: string }[] }>("automation.flow.verify", { id: flow.id, revision: flow.draftRevision }, ada);
      assert.deepEqual(checked.findings.filter((f) => f.severity === "error"), []);
      await ok("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision }, ada);

      const copilotRunRefused = await api.capability("copilot.run.start", { prompt: "Search the web" }, ada);
      assert.notEqual(copilotRunRefused.status, 200, "Copilot must remain unavailable without a model");
    });

    // -------------------------------------------------------------------------
    // 9. Requirement W: nothing generated or marked; incoming C2PA & GB 45438 marks are still detected
    // -------------------------------------------------------------------------
    await t.test("Requirement W: zero workspace generations; incoming C2PA & GB 45438 file marks still detected over HTTP & MCP", async () => {
      const auditBefore = await ok<{ total: number; records: { origin: string }[] }>("models.disclosure.audit.list", { limit: 100 }, ada);
      assert.equal(auditBefore.records.filter((r) => r.origin === "generated").length, 0);

      const markedPng = embedAiProvenance(makeSolidPng(24, 24), {
        modelUse: "external.vendor.image",
        generatedAt: "2026-12-07T08:00:00.000Z",
        contentKind: "media",
        serviceProviderCode: "EXT-VENDOR-001",
      });

      // Direct bytes inspection via HTTP & MCP without any model configured.
      const inspectedHttp = await ok<{ containsAiGenerated: boolean; standards: string[]; serviceProviderCode?: string }>(
        "models.disclosure.inspect",
        { contentBase64: Buffer.from(markedPng).toString("base64"), mediaType: "image/png" },
        ada,
      );
      assert.equal(inspectedHttp.containsAiGenerated, true);
      assert.ok(inspectedHttp.standards.includes("c2pa"));
      assert.ok(inspectedHttp.standards.includes("gb45438"));
      assert.equal(inspectedHttp.serviceProviderCode, "EXT-VENDOR-001");

      const inspectedMcp = await callMcp<{ containsAiGenerated: boolean; standards: string[] }>(
        "models.disclosure.inspect",
        { contentBase64: Buffer.from(markedPng).toString("base64"), mediaType: "image/png" },
        outsideAgent.headers,
      );
      assert.equal(inspectedMcp.isError, false);
      assert.equal(inspectedMcp.value.containsAiGenerated, true);
      assert.ok(inspectedMcp.value.standards.includes("c2pa"));
      assert.ok(inspectedMcp.value.standards.includes("gb45438"));

      // Incoming Drive upload auto-detects embedded C2PA + GB 45438 marks without any model configured.
      const created = await api.call("POST", routes.files, {
        kind: "upload",
        name: "incoming-marked.png",
        parentId: null,
        mediaType: "image/png",
        size: markedPng.byteLength,
      }, ada);
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const uploadId = created.body.id as string;
      const putRes = await api.server.app.inject({
        method: "PUT",
        url: `/workspace-api/files/${uploadId}/bytes`,
        payload: Buffer.from(markedPng),
        headers: {
          host: new URL(api.config.url!).host,
          "content-type": "application/octet-stream",
          ...ada,
        },
      });
      assert.equal(putRes.statusCode, 200, putRes.body);
      const uploaded = JSON.parse(putRes.body) as { aiDisclosure?: { containsAiGenerated: boolean; standards?: string[] } };
      assert.equal(uploaded.aiDisclosure?.containsAiGenerated, true);
      assert.ok(uploaded.aiDisclosure?.standards?.includes("c2pa"));
      assert.ok(uploaded.aiDisclosure?.standards?.includes("gb45438"));

      await ok("drive.access.grant", { id: uploadId, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
      const inspectedByFile = await ok<{ containsAiGenerated: boolean; standards: string[] }>(
        "models.disclosure.inspect",
        { fileId: uploadId },
        bob,
      );
      assert.equal(inspectedByFile.containsAiGenerated, true);
      assert.ok(inspectedByFile.standards.includes("c2pa"));
      assert.ok(inspectedByFile.standards.includes("gb45438"));
    });

    // -------------------------------------------------------------------------
    // 10. Final invariant: zero model calls, zero failed tasks, zero models/copilot background tasks
    // -------------------------------------------------------------------------
    await t.test("final invariant: zero model calls, $0.00 across every meter, zero learning captures, zero failed tasks", async () => {
      assert.deepEqual(await ok("models.usage.list", { limit: 200 }, ada), []);
      const { budget } = await ok<{ budget: { spentMicros: number; meters: Record<string, number> } }>("models.policy.get", {}, ada);
      assert.equal(budget.spentMicros, 0);
      assert.deepEqual(await ok("admin.audit.list", { capability: "models.call" }, ada), []);
      assert.deepEqual(
        await api.database.learning.listCaptures("default"),
        [],
        "zero silent employee learning-data captures may be stored without a configured model",
      );

      const until = Date.now() + 30_000;
      let pending: { kind: string; state: string }[] = [];
      do {
        const tasks = await api.database.work.tasks.list({ workspace: "default", limit: 500 });
        assert.deepEqual(
          tasks.filter((task) => /^(models|copilot)\./.test(task.kind) || task.kind === "knowledge.resource.extract").map((task) => task.kind),
          [],
          "no models.*, copilot.*, or knowledge.resource.extract tasks may exist",
        );
        assert.deepEqual(tasks.filter((task) => task.state === "failed"), [], "zero failed tasks");
        pending = tasks.filter((task) => ["queued", "waiting", "retrying"].includes(task.state)).map(({ kind, state }) => ({ kind, state }));
        if (!pending.length) break;
        await wait(100);
      } while (Date.now() < until);
      assert.deepEqual(pending, []);
    });
  });
}
