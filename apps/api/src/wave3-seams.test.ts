import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { aiopsCapabilities, type CorrelateSignalsResult } from "@open-workspace/core/aiops";
import type { AttentionItemView } from "@open-workspace/core/attention";
import { departmentCapabilities } from "@open-workspace/core/departments";
import type { AiReleaseRecord, ReleaseReplayRecord, ReleaseRolloutRecord } from "@open-workspace/core/process-ops";
import { MINIMUM_GROUP_SIZE_SETTING_KEY } from "@open-workspace/core/privacy";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Wave 3 Cross-Package Seam Tests (Batch 46 — BP59 + BP62 + BP63 + BP64):
 * 1. BP63 AIOps incident -> BP62 Unified Attention inbox with declared `admin.incident` kind.
 * 2. BP63 `EMERGENCY_STOP_PORT` -> pauses BP62 automated P0 escalations (`notifications.attention.sweep`),
 *    blocks BP59 `models.release.rollout`, and pauses BP59 `models.learning.proposals.scan`;
 *    lifting Emergency Stop immediately restores normal behavior.
 * 3. BP62 K.9 live aggregate attention metrics (`ATTENTION_METRICS_PORT`) -> BP59 M.5
 *    `models.release.guardrails.check` (WITHOUT explicit `attentionMetrics` input):
 *    - Enforces S.1 `organization.privacy.minimumGroupSize` cohort floor (small cohort suppressed, no leak/false rollback).
 *    - Once cohort >= minimumGroupSize breaches `maxDiscardRate` or `maxAttentionP0PerPersonPerDay`,
 *      auto-rolls back the department rollout in one step and delivers a `models.release.guardrail.breach` P0 attention item.
 */

type Engine = "sqlite" | "postgres";

function dualDb(title: string, exercise: (context: TestContext, engine: Engine, vars: Record<string, string>) => Promise<void>) {
  for (const engine of ["sqlite", "postgres"] as const) {
    test(`${title} (${engine})`, async (context) => {
      const directory = await mkdtemp(join(tmpdir(), "ow-wave3-seams-"));
      const vars: Record<string, string> = {
        WORKSPACE_DATABASE: engine,
        WORKSPACE_DATA: directory,
        WORKSPACE_TESTING: "1",
        WORKSPACE_WORKER: "embedded",
        WORKSPACE_WORKER_INTERVAL: "50",
      };
      let postgres: TestPostgres | undefined;
      try {
        if (engine === "postgres") {
          postgres = await startTestPostgres();
          vars.WORKSPACE_DATABASE_URL = await postgres.database();
        }
        await exercise(context, engine, vars);
      } finally {
        context.after(async () => {
          try { await postgres?.stop(); } finally { removeTestDirectory(directory); }
        });
      }
    });
  }
}

dualDb("Wave 3 seams: AIOps->Attention kind, Emergency Stop across BP62/BP59, and live K.9 attention metrics->M.5 guardrails", async (context, _engine, vars) => {
  const server = await accountsServer(context, vars);
  const ok = async <T = any>(id: string, input: object, who: Headers): Promise<T> => {
    const answer = await server.capability(id, input, who);
    assert.equal(answer.status, 200, `${id} failed (${answer.status}): ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };

  await server.database.accounts.addAdministrator("ada@example.com", Date.now());
  const ada = await server.person("ada", "owner");
  await server.database.accounts.claimAdministrator("ada@example.com", "ada");
  // BP93: Enable `ai.operations` (default OFF) before exercising release rollout & guardrail capabilities.
  await ok("admin.featureSuites.set", { suiteId: "ai.operations", enabled: true }, ada);

  // Lower minimumGroupSize to the S.1 hard floor (5) so 5 department members form a valid cohort.
  await ok("admin.setting.change", {
    key: MINIMUM_GROUP_SIZE_SETTING_KEY,
    value: 5,
    expectedVersion: 0,
  }, ada);

  // Owner Decision A2: allowP0OutsideHours defaults to false; opt Ada in so P0 escalation test is independent of UTC wall clock.
  const defaultPrefs = await ok<{ allowP0OutsideHours: boolean }>("notifications.attention.preferences.get", {}, ada);
  assert.equal(defaultPrefs.allowP0OutsideHours, false);
  await ok("notifications.attention.preferences.update", { allowP0OutsideHours: true }, ada);

  // -------------------------------------------------------------------------
  // Seam 1: BP63 AIOps incident -> BP62 Attention Inbox (`admin.incident`)
  // -------------------------------------------------------------------------
  const correlated = await ok<CorrelateSignalsResult>(aiopsCapabilities.incidentCorrelate.id, {
    signals: [{
      kind: "mail.bounce.spike",
      component: "mail",
      title: "Outbound mail bounce spike",
      severity: "p0",
      source: "alert-center",
    }],
  }, ada);
  assert.equal(correlated.created, true);
  assert.ok(correlated.notifiedUserIds.includes("ada"));

  const adaAttention = await ok<{ items: AttentionItemView[] }>("notifications.attention.list", {
    status: "todo",
    kind: "admin.incident",
  }, ada);
  const incidentAttention = adaAttention.items.find((item) => item.resource?.id === correlated.incident.id);
  assert.ok(incidentAttention, "Opening an AIOps incident must emit a structured admin.incident attention item");
  assert.equal(incidentAttention.level, "P0");
  assert.equal(incidentAttention.decision, true);

  // -------------------------------------------------------------------------
  // Seam 2: BP63 Emergency Stop pauses BP62 escalations & BP59 rollouts/scans
  // -------------------------------------------------------------------------
  // Age the real P0 AIOps incident attention item 45 minutes in the past (past default 30m P0 escalation period).
  const p0Id = incidentAttention.id;
  const storedP0 = await server.database.notifications.getAttentionItem("default", p0Id);
  assert.ok(storedP0);
  await server.database.notifications.putAttentionItem({
    ...storedP0,
    createdAt: Date.now() - 45 * 60_000,
    updatedAt: Date.now() - 45 * 60_000,
  });

  // Prepare a replay-passed AI release candidate for BP59 rollout testing (requires a configured model connection, BP70 / Part P.3).
  await ok("models.connection.create", {
    preset: "self-hosted",
    name: "Seam Stub",
    address: "http://127.0.0.1:1/v1",
    models: ["stub-chat"],
    private: true,
  }, ada);
  const dept = await ok<{ id: string }>(departmentCapabilities.create.id, { name: "PilotOps" }, ada);
  const relRes = await ok<{ release: AiReleaseRecord }>("models.release.propose", {
    name: "Seam Release v1",
    description: "Candidate release verifying Emergency Stop and live K.9 attention guardrails",
  }, ada);
  const replay = await ok<{ replay: ReleaseReplayRecord }>("models.release.replay", {
    releaseId: relRes.release.id,
  }, ada);
  assert.equal(replay.replay.passed, true);

  // Activate organization-wide Emergency Stop!
  await ok(aiopsCapabilities.emergencyStopActivate.id, { reason: "Integration seam drill" }, ada);

  // 2a. BP62: automated P0 escalation sweep MUST NOT fire while Emergency Stop is active.
  const pausedSweep = await ok<{ repushed: number; escalatedToDelegate: number }>("notifications.attention.sweep", {}, ada);
  assert.equal(pausedSweep.repushed, 0, "Emergency Stop must pause automated P0 phone re-push escalations");
  assert.equal(pausedSweep.escalatedToDelegate, 0, "Emergency Stop must pause automated P0 delegate escalations");

  // 2b. BP59: starting a new AI release rollout OR promoting a release MUST be refused (409 conflict) while Emergency Stop is active (S3-M2).
  const blockedRollout = await server.capability("models.release.rollout", {
    releaseId: relRes.release.id,
    mode: "department",
    departmentIds: [dept.id],
    guardrails: { maxDiscardRate: 0.4, maxAttentionP0PerPersonPerDay: 2 },
  }, ada);
  assert.equal(blockedRollout.status, 409, `Expected 409 while Emergency Stop active, got ${blockedRollout.status}`);

  const blockedPromote = await server.capability("models.release.promote", {
    releaseId: relRes.release.id,
  }, ada);
  assert.equal(blockedPromote.status, 409, `Expected 409 on models.release.promote while Emergency Stop active, got ${blockedPromote.status}`);

  // 2c. BP59: automated learning proposals scan pauses cleanly without creating proposals.
  const pausedScan = await ok<{ created: unknown[]; proposals: unknown[] }>("models.learning.proposals.scan", {
    targetScope: "personal",
  }, ada);
  assert.equal(pausedScan.created.length, 0);

  // Lift Emergency Stop -> both BP62 escalation and BP59 rollout resume immediately!
  await ok(aiopsCapabilities.emergencyStopLift.id, {}, ada);

  const resumedSweep = await ok<{ repushed: number; escalatedToDelegate: number }>("notifications.attention.sweep", {}, ada);
  assert.ok(resumedSweep.repushed >= 1, `Expected P0 escalation to resume after lifting Emergency Stop, got ${JSON.stringify(resumedSweep)}`);

  const rolloutRes = await ok<{ rollout: ReleaseRolloutRecord; release: AiReleaseRecord }>("models.release.rollout", {
    releaseId: relRes.release.id,
    mode: "department",
    departmentIds: [dept.id],
    guardrails: { maxDiscardRate: 0.4, maxAttentionP0PerPersonPerDay: 0.5 },
  }, ada);
  assert.equal(rolloutRes.rollout.status, "active");

  // -------------------------------------------------------------------------
  // Seam 3: BP62 K.9 Live Attention Metrics -> BP59 M.5 Guardrails (with S.1)
  // -------------------------------------------------------------------------
  // Create 5 department members (`m1`..`m5`) so we can test S.1 suppression first (<5) and then breach (>=5).
  const members: { id: string; headers: Headers }[] = [];
  for (let i = 1; i <= 5; i++) {
    const id = `pilot${i}`;
    const headers = await server.person(id, "member");
    await ok("organization.member.departments.set", { userId: id, primaryDepartmentId: dept.id }, ada);
    members.push({ id, headers });
  }

  // First 3 members (< minimumGroupSize 5) receive a P0 item and dismiss it (100% discard rate in 3-person cohort).
  for (const m of members.slice(0, 3)) {
    const created = await ok<{ ids: string[] }>("notifications.attention.create", {
      recipients: [m.id],
      kind: "notifications.notice",
      level: "P0",
      title: `Pilot noisy alert for ${m.id}`,
      decision: false,
    }, ada);
    await ok("notifications.attention.dismiss", { id: created.ids[0]! }, m.headers);
  }

  // Call guardrails.check WITHOUT explicit attentionMetrics -> cohort has only 3 users (< S.1 floor 5),
  // so ATTENTION_METRICS_PORT MUST suppress the cohort and NOT breach/leak small-group discard rate!
  const smallCohortCheck = await ok<{ checked: number; breached: number; rollbacks: unknown[] }>("models.release.guardrails.check", {
    rolloutId: rolloutRes.rollout.id,
  }, ada);
  assert.equal(smallCohortCheck.checked, 1);
  assert.equal(smallCohortCheck.breached, 0, "S.1 cohort floor must suppress <5-person attention cohort in guardrail check");

  // Now remaining 2 members (total 5 >= minimumGroupSize) also receive and dismiss a P0 item -> 100% discard rate & 1.0 P0/person/day!
  for (const m of members.slice(3)) {
    const created = await ok<{ ids: string[] }>("notifications.attention.create", {
      recipients: [m.id],
      kind: "notifications.notice",
      level: "P0",
      title: `Pilot noisy alert for ${m.id}`,
      decision: false,
    }, ada);
    await ok("notifications.attention.dismiss", { id: created.ids[0]! }, m.headers);
  }

  // Call guardrails.check WITHOUT explicit attentionMetrics -> MUST read live K.9 attention metrics via ATTENTION_METRICS_PORT,
  // detect the breach, roll back in one step, and deliver a `models.release.guardrail.breach` P0 attention item to Ada!
  const breachCheck = await ok<{
    checked: number;
    breached: number;
    rollbacks: { rolloutId: string; releaseId: string; reason: string; p0Notified: string[] }[];
  }>("models.release.guardrails.check", {
    rolloutId: rolloutRes.rollout.id,
  }, ada);
  assert.equal(breachCheck.checked, 1);
  assert.equal(breachCheck.breached, 1, "Live K.9 attention metrics breaching guardrail must trigger automatic 1-step rollback");
  assert.equal(breachCheck.rollbacks[0]!.rolloutId, rolloutRes.rollout.id);
  assert.match(breachCheck.rollbacks[0]!.reason, /P0 rate|discard rate/i);
  assert.ok(breachCheck.rollbacks[0]!.p0Notified.includes("ada"));

  const breachAttention = await ok<{ items: AttentionItemView[] }>("notifications.attention.list", {
    status: "all",
    kind: "models.release.guardrail.breach",
  }, ada);
  assert.ok(
    breachAttention.items.some((item) => item.resource?.id === relRes.release.id && item.level === "P0"),
    "Guardrail auto-rollback must deliver a P0 models.release.guardrail.breach attention item to the initiating admin",
  );
  const tasks = await ok<{ items: AttentionItemView[] }>("notifications.attention.list", {
    status: "todo",
    kind: "models.release.guardrail.breach",
  }, ada);
  assert.equal(tasks.items.length, 0, "An automatic rollback needs no further decision from the admin");
});
