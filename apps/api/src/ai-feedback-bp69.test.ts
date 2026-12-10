import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { mention, signed, testSecret } from "@open-workspace/connector-slack/testing";
import { routes } from "@open-workspace/core/api";
import type {
  FeedbackEvalCandidate,
  FeedbackPromptOffer,
  FeedbackRecord,
  FeedbackRequest,
  FeedbackStats,
} from "@open-workspace/core/ai-feedback";
import { chatPlatformCapabilities } from "@open-workspace/core/chat-platform-installations";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { AiReleaseRecord, ReleaseReplayRecord, ReleaseRolloutRecord } from "@open-workspace/core/process-ops";
import { SIMULATED_COMPANY } from "@open-workspace/core/simulated-company";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { EVENTS } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP69 — Supplementary Requirement X: Feedback on Every AI Output (X.1–X.7, ADR 0082).
 *
 * Dual-DB (SQLite + PostgreSQL) acceptance suite verifying all 9 acceptance criteria + X.5 one-time
 * aggregate release-fix notification over HTTP, MCP, real CLI (`apps/cli`), and signed Slack webhooks:
 *   1. Meeting summary "Bad – inaccurate" with note records use/model/skill/release metadata, updates
 *      task feedback stats, offers an evaluation candidate without exposing userId, and accepting it
 *      enforces non-regression in M.4 sandbox replay (`models.release.replay`).
 *   2. Level 3 targeted feedback requests: empty by default (`prompt: null`); request targeting
 *      `minutes` in `Sales` names `IT` as asker, asks only Sales members, enforces hard 1/day cap,
 *      never prompts during quiet hours or a live Calendar meeting, stops cleanly at `endsAt` (and via
 *      `copilot.feedbackRequest.stop`), and emits `copilot.feedbackRequest.started`/`ended`.
 *   3. Level 3 opt-out (`copilot.feedback.preferences.set`) stops targeted prompts while Level 2
 *      `copilot.feedback.submit` stays available; X.2 implicit signals (`copied`, `inserted`,
 *      `regenerated`, `re_asked`, `abandoned`) record weighted entries in BOTH `ai_feedback` and
 *      `models_learning_captures` (same table as N.6/BP54) and suppress Level 3 prompts for that output.
 *   4. Weekly spike detection: doubling `"Bad – out of date"` on a skill raises strictly ONE
 *      deduplicated P2 `copilot.feedback.spike` attention item for the `models.learning.manage` admin
 *      with BP54 content-capture-gated examples (never leaking uncaptured content) AND triggers Part U
 *      knowledge-before-models `flagSourceReview` raising P2 `knowledge.source.review` under U.4 ACL.
 *   5. Multi-channel parity (X.3): feedback submitted via signed Slack `reaction_added` (`-1`), signed
 *      Slack Interactive `block_actions` (`ow_feedback_good`), MCP `tools/call` (`copilot_feedback_submit`),
 *      HTTP `POST /workspace-api/capabilities/copilot.feedback.submit`, and real CLI (`apps/cli/src/main.ts`)
 *      records identically and emits `copilot.feedback.submitted`; unlinked Slack speakers are ignored.
 *   6. S.1 Privacy (X.6): a department of 4 (< minimum group size 5) returns `suppressed: true` and null
 *      counts/rates over HTTP and MCP, with complementary suppression protecting residual subgroups.
 *   7. M.5 Rollout guardrail rollback: starting a department rollout returns `feedbackRequestOffer`;
 *      crossing `maxBadFeedbackRate` automatically rolls back the department rollout, emits
 *      `models.release.rolledback`, and sends a P0 guardrail alert.
 *   8. Cross-dataset deletion & erasure (X.6): `copilot.feedback.delete` enforces strict ownership (403
 *      on another user's feedback) and removes the record from `ai_feedback`, `ai_feedback_request_prompts`,
 *      `models_learning_captures`, `models_learning_release_samples`, and `copilot.feedback.candidates.list`;
 *      `models.learning.erasure.request` purges every remaining feedback row & prompt for that person.
 *   9. X.7 No-model gating (Decision 0054): when no model is configured, every `copilot.feedback.*` and
 *      `copilot.feedbackRequest.*` capability reports `availability.state === "not_configured"`, is
 *      omitted from MCP `tools/list`, and refuses execution with 503 `not_configured`.
 *  10. X.5 One-time aggregate fix notification: promoting a fixing release (`models.release.promote`)
 *      with `resolvedFeedback` notifies affected reporters ONCE with an aggregate summary (never naming
 *      who reported), and promoting again never sends a duplicate notification.
 */

const execFileAsync = promisify(execFile);
const CLI_ENTRY = fileURLToPath(new URL("../../cli/src/main.ts", import.meta.url));
const DAY_MS = 86_400_000;
const BOT_TOKEN = "fixture-only-bp69-slack-bot-token";
const ORIGIN = "https://workspace.example.test";

const MODULES = [
  "files", "drive", "office", "admin", "organization", "authorization",
  "localization", "notifications", "knowledge", "calendar", "models",
  "modelsfixture", "copilot", "automation", "slack",
].join(",");

async function startFakeModelServer() {
  const chatBodies: string[] = [];
  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/models" && req.method === "GET") {
        res.end(JSON.stringify({
          object: "list",
          data: [
            { id: "baseline-v1", object: "model", owned_by: "baseline", supported_parameters: ["tools", "structured_outputs"] },
            { id: "candidate-v2", object: "model", owned_by: "org", supported_parameters: ["tools", "structured_outputs"] },
          ],
        }));
        return;
      }
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        chatBodies.push(body);
        const payload = JSON.parse(body) as { model?: string; messages?: { role: string; content: string }[] };
        const model = payload.model ?? "baseline-v1";
        const systemMsg = payload.messages?.find((m) => m.role === "system")?.content ?? "";
        const lastMsg = payload.messages?.at(-1)?.content ?? "";
        let text = lastMsg.includes("[EMIT_PII]")
          ? "Contact alice.johnson@northstar.example regarding invoice INV-2026-9999 for $9,876."
          : `Model[${model}]: ${lastMsg.slice(0, 60)}`;
        if (systemMsg.startsWith("Sandbox replay for ")) {
          const simMatch = SIMULATED_COMPANY.replayCases.find((sc) => sc.snapshot.prompt.en === lastMsg);
          if (simMatch) {
            text = `decision=${simMatch.expected.decision} route=${simMatch.expected.route} ${simMatch.expected.requiredTokens.join(" ")} ${simMatch.expected.writingRubricKeywords.join(" ")}`;
          } else if (lastMsg.startsWith("Verify accepted feedback case")) {
            if (/regress_minutes_owner/i.test(systemMsg)) {
              text = "decision=wrong route=nobody unassigned action item";
            } else {
              text = "decision=accurate route=owner=team-lead deadline=friday owner=team-lead deadline=friday verified";
            }
          } else {
            text = "decision=approve route=manager_approve";
          }
        }
        res.end(JSON.stringify({
          id: `chatcmpl-${model}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
          usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 },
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
    chatBodies,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

async function runCli(args: string[], env: Record<string, string>) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, ["--experimental-strip-types", CLI_ENTRY, ...args], {
      env: { ...process.env, ...env },
      timeout: 20_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof err.code === "number" ? err.code : 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

function makeCliConfig(
  t: TestContext,
  serverUrl: string,
  auth: { clientId: string; accessToken: string; refreshToken: string; scope: string },
  expiresAt: number,
) {
  const dir = mkdtempSync(join(tmpdir(), "workspace-bp69-cli-"));
  t.after(() => removeTestDirectory(dir));
  const owDir = join(dir, "open-workspace");
  mkdirSync(owDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(owDir, "cli.json"), JSON.stringify({
    server: serverUrl,
    clientId: auth.clientId,
    accessToken: auth.accessToken,
    refreshToken: auth.refreshToken,
    expiresAt,
    scope: auth.scope,
  }), { mode: 0o600 });
  return { XDG_CONFIG_HOME: dir, WORKSPACE_SERVER: serverUrl };
}

async function until<T>(read: () => Promise<T | undefined | false>, what: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read().catch(() => undefined);
    if (value) return value;
    await delay(40);
  }
  assert.fail(`Timed out waiting for ${what}.`);
}

let modelServer: Awaited<ReturnType<typeof startFakeModelServer>>;
let pgServer: TestPostgres | undefined;

before(async () => {
  modelServer = await startFakeModelServer();
});

after(async () => {
  await modelServer?.close();
  await pgServer?.stop();
});

const engines = ["sqlite", "postgres"] as const;

// ============================================================================
// Suite A: X.7 Strict No-Model Gating (Decision 0054)
// ============================================================================
for (const engine of engines) {
  test(`${engine}: BP69 X.7 no-model gating hides feedback tools from MCP and refuses all feedback capabilities with not_configured`,
    { timeout: 60_000 }, async (t) => {
      let dbVars: Record<string, string> = {};
      if (engine === "postgres") {
        pgServer ??= await startTestPostgres();
        dbVars = { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pgServer.database() };
      }
      const ws = await accountsServer(t, {
        ...dbVars,
        WORKSPACE_TESTING: "1",
        WORKSPACE_MODULES: MODULES,
      });
      await ws.database.accounts.addAdministrator("ada@example.com", Date.now());
      const ada = await ws.person("ada", "owner");
      await ws.database.accounts.claimAdministrator("ada@example.com", "ada");
      const bob = await ws.person("bob", "member");
      const bobMcp = (await ws.app("Bob NoModel MCP", bob, "read write")).headers;

      // 1. HTTP catalog marks every copilot.feedback* & copilot.feedbackRequest* capability as `not_configured`.
      const catalogRes = await ws.call("GET", "/workspace-api/capabilities", undefined, ada);
      assert.equal(catalogRes.status, 200);
      const catalog = catalogRes.body as { id: string; availability: { state: string; reason?: string } }[];
      const feedbackCaps = catalog.filter((c) => c.id.startsWith("copilot.feedback.") || c.id.startsWith("copilot.feedbackRequest."));
      assert.ok(feedbackCaps.length >= 14, `Expected >= 14 feedback capabilities in catalog, found ${feedbackCaps.length}`);
      for (const cap of feedbackCaps) {
        assert.equal(cap.availability.state, "not_configured", `${cap.id} must be not_configured when no model is configured`);
        assert.ok(cap.availability.reason && cap.availability.reason.length > 0, `${cap.id} must explain why it is not configured`);
      }

      // 2. MCP tools/list omits all feedback tools completely when no model is configured.
      const mcpList = await ws.mcp("tools/list", {}, bobMcp);
      assert.equal(mcpList.status, 200);
      const mcpTools = (mcpList.body.result?.tools ?? []) as { name: string }[];
      const exposedFeedbackTools = mcpTools.filter((tool) => tool.name.startsWith("copilot_feedback"));
      assert.deepEqual(exposedFeedbackTools, [], "No feedback tools may be advertised on MCP without a configured model");

      // 3. Direct invocation fails cleanly with HTTP 503 + code `not_configured`.
      for (const [id, input, actor] of [
        ["copilot.feedback.submit", { outputId: "out-1", verdict: "good" }, bob],
        ["copilot.feedback.signal", { outputId: "out-1", signal: "copied" }, bob],
        ["copilot.feedback.list", {}, bob],
        ["copilot.feedback.stats", {}, ada],
        ["copilot.feedbackRequest.create", {
          askerLabel: "IT", targetKind: "feature", targetId: "minutes", targetLabel: "Minutes", endsAt: Date.now() + DAY_MS,
        }, ada],
        ["copilot.feedbackRequest.next", { outputId: "out-1", outputKind: "copilot_answer" }, bob],
      ] as const) {
        const res = await ws.capability(id, input, actor);
        assert.equal(res.status, 503, `${id} must refuse with 503 when no model is configured, got ${res.status}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body.code, "not_configured", `${id} must return error code not_configured`);
      }
    });
}

// ============================================================================
// Suite B: Full Requirement X Acceptance Criteria (X.1–X.6 + M.4/M.5 + Part U + X.5)
// ============================================================================
for (const engine of engines) {
  test(`${engine}: BP69 X.1–X.6 full feedback acceptance suite (HTTP, MCP, CLI, Slack, M.4/M.5, Part U, S.1, X.5)`,
    { timeout: 180_000 }, async (t) => {
      let dbVars: Record<string, string> = {};
      if (engine === "postgres") {
        pgServer ??= await startTestPostgres();
        dbVars = { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pgServer.database() };
      }

      // Start on Wednesday 2026-12-09 10:00 UTC (weekday inside default 09:00–17:00 UTC working hours).
      let currentNow = Date.UTC(2026, 11, 9, 10, 0, 0);
      const observedEvents: EventEnvelope[] = [];
      const observer: ServerModule = {
        manifest: { id: "bp69observer", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [EVENTS] },
        start(_ctx, services) {
          const stop = services.get(EVENTS).listen((ev) => { observedEvents.push(ev); });
          return { close() { stop(); } };
        },
      };

      const slackInvitations = new Map<string, string>();
      const slackSent: { method: string; channel: string; text?: string; blocks?: unknown[] }[] = [];

      const ws = await accountsServer(
        t,
        {
          ...dbVars,
          WORKSPACE_TESTING: "1",
          WORKSPACE_URL: ORIGIN,
          WORKSPACE_WORKER: "embedded",
          WORKSPACE_WORKER_INTERVAL: "50",
          WORKSPACE_MODULES: `${MODULES},bp69observer`,
        },
        [...installed, observer],
        {
          clock: () => currentNow,
          async outsideTransport(request) {
            assert.equal(request.headers.authorization, `Bearer ${BOT_TOKEN}`);
            const method = new URL(request.url).pathname;
            if (method === "/api/auth.test") {
              return { status: 200, body: JSON.stringify({ ok: true, user_id: "U0BP69BOT", bot_id: "B0BP69" }) };
            }
            const parsed = JSON.parse(request.body) as { channel?: string; user?: string; text?: string; blocks?: unknown[] };
            const linkMatch = method === "/api/chat.postEphemeral" && parsed.text
              ? /#\/platform-link\/([\w-]{43})$/.exec(parsed.text)
              : null;
            if (linkMatch && parsed.user) {
              slackInvitations.set(parsed.user, linkMatch[1]!);
              return { status: 200, body: JSON.stringify({ ok: true, message_ts: "100.1" }) };
            }
            slackSent.push({ method, channel: parsed.channel ?? "", text: parsed.text, blocks: parsed.blocks });
            return { status: 200, body: JSON.stringify({ ok: true, ts: `1800000001.${String(slackSent.length).padStart(4, "0")}` }) };
          },
        },
      );

      // Start an actual HTTP listener so the real CLI (`apps/cli/src/main.ts`) can connect to this server.
      const listenUrl = await ws.server.app.listen({ host: "127.0.0.1", port: 0 });
      const longSessionMs = 90 * DAY_MS;

      await ws.database.accounts.addAdministrator("ada@example.com", currentNow);
      const ada = await ws.person("ada", "owner", "default", longSessionMs);
      await ws.database.accounts.claimAdministrator("ada@example.com", "ada");

      // Department sizing designed to verify BOTH S.1 threshold AND complementary suppression (with minimumGroupSize = 5):
      // - SmallTeam: 4 members (bob, st2..st4) -> < 5 -> SUPPRESSED
      // - Support: 5 members (sup1..sup5) -> >= 5, but smallest unsuppressed sibling -> COMPLEMENTARILY SUPPRESSED so hidden residual = 9 >= 5!
      // - Sales: 6 members (carol, sa2..sa6) -> VISIBLE
      // - Engineering: 7 members (ada, dave, e2..e6) -> VISIBLE
      const bob = await ws.person("bob", "member", "default", longSessionMs);
      const stExtra = ["st2", "st3", "st4"];
      for (const id of stExtra) await ws.person(id, "member", "default", longSessionMs);

      const sup1 = await ws.person("sup1", "member", "default", longSessionMs);
      const supExtra = ["sup2", "sup3", "sup4", "sup5"];
      for (const id of supExtra) await ws.person(id, "member", "default", longSessionMs);

      const carol = await ws.person("carol", "member", "default", longSessionMs);
      const sa2 = await ws.person("sa2", "member", "default", longSessionMs);
      const sa3 = await ws.person("sa3", "member", "default", longSessionMs);
      const sa4 = await ws.person("sa4", "member", "default", longSessionMs);
      const sa5 = await ws.person("sa5", "member", "default", longSessionMs);
      const sa6 = await ws.person("sa6", "member", "default", longSessionMs);

      const dave = await ws.person("dave", "member", "default", longSessionMs);
      const e2 = await ws.person("e2", "member", "default", longSessionMs);
      const e3 = await ws.person("e3", "member", "default", longSessionMs);
      const e4 = await ws.person("e4", "member", "default", longSessionMs);
      const e5 = await ws.person("e5", "member", "default", longSessionMs);
      const e6 = await ws.person("e6", "member", "default", longSessionMs);
      const engExtra = ["e3", "e4", "e5", "e6"];

      const ok = async <T = Record<string, unknown>>(id: string, input: object, who: Headers): Promise<T> => {
        const res = await ws.capability(id, input, who);
        assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
        return res.body as T;
      };
      // BP93: Enable `ai.operations` (default OFF) before exercising learning datasets, erasure & release guardrails.
      await ok("admin.featureSuites.set", { suiteId: "ai.operations", enabled: true }, ada);

      // Enable MCP administration & set S.1 minimum group size to hard floor 5.
      await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada);
      await ok("admin.setting.change", { key: "organization.privacy.minimumGroupSize", value: 5, expectedVersion: 0 }, ada);

      const smallTeam = await ok<{ id: string }>("organization.department.create", { name: "SmallTeam" }, ada);
      const support = await ok<{ id: string }>("organization.department.create", { name: "Support" }, ada);
      const sales = await ok<{ id: string }>("organization.department.create", { name: "Sales" }, ada);
      const eng = await ok<{ id: string }>("organization.department.create", { name: "Engineering" }, ada);

      for (const uid of ["bob", ...stExtra]) await ok("organization.member.departments.set", { userId: uid, primaryDepartmentId: smallTeam.id }, ada);
      for (const uid of ["sup1", ...supExtra]) await ok("organization.member.departments.set", { userId: uid, primaryDepartmentId: support.id }, ada);
      for (const uid of ["carol", "sa2", "sa3", "sa4", "sa5", "sa6"]) await ok("organization.member.departments.set", { userId: uid, primaryDepartmentId: sales.id }, ada);
      for (const uid of ["ada", "dave", "e2", ...engExtra]) await ok("organization.member.departments.set", { userId: uid, primaryDepartmentId: eng.id }, ada);

      // Configure model connection, set `chat` role to baseline-v1, and enable copilot.assistant + modelsfixture.summaries.
      const conn = await ok<{ id: string }>("models.connection.create", {
        preset: "openai-compatible",
        name: "BP69 Org Model",
        address: `${modelServer.url}/v1`,
        key: "bp69-model-key",
        private: true,
      }, ada);
      await ok("models.connection.test", { id: conn.id }, ada);
      for (const modelId of ["baseline-v1", "candidate-v2"]) {
        await ok("models.model.update", { connection: conn.id, model: modelId, capabilities: ["chat", "tools", "structured-output"] }, ada);
      }
      await ok("models.role.update", { role: "chat", model: { connection: conn.id, model: "baseline-v1" } }, ada);
      const featList = await ok<{ features: { id: string; version: number }[] }>("models.feature.list", {}, ada);
      for (const featId of ["copilot.assistant", "modelsfixture.summaries"]) {
        const feat = featList.features.find((f) => f.id === featId);
        assert.ok(feat, `${featId} feature must be registered`);
        await ok("models.feature.enable", { feature: feat.id, expectedVersion: feat.version }, ada);
      }

      // Enable BP54 content capture ONLY for Sales (`copilot` and `minutes`); Engineering & SmallTeam remain structure_only!
      await ok("models.learning.policy.set", {
        scopeType: "department",
        scopeId: sales.id,
        app: "copilot",
        structureCapture: true,
        contentCapture: true,
        regionalDutiesConfirmed: true,
      }, ada);
      await ok("models.learning.policy.set", {
        scopeType: "department",
        scopeId: sales.id,
        app: "minutes",
        structureCapture: true,
        contentCapture: true,
        regionalDutiesConfirmed: true,
      }, ada);

      // Propose & promote Baseline v1 AI release so diffs, rollouts, and promotions have a clean baseline.
      const baseRel = (await ok<{ release: AiReleaseRecord }>("models.release.propose", {
        name: "Baseline v1",
        description: "Baseline AI release for BP69",
      }, ada)).release;
      const baseReplay = await ok<{ replay: ReleaseReplayRecord }>("models.release.replay", { releaseId: baseRel.id }, ada);
      assert.equal(baseReplay.replay.passed, true);
      await ok("models.release.promote", { releaseId: baseRel.id }, ada);

      // Create OAuth tokens for MCP & real CLI calls.
      const adaMcp = (await ws.app("Ada BP69 MCP", ada, "read write administer")).headers;
      const carolApp = await ws.app("Carol BP69 App", carol, "read write");
      const carolMcp = carolApp.headers;

      // =========================================================================
      // 1. Meeting summary "Bad – inaccurate" + note -> metadata, stats, eval candidate, M.4 replay gate
      // =========================================================================
      await ws.database.aiFeedback.putOutput({
        workspace: "default",
        outputId: "minutes-out-1",
        outputKind: "meeting_minutes",
        app: "minutes",
        useId: "minutes.summary",
        taskId: "minutes.action_items",
        modelId: "baseline-v1",
        skillId: "skill-minutes-summary",
        knowledgeSources: [],
        releaseId: baseRel.id,
        processId: "weekly-sync",
        processStep: "summarize",
        recipientUserId: "carol",
        outputTextRedacted: "Weekly sync summary: Bob owns the Friday launch checklist.",
        createdAt: currentNow,
      });

      // Verify "good" with reasons is refused ("Good" asks nothing more).
      const invalidGood = await ws.capability("copilot.feedback.submit", {
        outputId: "minutes-out-1",
        verdict: "good",
        reasons: ["inaccurate"],
      }, carol);
      assert.equal(invalidGood.status, 400, "Good feedback with negative reasons must be rejected");

      const minutesFb = await ok<FeedbackRecord>("copilot.feedback.submit", {
        outputId: "minutes-out-1",
        verdict: "bad",
        reasons: ["inaccurate"],
        note: "Wrong owner: alice.johnson@northstar.example paid $9,876 on INV-2026-9999; Carol owns the checklist due Friday.",
      }, carol);

      assert.equal(minutesFb.useId, "minutes.summary");
      assert.equal(minutesFb.taskId, "minutes.action_items");
      assert.equal(minutesFb.modelId, "baseline-v1");
      assert.equal(minutesFb.skillId, "skill-minutes-summary");
      assert.equal(minutesFb.releaseId, baseRel.id);
      assert.equal(minutesFb.evalCandidateState, "offered");
      assert.ok(minutesFb.outputSnapshot?.text?.includes("Weekly sync summary"), "Sales has content capture ON for minutes");
      assert.ok(minutesFb.captureId, "Feedback must mirror a linked capture into models_learning_captures");

      // Verify task feedback stats updated & zero userId leaked.
      const stats1 = await ok<FeedbackStats>("copilot.feedback.stats", { taskId: "minutes.action_items" }, ada);
      assert.equal(stats1.overall.suppressed, false);
      assert.equal(stats1.overall.badCount, 1);
      assert.equal(stats1.overall.badRate, 1);
      const taskBucket = stats1.byTask.find((b) => b.key === "minutes.action_items");
      assert.ok(taskBucket && !taskBucket.suppressed);
      assert.equal(taskBucket.badCount, 1);
      assert.equal(taskBucket.mainReasons[0]?.reason, "inaccurate");
      assert.ok(!JSON.stringify(stats1).includes('"carol"'), "Aggregate stats must never leak individual userId");

      // Verify evaluation candidate offered (without userId) and accept it for M.4 replay.
      const offeredList = await ok<{ candidates: FeedbackEvalCandidate[] }>("copilot.feedback.candidates.list", {
        state: "offered",
        taskId: "minutes.action_items",
      }, ada);
      const candidate = offeredList.candidates.find((c) => c.feedbackId === minutesFb.id);
      assert.ok(candidate, "Bad feedback with note must appear in offered evaluation candidates");
      assert.equal("userId" in (candidate as unknown as Record<string, unknown>), false, "Eval candidate must never expose reporter userId");

      const acceptedCand = await ok<FeedbackEvalCandidate>("copilot.feedback.candidates.decide", {
        feedbackId: minutesFb.id,
        decision: "accept",
        expectedGuidance: "owner=team-lead deadline=friday",
      }, ada);
      assert.equal(acceptedCand.evalCandidateState, "accepted");
      assert.ok(acceptedCand.evalCaseId, "Accepted candidate must be assigned an evalCaseId");

      // Propose a REGRESSED release that fails the accepted feedback eval case in M.4 sandbox replay!
      const bodiesBeforeReplay = modelServer.chatBodies.length;
      const regressedRel = (await ok<{ release: AiReleaseRecord }>("models.release.propose", {
        name: "Minutes Regressed Candidate",
        description: "Prompt that drops owner and deadline",
        changes: { prompts: { "minutes.action_items": "regress_minutes_owner" } },
      }, ada)).release;
      const regressedReplay = await ok<{ replay: ReleaseReplayRecord; release: AiReleaseRecord }>("models.release.replay", {
        releaseId: regressedRel.id,
      }, ada);
      assert.ok((regressedReplay.replay.scores.feedbackEvalCasesCount ?? 0) >= 1, "M.4 replay must execute accepted feedback eval cases");
      assert.ok((regressedReplay.replay.scores.feedbackEvalRegressions?.length ?? 0) >= 1, "M.4 replay must record feedback eval regression");
      assert.equal(regressedReplay.replay.passed, false, "M.4 replay must fail when an accepted feedback eval case regresses");
      assert.equal(regressedReplay.release.status, "replay_failed");

      // Finding #6: Verify raw PII in accepted user feedback note was de-identified BEFORE hitting the external model server!
      const replayBodies = modelServer.chatBodies.slice(bodiesBeforeReplay).join("\n");
      assert.ok(replayBodies.includes("Verify accepted feedback case"), "Feedback eval case must be sent to replay model");
      assert.ok(!replayBodies.includes("alice.johnson@northstar.example"), "Raw email from feedback note must never reach replay model");
      assert.ok(!replayBodies.includes("$9,876"), "Raw monetary amount from feedback note must never reach replay model");
      assert.ok(!replayBodies.includes("INV-2026-9999"), "Raw invoice ID from feedback note must never reach replay model");

      // Propose a PASSING release that satisfies the accepted feedback eval case!
      const passingRel = (await ok<{ release: AiReleaseRecord }>("models.release.propose", {
        name: "Minutes Improved Candidate",
        description: "Prompt preserving exact owner and deadline",
        changes: { prompts: { "minutes.summary": "preserve owner and deadline accurately" } },
      }, ada)).release;
      const passingReplay = await ok<{ replay: ReleaseReplayRecord; release: AiReleaseRecord }>("models.release.replay", {
        releaseId: passingRel.id,
      }, ada);
      assert.ok((passingReplay.replay.scores.feedbackEvalCasesCount ?? 0) >= 1);
      assert.equal(passingReplay.replay.scores.feedbackEvalRegressions?.length ?? 0, 0);
      assert.equal(passingReplay.replay.passed, true, "Passing release must clear M.4 feedback eval check");

      // =========================================================================
      // 2. Level 3 Targeted Feedback Requests: empty by default, Sales scope, IT asker,
      //    1/day hard cap, quiet hours + live Calendar meeting suppression, endsAt expiry & stop
      // =========================================================================
      const noReqPrompt = await ok<{ prompt: FeedbackPromptOffer | null; suppressedReason?: string }>("copilot.feedbackRequest.next", {
        outputId: "min-before-req",
        outputKind: "meeting_minutes",
        featureId: "minutes",
      }, carol);
      assert.equal(noReqPrompt.prompt, null, "With no feedback request running, nobody is prompted");
      assert.equal(noReqPrompt.suppressedReason, "no_active_request");

      const salesMinutesReq = await ok<FeedbackRequest>("copilot.feedbackRequest.create", {
        askerLabel: "IT",
        targetKind: "feature",
        targetId: "minutes",
        targetLabel: "Meeting minutes",
        targetDepartments: [sales.id],
        startsAt: currentNow,
        endsAt: currentNow + 3 * DAY_MS,
        maxPerPerson: 2,
      }, ada);
      assert.equal(salesMinutesReq.status, "active");
      await until(
        async () => observedEvents.some((ev) => ev.type === "copilot.feedbackRequest.started" && (ev.data as { requestId?: string }).requestId === salesMinutesReq.id),
        "copilot.feedbackRequest.started event",
      );

      // Engineering member (dave) is outside Sales -> must NOT be prompted.
      const engPrompt = await ok<{ prompt: FeedbackPromptOffer | null; suppressedReason?: string }>("copilot.feedbackRequest.next", {
        outputId: "min-eng-1",
        outputKind: "meeting_minutes",
        featureId: "minutes",
      }, dave);
      assert.equal(engPrompt.prompt, null, "Members outside the target department must never be prompted");

      // Sales member (carol) receives prompt naming IT!
      const carolPrompt1 = await ok<{ prompt: FeedbackPromptOffer | null }>("copilot.feedbackRequest.next", {
        outputId: "min-sales-1",
        outputKind: "meeting_minutes",
        featureId: "minutes",
      }, carol);
      assert.ok(carolPrompt1.prompt, "Sales member must receive active Level 3 prompt");
      assert.equal(carolPrompt1.prompt.requestId, salesMinutesReq.id);
      assert.equal(carolPrompt1.prompt.askerLabel, "IT");
      assert.equal(carolPrompt1.prompt.endsAt, salesMinutesReq.endsAt);

      // Same day second output for carol -> HARD 1/day limit blocks prompt!
      const carolPrompt2 = await ok<{ prompt: FeedbackPromptOffer | null; suppressedReason?: string }>("copilot.feedbackRequest.next", {
        outputId: "min-sales-2",
        outputKind: "meeting_minutes",
        featureId: "minutes",
      }, carol);
      assert.equal(carolPrompt2.prompt, null, "Hard 1/day cap must suppress second prompt on the same calendar day");
      assert.equal(carolPrompt2.suppressedReason, "daily_limit");

      // Quiet hours (21:00 UTC) blocks sa2!
      currentNow = Date.UTC(2026, 11, 9, 21, 0, 0);
      const quietPrompt = await ok<{ prompt: FeedbackPromptOffer | null; suppressedReason?: string }>("copilot.feedbackRequest.next", {
        outputId: "min-sa2-quiet",
        outputKind: "meeting_minutes",
        featureId: "minutes",
      }, sa2);
      assert.equal(quietPrompt.prompt, null, "Quiet hours must suppress Level 3 feedback prompt");
      assert.equal(quietPrompt.suppressedReason, "quiet_hours");

      // Live Calendar meeting (11:00–12:00 UTC) blocks sa2 at 11:30 UTC!
      currentNow = Date.UTC(2026, 11, 9, 10, 30, 0);
      await ok("calendar.event.create", {
        title: "Sales Pipeline Review",
        time: {
          kind: "instant",
          start: new Date(Date.UTC(2026, 11, 9, 11, 0, 0)).toISOString(),
          end: new Date(Date.UTC(2026, 11, 9, 12, 0, 0)).toISOString(),
        },
        busy: true,
      }, sa2);
      currentNow = Date.UTC(2026, 11, 9, 11, 30, 0);
      const meetingPrompt = await ok<{ prompt: FeedbackPromptOffer | null; suppressedReason?: string }>("copilot.feedbackRequest.next", {
        outputId: "min-sa2-meeting",
        outputKind: "meeting_minutes",
        featureId: "minutes",
      }, sa2);
      assert.equal(meetingPrompt.prompt, null, "Active Calendar meeting must suppress Level 3 feedback prompt");
      assert.equal(meetingPrompt.suppressedReason, "meeting");

      // After meeting (13:30 UTC, within working hours) -> sa2 gets the prompt!
      currentNow = Date.UTC(2026, 11, 9, 13, 30, 0);
      const freePrompt = await ok<{ prompt: FeedbackPromptOffer | null }>("copilot.feedbackRequest.next", {
        outputId: "min-sa2-free",
        outputKind: "meeting_minutes",
        featureId: "minutes",
      }, sa2);
      assert.ok(freePrompt.prompt && freePrompt.prompt.askerLabel === "IT", "Free Sales member during working hours receives prompt");

      // Advance clock past endsAt (Monday 2026-12-14 10:00 UTC) -> request auto-ends and stops prompting!
      currentNow = Date.UTC(2026, 11, 14, 10, 0, 0);
      const afterEndPrompt = await ok<{ prompt: FeedbackPromptOffer | null; suppressedReason?: string }>("copilot.feedbackRequest.next", {
        outputId: "min-sa3-expired",
        outputKind: "meeting_minutes",
        featureId: "minutes",
      }, sa3);
      assert.equal(afterEndPrompt.prompt, null, "Expired feedback request must stop prompting automatically");
      const expiredReqView = await ok<FeedbackRequest>("copilot.feedbackRequest.get", { id: salesMinutesReq.id }, ada);
      assert.equal(expiredReqView.status, "ended");
      await until(
        async () => observedEvents.some((ev) => ev.type === "copilot.feedbackRequest.ended" && (ev.data as { requestId?: string }).requestId === salesMinutesReq.id),
        "copilot.feedbackRequest.ended event on expiry",
      );

      // =========================================================================
      // 3. Opt-out stops Level 3 while keeping Level 2; X.2 implicit signals record in
      //    N.6/BP54 learning table & suppress Level 3 prompts for that output
      // =========================================================================
      const copilotReq = await ok<FeedbackRequest>("copilot.feedbackRequest.create", {
        askerLabel: "AI Operations",
        targetKind: "feature",
        targetId: "copilot",
        targetLabel: "Copilot answers",
        targetDepartments: [sales.id],
        startsAt: currentNow,
        endsAt: currentNow + 3 * DAY_MS,
        maxPerPerson: 3,
      }, ada);

      // sa4 opts out of Level 3 requests.
      const updatedPrefs = await ok<{ requestsEnabled: boolean }>("copilot.feedback.preferences.set", { requestsEnabled: false }, sa4);
      assert.equal(updatedPrefs.requestsEnabled, false);
      assert.equal((await ok<{ requestsEnabled: boolean }>("copilot.feedback.preferences.get", {}, sa4)).requestsEnabled, false);

      const optedOutPrompt = await ok<{ prompt: FeedbackPromptOffer | null; suppressedReason?: string }>("copilot.feedbackRequest.next", {
        outputId: "out-optout-1",
        outputKind: "copilot_answer",
        featureId: "copilot",
      }, sa4);
      assert.equal(optedOutPrompt.prompt, null);
      assert.equal(optedOutPrompt.suppressedReason, "opted_out");

      // Level 2 submit still works for opted-out user!
      const optedOutL2 = await ok<FeedbackRecord>("copilot.feedback.submit", {
        outputId: "out-optout-1",
        verdict: "good",
      }, sa4);
      assert.equal(optedOutL2.verdict, "good");
      assert.equal(optedOutL2.level, 2);

      // sa5 records all 5 X.2 implicit signals -> stored in ai_feedback AND models_learning_captures with expected weights.
      const expectedWeights = {
        copied: "medium",
        inserted: "high",
        regenerated: "high",
        re_asked: "high",
        abandoned: "low",
      } as const;
      for (const [signal, expectedWeight] of Object.entries(expectedWeights) as [keyof typeof expectedWeights, string][]) {
        const sigRec = await ok<FeedbackRecord>("copilot.feedback.signal", {
          outputId: `out-sig-${signal}`,
          signal,
          outputKind: "copilot_answer",
        }, sa5);
        assert.equal(sigRec.implicitSignal, signal);
        assert.equal(sigRec.signalWeight, expectedWeight);
        assert.ok(sigRec.captureId, `Implicit signal ${signal} must record in models_learning_captures`);
        const storedCapture = await ws.database.learning.getCapture("default", sigRec.captureId);
        assert.ok(storedCapture, `models_learning_captures must contain capture ${sigRec.captureId} for ${signal}`);
        assert.ok(storedCapture.objectTypes.includes(`implicit_signal:${signal}`), "Capture must carry implicit_signal tag");
      }

      // Implicit signal on `out-sig-copied` suppresses Level 3 prompt for that output!
      const afterSignalPrompt = await ok<{ prompt: FeedbackPromptOffer | null; suppressedReason?: string }>("copilot.feedbackRequest.next", {
        outputId: "out-sig-copied",
        outputKind: "copilot_answer",
        featureId: "copilot",
      }, sa5);
      assert.equal(afterSignalPrompt.prompt, null);
      assert.equal(afterSignalPrompt.suppressedReason, "already_signaled");

      // Stop copilotReq explicitly and verify status + ended event.
      const stoppedReq = await ok<FeedbackRequest>("copilot.feedbackRequest.stop", { id: copilotReq.id }, ada);
      assert.equal(stoppedReq.status, "stopped");
      await until(
        async () => observedEvents.some((ev) => ev.type === "copilot.feedbackRequest.ended" && (ev.data as { requestId?: string }).requestId === copilotReq.id),
        "copilot.feedbackRequest.ended event on stop",
      );

      // =========================================================================
      // 4. Weekly Spike -> strictly ONE P2 `copilot.feedback.spike` (content-capture gated)
      //    AND Knowledge Before Models -> Part U `flagSourceReview` P2 `knowledge.source.review`
      // =========================================================================
      // Register `skill-pricing` as an organization-scoped skill so S.1 recognizes its org-wide audience!
      await ws.database.copilot.putSkill({
        workspace: "default",
        id: "skill-pricing",
        scope: "organization",
        owner: { id: "ada", name: "Ada" },
        createdAt: currentNow,
        updatedAt: currentNow,
        text: { name: "Pricing Assistant", description: "Answers standard pricing questions.", instructions: "Cite the active price list." },
      });
      const priceDoc = await ok<{ id: string }>("drive.folder.create", { name: "Price List 2025" }, ada);
      const priceSourceKey = `drive.file:${priceDoc.id}`;
      // Record a Part U fact referencing the price list with a past validTo (stale!) so Part U review finds staleness!
      await ok("knowledge.fact.record", {
        factKey: "Policy:pricelist:standardTier",
        subject: { type: "Topic", id: "policy:pricelist", name: "Price List" },
        predicate: "standardTier",
        value: "$50 per seat",
        source: { workspace: "default", type: "drive.file", id: priceDoc.id },
        text: "Standard tier price list was $50 per seat through 1 November 2026.",
        validFrom: Date.UTC(2026, 0, 1),
        validTo: Date.UTC(2026, 10, 1),
        mode: "assert",
      }, ada);

      // Baseline week (Monday 2026-12-14): 3 good + 1 bad out_of_date -> 25% bad rate.
      for (let i = 1; i <= 4; i++) {
        const oid = `price-base-${i}`;
        await ws.database.aiFeedback.putOutput({
          workspace: "default",
          outputId: oid,
          outputKind: "copilot_answer",
          app: "copilot",
          useId: "copilot.chat",
          skillId: "skill-pricing",
          knowledgeSources: [priceSourceKey],
          recipientUserId: i === 1 ? "carol" : "sa2",
          outputTextRedacted: `Baseline pricing answer #${i}: Standard tier is $50.`,
          createdAt: currentNow,
        });
        await ok("copilot.feedback.submit", {
          outputId: oid,
          verdict: i === 4 ? "bad" : "good",
          ...(i === 4 ? { reasons: ["out_of_date"] } : {}),
        }, i === 1 ? carol : sa2);
      }

      // Advance clock 8 days -> Tuesday 2026-12-22 10:00 UTC (recent week).
      currentNow = Date.UTC(2026, 11, 22, 10, 0, 0);
      const recentInputs: { oid: string; actor: Headers; userId: string; verdict: "good" | "bad"; text: string }[] = [
        { oid: "price-rec-1", actor: sa2, userId: "sa2", verdict: "good", text: "Recent pricing answer OK." },
        { oid: "price-rec-carol-captured", actor: carol, userId: "carol", verdict: "bad", text: "Sales captured stale $50 price answer." },
        { oid: "price-rec-dave-uncaptured", actor: dave, userId: "dave", verdict: "bad", text: "Engineering SECRET uncaptured $50 text." },
        { oid: "price-rec-e2-uncaptured", actor: e2, userId: "e2", verdict: "bad", text: "Engineering SECRET uncaptured #2 text." },
      ];
      for (const item of recentInputs) {
        await ws.database.aiFeedback.putOutput({
          workspace: "default",
          outputId: item.oid,
          outputKind: "copilot_answer",
          app: "copilot",
          useId: "copilot.chat",
          skillId: "skill-pricing",
          knowledgeSources: [priceSourceKey],
          recipientUserId: item.userId,
          outputTextRedacted: item.text,
          createdAt: currentNow,
        });
        await ok("copilot.feedback.submit", {
          outputId: item.oid,
          verdict: item.verdict,
          ...(item.verdict === "bad" ? { reasons: ["out_of_date"], note: "Still quoting old $50 price list" } : {}),
        }, item.actor);
      }

      // Verify strictly ONE deduplicated P2 `copilot.feedback.spike` attention item for Ada,
      // carrying ONLY the BP54 content-captured Sales output ID and NEVER uncaptured Engineering outputs!
      const adaAttention = await ok<{ items: { kind: string; level: string; title: string; body?: string; secondLevelLinks?: { href: string }[] }[] }>(
        "notifications.attention.list",
        { limit: 100 },
        ada,
      );
      const spikeItems = adaAttention.items.filter((it) => it.kind === "copilot.feedback.spike");
      assert.equal(spikeItems.length, 1, `Expected strictly ONE deduplicated P2 feedback spike item, found ${spikeItems.length}`);
      assert.equal(spikeItems[0]!.level, "P2");
      const spikeJson = JSON.stringify(spikeItems[0]);
      assert.ok(spikeJson.includes("price-rec-carol-captured"), "Spike alert must attach content-captured Sales output example");
      assert.ok(!spikeJson.includes("price-rec-dave-uncaptured"), "Spike alert must NOT leak uncaptured Engineering output ID");
      assert.ok(!spikeJson.includes("Engineering SECRET"), "Spike alert must NOT leak uncaptured Engineering text");

      // Verify Part U knowledge-before-models review raised deduplicated P2 `knowledge.source.review`
      // for Ada: 1 in baseline week + strictly 1 deduplicated across all 3 recent-week `out_of_date` reports = 2 total!
      const sourceReviewItems = adaAttention.items.filter((it) => it.kind === "knowledge.source.review");
      assert.equal(
        sourceReviewItems.length,
        2,
        `Expected 2 deduplicated P2 knowledge.source.review items (1 baseline week + 1 deduplicated for all 3 recent-week reports), found ${sourceReviewItems.length}`,
      );
      assert.ok(sourceReviewItems.every((it) => it.level === "P2"), "All knowledge.source.review items must be P2");

      // =========================================================================
      // 5. Multi-Channel Parity (X.3): Slack `reaction_added` + Interactive `block_actions`
      //    + MCP `tools/call` + HTTP + Real CLI (`apps/cli/src/main.ts`)
      // =========================================================================
      const createdSlack = await ok<{ installation: { id: string; requestUrl: string } }>(chatPlatformCapabilities.create.id, {
        platform: "slack",
        installation: mention.team_id,
        appName: "BP69 Workspace Bot",
      }, ada);
      const slackInst = createdSlack.installation;
      const slackCfg = await ok<{ state: string; botUserId: string }>(chatPlatformCapabilities.update.id, {
        id: slackInst.id,
        credentials: { botToken: BOT_TOKEN, signingSecret: testSecret },
      }, ada);
      assert.equal(slackCfg.state, "active");
      assert.equal(slackCfg.botUserId, "U0BP69BOT");

      const slackTs = () => String(Math.floor(Date.now() / 1000));
      const slackPath = new URL(slackInst.requestUrl).pathname;

      // Link Carol as Slack speaker "carol-slack" via AGP-060 mention + link confirmation.
      const linkMentionBody = JSON.stringify({
        ...mention,
        event_id: "EvBP69LinkCarol",
        event: { ...mention.event, user: "carol-slack", text: "<@U0BP69BOT> hello" },
      });
      const linkMentionRes = await ws.call("POST", slackPath, linkMentionBody, {
        "content-type": "application/json",
        ...(signed(linkMentionBody, slackTs()).headers as Headers),
      });
      assert.equal(linkMentionRes.status, 200);
      const linkToken = await until(async () => slackInvitations.get("carol-slack"), "Slack private link invitation for Carol");
      const preview = await ws.call("POST", routes.platformLinkRequest, { token: linkToken }, carol);
      assert.equal(preview.status, 200);
      const confirmed = await ws.call("POST", routes.platformLinkConfirm, {
        token: linkToken,
        selected: [{ index: 0, duration: "P7D" }],
      }, { ...carol, "if-match": String(preview.headers.etag) });
      assert.equal(confirmed.status, 204);

      // Register two linked Slack AI outputs (matching chat_platform_output_links written on AI Slack replies).
      await ws.database.aiFeedback.putOutput({
        workspace: "default",
        outputId: "slack-out-1",
        outputKind: "chat_platform_reply",
        app: "copilot",
        useId: "copilot.chat",
        knowledgeSources: [],
        recipientUserId: "carol",
        createdAt: currentNow,
      });
      await ws.database.aiFeedback.putChatPlatformLink({
        workspace: "default",
        installationId: slackInst.id,
        conversation: mention.event.channel,
        platformMessageId: "1800000001.0001",
        outputId: "slack-out-1",
        outputKind: "chat_platform_reply",
        createdAt: currentNow,
      });
      await ws.database.aiFeedback.putOutput({
        workspace: "default",
        outputId: "slack-out-2",
        outputKind: "chat_platform_reply",
        app: "copilot",
        useId: "copilot.chat",
        knowledgeSources: [],
        recipientUserId: "carol",
        createdAt: currentNow,
      });
      await ws.database.aiFeedback.putChatPlatformLink({
        workspace: "default",
        installationId: slackInst.id,
        conversation: mention.event.channel,
        platformMessageId: "1800000001.0002",
        outputId: "slack-out-2",
        outputKind: "chat_platform_reply",
        createdAt: currentNow,
      });

      // 5a. Signed Slack Events API `reaction_added` (-1) from linked Carol -> recorded!
      const reactBody = JSON.stringify({
        type: "event_callback",
        team_id: mention.team_id,
        event_id: "EvBP69ReactBad",
        is_ext_shared_channel: false,
        event: {
          type: "reaction_added",
          user: "carol-slack",
          reaction: "-1",
          item: { type: "message", channel: mention.event.channel, ts: "1800000001.0001" },
          event_ts: "1800000002.0001",
        },
      });
      const reactRes = await ws.call("POST", slackPath, reactBody, {
        "content-type": "application/json",
        ...(signed(reactBody, slackTs()).headers as Headers),
      });
      assert.equal(reactRes.status, 200);

      // Unlinked Slack speaker sending reaction_added -> MUST be ignored (AGP-060)!
      const strangerReactBody = JSON.stringify({
        type: "event_callback",
        team_id: mention.team_id,
        event_id: "EvBP69ReactStranger",
        is_ext_shared_channel: false,
        event: {
          type: "reaction_added",
          user: "unlinked-stranger",
          reaction: "-1",
          item: { type: "message", channel: mention.event.channel, ts: "1800000001.0001" },
          event_ts: "1800000002.0002",
        },
      });
      const strangerRes = await ws.call("POST", slackPath, strangerReactBody, {
        "content-type": "application/json",
        ...(signed(strangerReactBody, slackTs()).headers as Headers),
      });
      assert.equal(strangerRes.status, 200);

      // 5b. Signed Slack Interactive `block_actions` (application/x-www-form-urlencoded `payload=...`) -> recorded!
      const interactivePayload = JSON.stringify({
        type: "block_actions",
        trigger_id: "trig-bp69-good-1",
        team: { id: mention.team_id },
        user: { id: "carol-slack", team_id: mention.team_id },
        channel: { id: mention.event.channel },
        message: { ts: "1800000001.0002" },
        actions: [{ block_id: "ow_feedback", action_id: "ow_feedback_good", value: "good", action_ts: "1800000003.0001" }],
      });
      const interactiveBody = new URLSearchParams({ payload: interactivePayload }).toString();
      const interactiveRes = await ws.call("POST", slackPath, interactiveBody, {
        "content-type": "application/x-www-form-urlencoded",
        ...(signed(interactiveBody, slackTs()).headers as Headers),
      });
      assert.equal(interactiveRes.status, 200);

      const slackRows = await ws.database.aiFeedback.listFeedback("default", { userId: "carol", explicitOnly: true, limit: 100 });
      const reactRow = slackRows.find((r) => r.outputId === "slack-out-1");
      const buttonRow = slackRows.find((r) => r.outputId === "slack-out-2");
      assert.ok(reactRow && reactRow.verdict === "bad" && reactRow.channel === "slack", "Slack reaction_added must record feedback for linked Carol");
      assert.ok(buttonRow && buttonRow.verdict === "good" && buttonRow.channel === "slack", "Slack interactive block_actions must record feedback for linked Carol");
      const allSlackOut1 = await ws.database.aiFeedback.listFeedback("default", { outputId: "slack-out-1", explicitOnly: true });
      assert.equal(allSlackOut1.length, 1, "Unlinked Slack speaker must not create any feedback row");

      // 5c. MCP `tools/call` (`copilot_feedback_submit`)
      const mcpSubmit = await ws.mcp("tools/call", {
        name: "copilot_feedback_submit",
        arguments: { outputId: "mcp-out-1", verdict: "bad", reasons: ["tone_or_style"], note: "Too verbose over MCP" },
      }, carolMcp);
      assert.equal(mcpSubmit.status, 200);
      assert.ok(!mcpSubmit.body.result.isError, JSON.stringify(mcpSubmit.body.result));
      const mcpRecord = JSON.parse(mcpSubmit.body.result.content[0].text) as FeedbackRecord;
      assert.equal(mcpRecord.channel, "mcp");
      assert.equal(mcpRecord.outputId, "mcp-out-1");

      // 5d. HTTP `POST /workspace-api/capabilities/copilot.feedback.submit`
      const httpRecord = await ok<FeedbackRecord>("copilot.feedback.submit", {
        outputId: "http-out-1",
        verdict: "good",
      }, carol);
      assert.equal(httpRecord.channel, "page");

      // 5e. Real CLI (`apps/cli/src/main.ts`) dispatch against listening server
      const cliEnv = makeCliConfig(
        t,
        listenUrl,
        {
          clientId: carolApp.client,
          accessToken: carolApp.tokens.access_token as string,
          refreshToken: carolApp.tokens.refresh_token as string,
          scope: "read write",
        },
        Math.max(Date.now(), currentNow) + longSessionMs,
      );
      const cliRes = await runCli(
        ["copilot", "feedback", "submit", "--output-id", "cli-out-1", "--verdict", "good", "--json"],
        cliEnv,
      );
      assert.equal(cliRes.code, 0, `Real CLI feedback submit failed (${cliRes.code}): ${cliRes.stderr}`);
      const cliRecord = JSON.parse(cliRes.stdout) as FeedbackRecord;
      assert.equal(cliRecord.outputId, "cli-out-1");
      assert.equal(cliRecord.verdict, "good");
      assert.equal(cliRecord.channel, "cli");

      // Verify `copilot.feedback.submitted` events emitted for every channel!
      for (const expectedOut of ["slack-out-1", "slack-out-2", "mcp-out-1", "http-out-1", "cli-out-1"]) {
        await until(
          async () => observedEvents.some((ev) => ev.type === "copilot.feedback.submitted" && (ev.data as { outputId?: string }).outputId === expectedOut),
          `copilot.feedback.submitted event for ${expectedOut}`,
        );
      }

      // =========================================================================
      // 6. S.1 Privacy (X.6): SmallTeam (4 < 5) suppressed + Support (5) complementarily suppressed
      // =========================================================================
      const bobFb = await ok<FeedbackRecord>("copilot.feedback.submit", {
        outputId: "smallteam-out-1",
        verdict: "bad",
        reasons: ["inaccurate"],
      }, bob);
      await ok<FeedbackRecord>("copilot.feedback.submit", {
        outputId: "support-out-1",
        verdict: "good",
      }, sup1);

      // Direct department filter on SmallTeam (4 < 5) -> suppressed over HTTP AND MCP, with empty breakdown arrays!
      const smallStatsHttp = await ok<FeedbackStats>("copilot.feedback.stats", { departmentId: smallTeam.id }, ada);
      assert.equal(smallStatsHttp.overall.suppressed, true);
      assert.equal(smallStatsHttp.overall.badRate, null);
      assert.equal(smallStatsHttp.overall.totalCount, null);
      assert.equal(smallStatsHttp.overall.goodCount, null);
      assert.equal(smallStatsHttp.overall.badCount, null);
      assert.deepEqual(smallStatsHttp.byTask, [], "Suppressed overall must never leak byTask keys");
      assert.deepEqual(smallStatsHttp.byRelease, [], "Suppressed overall must never leak byRelease keys");
      assert.deepEqual(smallStatsHttp.bySkill, [], "Suppressed overall must never leak bySkill keys");
      assert.deepEqual(smallStatsHttp.byDepartment, [], "Suppressed overall must never leak byDepartment keys");
      assert.deepEqual(smallStatsHttp.byFeedbackRequest, [], "Suppressed overall must never leak byFeedbackRequest keys");

      const smallStatsMcpRes = await ws.mcp("tools/call", {
        name: "copilot_feedback_stats",
        arguments: { departmentId: smallTeam.id },
      }, adaMcp);
      assert.equal(smallStatsMcpRes.status, 200);
      assert.ok(!smallStatsMcpRes.body.result.isError, JSON.stringify(smallStatsMcpRes.body.result));
      const smallStatsMcp = JSON.parse(smallStatsMcpRes.body.result.content[0].text) as FeedbackStats;
      assert.equal(smallStatsMcp.overall.suppressed, true);
      assert.equal(smallStatsMcp.overall.badRate, null);

      // Org-wide department breakdown -> SmallTeam (4) suppressed AND Support (5) complementarily suppressed;
      // Sales (6) and Engineering (7) remain visible!
      const orgStats = await ok<FeedbackStats>("copilot.feedback.stats", {}, ada);
      const deptRow = (id: string) => orgStats.byDepartment.find((d) => d.key === id);
      assert.equal(deptRow(smallTeam.id)?.suppressed, true, "SmallTeam (4 < 5) must be suppressed");
      assert.equal(deptRow(smallTeam.id)?.badRate, null);
      assert.equal(deptRow(support.id)?.suppressed, true, "Support (5) must be complementarily suppressed to protect SmallTeam (4)");
      assert.equal(deptRow(support.id)?.badRate, null);
      assert.equal(deptRow(sales.id)?.suppressed, false, "Sales (6) must remain visible");
      assert.equal(deptRow(eng.id)?.suppressed, false, "Engineering (7) must remain visible");

      // =========================================================================
      // 7. M.5 Rollout Guardrail `maxBadFeedbackRate` Auto-Rollback + `feedbackRequestOffer`
      // =========================================================================
      const rolloutRes = await ok<{
        rollout: ReleaseRolloutRecord;
        feedbackRequestOffer?: { eligible: boolean; targetKind: string; targetId: string; targetDepartments: string[] };
      }>("models.release.rollout", {
        releaseId: passingRel.id,
        mode: "department",
        departmentIds: [sales.id],
        guardrails: { maxBadFeedbackRate: 0.2 },
      }, ada);
      assert.equal(rolloutRes.rollout.status, "active");
      assert.equal(rolloutRes.feedbackRequestOffer?.eligible, true, "Department rollout must offer starting a targeted feedback request");
      assert.equal(rolloutRes.feedbackRequestOffer?.targetKind, "release_rollout");
      assert.equal(rolloutRes.feedbackRequestOffer?.targetId, rolloutRes.rollout.id);
      assert.deepEqual(rolloutRes.feedbackRequestOffer?.targetDepartments, [sales.id]);

      // Submit 2 bad + 1 good (66.7% > 20% guardrail) on outputs tagged with passingRel.id from Sales members.
      currentNow += 60_000;
      for (const [idx, actor, uid, verdict] of [
        [1, carol, "carol", "bad"],
        [2, sa2, "sa2", "bad"],
        [3, sa6, "sa6", "good"],
      ] as const) {
        const oid = `rollout-out-${idx}`;
        await ws.database.aiFeedback.putOutput({
          workspace: "default",
          outputId: oid,
          outputKind: "meeting_minutes",
          app: "minutes",
          useId: "minutes.summary",
          releaseId: passingRel.id,
          knowledgeSources: [],
          recipientUserId: uid,
          createdAt: currentNow,
        });
        await ok("copilot.feedback.submit", {
          outputId: oid,
          verdict,
          ...(verdict === "bad" ? { reasons: ["inaccurate"] } : {}),
        }, actor);
      }

      const guardCheck = await ok<{
        breached: number;
        rollbacks: { rolloutId: string; releaseId: string; reason: string }[];
      }>("models.release.guardrails.check", {
        rolloutId: rolloutRes.rollout.id,
      }, ada);
      assert.equal(guardCheck.breached, 1, "Crossing maxBadFeedbackRate must breach guardrail");
      assert.ok(
        guardCheck.rollbacks.some((r) => r.rolloutId === rolloutRes.rollout.id && r.reason.includes("bad feedback rate")),
        "Breached rollout must be rolled back automatically citing bad feedback rate",
      );
      await until(
        async () => observedEvents.some((ev) => ev.type === "models.release.rolledback" && (ev.data as { rolloutId?: string }).rolloutId === rolloutRes.rollout.id),
        "models.release.rolledback event",
      );

      const postRollbackAtt = await ok<{ items: { kind: string; level: string; body?: string }[] }>("notifications.attention.list", { limit: 100 }, ada);
      assert.ok(
        postRollbackAtt.items.some((it) => it.level === "P0" && JSON.stringify(it).includes("bad feedback rate")),
        "Guardrail rollback must raise a P0 alert citing bad feedback rate",
      );

      // =========================================================================
      // 8. Cross-Dataset Deletion (`copilot.feedback.delete`) & Erasure (`models.learning.erasure.request`)
      // =========================================================================
      // Bob cannot delete Carol's feedback (strict ownership -> 403).
      const crossDel = await ws.capability("copilot.feedback.delete", { id: mcpRecord.id }, bob);
      assert.equal(crossDel.status, 403, "Deleting another person's feedback must be refused with 403");

      // Carol's `copilot.feedback.list` returns strictly Carol's own feedback.
      const carolList = await ok<{ items: FeedbackRecord[] }>("copilot.feedback.list", { limit: 100 }, carol);
      assert.ok(carolList.items.length >= 4);
      assert.ok(carolList.items.every((it) => it.userId === "carol"), "copilot.feedback.list must return strictly caller's own records");

      // Seed a learning release sample referencing `mcpRecord.captureId` so we verify sample cascade deletion too!
      assert.ok(mcpRecord.captureId, "MCP feedback record must carry a linked learning captureId");
      const ds = await ok<{ id: string }>("models.learning.dataset.create", {
        name: "BP69 Feedback Cascade Dataset",
        kinds: ["eval_set"],
        apps: ["copilot"],
      }, ada);
      const builtRel = await ok<{ id: string }>("models.learning.release.build", { datasetId: ds.id }, ada);
      await ws.database.learning.putSample({
        id: "bp69-sample-1",
        workspace: "default",
        releaseId: builtRel.id,
        sampleKind: "eval_set",
        captureId: mcpRecord.captureId,
        sourceApp: "copilot",
        sourceDepartmentId: sales.id,
        captureMode: "content",
        payload: {
          format: "trl_dpo",
          prompt: [{ role: "user", content: "sample prompt" }],
          chosen: [{ role: "assistant", content: "sample answer" }],
          rejected: [{ role: "assistant", content: "old verbose answer" }],
        },
        placeholders: {},
        reviewStatus: "pending",
        createdAt: currentNow,
      });

      const delRes = await ok<{ deleted: boolean; captureDeleted: boolean; samplesRemoved: number }>(
        "copilot.feedback.delete",
        { id: mcpRecord.id },
        carol,
      );
      assert.equal(delRes.deleted, true);
      assert.equal(delRes.captureDeleted, true, "Deleting feedback must delete linked models_learning_captures row");
      assert.ok(delRes.samplesRemoved >= 1, "Deleting feedback must delete linked models_learning_release_samples rows");
      assert.equal(await ws.database.aiFeedback.getFeedback("default", mcpRecord.id), undefined, "Deleted feedback must be gone from ai_feedback");
      assert.equal(await ws.database.learning.getCapture("default", mcpRecord.captureId), undefined, "Linked capture must be gone from models_learning_captures");
      assert.ok(
        !(await ws.database.learning.listSamples("default", builtRel.id)).some((s) => s.captureId === mcpRecord.captureId),
        "Linked sample must be gone from models_learning_release_samples",
      );
      const candAfterDel = await ok<{ candidates: FeedbackEvalCandidate[] }>("copilot.feedback.candidates.list", { state: "offered" }, ada);
      assert.ok(!candAfterDel.candidates.some((c) => c.feedbackId === mcpRecord.id), "Deleted feedback must leave eval candidate list");

      // Learning erasure for Bob purges ALL remaining feedback rows, prompts, output registry rows, and user prefs for Bob!
      await ws.database.aiFeedback.putOutput({
        workspace: "default",
        outputId: "bob-erasure-output-1",
        outputKind: "copilot_answer",
        app: "copilot",
        knowledgeSources: [],
        recipientUserId: "bob",
        createdAt: currentNow,
      });
      await ok("copilot.feedback.preferences.set", { requestsEnabled: false }, bob);
      assert.ok(await ws.database.aiFeedback.getFeedback("default", bobFb.id), "Bob feedback exists before erasure");
      assert.ok(await ws.database.aiFeedback.getOutput("default", "bob-erasure-output-1"), "Bob output registry row exists before erasure");
      assert.ok(await ws.database.aiFeedback.getUserPreferences("default", "bob"), "Bob user prefs exist before erasure");
      await ok("models.learning.erasure.request", { userId: "bob", reason: "BP69 full erasure verification" }, ada);
      assert.equal(
        (await ws.database.aiFeedback.listFeedback("default", { userId: "bob" })).length,
        0,
        "Learning erasure must purge every feedback row for the erased user",
      );
      assert.equal(
        (await ws.database.aiFeedback.listPromptsForUser("default", "bob")).length,
        0,
        "Learning erasure must purge every feedback request prompt for the erased user",
      );
      assert.equal(
        await ws.database.aiFeedback.getOutput("default", "bob-erasure-output-1"),
        undefined,
        "Finding #3: learning erasure must purge ai_output_registry rows owned by the erased user",
      );
      assert.equal(
        await ws.database.aiFeedback.getUserPreferences("default", "bob"),
        undefined,
        "Finding #3: learning erasure must purge ai_feedback_user_prefs for the erased user",
      );

      // =========================================================================
      // 9. X.5 One-Time Aggregate Fix Notification on `models.release.promote`
      //    (Finding #1: strictly aggregate notifiedCount — ZERO reporter IDs leaked!)
      // =========================================================================
      const fixRel1 = (await ok<{ release: AiReleaseRecord }>("models.release.propose", {
        name: "Price List Fix v2",
        description: "Uses updated 2026 price list",
        changes: { prompts: { "skill-pricing": "always cite current 2026 price list" } },
      }, ada)).release;
      const fixReplay1 = await ok<{ replay: ReleaseReplayRecord }>("models.release.replay", { releaseId: fixRel1.id }, ada);
      assert.equal(fixReplay1.replay.passed, true);

      const fixSummary = "Answers about the price list now use the current list.";
      const promote1 = await ok<{
        release: AiReleaseRecord;
        resolvedFeedback?: { notifiedCount: number; resolvedFeedbackCount: number };
      }>("models.release.promote", {
        releaseId: fixRel1.id,
        resolvedFeedback: {
          skillId: "skill-pricing",
          reasons: ["out_of_date"],
          summary: fixSummary,
        },
      }, ada);
      assert.ok(promote1.resolvedFeedback, "Promote with resolvedFeedback must return resolution summary");
      assert.equal("notifiedUsers" in (promote1.resolvedFeedback as Record<string, unknown>), false, "Finding #1: notifiedUsers must NEVER be returned");
      assert.ok(promote1.resolvedFeedback.notifiedCount >= 3, "At least 3 affected reporters (carol, dave, e2) must be notified");
      assert.ok(promote1.resolvedFeedback.resolvedFeedbackCount >= 3);
      const promote1Json = JSON.stringify(promote1.resolvedFeedback);
      assert.ok(!promote1Json.includes("carol") && !promote1Json.includes("dave") && !promote1Json.includes("e2"), "Finding #1: promote response must never expose reporter user IDs");

      // Verify Carol, Dave, and e2 each received strictly ONE aggregate resolution notification without naming each other!
      for (const [label, who] of [["carol", carol], ["dave", dave], ["e2", e2]] as const) {
        const att = await ok<{ items: { kind: string; title?: string; body?: string }[] }>("notifications.attention.list", { limit: 100 }, who);
        const resolved = att.items.filter((it) => it.kind === "copilot.feedback.resolved");
        assert.equal(resolved.length, 1, `${label} must receive strictly ONE aggregate resolution notification`);
        assert.ok(resolved[0]!.body?.includes(fixSummary), `${label}'s resolution notice must carry the aggregate summary`);
        const renderedText = `${resolved[0]!.title ?? ""} ${resolved[0]!.body ?? ""}`;
        for (const other of ["carol", "dave", "e2"].filter((u) => u !== label)) {
          assert.ok(!renderedText.includes(other), `${label}'s resolution notice must never name ${other}`);
        }
      }

      // Promoting a second release with the same filter must NEVER fire a duplicate notification!
      const fixRel2 = (await ok<{ release: AiReleaseRecord }>("models.release.propose", {
        name: "Price List Fix v3",
        description: "Follow-up unrelated prompt polish",
        changes: { prompts: { "skill-pricing": "minor wording polish" } },
      }, ada)).release;
      const fixReplay2 = await ok<{ replay: ReleaseReplayRecord }>("models.release.replay", { releaseId: fixRel2.id }, ada);
      assert.equal(fixReplay2.replay.passed, true);
      const promote2 = await ok<{
        resolvedFeedback?: { notifiedCount: number; resolvedFeedbackCount: number };
      }>("models.release.promote", {
        releaseId: fixRel2.id,
        resolvedFeedback: {
          skillId: "skill-pricing",
          reasons: ["out_of_date"],
          summary: fixSummary,
        },
      }, ada);
      assert.equal(promote2.resolvedFeedback?.notifiedCount ?? 0, 0, "Already-notified feedback must never notify a second time");
      assert.equal(promote2.resolvedFeedback?.resolvedFeedbackCount ?? 0, 0);

      // =========================================================================
      // 10. Round 1 Adversarial Security, Privacy, ACL & Concurrency Regressions
      // =========================================================================

      // Finding #2: Cross-user private AI output IDOR blocked on submit & signal!
      await ws.database.aiFeedback.putOutput({
        workspace: "default",
        outputId: "carol-private-copilot-1",
        outputKind: "copilot_answer",
        app: "copilot",
        useId: "copilot.chat",
        knowledgeSources: [],
        recipientUserId: "carol",
        outputTextRedacted: "Carol confidential salary analysis",
        createdAt: currentNow,
      });
      await ws.database.aiFeedback.putOutput({
        workspace: "default",
        outputId: "carol-private-gem-1",
        outputKind: "gem",
        app: "copilot",
        useId: "copilot.gem",
        knowledgeSources: [],
        recipientUserId: "carol",
        outputTextRedacted: "Carol private Gem answer",
        createdAt: currentNow,
      });
      assert.equal(
        (await ws.capability("copilot.feedback.submit", { outputId: "carol-private-copilot-1", verdict: "bad", reasons: ["inaccurate"] }, dave)).status,
        403,
        "Finding #2: cross-user feedback submit on private copilot_answer must return 403",
      );
      assert.equal(
        (await ws.capability("copilot.feedback.signal", { outputId: "carol-private-gem-1", signal: "copied" }, dave)).status,
        403,
        "Finding #2: cross-user implicit signal on private gem must return 403",
      );
      // Shared Drive document: unshared -> 403; shared read -> allowed, NEVER returns owner's outputSnapshot!
      const carolDoc = await ok<{ id: string }>("drive.folder.create", { name: "Carol Generated Doc" }, carol);
      await ws.database.aiFeedback.putOutput({
        workspace: "default",
        outputId: carolDoc.id,
        outputKind: "generated_doc",
        app: "office",
        useId: "office.generate",
        knowledgeSources: [],
        recipientUserId: "carol",
        outputTextRedacted: "Carol generated doc draft",
        createdAt: currentNow,
      });
      assert.equal(
        (await ws.capability("copilot.feedback.submit", { outputId: carolDoc.id, verdict: "bad", reasons: ["inaccurate"] }, dave)).status,
        403,
        "Finding #2: unshared generated_doc must refuse cross-user feedback with 403",
      );
      await ok("drive.access.grant", { id: carolDoc.id, subject: { kind: "user", id: "dave" }, role: "viewer" }, carol);
      const sharedDocFb = await ok<FeedbackRecord>("copilot.feedback.submit", {
        outputId: carolDoc.id,
        verdict: "good",
      }, dave);
      assert.equal(sharedDocFb.outputSnapshot, undefined, "Finding #2: submit response must never return another user's outputSnapshot");

      // Finding #3: Real Gem runs enforce BP54 content capture OFF (NULL at rest) vs ON (PII redacted!), AND true audience === "private"!
      const daveGem = await ok<{ gem: { id: string } }>("copilot.gem.create", {
        scope: "personal",
        name: "Dave Eng Gem",
        instructions: "Answer concisely.",
      }, dave);
      const daveGemRun = await ok<{ outputId: string }>("copilot.gem.run", {
        id: daveGem.gem.id,
        prompt: "[EMIT_PII] summarize",
      }, dave);
      const daveReg = await ws.database.aiFeedback.getOutput("default", daveGemRun.outputId);
      assert.ok(daveReg, "Gem run must register output in ai_output_registry");
      assert.equal(
        daveReg.outputTextRedacted,
        undefined,
        "Finding #3: Engineering has content capture OFF so output_text_redacted MUST remain NULL at rest",
      );

      const carolGem = await ok<{ gem: { id: string } }>("copilot.gem.create", {
        scope: "personal",
        name: "Carol Sales Gem",
        instructions: "Answer concisely.",
      }, carol);
      const carolGemRun = await ok<{ outputId: string }>("copilot.gem.run", {
        id: carolGem.gem.id,
        prompt: "[EMIT_PII] summarize",
      }, carol);
      const carolReg = await ws.database.aiFeedback.getOutput("default", carolGemRun.outputId);
      assert.ok(carolReg && carolReg.outputTextRedacted, "Sales has content capture ON so redacted output text is retained");
      assert.ok(!carolReg.outputTextRedacted.includes("alice.johnson@northstar.example"), "Finding #3: email must be redacted before persisting in ai_output_registry");
      assert.ok(!carolReg.outputTextRedacted.includes("$9,876"), "Finding #3: money must be redacted before persisting in ai_output_registry");
      assert.ok(!carolReg.outputTextRedacted.includes("INV-2026-9999"), "Finding #3: invoice ID must be redacted before persisting in ai_output_registry");

      const carolGemFb = await ok<FeedbackRecord>("copilot.feedback.submit", {
        outputId: carolGemRun.outputId,
        verdict: "bad",
        reasons: ["tone_or_style"],
      }, carol);
      assert.ok(carolGemFb.captureId);
      const gemCapture = await ws.database.learning.getCapture("default", carolGemFb.captureId);
      assert.equal(gemCapture?.audience, "private", "Finding #3: personal AI feedback capture must retain true audience='private' (never fabricated 'org_wide')");

      // Finding #4: S.1 small-cohort `requestId` & personal `skillId` suppression + personal skill never triggers spike!
      const smallReq = await ok<FeedbackRequest>("copilot.feedbackRequest.create", {
        askerLabel: "IT",
        targetKind: "feature",
        targetId: "copilot",
        targetLabel: "SmallTeam Copilot Check",
        targetDepartments: [smallTeam.id],
        startsAt: currentNow,
        endsAt: currentNow + 2 * DAY_MS,
        maxPerPerson: 2,
      }, ada);
      await ok("copilot.feedback.submit", {
        outputId: "st2-small-req-out",
        verdict: "bad",
        reasons: ["inaccurate"],
        requestId: smallReq.id,
      }, await ws.person("st2", "member", "default", longSessionMs));
      const smallReqStats = await ok<FeedbackStats>("copilot.feedback.stats", { requestId: smallReq.id }, ada);
      assert.equal(smallReqStats.overall.suppressed, true, "Finding #4: stats filtered by 4-person requestId must be suppressed");
      assert.equal(smallReqStats.overall.badRate, null);
      assert.deepEqual(smallReqStats.byFeedbackRequest, [], "Finding #4: suppressed requestId must return empty breakdowns");
      const orgStatsWithSmallReq = await ok<FeedbackStats>("copilot.feedback.stats", {}, ada);
      const smallReqBucket = orgStatsWithSmallReq.byFeedbackRequest.find((b) => b.key === smallReq.id);
      assert.ok(smallReqBucket && smallReqBucket.suppressed === true && smallReqBucket.badRate === null,
        "Finding #4: byFeedbackRequest entry for 4-person SmallTeam request must be suppressed in org-wide stats");
      await ok("copilot.feedbackRequest.stop", { id: smallReq.id }, ada);

      // Personal skill owned by Carol (1 person < 5) must be suppressed in stats AND never emit a spike!
      await ws.database.copilot.putSkill({
        workspace: "default",
        id: "carol-personal-skill-1",
        scope: "personal",
        owner: { id: "carol", name: "Carol" },
        createdAt: currentNow - 10 * DAY_MS,
        updatedAt: currentNow - 10 * DAY_MS,
        text: { name: "Carol Private Skill", description: "Private", instructions: "Private" },
      });
      const spikesBeforePersonal = (await ok<{ items: { kind: string }[] }>("notifications.attention.list", { limit: 100 }, ada))
        .items.filter((it) => it.kind === "copilot.feedback.spike").length;
      const savedNow = currentNow;
      currentNow = savedNow - 8 * DAY_MS;
      for (let i = 1; i <= 2; i++) {
        await ws.database.aiFeedback.putOutput({
          workspace: "default", outputId: `pskill-b-${i}`, outputKind: "copilot_answer", app: "copilot",
          skillId: "carol-personal-skill-1", knowledgeSources: [], recipientUserId: "carol", createdAt: currentNow,
        });
        await ok("copilot.feedback.submit", { outputId: `pskill-b-${i}`, verdict: i === 1 ? "good" : "bad", ...(i === 2 ? { reasons: ["inaccurate"] } : {}) }, carol);
      }
      currentNow = savedNow;
      for (let i = 1; i <= 3; i++) {
        await ws.database.aiFeedback.putOutput({
          workspace: "default", outputId: `pskill-r-${i}`, outputKind: "copilot_answer", app: "copilot",
          skillId: "carol-personal-skill-1", knowledgeSources: [], recipientUserId: "carol", createdAt: currentNow,
        });
        await ok("copilot.feedback.submit", { outputId: `pskill-r-${i}`, verdict: "bad", reasons: ["inaccurate"] }, carol);
      }
      const pSkillStats = await ok<FeedbackStats>("copilot.feedback.stats", { skillId: "carol-personal-skill-1" }, ada);
      assert.equal(pSkillStats.overall.suppressed, true, "Finding #4: personal skill stats must be suppressed under S.1");
      assert.equal(pSkillStats.overall.badRate, null);
      const spikesAfterPersonal = (await ok<{ items: { kind: string }[] }>("notifications.attention.list", { limit: 100 }, ada))
        .items.filter((it) => it.kind === "copilot.feedback.spike").length;
      assert.equal(spikesAfterPersonal, spikesBeforePersonal, "Finding #4: personal skill must never trigger an org spike alert");

      // Finding #5: Empty target cohort rejected, past endsAt rejected, secondary child dept matches parent target,
      // atomic 1/day concurrency cap, and atomic single expiry event!
      assert.equal(
        (await ws.capability("copilot.feedbackRequest.create", {
          askerLabel: "IT", targetKind: "feature", targetId: "copilot", targetLabel: "Empty Cohort",
          endsAt: currentNow + DAY_MS,
        }, ada)).status,
        400,
        "Finding #5: creating a feedback request with empty targetDepartments & targetGroups must be refused with 400",
      );
      assert.equal(
        (await ws.capability("copilot.feedbackRequest.create", {
          askerLabel: "IT", targetKind: "feature", targetId: "copilot", targetLabel: "Past End",
          targetDepartments: [sales.id], startsAt: currentNow - 2 * DAY_MS, endsAt: currentNow - 1000,
        }, ada)).status,
        400,
        "Finding #5: creating a feedback request with endsAt <= now must be refused with 400",
      );

      // Secondary child-department match: e5 has primary=Engineering, secondary=Sales/West -> matches parent Sales request!
      const salesWest = await ok<{ id: string }>("organization.department.create", { name: "West", parentId: sales.id }, ada);
      await ok("organization.member.departments.set", {
        userId: "e5",
        primaryDepartmentId: eng.id,
        secondaryDepartmentIds: [salesWest.id],
      }, ada);
      const secReq = await ok<FeedbackRequest>("copilot.feedbackRequest.create", {
        askerLabel: "IT",
        targetKind: "feature",
        targetId: "copilot",
        targetLabel: "Sales Tree Rollout",
        targetDepartments: [sales.id],
        startsAt: currentNow,
        endsAt: currentNow + DAY_MS,
        maxPerPerson: 3,
      }, ada);
      const e5Prompt = await ok<{ prompt: FeedbackPromptOffer | null }>("copilot.feedbackRequest.next", {
        outputId: "sec-dept-out-1",
        outputKind: "copilot_answer",
        featureId: "copilot",
      }, e5);
      assert.ok(e5Prompt.prompt && e5Prompt.prompt.requestId === secReq.id, "Finding #5: secondary child-department member must match parent department target");

      // Atomic 1/day concurrency race test on sa6 (3 parallel `next` calls on distinct outputs -> strictly 1 succeeds!).
      const raceResults = await Promise.all([
        ok<{ prompt: FeedbackPromptOffer | null; suppressedReason?: string }>("copilot.feedbackRequest.next", { outputId: "race-out-1", outputKind: "copilot_answer", featureId: "copilot" }, sa6),
        ok<{ prompt: FeedbackPromptOffer | null; suppressedReason?: string }>("copilot.feedbackRequest.next", { outputId: "race-out-2", outputKind: "copilot_answer", featureId: "copilot" }, sa6),
        ok<{ prompt: FeedbackPromptOffer | null; suppressedReason?: string }>("copilot.feedbackRequest.next", { outputId: "race-out-3", outputKind: "copilot_answer", featureId: "copilot" }, sa6),
      ]);
      const claimedCount = raceResults.filter((r) => r.prompt !== null).length;
      assert.equal(claimedCount, 1, `Finding #5: concurrent feedbackRequest.next must enforce atomic 1/day cap (got ${claimedCount} prompts)`);

      // Atomic single expiry event under concurrent expiry triggers!
      currentNow = secReq.endsAt + 10_000;
      const endedBefore = observedEvents.filter((ev) => ev.type === "copilot.feedbackRequest.ended" && (ev.data as { requestId?: string }).requestId === secReq.id).length;
      await Promise.all([
        ok("copilot.feedbackRequest.get", { id: secReq.id }, ada),
        ok("copilot.feedbackRequest.list", {}, ada),
        ok("copilot.feedbackRequest.next", { outputId: "race-exp-out", outputKind: "copilot_answer", featureId: "copilot" }, sa3),
      ]);
      await until(
        async () => observedEvents.some((ev) => ev.type === "copilot.feedbackRequest.ended" && (ev.data as { requestId?: string }).requestId === secReq.id),
        "single copilot.feedbackRequest.ended on concurrent expiry",
      );
      await delay(150);
      const endedAfter = observedEvents.filter((ev) => ev.type === "copilot.feedbackRequest.ended" && (ev.data as { requestId?: string }).requestId === secReq.id).length;
      assert.equal(endedAfter - endedBefore, 1, `Finding #5: concurrent expiry must emit strictly ONE ended event, emitted ${endedAfter - endedBefore}`);

      // Finding #7: `models.budget.manage` holder & department-scoped `models.learning.manage` holder refused (403)!
      const budgetOnlyRole = await ok<{ id: string }>("admin.role.create", {
        name: "Budget Only Admin",
        description: "Only holds models.budget.manage",
        privileges: ["models.budget.manage"],
      }, ada);
      await ok("admin.role.assignment.assign", {
        roleId: budgetOnlyRole.id,
        principalKind: "user",
        principalId: "e3",
        scopeKind: "organization",
      }, ada);
      assert.equal((await ws.capability("copilot.feedback.stats", {}, e3)).status, 403, "Finding #7: models.budget.manage must not grant feedback stats");
      assert.equal((await ws.capability("copilot.feedback.candidates.list", {}, e3)).status, 403, "Finding #7: models.budget.manage must not grant feedback candidates");
      assert.equal((await ws.capability("copilot.feedbackRequest.create", {
        askerLabel: "Budget", targetKind: "feature", targetId: "copilot", targetLabel: "Test",
        targetDepartments: [sales.id], endsAt: currentNow + DAY_MS,
      }, e3)).status, 403, "Finding #7: models.budget.manage must not create feedback requests");

      // Non-administering OAuth delegation for an owner/admin (missing `administer` scope) MUST be refused with 403!
      const adaNonAdminOAuth = (await ws.app("Ada NonAdmin OAuth", ada, "read write")).headers;
      assert.equal(
        (await ws.capability("copilot.feedback.stats", {}, adaNonAdminOAuth)).status,
        403,
        "Finding #7: non-administering OAuth delegation must be refused on feedback stats",
      );
      // Confirm department-scoped assignment of org-only models.learning.manage is also rejected (400).
      const deptLearningRole = await ok<{ id: string }>("admin.role.create", {
        name: "Dept Learning Admin",
        description: "Org-only learning role check",
        privileges: ["models.learning.manage"],
      }, ada);
      assert.equal(
        (await ws.capability("admin.role.assignment.assign", {
          roleId: deptLearningRole.id,
          principalKind: "user",
          principalId: "e4",
          scopeKind: "department",
          scopes: [{ departmentId: eng.id, includeDescendants: true }],
        }, ada)).status,
        400,
        "Finding #7: models.learning.manage cannot be scoped to a department",
      );

      // Finding #8: U.4 ACL in `flagSourceReview` — knowledge admin lacking read access to private source or second conflict side receives ZERO leak!
      const secretPriceDoc = await ok<{ id: string }>("drive.folder.create", { name: "Ada Secret Pricing" }, ada);
      const sharedConflictDoc = await ok<{ id: string }>("drive.folder.create", { name: "Shared Pricing Doc" }, ada);
      await ok("drive.access.grant", { id: sharedConflictDoc.id, subject: { kind: "user", id: "e6" }, role: "viewer" }, ada);
      const knowledgeRole = await ok<{ id: string }>("admin.role.create", {
        name: "Knowledge Reviewer",
        description: "Knowledge admin without access to Ada's private Drive files",
        privileges: ["knowledge.ontology.manage"],
      }, ada);
      await ok("admin.role.assignment.assign", {
        roleId: knowledgeRole.id,
        principalKind: "user",
        principalId: "e6",
        scopeKind: "organization",
      }, ada);
      // Record a 2-fact conflict between sharedConflictDoc (e6 CAN read) and secretPriceDoc (e6 CANNOT read)!
      await ok("knowledge.fact.record", {
        factKey: "Policy:conflict:tier",
        subject: { type: "Topic", id: "policy:conflict", name: "Pricing Conflict" },
        predicate: "tier",
        value: "$500",
        source: { workspace: "default", type: "drive.file", id: sharedConflictDoc.id },
        text: "Shared doc states tier is $500 effective 1 Jan 2026.",
        validFrom: Date.UTC(2026, 0, 1),
        mode: "assert",
      }, ada);
      const conflictRec = await ok<{ conflict?: { id: string } }>("knowledge.fact.record", {
        factKey: "Policy:conflict:tier",
        subject: { type: "Topic", id: "policy:conflict", name: "Pricing Conflict" },
        predicate: "tier",
        value: "$999",
        source: { workspace: "default", type: "drive.file", id: secretPriceDoc.id },
        text: "Secret doc states tier is $999 effective 1 Jan 2026.",
        validFrom: Date.UTC(2026, 0, 1),
        mode: "assert",
      }, ada);
      assert.ok(conflictRec.conflict?.id, "Competing facts on overlapping valid time must raise an open conflict");

      // 8a. Flagging secretPriceDoc directly -> e6 receives ZERO notification!
      await ws.database.aiFeedback.putOutput({
        workspace: "default",
        outputId: "secret-src-out-1",
        outputKind: "copilot_answer",
        app: "copilot",
        useId: "copilot.chat",
        knowledgeSources: [`drive.file:${secretPriceDoc.id}`],
        recipientUserId: "ada",
        createdAt: currentNow,
      });
      await ok("copilot.feedback.submit", {
        outputId: "secret-src-out-1",
        verdict: "bad",
        reasons: ["out_of_date"],
      }, ada);
      const e6AttAfterSecret = await ok<{ items: { kind: string }[] }>("notifications.attention.list", { limit: 100 }, e6);
      assert.equal(
        e6AttAfterSecret.items.filter((it) => it.kind === "knowledge.source.review").length,
        0,
        "Finding #8: knowledge admin without current read access to secretPriceDoc must receive ZERO notification",
      );

      // 8b. Flagging sharedConflictDoc -> e6 may see the shared source review, but MUST NOT leak the unreadable conflict ID or conflict count!
      await ws.database.aiFeedback.putOutput({
        workspace: "default",
        outputId: "shared-src-out-1",
        outputKind: "copilot_answer",
        app: "copilot",
        useId: "copilot.chat",
        knowledgeSources: [`drive.file:${sharedConflictDoc.id}`],
        recipientUserId: "ada",
        createdAt: currentNow,
      });
      await ok("copilot.feedback.submit", {
        outputId: "shared-src-out-1",
        verdict: "bad",
        reasons: ["out_of_date"],
      }, ada);
      const e6AttAfterShared = await ok<{ items: { kind: string; body?: string; resource?: { id: string } }[] }>(
        "notifications.attention.list",
        { limit: 100 },
        e6,
      );
      const e6Review = e6AttAfterShared.items.find((it) => it.kind === "knowledge.source.review");
      assert.ok(e6Review, "e6 has read access to sharedConflictDoc and receives review alert for it");
      assert.notEqual(
        e6Review.resource?.id,
        conflictRec.conflict.id,
        "Finding #8: must NOT leak unreadable 2-fact conflict ID to recipient who can only read one side",
      );
      assert.ok(
        !JSON.stringify(e6Review).includes(conflictRec.conflict.id),
        "Finding #8: unreadable conflict ID must not appear anywhere in e6's review notification",
      );

      // Finding #9: Nonexistent `requestId` refused with 404 on BOTH submit and dismiss!
      assert.equal(
        (await ws.capability("copilot.feedback.submit", { outputId: "req-missing-1", verdict: "good", requestId: "nonexistent-request-id" }, carol)).status,
        404,
        "Finding #9: submit with nonexistent requestId must return 404",
      );
      assert.equal(
        (await ws.capability("copilot.feedbackRequest.dismiss", { requestId: "nonexistent-request-id", outputId: "req-missing-1" }, carol)).status,
        404,
        "Finding #9: dismiss with nonexistent requestId must return 404",
      );

      // Round 2 Critical Regression: Caller-spoofed `channel: "slack"` over HTTP/MCP/signal MUST NOT bypass
      // `chat_platform_reply` ownership, and verified Slack reaction by another member MUST NEVER persist or leak
      // the original recipient's `outputSnapshot` via `copilot.feedback.list`!
      const carolSlackReplyId = "carol-slack-reply-secret";
      await ws.database.aiFeedback.putOutput({
        workspace: "default",
        outputId: carolSlackReplyId,
        outputKind: "chat_platform_reply",
        app: "copilot",
        useId: "copilot.chat",
        knowledgeSources: [],
        recipientUserId: "carol",
        outputTextRedacted: "Carol secret Slack answer",
        createdAt: currentNow,
      });
      await ws.database.aiFeedback.putChatPlatformLink({
        workspace: "default",
        installationId: slackInst.id,
        conversation: mention.event.channel,
        platformMessageId: "1800000099.0001",
        outputId: carolSlackReplyId,
        outputKind: "chat_platform_reply",
        createdAt: currentNow,
      });

      const daveMcp = (await ws.app("Dave BP69 MCP", dave, "read write")).headers;
      assert.equal(
        (await ws.capability("copilot.feedback.submit", {
          outputId: carolSlackReplyId,
          verdict: "bad",
          reasons: ["inaccurate"],
          channel: "slack",
        }, dave)).status,
        403,
        "Round 2: spoofed channel='slack' over HTTP must NOT bypass chat_platform_reply ownership (403)",
      );
      const spoofedMcp = await ws.mcp("tools/call", {
        name: "copilot_feedback_submit",
        arguments: { outputId: carolSlackReplyId, verdict: "bad", reasons: ["inaccurate"], channel: "slack" },
      }, daveMcp);
      assert.equal(spoofedMcp.status, 200);
      assert.equal(
        Boolean(spoofedMcp.body.result?.isError),
        true,
        "Round 2: spoofed channel='slack' over MCP must be refused (isError=true)",
      );
      assert.equal(
        (await ws.capability("copilot.feedback.signal", {
          outputId: carolSlackReplyId,
          signal: "copied",
          channel: "slack",
        }, dave)).status,
        403,
        "Round 2: spoofed channel='slack' on implicit signal must NOT bypass chat_platform_reply ownership (403)",
      );

      // Link sa2 (in Sales, where BP54 content capture IS ON) as Slack speaker "sa2-slack" and react to Carol's thread reply:
      // Verified Slack webhook succeeds, AND `outputSnapshot` is NEVER persisted or returned in `copilot.feedback.list`!
      const linkSa2Mention = JSON.stringify({
        ...mention,
        event_id: "EvBP69LinkSa2",
        event: { ...mention.event, user: "sa2-slack", text: "<@U0BP69BOT> link me" },
      });
      const linkSa2Res = await ws.call("POST", slackPath, linkSa2Mention, {
        "content-type": "application/json",
        ...(signed(linkSa2Mention, slackTs()).headers as Headers),
      });
      assert.equal(linkSa2Res.status, 200);
      const sa2Token = await until(async () => slackInvitations.get("sa2-slack"), "Slack private link invitation for sa2");
      const sa2Preview = await ws.call("POST", routes.platformLinkRequest, { token: sa2Token }, sa2);
      assert.equal(sa2Preview.status, 200);
      const sa2Confirmed = await ws.call("POST", routes.platformLinkConfirm, {
        token: sa2Token,
        selected: [{ index: 0, duration: "P7D" }],
      }, { ...sa2, "if-match": String(sa2Preview.headers.etag) });
      assert.equal(sa2Confirmed.status, 204);

      const sa2ReactBody = JSON.stringify({
        type: "event_callback",
        team_id: mention.team_id,
        event_id: "EvBP69Sa2ReactCarolReply",
        is_ext_shared_channel: false,
        event: {
          type: "reaction_added",
          user: "sa2-slack",
          reaction: "-1",
          item: { type: "message", channel: mention.event.channel, ts: "1800000099.0001" },
          event_ts: "1800000099.0002",
        },
      });
      const sa2ReactRes = await ws.call("POST", slackPath, sa2ReactBody, {
        "content-type": "application/json",
        ...(signed(sa2ReactBody, slackTs()).headers as Headers),
      });
      assert.equal(sa2ReactRes.status, 200);

      const sa2DbRows = await ws.database.aiFeedback.listFeedback("default", { userId: "sa2", outputId: carolSlackReplyId, explicitOnly: true });
      assert.equal(sa2DbRows.length, 1, "Verified Slack reaction from linked sa2 must record feedback");
      assert.equal(sa2DbRows[0]!.channel, "slack");
      assert.equal(sa2DbRows[0]!.outputSnapshot, undefined, "Round 2: cross-user verified Slack feedback must NEVER persist owner's outputSnapshot");

      const sa2List = await ok<{ items: FeedbackRecord[] }>("copilot.feedback.list", { limit: 100 }, sa2);
      const sa2CrossItem = sa2List.items.find((it) => it.outputId === carolSlackReplyId);
      assert.ok(sa2CrossItem, "sa2's own feedback must appear in copilot.feedback.list");
      assert.equal(sa2CrossItem.outputSnapshot, undefined, "Round 2: copilot.feedback.list must NEVER expose another member's outputSnapshot");
      assert.ok(!JSON.stringify(sa2List).includes("Carol secret Slack answer"), "Round 2: owner's reply text must never leak in another user's feedback list");
    });
}
