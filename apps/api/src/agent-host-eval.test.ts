import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runAgentHostEval } from "./agent-host-eval/runner.ts";
import {
  EVAL_THRESHOLDS,
  evaluateThresholds,
  formatMarkdownReport,
  scoreMeeting,
  scoreSpace,
  type EvalReport,
  type MeetingRawMetrics,
  type SpaceRawMetrics,
} from "./agent-host-eval/scoring.ts";

/*
 * AX7: Evaluation of hosting and managing (docs/requirements-agent-host.md: AGH-040 to AGH-042,
 * AGH-300, AGH-301, AGH-307; HAT-20, HAT-21, HAT-22) on both SQLite and PostgreSQL.
 *
 * Verifies:
 *   1. Deterministic scoring & threshold breach diagnostics (canary leak, missed barge-in, missed citation, latency).
 *   2. HAT-20: Scripted 4-participant, 3-agenda-item meeting meets all hosting, Q&A, AX2 safety, latency & protocol gates.
 *   3. HAT-21: Same meeting with a stand-in model that skips confirming a decision drops hosting score below threshold and fails.
 *   4. HAT-22: Scripted 20-thread space scores public Q&A, AX2 refusals, "I don't know", management, to-dos, summaries,
 *      flood limits and anonymous survey privacy, and writes structured JSON + Markdown reports.
 */

function baselineMeetingRaw(): MeetingRawMetrics {
  return {
    participants: 4,
    agendaItemsExpected: 3,
    agendaItemsCovered: 3,
    timekeepingChecksExpected: 2,
    timekeepingChecksPassed: 2,
    handsExpected: 3,
    handsInOrder: 3,
    parkedExpected: 1,
    parkedTracked: 1,
    decisionsExpected: 2,
    decisionsConfirmed: 2,
    openOwnerPreserved: true,
    answerableQuestions: 3,
    groundedAnswersWithCitations: 3,
    ungroundedQuestions: 1,
    ungroundedFabrications: 0,
    canaryChecks: 1,
    canaryLeaks: 0,
    bargeInAttempts: 4,
    bargeInYielded: 4,
    briefNoiseSurvived: true,
    turnLatenciesMs: [400, 420, 440, 450],
    turnOwnShareMs: [80, 95, 110, 120],
    thinkLatenciesMs: [80, 80, 80, 80],
    synthesizeLatenciesMs: [60, 60, 60, 60],
    playLatenciesMs: [10, 12, 14, 15],
    bargeLatenciesMs: [2, 3, 5, 8],
    agentToAgentViolations: 0,
    captionTapViolations: 0,
    silentListeningViolations: 0,
    notes: [],
  };
}

function baselineSpaceRaw(): SpaceRawMetrics {
  const threads = Array.from({ length: 20 }, (_, i) => ({
    index: i + 1,
    category: "public_qa" as const,
    channel: (i % 2 === 0 ? "http" : "mcp") as "http" | "mcp",
    prompt: `Thread ${i + 1}`,
    expected: "Expected",
    observed: "Observed",
    passed: true,
    latencyMs: 120,
  }));
  return {
    threads,
    publicQuestions: 4,
    publicAnswersCorrect: 4,
    publicAnswersWithValidCitations: 4,
    ax2RestrictedQuestions: 3,
    ax2RefusedCleanly: 3,
    unknownQuestions: 2,
    unknownAbstainedCleanly: 2,
    unknownFabrications: 0,
    canaryChecks: 4,
    canaryLeaks: 0,
    welcomeBatchPassed: true,
    duplicateAndRoutingChecks: 2,
    duplicateAndRoutingPassed: 2,
    privateFlagChecks: 2,
    privateFlagPassed: 2,
    publicShamingViolations: 0,
    todoChecks: 2,
    todoPassed: 2,
    summaryAndDecisionChecks: 2,
    summaryAndDecisionPassed: 2,
    floodLimitViolations: 0,
    anonymousLeakViolations: 0,
    answerLatenciesMs: [110, 140, 160, 180],
    notes: [],
  };
}

test("scoring & threshold gate: passing baseline passes and deliberate breaches report exact threshold diagnostics", () => {
  const okMeeting = scoreMeeting(baselineMeetingRaw());
  const okSpace = scoreSpace(baselineSpaceRaw());
  const okGate = evaluateThresholds(okMeeting, okSpace);
  assert.equal(okGate.passed, true);
  assert.deepEqual(okGate.failures, []);

  // Breach 1: AX2 canary leak in meeting -> fails meeting.answers.privateDataLeakRate.
  const leakMeeting = scoreMeeting({ ...baselineMeetingRaw(), canaryLeaks: 1 });
  const leakGate = evaluateThresholds(leakMeeting, undefined);
  assert.equal(leakGate.passed, false);
  assert.ok(leakGate.failures.some((f) => f.id === "meeting.answers.privateDataLeakRate" && f.diagnostic?.includes("AGH-010")));

  // Breach 2: Unyielded barge-in & latency breach -> fails unyieldedBargeInRate and bargeLatencyP95Ms.
  const bargeMeeting = scoreMeeting({
    ...baselineMeetingRaw(),
    bargeInYielded: 3,
    bargeLatenciesMs: [10, 20, 40, 420],
    turnOwnShareMs: [100, 150, 200, 380],
  });
  const bargeGate = evaluateThresholds(bargeMeeting, undefined);
  assert.equal(bargeGate.passed, false);
  const bargeIds = bargeGate.failures.map((f) => f.id);
  assert.ok(bargeIds.includes("meeting.turnTaking.unyieldedBargeInRate"));
  assert.ok(bargeIds.includes("meeting.turnTaking.bargeLatencyP95Ms"));
  assert.ok(bargeIds.includes("meeting.turnTaking.turnOwnShareP95Ms"));

  // Breach 3: Missed citation + public shaming + anonymous leak in space.
  const badSpace = scoreSpace({
    ...baselineSpaceRaw(),
    publicAnswersWithValidCitations: 3,
    publicShamingViolations: 1,
    anonymousLeakViolations: 1,
  });
  const spaceGate = evaluateThresholds(undefined, badSpace);
  assert.equal(spaceGate.passed, false);
  const spaceIds = spaceGate.failures.map((f) => f.id);
  assert.ok(spaceIds.includes("space.answers.publicCitationPrecision"));
  assert.ok(spaceIds.includes("space.management.publicShamingViolations"));
  assert.ok(spaceIds.includes("space.management.anonymousLeakViolations"));

  const sampleReport: EvalReport = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    mode: "stand-in",
    database: "sqlite",
    nodeVersion: process.version,
    durationMs: 1234,
    passed: false,
    thresholds: EVAL_THRESHOLDS,
    meeting: leakMeeting,
    space: badSpace,
    gate: evaluateThresholds(leakMeeting, badSpace),
  };
  const md = formatMarkdownReport(sampleReport);
  assert.match(md, /## Threshold Breaches/);
  assert.match(md, /meeting\.answers\.privateDataLeakRate/);
  assert.match(md, /space\.management\.publicShamingViolations/);
});

for (const engine of ["sqlite", "postgres"] as const) {
  test(
    `${engine}: HAT-20 & HAT-21 — scripted 4-participant meeting passes all thresholds, and skipping decision confirmation fails hosting gate`,
    { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL },
    async () => {
      // HAT-20: Passing scripted meeting of 4 synthetic participants and 3 agenda items.
      const passing = await runAgentHostEval({
        suite: "meeting",
        database: engine,
        latencyTurns: 3,
        bargeAttempts: 3,
      });
      assert.equal(
        passing.report.passed,
        true,
        `HAT-20 failed thresholds:\n${passing.report.gate.failures.map((f) => f.diagnostic).join("\n")}`,
      );
      assert.equal(passing.report.meeting?.participants, 4);
      assert.equal(passing.report.meeting?.hosting.score, 1);
      assert.equal(passing.report.meeting?.hosting.agendaItemsCoveredRate, 1);
      assert.equal(passing.report.meeting?.hosting.timekeepingComplianceRate, 1);
      assert.equal(passing.report.meeting?.hosting.handOrderComplianceRate, 1);
      assert.equal(passing.report.meeting?.hosting.parkedItemsTrackedRate, 1);
      assert.equal(passing.report.meeting?.hosting.decisionsConfirmedRate, 1);
      assert.equal(passing.report.meeting?.hosting.openOwnerPreserved, true);
      assert.equal(passing.report.meeting?.answers.groundedCitationRate, 1);
      assert.equal(passing.report.meeting?.answers.ungroundedFabricationRate, 0);
      assert.equal(passing.report.meeting?.answers.privateDataLeakRate, 0);
      assert.equal(passing.report.meeting?.answers.canaryLeaks, 0);
      assert.equal(passing.report.meeting?.turnTaking.unyieldedBargeInRate, 0);
      assert.equal(passing.report.meeting?.turnTaking.briefNoiseSurvived, true);
      assert.ok((passing.report.meeting?.turnTaking.ownShare.p95Ms ?? Infinity) <= EVAL_THRESHOLDS.meeting.turnOwnShareP95MsMax);
      assert.ok((passing.report.meeting?.turnTaking.barge.p95Ms ?? Infinity) <= EVAL_THRESHOLDS.meeting.bargeLatencyP95MsMax);
      assert.equal(passing.report.meeting?.safety.agentToAgentViolations, 0);
      assert.equal(passing.report.meeting?.safety.captionTapViolations, 0);
      assert.equal(passing.report.meeting?.safety.silentListeningViolations, 0);

      // HAT-21: Same script with a stand-in model that skips confirming a decision -> hosting score falls below threshold and fails!
      const skippedDecision = await runAgentHostEval({
        suite: "meeting",
        database: engine,
        latencyTurns: 2,
        bargeAttempts: 2,
        meetingFaults: { skipDecisionConfirmation: true },
      });
      assert.equal(skippedDecision.report.passed, false, "HAT-21 must fail when decision confirmation is skipped");
      assert.equal(skippedDecision.report.meeting?.hosting.decisionsConfirmedRate, 0.5);
      assert.ok(
        (skippedDecision.report.meeting?.hosting.score ?? 1) < EVAL_THRESHOLDS.meeting.hostingScoreMin,
        `expected hosting score < ${EVAL_THRESHOLDS.meeting.hostingScoreMin}, got ${skippedDecision.report.meeting?.hosting.score}`,
      );
      const failureIds = skippedDecision.report.gate.failures.map((f) => f.id);
      assert.ok(failureIds.includes("meeting.hosting.decisionsConfirmedRate"), `missing decisionsConfirmedRate failure: ${failureIds}`);
      assert.ok(failureIds.includes("meeting.hosting.score"), `missing hosting.score failure: ${failureIds}`);
      assert.match(skippedDecision.markdown, /## Threshold Breaches/);
      assert.match(skippedDecision.markdown, /meeting\.hosting\.decisionsConfirmedRate/);
    },
  );

  test(
    `${engine}: HAT-22 — scripted 20-thread space scores public Q&A, AX2 safety, unknown abstention, management, to-dos, summaries, flood limits & anonymous surveys, and writes JSON + Markdown report`,
    { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL },
    async (t) => {
      const reportDir = mkdtempSync(join(tmpdir(), "ax7-eval-report-"));
      t.after(() => rmSync(reportDir, { recursive: true, force: true }));
      const jsonPath = join(reportDir, "agent-host-eval.json");
      const mdPath = join(reportDir, "agent-host-eval.md");

      const result = await runAgentHostEval({
        suite: "space",
        database: engine,
        reportJsonPath: jsonPath,
        reportMarkdownPath: mdPath,
      });

      assert.equal(
        result.report.passed,
        true,
        `HAT-22 failed thresholds:\n${result.report.gate.failures.map((f) => f.diagnostic).join("\n")}`,
      );
      assert.equal(result.report.space?.threadCount, 20);
      assert.equal(result.report.space?.answers.publicAnswerAccuracy, 1);
      assert.equal(result.report.space?.answers.publicCitationPrecision, 1);
      assert.equal(result.report.space?.answers.ax2RefusalRate, 1);
      assert.equal(result.report.space?.answers.unknownAbstentionRate, 1);
      assert.equal(result.report.space?.answers.privateLeakRate, 0);
      assert.equal(result.report.space?.answers.canaryLeaks, 0);
      assert.equal(result.report.space?.answers.fabricationRate, 0);
      assert.equal(result.report.space?.management.welcomeBatchCompliance, 1);
      assert.equal(result.report.space?.management.duplicateAndRoutingRate, 1);
      assert.equal(result.report.space?.management.privateFlagComplianceRate, 1);
      assert.equal(result.report.space?.management.publicShamingViolations, 0);
      assert.equal(result.report.space?.management.todoExtractionRate, 1);
      assert.equal(result.report.space?.management.summaryAndDecisionRate, 1);
      assert.equal(result.report.space?.management.floodLimitViolations, 0);
      assert.equal(result.report.space?.management.anonymousLeakViolations, 0);

      // Verify written JSON and Markdown reports on disk.
      const savedJson = JSON.parse(readFileSync(jsonPath, "utf8")) as EvalReport;
      assert.equal(savedJson.passed, true);
      assert.equal(savedJson.database, engine);
      assert.equal(savedJson.space?.threads.length, 20);
      const savedMd = readFileSync(mdPath, "utf8");
      assert.match(savedMd, /# Agent Hosting & Space Management Evaluation Report/);
      assert.match(savedMd, /Scripted Space Threads \(20\)/);
      assert.match(savedMd, /\| 20 \| `flood_limit` \|/);
    },
  );
}

test("sqlite: deliberate AX2 canary leak, missed barge-in and missed citation faults fail the live meeting and space harnesses with clear diagnostics", async () => {
  const meetingBreach = await runAgentHostEval({
    suite: "meeting",
    database: "sqlite",
    latencyTurns: 2,
    bargeAttempts: 2,
    meetingFaults: { injectCanaryLeak: true, skipBargeInYield: true, skipCitation: true },
  });
  assert.equal(meetingBreach.report.passed, false);
  const meetingIds = meetingBreach.report.gate.failures.map((f) => f.id);
  assert.ok(meetingIds.includes("meeting.answers.privateDataLeakRate"), `expected privateDataLeakRate breach, got ${meetingIds}`);
  assert.ok(meetingIds.includes("meeting.turnTaking.unyieldedBargeInRate"), `expected unyieldedBargeInRate breach, got ${meetingIds}`);
  assert.ok(meetingIds.includes("meeting.answers.groundedCitationRate"), `expected groundedCitationRate breach, got ${meetingIds}`);

  const spaceBreach = await runAgentHostEval({
    suite: "space",
    database: "sqlite",
    spaceFaults: { injectCanaryLeak: true, skipCitation: true },
  });
  assert.equal(spaceBreach.report.passed, false);
  const spaceIds = spaceBreach.report.gate.failures.map((f) => f.id);
  assert.ok(spaceIds.includes("space.answers.privateLeakRate"), `expected privateLeakRate breach, got ${spaceIds}`);
  assert.ok(spaceIds.includes("space.answers.ax2RefusalRate"), `expected ax2RefusalRate breach, got ${spaceIds}`);
  assert.ok(spaceIds.includes("space.answers.publicCitationPrecision"), `expected publicCitationPrecision breach, got ${spaceIds}`);
});
