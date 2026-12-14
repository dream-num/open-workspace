// Keep opt-in browser drills sequential and give each invocation a fresh set of reports.
import { spawnSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { cpuTime, idleFraction } from "./meet-workers.ts";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const [output, profile = "smoke", seconds, ...extra] = process.argv.slice(2);
const steps = profile === "steps" || profile === "batch";
const resilience = profile === "resilience";
const adaptive = resilience || profile === "adaptive";
const dedicatedSoak = profile === "ingress-soak";
const qualify = profile === "soak" || profile === "split-soak" || dedicatedSoak;
const witness = profile === "witness" || profile === "witness-ingress";
const encoded = witness || profile === "encoded" || profile === "encoded-ingress";
const stagger = profile === "stagger" || profile === "stagger-ingress";
const trace = encoded || stagger || profile === "feedback" || profile === "ingress";
const diagnose = trace || profile === "paired" || profile === "split" || steps;
const probe = diagnose || profile === "uplink" || profile === "control";
const stage = profile === "adaptive" || profile === "focus" || profile === "gallery" || probe;
const profiles = ["smoke", "large", "recovery", "focus", "gallery", "control", "uplink", "paired", "feedback", "ingress",
  "stagger", "stagger-ingress", "encoded", "encoded-ingress", "witness", "witness-ingress",
  "split", "steps", "batch", "soak", "split-soak", "ingress-soak", "adaptive", "resilience", "cascade", "edge-loss"];
if (!output || !profiles.includes(profile) || extra.length ||
  (seconds !== undefined && (!stage || !Number.isInteger(Number(seconds)) || Number(seconds) < 5 || Number(seconds) > 7200))) {
  throw Error("Usage: node tests/perf/meet-qualification.mts <private-directory> [" + profiles.join("|") + "] [stage-seconds]");
}
const large = profile === "large";
mkdirSync(output, { recursive: true, mode: 0o700 });
const directory = mkdtempSync(join(resolve(output), profile + "-"));
const env = { ...process.env };
// Never inherit distributed browser controls, recording inputs or production deployment settings.
for (const key of Object.keys(env)) {
  if ((key.startsWith("MEET_") && key !== "MEET_CHROME") || key.startsWith("WORKSPACE_")) delete env[key];
}
const results: { name: string; settings: Record<string, string>; status: number | null; report: string | null }[] = [];
function run(name: string, file: string, settings: Record<string, string>) {
  const report = name + ".json";
  const path = join(directory, report);
  // End this isolated test process after all hooks finish. A browser control listener can outlive Chrome.
  const flags = file === "meet-cluster-stage.mts" ? ["--test", "--test-force-exit"] : ["--test"];
  const result = spawnSync(process.execPath, [...flags, "tests/perf/" + file], {
    stdio: "inherit", env: { ...env, ...settings, MEET_REPORT: path },
  });
  let saved = false;
  try {
    saved = !!JSON.parse(readFileSync(path, "utf8"));
  } catch {
    console.error("Missing or invalid report", path);
  }
  results.push({ name, settings, status: result.status, report: saved ? report : null });
  writeFileSync(join(directory, "summary.json"), JSON.stringify({ profile, node: process.version, results }, null, 2) + "\n");
  if (result.error) throw result.error;
  if (result.signal) throw Error("Drill interrupted by " + result.signal);
  if (result.status !== 0 || !saved) process.exitCode = 1;
}

console.log("Local reports", directory);
const camera = { MEET_STAGE_HD: "1", MEET_STAGE_H264: "1", MEET_STAGE_NATIVE: "1" };
const mixed = { MEET_CLUSTER: "1", MEET_MEDIA_PROFILE: "mixed" };
if (qualify || probe || adaptive) {
  // Avoid starting a generator on top of another benchmark. Never stop or reprioritize other processes.
  const idle: number[] = [];
  const minIdle = qualify || adaptive ? 0.58 : 0.50;
  let previous = cpuTime(), quiet = 0;
  for (let i = 0; i < 60 && quiet < 3; i++) {
    await wait(2000);
    const current = cpuTime();
    const available = idleFraction(previous, current);
    previous = current;
    idle.push(available);
    quiet = available >= minIdle ? quiet + 1 : 0;
  }
  writeFileSync(join(directory, "host.json"), JSON.stringify({ idle, minIdle, ready: quiet === 3 }) + "\n");
  if (quiet < 3) throw Error("Generator host busy. No media load was started.");
  run(profile, "meet-cluster-stage.mts", {
    ...camera, MEET_STAGE_CONTROL: profile === "control" ? "1" : "0",
    MEET_STAGE_WITNESS: witness ? "1" : "0", MEET_STAGE_STAGGER: stagger ? "1" : "0",
    MEET_STAGE_TWCC: trace ? "1" : "0", MEET_STAGE_ENCODED: encoded ? "1" : "0",
    MEET_STAGE_ASSISTANT: adaptive && process.env.MEET_STAGE_ASSISTANT === "1" ? "1" : "0",
    MEET_STAGE_ADAPTIVE: adaptive ? "1" : "0", MEET_STAGE_RESILIENCE: resilience ? "1" : "0",
    MEET_STAGE_INGRESS: adaptive || dedicatedSoak || profile === "ingress" || profile.endsWith("-ingress") ? "1" : "0",
    MEET_STAGE_SPLIT: adaptive || dedicatedSoak || trace || profile === "split" || profile === "split-soak" || steps ? "1" : "0", MEET_STAGE_PHASES: diagnose ? "1" : "0",
    MEET_STAGE_STEPS: steps ? "1" : "0", MEET_STAGE_BATCH: profile === "batch" ? "1" : "0",
    MEET_STAGE_BROWSERS: "2", MEET_PEOPLE: "25", MEET_STEADY_SECONDS: qualify || resilience ? "1800" : seconds ?? "45",
    MEET_STAGE_GRID: "1", MEET_STAGE_QUALIFY: qualify ? "1" : "0", MEET_STAGE_UDP_RECEIVE_BYTES: "4194304",
  });
} else if (profile === "recovery") {
  run(profile, "meet-cluster-stage.mts", { ...camera, MEET_PEOPLE: "4", MEET_STAGE_RECOVERY: "1" });
} else if (stage) {
  run(profile, "meet-cluster-stage.mts", {
    ...camera, MEET_SHORT_LEASE: "1", MEET_STAGE_BROWSERS: process.env.MEET_STAGE_BROWSERS ?? "1", MEET_PEOPLE: "25", MEET_STEADY_SECONDS: seconds ?? "30",
    [profile === "gallery" ? "MEET_STAGE_GRID" : "MEET_STAGE_FOCUS"]: "1",
  });
} else if (profile === "edge-loss") {
  run(profile, "meet-media-room.mts", { ...mixed, MEET_PEOPLE: "8", MEET_TOPOLOGY: "ows", MEET_FAIL_EDGE: "1" });
} else if (profile === "cascade") {
  for (const topology of ["origin", "cascade", "ows"]) {
    run(topology, "meet-media-room.mts", { ...mixed, MEET_PEOPLE: "25", MEET_TOPOLOGY: topology });
  }
} else {
  run("stage", "meet-cluster-stage.mts", { ...camera, MEET_SHORT_LEASE: "1", MEET_PEOPLE: large ? "8" : "4" });
  run("meeting", "meet-media-room.mts", {
    MEET_PEOPLE: large ? "2000" : "32", MEET_CLUSTER: "1", MEET_MEDIA_PROFILE: "control", MEET_ROSTER: "stage",
  });
  run("broadcast", "meet-media-room.mts", {
    ...mixed, MEET_PEOPLE: large ? "8" : "4", MEET_TOPOLOGY: "cascade",
    MEET_BROADCAST_PLAYERS: large ? "4" : "2", MEET_BROADCAST_READS: large ? "100000" : "100",
  });
}
