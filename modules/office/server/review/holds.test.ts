import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { TaskView } from "@open-workspace/core/task";
import { inOwnConversation } from "@open-workspace/server-core/capabilities";
import { memoryOffice } from "../locale/memory.ts";
import { isAutonomousOrAgentCall, isNotOffered, isOutsideAgentCall, isOwnSecretaryConversationCall, reviewHolds } from "./holds.ts";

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

test("initiation-based defaults: verified own secretary conversation on own doc is direct while mention tasks, flows, forged contexts, and other owners' docs are held (BP60 N.3)", async () => {
  const repository = memoryOffice();
  const settings = new Map<string, string>([
    ["copilot.pendingChanges.ownRequests", "direct"],
    ["copilot.pendingChanges.autonomous", "pending"],
  ]);
  const configuration = {
    value: async <T,>(key: string) => settings.get(key) as T,
  };
  const docs = {
    entry: async (_workspace: string, file: string) => {
      if (file === "bob-doc") return { id: file, name: "Bob Doc", kind: "sheet" as const, parentId: null, createdAt: 1, modifiedAt: 1, accessOwner: "bob", owner: "bob", inTrash: false };
      if (file === "shared-doc") return { id: file, name: "Shared Doc", kind: "sheet" as const, parentId: "drv-1", createdAt: 1, modifiedAt: 1, accessOwner: "drv-1", owner: "ada", sharedDriveId: "drv-1", inTrash: false };
      return { id: file, name: "Quote", kind: "sheet" as const, parentId: null, createdAt: 1, modifiedAt: 1, accessOwner: "ada", owner: "ada", inTrash: false };
    },
  };
  let offered = true;
  const holds = reviewHolds(repository, undefined, async () => offered, configuration, docs);

  const forgedSecretary = callers["the person's Workspace Agent"];
  const ownSecretary = inOwnConversation(forgedSecretary);
  const mentionTaskSecretary: ExecutionContext = { ...ownSecretary, taskId: "mention-task-1" };
  const autonomousSecretary: ExecutionContext = {
    ...person,
    actor: { ...person.actor, agent: { id: "mochi", name: "Mochi", onItsOwn: true } },
  };
  const flowSecretary: ExecutionContext = {
    ...ownSecretary,
    flowStep: { file: "f1" },
  };
  const personalFlowPerson: ExecutionContext = {
    ...person,
    channel: "automation",
    flowStep: { file: "f2" },
  };
  const automationChannelPerson: ExecutionContext = {
    ...person,
    channel: "automation",
  };
  const outsideApp = callers["an outside app acting for a person"];
  const service = callers["a service account"];

  assert.equal(isOwnSecretaryConversationCall(ownSecretary), true);
  assert.equal(isOwnSecretaryConversationCall(forgedSecretary), false, "unmarked agent context must not bypass ownConversation symbol");
  assert.equal(isOwnSecretaryConversationCall(mentionTaskSecretary), false, "mention task with taskId must not count as own conversation");
  assert.equal(isOwnSecretaryConversationCall(autonomousSecretary), false);
  assert.equal(isOwnSecretaryConversationCall(flowSecretary), false);
  assert.equal(isOwnSecretaryConversationCall(personalFlowPerson), false);
  assert.equal(isOwnSecretaryConversationCall(outsideApp), false);
  assert.equal(isOwnSecretaryConversationCall(service), false);

  assert.equal(isAutonomousOrAgentCall(person), false);
  assert.equal(isAutonomousOrAgentCall(personalFlowPerson), true);
  assert.equal(isAutonomousOrAgentCall(automationChannelPerson), true);

  // Default settings with strict doc OFF and worktrees ON: verified own secretary on own personal doc writes direct;
  // forged contexts, mention tasks, personal flows, another person's doc, Shared Drive docs, and autonomous/outside callers all go to worktree.
  assert.equal(await holds(person, "quote"), false);
  assert.equal(await holds(ownSecretary, "quote"), false, "own request on own personal doc defaults to direct");
  assert.equal(await holds(forgedSecretary, "quote"), true, "forged context without ownConversation symbol must be held");
  assert.equal(await holds(mentionTaskSecretary, "quote"), true, "mention task with taskId must be held");
  assert.equal(await holds(personalFlowPerson, "quote"), true, "personal flow step must be held");
  assert.equal(await holds(automationChannelPerson, "quote"), true, "automation channel must be held");
  assert.equal(await holds(ownSecretary, "bob-doc"), true, "own secretary editing another person's personal document must be held");
  assert.equal(await holds(ownSecretary, "shared-doc"), true, "own secretary editing a Shared Drive document must be held");
  assert.equal(await holds(autonomousSecretary, "quote"), true, "proactive secretary defaults to pending");
  assert.equal(await holds(flowSecretary, "quote"), true, "flow step defaults to pending");
  assert.equal(await holds(outsideApp, "quote"), true, "outside app defaults to pending");
  assert.equal(await holds(service, "quote"), true, "service account defaults to pending");

  // Strict doc ON forces worktree even for person's own secretary conversation and personal flows.
  await repository.saveReview({ workspace: "default", file: "quote", enabled: true, reviewers: [], version: 1, updatedAt: 100, updatedBy: "ada" }, 0);
  assert.equal(await holds(ownSecretary, "quote"), true, "strict doc overrides ownRequests=direct");
  assert.equal(await holds(personalFlowPerson, "quote"), true, "strict doc holds personal flow");
  assert.equal(await holds(person, "quote"), false, "human editing directly is never held");

  // Strict doc OFF + ownRequests=pending holds own secretary too.
  await repository.saveReview({ workspace: "default", file: "quote", enabled: false, reviewers: [], version: 2, disabledAt: 200, updatedAt: 200, updatedBy: "ada" }, 1);
  settings.set("copilot.pendingChanges.ownRequests", "pending");
  assert.equal(await holds(ownSecretary, "quote"), true, "ownRequests=pending holds own secretary");

  // autonomous=direct lets own autonomous secretary and personal flows write directly on personal docs,
  // while Owner Decision A1 permanently forces outside MCP/OAuth/browser agents, external agent accounts,
  // service accounts, unverified/forged agent calls, and Shared Drive edits to pending (worktree).
  settings.set("copilot.pendingChanges.autonomous", "direct");
  assert.equal(isOutsideAgentCall(outsideApp), true);
  assert.equal(isOutsideAgentCall(callers["an agent's own account"]), true);
  assert.equal(isOutsideAgentCall(service), true);
  assert.equal(isOutsideAgentCall(forgedSecretary), true);
  assert.equal(isOutsideAgentCall(autonomousSecretary), false);
  assert.equal(isOutsideAgentCall(personalFlowPerson), false);
  assert.equal(await holds(autonomousSecretary, "quote"), false);
  assert.equal(await holds(personalFlowPerson, "quote"), false);
  assert.equal(await holds(outsideApp, "quote"), true, "Owner Decision A1: outside app permanently forced to pending");
  assert.equal(await holds(callers["an agent's own account"], "quote"), true, "Owner Decision A1: external agent permanently forced to pending");
  assert.equal(await holds(service, "quote"), true, "Owner Decision A1: service account permanently forced to pending");
  assert.equal(await holds(forgedSecretary, "quote"), true, "Owner Decision A1: non-own-secretary agent call permanently forced to pending");
  assert.equal(await holds(mentionTaskSecretary, "quote"), true, "Owner Decision A1: mention task permanently forced to pending");
  assert.equal(await holds(ownSecretary, "shared-doc"), true, "Owner Decision A1: Shared Drive edit stays pending");
  assert.equal(await holds(autonomousSecretary, "shared-doc"), true, "Owner Decision A1: Shared Drive autonomous edit stays pending");

  // When organization does not offer worktrees and strict doc is OFF, non-strict docs are not held.
  settings.set("copilot.pendingChanges.autonomous", "pending");
  offered = false;
  assert.equal(await holds(outsideApp, "quote"), false);
});

test("reviewHolds fails closed on missing/errored doc lookup and holds another person's personal doc even when autonomous=direct (Round 1 Finding #1)", async () => {
  const repository = memoryOffice();
  const settings = new Map<string, string>([
    ["copilot.pendingChanges.ownRequests", "direct"],
    ["copilot.pendingChanges.autonomous", "direct"],
  ]);
  const configuration = {
    value: async <T,>(key: string) => settings.get(key) as T,
  };
  const docs = {
    entry: async (_workspace: string, file: string) => {
      if (file === "throw-doc") throw new Error("transient storage error");
      if (file === "missing-doc") return undefined;
      if (file === "bob-doc") return { id: file, name: "Bob Doc", kind: "doc" as const, parentId: null, createdAt: 1, modifiedAt: 1, accessOwner: "bob", owner: "bob", inTrash: false };
      if (file === "shared-doc") return { id: file, name: "Shared Doc", kind: "doc" as const, parentId: "drv-1", createdAt: 1, modifiedAt: 1, accessOwner: "drv-1", owner: "ada", sharedDriveId: "drv-1", inTrash: false };
      return { id: file, name: "Ada Doc", kind: "doc" as const, parentId: null, createdAt: 1, modifiedAt: 1, accessOwner: "ada", owner: "ada", inTrash: false };
    },
  };
  const holds = reviewHolds(repository, undefined, async () => true, configuration, docs);

  const ownSecretary = inOwnConversation(callers["the person's Workspace Agent"]);
  const autonomousSecretary: ExecutionContext = {
    ...person,
    actor: { ...person.actor, agent: { id: "mochi", name: "Mochi", onItsOwn: true } },
  };
  const personalFlow: ExecutionContext = { ...person, channel: "automation", flowStep: { file: "f1" } };

  // Fail closed when docs.entry throws or returns undefined.
  for (const file of ["throw-doc", "missing-doc"]) {
    assert.equal(await holds(ownSecretary, file), true, `${file} must fail closed for own secretary`);
    assert.equal(await holds(autonomousSecretary, file), true, `${file} must fail closed for autonomous secretary`);
    assert.equal(await holds(personalFlow, file), true, `${file} must fail closed for personal flow`);
  }

  // Another person's personal doc AND Shared Drive docs stay held even with autonomous=direct and ownRequests=direct!
  for (const file of ["bob-doc", "shared-doc"]) {
    assert.equal(await holds(ownSecretary, file), true, `${file} must stay pending for own secretary`);
    assert.equal(await holds(autonomousSecretary, file), true, `${file} must stay pending for autonomous secretary even when autonomous=direct`);
    assert.equal(await holds(personalFlow, file), true, `${file} must stay pending for personal flow even when autonomous=direct`);
  }

  // Actor's own personal doc still respects ownRequests=direct and autonomous=direct.
  assert.equal(await holds(ownSecretary, "ada-doc"), false);
  assert.equal(await holds(autonomousSecretary, "ada-doc"), false);
  assert.equal(await holds(personalFlow, "ada-doc"), false);
});
