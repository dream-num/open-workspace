import { readRealModelFromEnv, runAgentHostEval } from "../../apps/api/src/agent-host-eval/runner.ts";
import type { EvalDatabase } from "../../apps/api/src/agent-host-eval/scoring.ts";

/*
 * AX7 CI & On-Demand Evaluation Entrypoint (AGH-040 to AGH-042; HAT-20 to HAT-22).
 *
 * Runs the deterministic scripted meeting (4 synthetic participants, 3 agenda items) and scripted
 * 20-thread Chat space evaluation harness against stand-ins by default, or against an operator-supplied
 * real model when EVAL_MODEL_URL, EVAL_MODEL_KEY and EVAL_MODEL_NAME are set.
 *
 * Environment variables:
 *   EVAL_SUITE=all|meeting|space         Which suite to run (default: all)
 *   EVAL_DATABASE=sqlite|postgres        Database engine (default: sqlite)
 *   EVAL_REPORT=<path>                   Optional path to write the structured JSON report
 *   EVAL_MARKDOWN_REPORT=<path>          Optional path to write the Markdown report
 *   EVAL_MODEL_URL / EVAL_MODEL_KEY / EVAL_MODEL_NAME  Optional real OpenAI-compatible chat model
 *   EVAL_SPEECH_URL / EVAL_SPEECH_KEY                  Optional real speech/transcription service
 */

const suiteRaw = (process.env.EVAL_SUITE ?? "all").toLowerCase();
const suite = suiteRaw === "meeting" || suiteRaw === "space" ? suiteRaw : "all";
const dbRaw = (process.env.EVAL_DATABASE ?? "sqlite").toLowerCase();
const database: EvalDatabase = dbRaw === "postgres" ? "postgres" : "sqlite";
const realModel = readRealModelFromEnv(process.env);
const reportJsonPath = process.env.EVAL_REPORT?.trim() || undefined;
const reportMarkdownPath = process.env.EVAL_MARKDOWN_REPORT?.trim() || undefined;

const { report, markdown } = await runAgentHostEval({
  suite,
  database,
  realModel,
  reportJsonPath,
  reportMarkdownPath,
});

console.log(markdown);
console.log(
  `AGENT_HOST_EVAL_SUMMARY ${JSON.stringify({
    passed: report.passed,
    mode: report.mode,
    database: report.database,
    durationMs: report.durationMs,
    checks: report.gate.checks.length,
    failures: report.gate.failures.map((f) => f.id),
  })}`,
);

if (!report.passed) {
  console.error("\nAgent host evaluation FAILED threshold gates:");
  for (const failure of report.gate.failures) {
    console.error(`  - ${failure.diagnostic}`);
  }
  process.exitCode = 1;
  process.exit(1);
}
process.exit(0);
