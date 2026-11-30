import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatAnnouncements } from "@open-workspace/server-core/chat-posts";
import type { OrganizationTaskReview } from "@open-workspace/server-core/service-accounts";
import { reviewedAnnouncement } from "./announcement.ts";
import type { RunWait } from "./repository.ts";
import type { EngineStepInput } from "./runner.ts";

test("a queued announcement rechecks the actual deciding human and assignment immediately before the transport sends", async () => {
  const actor = { id: "atlas", name: "Atlas", kind: "service" as const };
  const route: OrganizationTaskReview = { flow: "briefing", revision: 1, version: 3, owner: "bob", approvers: ["bob"] };
  const wait: RunWait = { id: "review", workspace: "test", flow: "briefing", run: "run", kind: "decision", step: "post", createdAt: 1, until: 10, state: "received",
    settledBy: { id: "bob", name: "Bob" }, body: { approved: true, version: 3, owner: "bob" } };
  const step: EngineStepInput = {
    key: "post", name: "Post", pointer: "/do/0/post", task: { call: "automation.announcement.review:1@default" },
    run: { id: "run", flow: "briefing", revision: 1, workspace: "test", mode: "live", at: 1, correlationId: "request", actor, state: "running" },
    context: { actor, workspace: "test", requestId: "request", channel: "automation", scopes: ["read", "write"] },
    input: { conversation: "room", text: "Synthetic announcement" }, signal: AbortSignal.timeout(5000),
    definition: { document: { dsl: "1.0.0", namespace: "default", name: "checked", version: "1.0.0" }, do: [] },
  };
  let sent = 0;
  let change: () => void = () => { route.version++; };
  const chat: ChatAnnouncements = {
    available: async () => true, goal: async () => undefined,
    destination: async () => ({ conversation: "room", name: "Team", members: ["ana", "bob"], service: "Atlas" }),
    async publish(_context, _destination, _text, _decision, authorize) {
      change();
      await authorize!();
      sent++;
      return "item";
    },
  };
  const { engine } = reviewedAnnouncement(() => chat, async (_step, binding) => {
    wait.announcement = binding;
    return { output: { approved: true } };
  }, async () => wait, { forRun: async () => route });
  await assert.rejects(engine(step), { code: "forbidden" });
  route.version = 3;
  delete route.owner;
  route.approvers = ["ana", "bob"];
  wait.body = { approved: true, version: 3 };
  change = () => { route.approvers = ["ana"]; };
  await assert.rejects(engine(step), { code: "forbidden" });
  assert.equal(sent, 0);
});
