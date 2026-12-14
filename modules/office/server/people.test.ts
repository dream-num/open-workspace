import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { AgentAccounts } from "@open-workspace/server-core/agents";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import {
  agentDisplayName,
  appName,
  collaborationAuthorId,
  delegatedDisplayName,
  parseDelegatedAuthorId,
  peopleOf,
} from "./people.ts";

const directory = {
  async people(_workspace: string, ids: string[]) {
    return ids.filter((id) => id === "ada").map((id) => ({ id, name: "Ada", email: "ada@example.com" }));
  },
} as unknown as Memberships;
const asked: string[][] = [];
const serviceAccounts: ServiceAccounts = {
  async of() { return undefined; },
  async people(workspace, ids) {
    asked.push(ids);
    return workspace === "acme" ? ids.filter((id) => id === "sa-1").map((id) => ({ id, name: "Invoices import" })) : [];
  },
};
const agentAccounts = {
  async people(workspace: string, ids: string[]) {
    return workspace === "acme"
      ? ids.filter((id) => id === "agent-mochi").map((id) => ({ id, name: "Mochi · Ada's agent" }))
      : [];
  },
} as unknown as AgentAccounts;

test("the editors name service accounts, personal Workspace Agents, and delegated apps distinctly (K6, AGT-25, ADR 0117)", async () => {
  const people = peopleOf(directory, serviceAccounts, agentAccounts);
  const delegatedId = collaborationAuthorId({
    workspace: "acme",
    user: "ada",
    context: {
      workspace: "acme",
      actor: { id: "ada", name: "Ada", kind: "person" },
      delegation: { client: "claude-code", name: "Claude Code", grant: "grant-1" },
      scopes: ["write"],
      channel: "mcp",
      requestId: "r-1",
    } as ExecutionContext,
  });
  assert.deepEqual(parseDelegatedAuthorId(delegatedId), { userId: "ada", appName: "Claude Code" });

  assert.deepEqual(await people("acme", ["ada", "sa-1", "agent-mochi", delegatedId, "nobody"]), [
    { id: "ada", name: "Ada", email: "ada@example.com" },
    { id: "sa-1", name: "Invoices import (app)" },
    { id: "agent-mochi", name: "Mochi · Ada's agent (AI)" },
    { id: delegatedId, name: "Ada via Claude Code (AI)" },
  ]);
  // Only those the directory does not know are asked about, and an organization's accounts are its own.
  assert.deepEqual(asked.at(-1), ["sa-1", "agent-mochi", "nobody"]);
  assert.deepEqual(await people("elsewhere", ["sa-1", "agent-mochi"]), []);
  // In the reader's language.
  assert.deepEqual(await people("acme", ["sa-1", "agent-mochi", delegatedId], { uiLocale: "zh-CN" }), [
    { id: "sa-1", name: "Invoices import（应用）" },
    { id: "agent-mochi", name: "Mochi · Ada's agent（AI）" },
    { id: delegatedId, name: "Ada（经由 Claude Code）" },
  ]);
  assert.equal(appName("Build", { uiLocale: "de-DE" }), "Build (app)");
  assert.equal(agentDisplayName("Mochi · Ada's agent", { uiLocale: "en-US" }), "Mochi · Ada's agent (AI)");
  assert.equal(delegatedDisplayName("Ada", "Codex", { uiLocale: "zh-CN" }), "Ada（经由 Codex）");
  // Personal Workspace Agent caller resolves to its agent ID while keeping human actor on ExecutionContext.
  assert.equal(
    collaborationAuthorId({
      workspace: "acme",
      user: "ada",
      context: {
        workspace: "acme",
        actor: { id: "ada", name: "Ada", kind: "person", agent: { id: "agent-mochi", name: "Mochi · Ada's agent" } },
        scopes: ["write"],
        channel: "http",
        requestId: "r-2",
      },
    }),
    "agent-mochi",
  );
  // Without optional ports, people are named as before.
  assert.deepEqual(await peopleOf(directory, undefined)("acme", ["ada", "sa-1"]), [{ id: "ada", name: "Ada", email: "ada@example.com" }]);
  assert.deepEqual(await people("acme", []), []);
});
