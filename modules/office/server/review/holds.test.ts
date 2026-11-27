import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { TaskView } from "@open-workspace/core/task";
import { memoryOffice } from "../locale/memory.ts";
import { isNotOffered, reviewHolds } from "./holds.ts";

/* Whose change to a document under review is held, and that turning the setting off lets no waiting task through (AGP-051, AGP-052). */

const person: ExecutionContext = { workspace: "default", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "page", requestId: "r" };
const callers: Record<string, ExecutionContext> = {
  "an outside app acting for a person": { ...person, channel: "mcp", delegation: { client: "quotes", name: "Quotes", grant: "g" } },
  "the person's Workspace Agent": { ...person, actor: { ...person.actor, agent: { id: "mochi", name: "Mochi" } } },
  "an agent's own account": { ...person, actor: { id: "mochi", name: "Mochi", kind: "agent" } },
  "a service account": { ...person, channel: "http", actor: { id: "pricing", name: "Pricing", kind: "service" } },
};

test("with the setting on, every caller but a person acting as themselves is held", async () => {
  const repository = memoryOffice();
  const holds = reviewHolds(repository);
  for (const [name, context] of Object.entries(callers)) assert.equal(await holds(context, "quote"), false, `${name}: off by default`);
  await repository.saveReview({ workspace: "default", file: "quote", enabled: true, reviewers: [], version: 1, updatedAt: 100, updatedBy: "ada" }, 0);
  for (const [name, context] of Object.entries(callers)) assert.equal(await holds(context, "quote"), true, name);
  assert.equal(await holds(person, "quote"), false, "the owner editing as themselves");
  assert.equal(await holds(callers["a service account"], "plan"), false, "another document");
  assert.equal(await holds({ ...callers["a service account"], workspace: "other" }, "quote"), false, "another organization");
});

test("a task queued while the setting was on is still held after it is turned off", async () => {
  const repository = memoryOffice();
  const queuedAt: Record<string, number> = { before: 150, after: 250 };
  const holds = reviewHolds(repository, { get: async (id) => id in queuedAt ? { id, createdAt: queuedAt[id] } as TaskView : undefined });
  await repository.saveReview({ workspace: "default", file: "quote", enabled: true, reviewers: [], version: 1, updatedAt: 100, updatedBy: "ada" }, 0);
  await repository.saveReview({ workspace: "default", file: "quote", enabled: false, reviewers: [], version: 2, disabledAt: 200, updatedAt: 200, updatedBy: "ada" }, 1);
  const agent = callers["a service account"];
  assert.equal(await holds({ ...agent, taskId: "before" }, "quote"), true, "queued before it was turned off");
  assert.equal(await holds({ ...agent, taskId: "after" }, "quote"), false, "queued afterwards");
  assert.equal(await holds(agent, "quote"), false, "a call made now");
  assert.equal(await holds({ ...person, taskId: "before" }, "quote"), false, "a person's own task is never held");
});

test("where the organization offers no worktrees, a change that would be held is refused, and nothing else is", async () => {
  const repository = memoryOffice();
  let offered = false;
  const holds = reviewHolds(repository, undefined, async (workspace) => workspace === "default" && offered);
  const agent = callers["an outside app acting for a person"];
  assert.equal(await holds(agent, "quote"), false, "a document without the setting is not held, offered or not");
  await repository.saveReview({ workspace: "default", file: "quote", enabled: true, reviewers: [], version: 1, updatedAt: 100, updatedBy: "ada" }, 0);
  for (const [name, context] of Object.entries(callers)) {
    await assert.rejects(holds(context, "quote"), (error: unknown) => isNotOffered(error) && error instanceof WorkspaceError
      && error.code === "not_enabled" && /does not offer worktrees; turn it on or turn off review for the document/.test(error.message), name);
  }
  assert.equal(await holds(person, "quote"), false, "a person editing as themselves is never held");
  offered = true;
  assert.equal(await holds(agent, "quote"), true);
});
