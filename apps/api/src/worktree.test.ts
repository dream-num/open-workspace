import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { TaskView } from "@open-workspace/core/task";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Worktrees are off until an organization offers them (W12, AP5): the switch is off by default; while it is off no
 * tool or command finds a worktree and the server refuses whatever asks for one, with the reason (AT-10, WT-01,
 * WT-02). The setting's value is traced with where it comes from and its version, every instance follows a change
 * without a restart, and work queued for a capability that does not exist cannot merge anything (AT-47, CFG-06).
 * What the switch offers once it is on is in agent-review.test.ts.
 */

type Mcp = (method: string, params: object, headers: Headers) => Promise<{ body: { result: { tools: { name: string }[]; nextCursor?: string } } }>;
async function toolNames(mcp: Mcp, headers: Headers) {
  const found: string[] = [];
  let cursor: string | undefined;
  do {
    const { result } = (await mcp("tools/list", cursor ? { cursor } : {}, headers)).body;
    found.push(...result.tools.map((tool) => tool.name));
    cursor = result.nextCursor;
  } while (cursor);
  return found;
}
const BRANCH = /worktree|branch/i;

function scenario(kind: "sqlite" | "postgres", title: string,
  exercise: (context: TestContext, variables: Record<string, string>) => Promise<void>) {
  test(`${title} (${kind})`, async (context) => {
    const directory = await mkdtemp(join(tmpdir(), "worktree-settings-"));
    const variables: Record<string, string> = { WORKSPACE_DATABASE: kind, WORKSPACE_DATA: directory };
    let postgres: TestPostgres | undefined;
    try {
      if (kind === "postgres") {
        postgres = await startTestPostgres();
        variables.WORKSPACE_DATABASE_URL = await postgres.database();
      }
      await exercise(context, variables);
    } finally {
      // Hooks run in registration order. Stop the API instances and their workers before tearing down their data.
      context.after(async () => {
        try { await postgres?.stop(); } finally { removeTestDirectory(directory); }
      });
    }
  });
}

for (const kind of ["sqlite", "postgres"] as const) {
  scenario(kind, "AT-10: worktrees are off by default, nothing discovers them, and the server refuses them", async (context, variables) => {
    const { call, capability, mcp, person, app } = await accountsServer(context, { ...variables, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" });
    const ada = await person("ada", "admin");
    const assistant = await app("Ada's assistant", ada);

    // Off by default, from the module's default.
    const settings = (await capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; variable: string; effective: { value: unknown; source: string } }[];
    const worktree = settings.find((setting) => setting.key === "features.worktree.enabled")!;
    assert.deepEqual([worktree.effective.value, worktree.effective.source, worktree.variable], [false, "default", "WORKSPACE_FEATURES_WORKTREE_ENABLED"]);

    // No capability that is ready, no tool and no route offers a branch.
    const catalog = (await call("GET", "/workspace-api/capabilities", undefined, ada)).body as { id: string; availability: { state: string; reason?: string } }[];
    const branches = catalog.filter((entry) => BRANCH.test(entry.id));
    assert.deepEqual(branches.filter((entry) => entry.availability.state === "ready"), []);
    assert.ok(branches.every((entry) => entry.availability.state === "not_enabled" && /does not offer worktrees/.test(entry.availability.reason ?? "")), JSON.stringify(branches));
    assert.deepEqual((await toolNames(mcp, assistant.headers)).filter((name) => BRANCH.test(name)), []);

    // Whatever asks for one is refused, with the reason, the same over every way in.
    const file = (await call("POST", "/workspace-api/files", { kind: "doc", name: "Plan", parentId: null }, { ...ada, "content-type": "application/json" })).body as { id: string };
    for (const [id, input] of [["office.worktree.list", { id: file.id }], ["office.worktree.merge", { id: file.id, worktree: "w1" }], ["office.worktree.discard", { id: file.id, worktree: "w1" }]] as const) {
      for (const who of [ada, assistant.headers]) {
        const refused = await capability(id, input, who);
        assert.deepEqual([refused.status, refused.body.code], [403, "not_enabled"], id);
        assert.match(refused.body.message, /does not offer worktrees/);
      }
      const tool = (await mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, assistant.headers)).body as { result?: { isError?: boolean }; error?: unknown };
      assert.ok(tool.error || tool.result?.isError, `${id} over MCP`);
    }
    assert.equal((await capability("office.worktree.list", { id: file.id }, {})).status, 401, "and asks who is calling first");
    // The document's own setting cannot be turned on, and says the same.
    const setting = await capability("office.review.update", { id: file.id, expectedVersion: 0, enabled: true }, ada);
    assert.deepEqual([setting.status, setting.body.code], [403, "not_enabled"]);
    // Version history and saving do not depend on it.
    assert.equal((await capability("office.doc.write", { id: file.id, text: "Plan" }, ada)).status, 200);
  });

  scenario(kind, "AT-47: instances follow the switch at its live version and queued work cannot merge a branch", async (context, variables) => {
    const { capability, database, person } = await accountsServer(context, variables);
    const ada = await person("ada", "admin");
    const peer = await accountsServer(context, variables);
    const listed = async (endpoint = capability) => {
      const answer = await endpoint("admin.setting.list", { scope: "organization" }, ada);
      assert.equal(answer.status, 200);
      return (answer.body as { key: string; own?: { version: number }; effective: { value: unknown; source: string; pending?: boolean } }[])
        .find((setting) => setting.key === "features.worktree.enabled")!;
    };
    assert.equal((await listed(peer.capability)).own?.version, 0);
    // Model a previous client leaving a branch merge in the queue before the administrator saves the setting.
    const taskId = randomUUID();
    const now = Date.now();
    await database.work.tasks.add({
      id: taskId, workspace: "default", kind: "workspace.capability.run", queue: "capabilities", priority: "interactive",
      state: "queued", input: { capability: "worktree.branch.merge", input: {}, channel: "automation" },
      attempts: 0, maxAttempts: 1, runAfter: now, actor: { id: "ada", name: "Ada", kind: "person" },
      scopes: ["read", "write"], requestId: randomUUID(), correlationId: randomUUID(), cancelRequested: false, createdAt: now,
    });
    // An organization keeps it off of its own, at a version anyone can trace, then offers worktrees.
    const off = await capability("admin.setting.change", { key: "features.worktree.enabled", value: false, expectedVersion: 0 }, ada);
    assert.equal(off.status, 200, JSON.stringify(off.body));
    const kept = await listed();
    assert.deepEqual([kept.own?.version, kept.effective.value, kept.effective.source], [1, false, "organization"]);
    assert.equal((await capability("office.worktree.list", { id: "any" }, ada)).body.code, "not_enabled");
    const on = await capability("admin.setting.change", { key: "features.worktree.enabled", value: true, expectedVersion: 1 }, ada);
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.deepEqual([(await listed()).own?.version, (await listed()).effective.value], [2, true]);
    const history = (await capability("admin.setting.history", { key: "features.worktree.enabled" }, ada)).body as { value?: unknown; version: number; changedBy?: string }[];
    assert.deepEqual(history.map(({ value, version, changedBy }) => ({ value, version, changedBy })).sort((left, right) => left.version - right.version),
      [{ value: false, version: 1, changedBy: "ada" }, { value: true, version: 2, changedBy: "ada" }]);

    // The other instance follows without a restart: it now looks for the file instead of refusing the feature.
    const observed = await listed(peer.capability);
    assert.deepEqual([observed.own?.version, observed.effective.value, !!observed.effective.pending], [2, true, false]);
    assert.equal((await peer.capability("office.worktree.list", { id: "any" }, ada)).body.code, "not_found");
    // Starting the worker after the change ensures the previously queued task sees today's catalog.
    await accountsServer(context, { ...variables, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" });
    let task: TaskView;
    for (let tries = 0; ; tries++) {
      task = (await capability("workspace.task.get", { id: taskId }, ada)).body as TaskView;
      if (["done", "failed", "cancelled"].includes(task.state)) break;
      assert.ok(tries < 100, "the worker did not finish");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(task.state, "failed", JSON.stringify(task));
    assert.equal(task.error?.code, "not_found", JSON.stringify(task));
    assert.deepEqual((await capability("drive.file.list", {}, ada)).body, []);

    // Turned off again, both instances refuse at once (AT-47).
    assert.equal((await capability("admin.setting.change", { key: "features.worktree.enabled", value: false, expectedVersion: 2 }, ada)).status, 200);
    for (const endpoint of [capability, peer.capability]) assert.equal((await endpoint("office.worktree.list", { id: "any" }, ada)).body.code, "not_enabled");
  });
}
