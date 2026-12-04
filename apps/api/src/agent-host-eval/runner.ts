import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { runMeetingEval, type MeetingEvalFaults, type RealModelConfig } from "./meeting.ts";
import {
  EVAL_THRESHOLDS,
  evaluateThresholds,
  formatMarkdownReport,
  type EvalDatabase,
  type EvalMode,
  type EvalReport,
  type EvalThresholds,
} from "./scoring.ts";
import { runSpaceEval, type SpaceEvalFaults } from "./space.ts";

/*
 * AX7 Unified Evaluation Runner (AGH-040 to AGH-042; HAT-20 to HAT-22).
 *
 * Runs scripted meeting and/or space evaluations, evaluates all scores against EVAL_THRESHOLDS,
 * and writes structured JSON and Markdown reports on demand.
 */

export interface AgentHostEvalOptions {
  suite?: "all" | "meeting" | "space";
  database?: EvalDatabase;
  realModel?: RealModelConfig;
  thresholds?: EvalThresholds;
  meetingFaults?: MeetingEvalFaults;
  spaceFaults?: SpaceEvalFaults;
  latencyTurns?: number;
  bargeAttempts?: number;
  reportJsonPath?: string;
  reportMarkdownPath?: string;
}

function currentCommit(): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

export function readRealModelFromEnv(env: NodeJS.ProcessEnv = process.env): RealModelConfig | undefined {
  const chatUrl = env.EVAL_MODEL_URL?.trim();
  const chatKey = env.EVAL_MODEL_KEY?.trim();
  const chatModel = env.EVAL_MODEL_NAME?.trim();
  if (!chatUrl || !chatKey || !chatModel) return undefined;
  return {
    chatUrl,
    chatKey,
    chatModel,
    ...(env.EVAL_FAST_MODEL_NAME?.trim() ? { fastModel: env.EVAL_FAST_MODEL_NAME.trim() } : {}),
    ...(env.EVAL_SPEECH_URL?.trim() ? { speechUrl: env.EVAL_SPEECH_URL.trim() } : {}),
    ...(env.EVAL_SPEECH_KEY?.trim() ? { speechKey: env.EVAL_SPEECH_KEY.trim() } : {}),
    ...(env.EVAL_TRANSCRIPTION_MODEL?.trim() ? { transcriptionModel: env.EVAL_TRANSCRIPTION_MODEL.trim() } : {}),
    ...(env.EVAL_SPEECH_MODEL?.trim() ? { speechModel: env.EVAL_SPEECH_MODEL.trim() } : {}),
  };
}

export async function runAgentHostEval(options: AgentHostEvalOptions = {}): Promise<{ report: EvalReport; markdown: string }> {
  const suite = options.suite ?? "all";
  const database: EvalDatabase = options.database ?? "sqlite";
  const thresholds = options.thresholds ?? EVAL_THRESHOLDS;
  const mode: EvalMode = options.realModel ? "real-model" : "stand-in";
  const started = performance.now();

  const meeting = suite === "all" || suite === "meeting"
    ? await runMeetingEval({
        database,
        realModel: options.realModel,
        faults: options.meetingFaults,
        latencyTurns: options.latencyTurns,
        bargeAttempts: options.bargeAttempts,
      })
    : undefined;

  const space = suite === "all" || suite === "space"
    ? await runSpaceEval({
        database,
        faults: options.spaceFaults,
      })
    : undefined;

  const gate = evaluateThresholds(meeting, space, thresholds);
  const report: EvalReport = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    mode,
    database,
    nodeVersion: process.version,
    commit: currentCommit(),
    durationMs: Math.round(performance.now() - started),
    passed: gate.passed,
    thresholds,
    ...(meeting ? { meeting } : {}),
    ...(space ? { space } : {}),
    gate,
  };

  const markdown = formatMarkdownReport(report);

  if (options.reportJsonPath) {
    mkdirSync(dirname(options.reportJsonPath), { recursive: true });
    writeFileSync(options.reportJsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  if (options.reportMarkdownPath) {
    mkdirSync(dirname(options.reportMarkdownPath), { recursive: true });
    writeFileSync(options.reportMarkdownPath, markdown, "utf8");
  }

  return { report, markdown };
}
