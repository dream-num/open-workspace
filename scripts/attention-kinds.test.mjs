import assert from "node:assert/strict";
import { test } from "node:test";
import { attentionKindProblems } from "./capabilities.mjs";

/*
 * Verifies the BP62 Part K.8 `pnpm check` gate:
 * any module declaring an attention kind without a valid `defaultLevel` (`P0`–`P3`)
 * or declaring a `decision: true` kind without actions is refused by `pnpm check`.
 */

test("attentionKindProblems accepts valid attention kind declarations", () => {
  const problems = attentionKindProblems([
    {
      module: "approvals",
      id: "approvals.request.pending",
      defaultLevel: "P1",
      decision: true,
      defaultActions: ["approvals.request.decide"],
      p0Criteria: "Payment or high-risk approval due today.",
      description: "An approval request waiting for the caller's decision.",
    },
    {
      module: "drive",
      id: "drive.file.shared",
      defaultLevel: "P3",
      decision: false,
      p0Criteria: "Never P0.",
      description: "Informational notice when a Drive file is shared with the caller.",
    },
  ]);
  assert.deepEqual(problems, []);
});

test("attentionKindProblems refuses missing defaultLevel and decision kind without actions", () => {
  const problems = attentionKindProblems([
    {
      module: "copilot",
      id: "copilot.pending_change",
      defaultLevel: undefined,
      decision: true,
      defaultActions: [],
      p0Criteria: "",
      description: "",
    },
    {
      module: "todos",
      id: "todos.task.due",
      defaultLevel: "P9",
      decision: true,
      p0Criteria: "Due today",
      description: "Task due.",
    },
  ]);
  assert.ok(problems.some((p) => p.includes("defaultLevel")), `expected defaultLevel error: ${problems.join("; ")}`);
  assert.ok(problems.some((p) => p.includes("defaultActions")), `expected defaultActions error: ${problems.join("; ")}`);
  assert.ok(problems.some((p) => p.includes("p0Criteria")), `expected p0Criteria error: ${problems.join("; ")}`);
});

test("attentionKindProblems refuses duplicate ids and mismatched module prefixes", () => {
  const problems = attentionKindProblems([
    {
      module: "chat",
      id: "wrong.mention",
      defaultLevel: "P1",
      decision: false,
      p0Criteria: "Never P0.",
      description: "Bad prefix.",
    },
    {
      module: "chat",
      id: "chat.mention",
      defaultLevel: "P1",
      decision: false,
      p0Criteria: "Urgent incident mention.",
      description: "First declaration.",
    },
    {
      module: "chat",
      id: "chat.mention",
      defaultLevel: "P2",
      decision: false,
      p0Criteria: "Duplicate.",
      description: "Second declaration.",
    },
  ]);
  assert.ok(problems.some((p) => p.includes("owning module prefix")), `expected prefix error: ${problems.join("; ")}`);
  assert.ok(problems.some((p) => p.includes("declared twice")), `expected duplicate error: ${problems.join("; ")}`);
});
