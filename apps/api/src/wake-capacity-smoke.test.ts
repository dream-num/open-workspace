import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

/*
 * Fast CI smoke test for BP64 Step S.2 (1-minute proactive wake capacity benchmark).
 *
 * Exercises tests/capacity/wake-capacity.ts with a compact 50-person / 5-tick (250 wakes)
 * profile on both SQLite and PostgreSQL so CI continuously guards the zero-model-calls-on-idle
 * invariant and interactive non-starvation without running the multi-minute 1,000-person suite.
 */

const execFileAsync = promisify(execFile);
const scriptPath = resolve(fileURLToPath(new URL("../../../tests/capacity/wake-capacity.ts", import.meta.url)));

interface SmokeResult {
  engine: "sqlite" | "postgres";
  noModel?: boolean;
  people: number;
  ticks: number;
  configuredScheduleInDb: boolean;
  wakes: {
    expected: number;
    completed: number;
    failed: number;
    idleWakes: number;
    idleWakesWithZeroCalls: number;
    activeWakes: number;
    skippedNoModel?: number;
  };
  modelCalls: {
    idleModelCalls: number;
    activeTriageCalls: number;
    activeAutonomousCalls: number;
    interactiveModelCalls: number;
  };
  queueDepth: {
    duePeak: number;
    dueP95: number;
    totalQueuedPeak: number;
    totalQueuedP95: number;
  };
  tickWallMs: {
    p95Ms: number;
    minuteBudgetHeadroomRatio: number;
    wakesPerSec: number;
  };
  interactive: {
    baseline: { p95Ms: number };
    underLoad: { p95Ms: number };
  };
}

interface SmokeReport {
  environment: { nodeVersion: string; postgresVersion?: string };
  results: SmokeResult[];
}

const engines: ("sqlite" | "postgres")[] = ["sqlite", "postgres"];

for (const engine of engines) {
  test(`wake capacity smoke (${engine}): 50 people x 5 one-minute ticks make zero idle model calls`, async () => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--experimental-strip-types",
        scriptPath,
        "--engine", engine,
        "--people", "50",
        "--ticks", "5",
        "--model-ms", "10",
        "--interactive", "10",
        "--interactive-bound-ms", "600",
        "--json", "-",
        "--quiet",
      ],
      { maxBuffer: 4 * 1024 * 1024, env: process.env },
    );

    const report = JSON.parse(stdout) as SmokeReport;
    assert.equal(report.results.length, 1);
    const [result] = report.results;
    assert.equal(result.engine, engine);
    assert.equal(result.people, 50);
    assert.equal(result.ticks, 5);
    assert.equal(result.configuredScheduleInDb, true);
    assert.equal(result.wakes.expected, 250);
    assert.equal(result.wakes.completed, 250);
    assert.equal(result.wakes.failed, 0);
    assert.equal(result.wakes.idleWakesWithZeroCalls, result.wakes.idleWakes);
    assert.ok(result.wakes.idleWakes > 200, `expected >200 idle wakes, got ${result.wakes.idleWakes}`);
    assert.ok(result.wakes.activeWakes >= 5, `expected >=5 active wakes, got ${result.wakes.activeWakes}`);
    // Hard invariant: idle wakes with nothing new MUST call strictly zero models.
    assert.equal(result.modelCalls.idleModelCalls, 0);
    assert.equal(result.modelCalls.activeTriageCalls, result.wakes.activeWakes);
    assert.ok(result.modelCalls.activeAutonomousCalls > 0);
    assert.ok(result.modelCalls.activeAutonomousCalls < result.wakes.activeWakes);
    assert.equal(result.queueDepth.duePeak, 50);
    assert.ok(result.tickWallMs.p95Ms < 60_000);
    assert.ok(result.interactive.underLoad.p95Ms <= result.interactive.baseline.p95Ms + 620);
    if (engine === "postgres") {
      assert.ok(report.environment.postgresVersion, "expected PostgreSQL server version in report");
    }
  });

  test(`wake capacity no-model (${engine}): 50 people x 5 ticks with no model make zero model calls and zero failed tasks (BP70 / Part P.3 + S)`, async () => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--experimental-strip-types",
        scriptPath,
        "--no-model",
        "--engine", engine,
        "--people", "50",
        "--ticks", "5",
        "--json", "-",
        "--quiet",
      ],
      { maxBuffer: 4 * 1024 * 1024, env: process.env },
    );

    const report = JSON.parse(stdout) as SmokeReport;
    assert.equal(report.results.length, 1);
    const [result] = report.results;
    assert.equal(result.engine, engine);
    assert.equal(result.noModel, true);
    assert.equal(result.people, 50);
    assert.equal(result.ticks, 5);
    assert.equal(result.configuredScheduleInDb, true);
    assert.equal(result.wakes.failed, 0);
    assert.equal(result.wakes.completed, result.wakes.expected);
    assert.equal(result.wakes.skippedNoModel, result.wakes.completed);
    assert.equal(result.modelCalls.idleModelCalls, 0);
    assert.equal(result.modelCalls.activeTriageCalls, 0);
    assert.equal(result.modelCalls.activeAutonomousCalls, 0);
    assert.equal(result.modelCalls.interactiveModelCalls, 0);
    assert.ok(result.tickWallMs.p95Ms < 60_000);
  });
}
