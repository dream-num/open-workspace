import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { delegationMark, withDelegation } from "./agent-delegations.ts";

const run: ExecutionContext = {
  workspace: "acme", actor: { id: "ada", name: "Ada", kind: "person", agent: { id: "agent-ada", name: "Mochi" } }, scopes: ["read", "write"], channel: "mcp", requestId: "r1",
};

test("the run a place starts for a delegation carries its mark, and no other run does (AGH-001)", () => {
  assert.equal(delegationMark(run), undefined);
  const hosting = withDelegation(run, { id: "d1" });
  assert.equal(delegationMark(hosting), "d1");
  assert.equal(delegationMark(run), undefined, "the context it was made from is not changed");
  assert.equal(delegationMark({ ...hosting }), "d1", "a step of the same run keeps it");
});

test("a mark is not data: it survives no copy by value, so no input, queue or log carries it", () => {
  const hosting = withDelegation(run, { id: "d1" });
  assert.equal(delegationMark(JSON.parse(JSON.stringify(hosting)) as ExecutionContext), undefined);
  assert.equal(delegationMark(Object.fromEntries(Object.entries(hosting)) as unknown as ExecutionContext), undefined);
  assert.equal(JSON.stringify(hosting).includes("d1"), false);
  assert.equal(delegationMark({ ...run, delegated: "d1" } as ExecutionContext), undefined, "a field of that name is no mark");
});
