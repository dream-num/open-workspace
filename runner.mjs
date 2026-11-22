#!/usr/bin/env node
// Open Workspace job runner: runs the heavy commands (type check, unit tests, build, end-to-end tests)
// of the agents' worktrees natively on this Mac. Agents push a snapshot of their worktree to a branch
// `ci/job/<worktree>-<nonce>` whose commit message names the job; this runner fetches it, runs it in a
// worktree of its own clone, and pushes the log and exit code to `ci/result/<worktree>-<nonce>`.
// It uses only Node's own modules. Start it from a terminal and leave it running:
//
//   node runner.mjs
//
// Stop it with Ctrl-C. It never touches your own clone; it keeps its clone, worktrees and logs beside this file.
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "repo");
const TREES = join(HERE, "wt");
const LOGS = join(HERE, "logs");
const URL = "https://github.com/dream-num/open-workspace.git";
const REFERENCE = join(os.homedir(), "Documents/GitHub/open-google-workspace");
const GB = 1024 ** 3;
const PARALLEL = Number(process.env.OW_PARALLEL) || Math.max(1, Math.min(4, Math.floor(os.totalmem() / (8 * GB))));
const POLL_MS = 4000;
const RESULT_KEEP_MS = 45 * 60 * 1000;

for (const dir of [TREES, LOGS]) mkdirSync(dir, { recursive: true });
const say = (line) => console.log(`[${new Date().toTimeString().slice(0, 8)}] ${line}`);

function git(args, options = {}) {
  return execFileSync("git", args, { cwd: REPO, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, ...options }).trim();
}

if (!existsSync(join(REPO, ".git"))) {
  say(`cloning ${URL} into ${REPO}`);
  const reference = existsSync(join(REFERENCE, ".git")) ? ["--reference-if-able", REFERENCE, "--dissociate"] : [];
  execFileSync("git", ["clone", ...reference, URL, REPO], { stdio: "inherit" });
}
git(["config", "user.name", "Univer"]);
git(["config", "user.email", "wbfsa@qq.com"]);

const nodeMajor = Number(process.versions.node.split(".")[0]);
if (nodeMajor < 22) say(`warning: Node ${process.versions.node}; the repository needs 22.12 or later`);
let pnpm = ["pnpm"];
try { execFileSync("pnpm", ["--version"], { stdio: "ignore" }); } catch { pnpm = ["npx", "-y", "pnpm@10.33.4"]; }
say(`runner ready: ${PARALLEL} jobs at a time, end-to-end runs in 3 port slots; pnpm via ${pnpm.join(" ")}`);
try { git(["push", "-q", "origin", "--delete", "ci/probe"]); } catch {}

const seen = new Set();
const queues = new Map(); // worktree name -> jobs waiting
const busyTrees = new Set();
let running = 0;
const results = []; // [branch, time] to delete later

function run(command, args, cwd, log, env = {}) {
  return new Promise((resolve) => {
    appendFileSync(log, `\n$ ${[command, ...args].join(" ")}\n`);
    const child = spawn(command, args, { cwd, env: { ...process.env, CI: "", FORCE_COLOR: "0", WORKSPACE_FEATURES: "all", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk) => appendFileSync(log, chunk));
    child.stderr.on("data", (chunk) => appendFileSync(log, chunk));
    child.on("close", (code) => resolve(code ?? 1));
    child.on("error", (error) => { appendFileSync(log, `${error}\n`); resolve(127); });
  });
}

// End-to-end runs use fixed ports. Each run takes a slot and its files are rewritten to that slot's ports
// (3010 becomes 13010 in slot 1, 23010 in slot 2, ...), so runs go side by side and never meet a server of
// your own on the usual ports.
const freeSlots = [1, 2, 3];
const slotWaiters = [];
async function takeSlot() {
  while (!freeSlots.length) await new Promise((resolve) => slotWaiters.push(resolve));
  return freeSlots.shift();
}
function giveSlot(slot) { freeSlots.push(slot); const next = slotWaiters.shift(); if (next) next(); }
function remapPorts(tree, slot, log) {
  const files = execFileSync("git", ["ls-files", "playwright.config.ts", "vite.config.ts", "vite.render.config.ts", "tests", "platform/server-core/src/config.ts", "services"], { cwd: tree, encoding: "utf8" })
    .split("\n").filter((file) => /\.(ts|tsx|mjs|js|cjs|json)$/.test(file) && !file.includes("node_modules"));
  let changed = 0;
  for (const file of files) {
    const path = join(tree, file);
    const text = readFileSync(path, "utf8");
    const next = text.replace(/\b(30[1-9]\d|43[89]\d)\b/g, (port) => String(Number(port) + 10000 * slot));
    if (next !== text) { writeFileSync(path, next); changed++; }
  }
  appendFileSync(log, `\n[runner] end-to-end slot ${slot}: ports 30xx and 438x moved by ${10000 * slot} in ${changed} files\n`);
}

async function prepare(job, tree, log) {
  if (!existsSync(join(tree, ".git"))) git(["worktree", "add", "--detach", "--force", tree, job.sha]);
  else {
    execFileSync("git", ["checkout", "-q", "-f", "--detach", job.sha], { cwd: tree, stdio: "ignore" });
    execFileSync("git", ["clean", "-fdxq", "-e", "node_modules", "-e", "workspace.features.json"], { cwd: tree, stdio: "ignore" });
  }
  return run(pnpm[0], [...pnpm.slice(1), "install", "--frozen-lockfile", "--prefer-offline"], tree, log);
}

async function steps(job, tree, log) {
  const p = (...args) => run(pnpm[0], [...pnpm.slice(1), ...args], tree, log);
  const p2 = (env, ...args) => run(pnpm[0], [...pnpm.slice(1), ...args], tree, log, env);
  const build = async () => (await p("build")) || p("build:render");
  const e2e = async (args) => {
    const slot = await takeSlot();
    try { remapPorts(tree, slot, log); return (await build()) || (await p2({ CI: "1" }, "exec", "playwright", "test", ...args)); }
    finally { giveSlot(slot); }
  };
  switch (job.step) {
    case "check": return p("check");
    case "unit": return p("test:unit");
    case "build": return build();
    case "e2e": return e2e(job.args);
    case "verify": return (await p("check")) || (await p("test:unit")) || e2e([]);
    default: appendFileSync(log, `unknown step ${job.step}\n`); return 2;
  }
}

async function execute(job) {
  const tree = join(TREES, job.tree);
  const log = join(LOGS, `${job.id}.log`);
  writeFileSync(log, `job ${job.id}: ${job.step} ${job.args.join(" ")} at ${job.sha}\n`);
  const started = Date.now();
  say(`start ${job.id}: ${job.step} ${job.args.join(" ")}`);
  let code;
  try { code = (await prepare(job, tree, log)) || (await steps(job, tree, log)); }
  catch (error) { appendFileSync(log, `${error?.stack ?? error}\n`); code = 1; }
  const seconds = Math.round((Date.now() - started) / 1000);
  say(`done  ${job.id}: exit ${code} after ${seconds}s`);
  try { publish(job, code, seconds, log); } catch (error) { say(`could not publish ${job.id}: ${error.message}`); }
}

function publish(job, code, seconds, log) {
  let text = readFileSync(log, "utf8");
  if (text.length > 400_000) text = `[log cut to its last 400000 characters; the whole log is ${log} on the runner]\n` + text.slice(-400_000);
  const blob = (content) => git(["hash-object", "-w", "--stdin"], { input: content });
  const result = JSON.stringify({ job: job.sha, step: job.step, args: job.args, code, seconds, host: os.hostname() });
  const tree = git(["mktree"], { input: `100644 blob ${blob(text)}\tlog.txt\n100644 blob ${blob(result)}\tresult.json\n` });
  const commit = git(["commit-tree", tree, "-m", `result: ${job.step} exit ${code}`]);
  const branch = `ci/result/${job.id}`;
  git(["push", "-q", "-f", "origin", `${commit}:refs/heads/${branch}`]);
  results.push([branch, Date.now()]);
  try { git(["push", "-q", "origin", "--delete", `ci/job/${job.id}`]); } catch {}
}

function pump() {
  for (const [tree, jobs] of queues) {
    if (running >= PARALLEL) return;
    if (busyTrees.has(tree) || jobs.length === 0) continue;
    const job = jobs.shift();
    busyTrees.add(tree); running++;
    execute(job).finally(() => { busyTrees.delete(tree); running--; pump(); });
  }
}

async function poll() {
  let listing = "";
  try { listing = git(["ls-remote", "origin", "refs/heads/ci/job/*"]); } catch (error) { say(`ls-remote failed: ${error.message.split("\n")[0]}`); }
  for (const line of listing.split("\n").filter(Boolean)) {
    const [sha, ref] = line.split("\t");
    const id = ref.slice("refs/heads/ci/job/".length);
    if (seen.has(id)) continue;
    seen.add(id);
    try {
      git(["fetch", "-q", "origin", `+${ref}:refs/ci-jobs/${id}`]);
      const message = git(["log", "-1", "--format=%B", sha]);
      const [step = "", ...args] = (message.match(/^job: (.*)$/m)?.[1] ?? "").split(/\s+/).filter(Boolean);
      const tree = message.match(/^worktree: (\S+)$/m)?.[1] ?? id.replace(/-\d+-\d+$/, "");
      const job = { id, sha, step, args, tree };
      if (!queues.has(tree)) queues.set(tree, []);
      queues.get(tree).push(job);
      say(`queued ${id}: ${step} ${args.join(" ")}`);
    } catch (error) { say(`could not take ${id}: ${error.message.split("\n")[0]}`); }
  }
  const now = Date.now();
  while (results.length && now - results[0][1] > RESULT_KEEP_MS) {
    const [branch] = results.shift();
    try { git(["push", "-q", "origin", "--delete", branch]); } catch {}
  }
  pump();
}

let lastBeat = 0;
function heartbeat() {
  if (Date.now() - lastBeat < 60_000) return;
  lastBeat = Date.now();
  try {
    const tree = git(["mktree"], { input: "" });
    const commit = git(["commit-tree", tree, "-m", `runner alive ${new Date().toISOString()} parallel ${PARALLEL}`]);
    git(["push", "-q", "-f", "origin", `${commit}:refs/heads/ci/runner`]);
  } catch (error) { say(`heartbeat failed: ${error.message.split("\n")[0]}`); }
}

process.on("SIGINT", () => {
  say("stopping");
  try { git(["push", "-q", "origin", "--delete", "ci/runner"]); } catch {}
  process.exit(0);
});

for (;;) {
  heartbeat();
  await poll();
  await new Promise((resolve) => setTimeout(resolve, POLL_MS));
}
