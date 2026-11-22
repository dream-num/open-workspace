import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exitCodes, main, type Terminal } from "./cli.ts";

/*
 * `open-workspace add mail --test` (MAIL-011) against a server of the test's own, in a workspace of one's own: it
 * starts the local test through the capability Admin uses, follows its task, and says where Alice, Bob and Mail are.
 * tests/mail.spec.ts and apps/api/src/mail.test.ts run the capability itself against the stand-in for Stalwart.
 */

const SERVER = "http://workspace.test";

function terminalFor(outcome: "done" | "failed") {
  const lines: string[] = [];
  const errors: string[] = [];
  const asked: string[] = [];
  const directory = mkdtempSync(join(tmpdir(), "cli-mail-"));
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  let polls = 0;
  const terminal: Terminal = {
    configDirectory: directory, out: (line) => lines.push(line), err: (line) => errors.push(line), sleep: async () => undefined, now: () => 0,
    fetch: (async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      asked.push(path);
      if (path.endsWith("/mail.test.start")) return answer({ id: "task-1", state: "queued" });
      if (path.endsWith("/workspace.task.get")) return answer(++polls < 2 ? { id: "task-1", state: "running" } : { id: "task-1", state: outcome, ...(outcome === "failed" ? { error: { code: "not_configured", message: "No checksum is recorded for Stalwart 1.1.1 on linux-x64." } } : {}) });
      if (path.endsWith("/mail.instance.get")) return answer({ mode: "test", available: true, address: "http://127.0.0.1:18080", domains: ["openworkspace.test"], testAddresses: ["alice@openworkspace.test", "bob@openworkspace.test"], health: { at: 1, ok: true, version: "1.1.1" }, version: 1 });
      return answer({ code: "not_found", message: "No." }, 404);
    }) as typeof fetch,
  };
  return { terminal, lines, errors, asked, done: () => rmSync(directory, { recursive: true, force: true }) };
}

test("add mail --test starts the local test, waits for it, and names Alice, Bob and the way into Mail (MAT-01)", async () => {
  const { terminal, lines, asked, done } = terminalFor("done");
  try {
    assert.equal(await main(["add", "mail", "--test"], terminal, { WORKSPACE_SERVER: SERVER }), exitCodes.ok);
    assert.deepEqual(asked, ["/workspace-api/capabilities/mail.test.start", "/workspace-api/capabilities/workspace.task.get", "/workspace-api/capabilities/workspace.task.get", "/workspace-api/capabilities/mail.instance.get"]);
    assert.match(lines.join("\n"), /alice@openworkspace\.test and bob@openworkspace\.test/);
    assert.match(lines.join("\n"), /Stalwart 1\.1\.1/);
    assert.equal(lines.at(-1), "Open Mail: http://workspace.test/#/mail");
  } finally { done(); }
});

test("add mail --test says why the local test did not start, and add mail alone says what to run", async () => {
  const failed = terminalFor("failed");
  try {
    assert.equal(await main(["add", "mail", "--test"], failed.terminal, { WORKSPACE_SERVER: SERVER }), exitCodes.taskFailed);
    assert.match(failed.errors.join("\n"), /No checksum is recorded/);
    assert.equal(await main(["add", "mail"], failed.terminal, { WORKSPACE_SERVER: SERVER }), exitCodes.usage);
    assert.match(failed.errors.at(-1)!, /add mail --test/);
    assert.equal(await main(["add", "chat"], failed.terminal, { WORKSPACE_SERVER: SERVER }), exitCodes.usage);
  } finally { failed.done(); }
});
