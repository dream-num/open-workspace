import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const verifier = fileURLToPath(new URL("../verified-pr-tree.sh", import.meta.url));

test("reuse requires an identical merge and the newest original run's five successful checks", t => {
  const cwd = mkdtempSync(join(tmpdir(), "verify-pr-tree-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("commit", "--allow-empty", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app"), "first change");
  git("add", "app");
  git("commit", "-qm", "first");
  const first = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app"), "change");
  git("add", "app");
  git("commit", "-qm", "head");
  const head = git("rev-parse", "HEAD");
  const merge = tree => git("commit-tree", tree, "-p", base, "-p", head, "-m", "merge");
  const sha = merge(git("rev-parse", "HEAD^{tree}"));
  const full = { id: 21, run_number: 7, run_attempt: 2, path: ".github/workflows/ci.yml", event: "pull_request",
    head_sha: head, display_title: "Verify main PR #8 on " + base, status: "completed", conclusion: "success", pull_requests: [] };
  const gates = ["changes", "docs", "check", "e2e", "image"].map(name => ({
    name, run_id: 21, run_attempt: 2, head_sha: head, status: "completed", conclusion: "success",
  }));
  // Inject only the API transport. The actual Git graph, jq filters, paging shape and workflow output checks run.
  writeFileSync(join(cwd, "gh"), [
    "#!/bin/sh",
    'case "$*" in',
    '  "api --paginate --slurp repos/test/project/actions/workflows/ci.yml/runs?head_sha=$HEAD_SHA&event=pull_request&per_page=100") cat runs.json;;',
    '  "api repos/test/project/actions/runs/21/attempts/2/jobs?per_page=100") cat jobs.json;;',
    '  *) exit 1;;',
    "esac",
  ].join("\n"), { mode: 0o755 });
  function proven(runs = [full], jobs = gates, current = sha, count = jobs.length, env = {}) {
    writeFileSync(join(cwd, "runs.json"), JSON.stringify(runs.map(run => ({ workflow_runs: [run] }))));
    writeFileSync(join(cwd, "jobs.json"), JSON.stringify({ total_count: count, jobs }));
    return spawnSync("bash", [verifier, "8", head, base], { cwd, env: {
      ...process.env, REPO: "test/project", HEAD_SHA: head, GITHUB_SHA: current, PATH: cwd + ":" + process.env.PATH,
      GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/8/merge", ...env,
    } }).status === 0;
  }

  assert.equal(proven(), true);
  assert.equal(proven([full], gates, merge(git("rev-parse", base + "^{tree}"))), false);
  assert.equal(proven([full], gates, head), false);
  const linear = (parent, source) => git("commit-tree", git("rev-parse", source + "^{tree}"), "-p", parent, "-m", "integrated");
  const squash = linear(base, head);
  const rebase = linear(linear(base, first), head);
  const pushed = (commit, env = {}) => proven([full], gates, commit, gates.length, {
    GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", ...env,
  });
  assert.equal(pushed(squash), true);
  assert.equal(proven([full], gates, squash), false);
  assert.equal(pushed(squash, { GITHUB_REF: "refs/heads/topic" }), false);
  assert.equal(pushed(rebase), true);
  assert.equal(proven([full], gates, rebase), false);
  assert.equal(pushed(rebase, { GITHUB_REF: "refs/heads/topic" }), false);
  assert.equal(pushed(linear(base, first)), false);
  assert.equal(pushed(linear(linear(base, base), head)), false, "different intermediate tree");
  assert.equal(pushed(linear(rebase, head)), false, "extra commit");
  assert.equal(pushed(linear(sha, head)), false, "merge within the push");

  // A deleted topic branch leaves only the PR ref. The main checkout must verify the fetched head.
  git("branch", "released", rebase);
  git("clone", "-q", "--bare", "--single-branch", "--no-local", "-b", "released", cwd, "main.git");
  const checkout = { GIT_DIR: join(cwd, "main.git") };
  assert.equal(pushed(rebase, checkout), false, "unavailable PR ref");
  git("update-ref", "refs/pull/8/head", first);
  assert.equal(pushed(rebase, checkout), false, "wrong PR ref");
  git("update-ref", "refs/pull/8/head", head);
  assert.equal(pushed(rebase, checkout), true);
  assert.equal(proven([full], gates, sha, 101), false);
  assert.equal(proven([]), false);
  const metadata = { ...full, run_number: 9, display_title: "Verify pull_request 8/merge" };
  assert.equal(proven([metadata]), false);
  assert.equal(proven([metadata, full]), true);
  for (const change of [{ display_title: "Verify main PR #8 on " + head }, { display_title: "Verify main PR #7 on " + base },
    { head_sha: base }, { event: "push" }, { path: ".github/workflows/other.yml" }, { run_attempt: null }]) {
    assert.equal(proven([{ ...full, ...change }]), false);
  }
  for (const [status, conclusion] of [["completed", "failure"], ["completed", "cancelled"], ["in_progress", null]]) {
    assert.equal(proven([full, { ...full, run_number: 8, status, conclusion }]), false);
  }
  for (const gate of gates) {
    const others = gates.filter(job => job !== gate);
    assert.equal(proven([full], others), false, gate.name);
    assert.equal(proven([full], [...gates, gate]), false, gate.name);
  }
  for (const change of [{ conclusion: "skipped" }, { status: "in_progress" }, { head_sha: base }, { run_id: 12 }, { run_attempt: 1 }]) {
    assert.equal(proven([full], [{ ...gates[0], ...change }, ...gates.slice(1)]), false);
  }
  // A lookup failure goes back to changed-file verification.
  assert.equal(proven([{ ...full, id: 22 }]), false);
});
