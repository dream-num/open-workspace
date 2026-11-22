import assert from "node:assert/strict";
import { test } from "node:test";
import { SettingError } from "@open-workspace/server-core/module";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Worktree stays off (W12): the switch is off by default and cannot be turned on, by the deployment or an
 * organization; no capability, MCP tool or command finds it; the server refuses whatever asks for a branch, with the
 * reason (AT-10, WT-01, WT-02). The setting's value is traced with where it comes from and its version, and an
 * organization that turns the switch off again changes nothing else (AT-47, CFG-06).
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

test("AT-10: Worktree is off by default, nothing discovers it, and the server refuses it", async (context) => {
  const { call, capability, mcp, person, app } = await accountsServer(context);
  const ada = await person("ada", "admin");
  const assistant = await app("Ada's assistant", ada);

  // Off by default, from the module's default.
  const settings = (await capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; variable: string; effective: { value: unknown; source: string } }[];
  const worktree = settings.find((setting) => setting.key === "features.worktree.enabled")!;
  assert.deepEqual([worktree.effective.value, worktree.effective.source, worktree.variable], [false, "default", "WORKSPACE_FEATURES_WORKTREE_ENABLED"]);

  // No capability, tool or command offers a branch.
  const catalog = (await call("GET", "/workspace-api/capabilities", undefined, ada)).body as { id: string; description: string }[];
  assert.deepEqual(catalog.filter((entry) => BRANCH.test(entry.id)), []);
  assert.deepEqual((await toolNames(mcp, assistant.headers)).filter((name) => BRANCH.test(name)), []);
  const openapi = (await call("GET", "/workspace-api/openapi.json", undefined, ada)).body as { paths: Record<string, unknown> };
  assert.deepEqual(Object.keys(openapi.paths).filter((path) => BRANCH.test(path)), []);

  // Whatever asks for one is refused, with the reason, the same over every way in.
  const file = (await call("POST", "/workspace-api/files", { kind: "doc", name: "Plan", parentId: null }, { ...ada, "content-type": "application/json" })).body as { id: string };
  for (const [method, url] of [["POST", "/workspace-api/worktrees"], ["GET", "/workspace-api/worktrees/w1"], ["POST", `/workspace-api/files/${file.id}/worktrees`],
    ["POST", `/workspace-api/files/${file.id}/worktrees/w1/merge`], ["DELETE", `/workspace-api/files/${file.id}/worktrees/w1`]] as const) {
    const refused = await call(method, url, method === "GET" || method === "DELETE" ? undefined : {}, method === "GET" || method === "DELETE" ? ada : { ...ada, "content-type": "application/json" });
    assert.equal(refused.status, 503, `${method} ${url}`);
    assert.equal(refused.body.code, "not_enabled");
    assert.match(refused.body.message, /Worktree is off/);
  }
  assert.equal((await call("POST", "/workspace-api/worktrees", {}, assistant.headers)).status, 503);
  assert.equal((await call("POST", "/workspace-api/worktrees", {})).status, 401, "and asks who is calling first");
  // Version history and saving do not depend on it.
  assert.equal((await capability("office.doc.write", { id: file.id, text: "Plan" }, ada)).status, 200);
});

test("AT-47: the switch only turns off, its version is traced, and a deployment cannot turn it on", async (context) => {
  const { capability, person } = await accountsServer(context);
  const ada = await person("ada", "admin");
  const listed = async () => ((await capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; own?: { version: number }; effective: { value: unknown; source: string } }[])
    .find((setting) => setting.key === "features.worktree.enabled")!;

  // An organization keeps it off of its own, at a version anyone can trace, and cannot turn it on.
  const off = await capability("admin.setting.change", { key: "features.worktree.enabled", value: false, expectedVersion: 0 }, ada);
  assert.equal(off.status, 200, JSON.stringify(off.body));
  const kept = await listed();
  assert.deepEqual([kept.own?.version, kept.effective.value, kept.effective.source], [1, false, "organization"]);
  const on = await capability("admin.setting.change", { key: "features.worktree.enabled", value: true, expectedVersion: 1 }, ada);
  assert.equal(on.status, 400, JSON.stringify(on.body));
  assert.match(on.body.message, /Worktree is off/);
  assert.equal((await listed()).effective.value, false);
  const history = (await capability("admin.setting.history", { key: "features.worktree.enabled" }, ada)).body as { value?: unknown; version: number; changedBy?: string }[];
  assert.deepEqual(history.map(({ value, version, changedBy }) => ({ value, version, changedBy })), [{ value: false, version: 1, changedBy: "ada" }]);

  // A deployment that turns it on is told at start that there is nothing to turn on.
  await assert.rejects(accountsServer(context, { WORKSPACE_FEATURES_WORKTREE_ENABLED: "true" }), (error: unknown) => {
    assert.ok(error instanceof SettingError);
    assert.match(error.message, /WORKSPACE_FEATURES_WORKTREE_ENABLED/);
    return true;
  });
});
