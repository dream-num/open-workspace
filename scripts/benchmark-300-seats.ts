#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  DEFAULT_BENCHMARK_OPTIONS,
  formatBenchmarkMarkdown,
  run300SeatBenchmark,
  type BenchmarkEngine,
  type BenchmarkResult,
} from "../apps/api/src/benchmark-300-seats.ts";

/*
 * CLI runner for the BP46 300-seat single-machine benchmark (`pnpm bench:300`).
 *
 * Examples:
 *   pnpm bench:300
 *   pnpm bench:300 --engine sqlite --concurrency 40 --rounds 25
 *   WORKSPACE_TEST_DATABASE_URL="postgres://workspace:workspace@127.0.0.1:5432/postgres" pnpm bench:300 --engine both --json reports/bench.json --markdown reports/bench.md
 */

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : undefined;
}

const args = process.argv.slice(2);
const engineArg = (argValue(args, "--engine") ?? (process.env.WORKSPACE_TEST_DATABASE_URL || process.env.WORKSPACE_DATABASE_URL ? "both" : "sqlite")) as BenchmarkEngine | "both";
const concurrency = Number(argValue(args, "--concurrency") ?? DEFAULT_BENCHMARK_OPTIONS.concurrency);
const requestsPerWorker = Number(argValue(args, "--rounds") ?? DEFAULT_BENCHMARK_OPTIONS.requestsPerWorker);
const seats = Number(argValue(args, "--seats") ?? DEFAULT_BENCHMARK_OPTIONS.seats);
const postgresPool = Number(argValue(args, "--pool") ?? DEFAULT_BENCHMARK_OPTIONS.postgresPool);
const jsonPath = argValue(args, "--json");
const markdownPath = argValue(args, "--markdown");

if (!["sqlite", "postgres", "both"].includes(engineArg)) {
  console.error(`Invalid --engine "${engineArg}". Expected sqlite, postgres, or both.`);
  process.exit(1);
}

const engines: BenchmarkEngine[] = engineArg === "both" ? ["sqlite", "postgres"] : [engineArg];
const results: BenchmarkResult[] = [];

for (const engine of engines) {
  console.error(`[bench:300] Running ${seats}-seat benchmark on ${engine} (${concurrency} concurrent users x ${requestsPerWorker} requests)...`);
  const result = await run300SeatBenchmark({
    engine,
    seats,
    concurrency,
    requestsPerWorker,
    postgresPool,
    activeSessions: Math.max(DEFAULT_BENCHMARK_OPTIONS.activeSessions, concurrency),
  });
  results.push(result);
}

const markdown = formatBenchmarkMarkdown(results);
if (jsonPath) {
  const target = resolve(jsonPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify({ results }, null, 2) + "\n", "utf8");
  console.error(`[bench:300] Wrote JSON report to ${target}`);
}
if (markdownPath) {
  const target = resolve(markdownPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, markdown, "utf8");
  console.error(`[bench:300] Wrote Markdown report to ${target}`);
}

process.stdout.write(markdown);

const failed = results.some((r) => r.overall.errors > 0);
if (failed) {
  console.error("[bench:300] Benchmark observed non-zero HTTP errors.");
  process.exit(1);
}
