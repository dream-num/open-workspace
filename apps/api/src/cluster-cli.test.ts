import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { runCluster, Usage } from "./cluster-cli.ts";

function captureTerminal() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    terminal: {
      out: (line: string) => out.push(line),
      err: (line: string) => err.push(line),
      fetch: () => { throw new Error("help must not call fetch"); },
    },
  };
}

test("cluster CLI subcommands handle --help and -h without mutating state or touching the database", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "cluster-cli-help-"));
  t.after(() => removeTestDirectory(data));
  const env = { WORKSPACE_DATA: data };

  const cases = [
    ["cluster", "--help"],
    ["cluster", "enable", "--help"],
    ["cluster", "status", "--help"],
    ["init", "--help"],
    ["token", "--help"],
    ["token", "create", "--help"],
    ["token", "list", "--help"],
    ["token", "revoke", "--help"],
    ["join", "--help"],
    ["leave", "--help"],
    ["node", "--help"],
    ["node", "remove", "--help"],
    ["status", "--help"],
    ["lb", "--help"],
    ["lb", "nginx", "--help"],
    ["upgrade", "check", "--help"],
    ["leave", "-h"],
  ];

  for (const args of cases) {
    const cap = captureTerminal();
    const code = await runCluster(args, env, cap.terminal);
    assert.equal(code, 0, args.join(" "));
    assert.match(cap.out.join("\n"), /^Usage: ows /m, args.join(" "));
    assert.equal(cap.err.length, 0, args.join(" "));
  }
});

test("cluster CLI maps unknown parseArgs options to Usage and supports cluster status alias", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "cluster-cli-status-"));
  t.after(() => removeTestDirectory(data));
  const env = { WORKSPACE_DATA: data };

  await assert.rejects(() => runCluster(["init", "--bogus-flag"], env, captureTerminal().terminal), Usage);
  await assert.rejects(() => runCluster(["lb", "nginx", "--bogus-flag"], env, captureTerminal().terminal), Usage);

  const cap = captureTerminal();
  const code = await runCluster(["cluster", "status"], env, cap.terminal);
  assert.equal(code, 0);
  assert.match(cap.out.join("\n"), /^Cluster /);
});
