import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { spaceMeetingPlanner } from "./space-meetings.ts";

const ctx: ExecutionContext = {
  workspace: "default", role: "member", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read"], channel: "http", requestId: "r1",
};

test("spaceMeetingPlanner finds up to three common openings across time zones without reading event titles", async () => {
  const planner = spaceMeetingPlanner();
  const slots = await planner.proposeSlots(ctx, {
    from: Date.parse("2026-12-07T00:00:00Z"),
    to: Date.parse("2026-12-11T23:59:00Z"),
    durationMinutes: 30,
    people: [
      { person: "ada", timeZone: "America/New_York", busy: [] },
      { person: "carol", timeZone: "Europe/London", busy: [{ start: Date.parse("2026-12-07T14:00:00Z"), end: Date.parse("2026-12-07T14:30:00Z") }] },
    ],
  });
  assert.equal(slots.length, 3);
  assert.equal(slots[0].start, "2026-12-07T14:30:00.000Z");
});

test("spaceMeetingPlanner drafts agenda using model when ready and falls back cleanly otherwise", async () => {
  const fallback = spaceMeetingPlanner();
  const drafted = await fallback.draftAgenda(ctx, {
    title: "Launch review",
    messages: [{ author: "Ada", text: "Check rollout blockers before Friday." }],
  });
  assert.equal(drafted.title, "Launch review");
  assert.equal(drafted.agenda, "• Check rollout blockers before Friday.");

  const withModel = spaceMeetingPlanner({
    models: {
      available: async () => ({ state: "ready" }),
      generate: async () => ({
        text: "",
        output: { title: "Launch checklist sync", agenda: "• Confirm rollout blockers\n• Assign owners" },
        usage: { inputTokens: 10, outputTokens: 10 },
      }) as never,
    },
  });
  const modelDraft = await withModel.draftAgenda(ctx, {
    messages: [{ author: "Ada", text: "Check rollout blockers before Friday." }],
  });
  assert.equal(modelDraft.title, "Launch checklist sync");
  assert.equal(modelDraft.agenda, "• Confirm rollout blockers\n• Assign owners");
});
