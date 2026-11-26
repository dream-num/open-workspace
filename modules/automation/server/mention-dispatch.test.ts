import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { GrantItem } from "@open-workspace/core/grant";
import { createRegistry } from "@open-workspace/server-core/capabilities";
import { localIdentity } from "@open-workspace/server-core/identity";
import { memoryAutomation } from "./memory.ts";
import { mentionReach, startMentionDispatch } from "./mention-dispatch.ts";
import { mentionableConnectors } from "./mentionable.ts";
import type { OutsideRequest, OutsideTransport } from "./outside.ts";
import type { Connector, StoredMentionTask } from "./repository.ts";

const context: ExecutionContext = { workspace: "org", actor: { kind: "person", id: "ada", name: "Ada" }, scopes: ["read", "write"], role: "member", channel: "automation", requestId: "request" };
const connector: Connector = {
  workspace: context.workspace, id: "assistant", name: "Assistant", kind: "agent", enabled: true, review: "allowed", address: "https://example.org/",
  audience: { everyone: true, places: ["chat"], people: [], groups: [] }, data: { private: false, kinds: ["*"] },
  signIn: { kind: "none" }, operations: [], createdAt: 0, changedAt: 0, changedBy: "admin", version: 1,
};
const threadItem: GrantItem = {
  grant: "grant", id: "thread-item", acts: ["chat.message.get", "chat.message.send"], resource: { kind: "chat.thread", id: "thread" },
  confirm: false, source: "consent", createdAt: 0, grantedBy: "ada",
};
const task: StoredMentionTask = {
  workspace: context.workspace, id: "task", author: context.actor.id, connector: connector.id, endpoint: connector.address,
  sequence: 1, createdAt: 0, grantExpiresAt: 10, state: "running", thread: "thread", message: "source", conversation: "room",
  files: [], reach: mentionReach(context.workspace, "thread", [], [threadItem.id]), deadline: 8,
};

async function fixture(transport?: OutsideTransport) {
  const repository = memoryAutomation();
  await repository.putConnector(connector);
  const registry = createRegistry({ checkOutputs: true });
  registry.registerAgentPolicy({ async decide() { return { decision: "allowed", because: "Approved for testing", rule: { level: "organization", key: "external" } }; } });
  const workspace = { id: context.workspace, name: "Example", role: "member" as const };
  const identity = { ...localIdentity(async () => workspace), delegation: async () => ({ kind: "person" as const, user: context.actor, scopes: context.scopes,
    workspace, via: { grant: threadItem.grant, client: connector.id, name: connector.name } }) };
  const items = [{ ...threadItem }];
  let references = 0;
  const credentials = { registerTasks() {}, async end() {}, async grantItems() { return items; }, async reference() { references++; return "one-use"; } };
  const api = startMentionDispatch({
    repository, registry, identity, credentials: () => credentials, mentionable: mentionableConnectors(repository, undefined, async () => true),
    now: () => 3, timeoutMs: async () => 30_000, origin: () => "https://workspace.test", checkSending: async () => {}, transport,
  });
  registry.register(api.capabilities);
  return { api, repository, items, references: () => references };
}

test("a mention grant cannot replace a revoked item or combine grants from different parents", async () => {
  const { api, items } = await fixture();
  items.push({ ...threadItem, id: "later" });
  items[0].revokedAt = 2;
  assert.equal(await api.grant(task, context), undefined);
  const first = { ...task, reach: { ...task.reach, items: [] } };
  assert.deepEqual(await api.grant(first, context), { id: threadItem.grant, items: ["later"] });
  items[1].acts = ["chat.message.get"];
  items.push({ ...threadItem, id: "different", grant: "another", acts: ["chat.message.send"] });
  assert.equal(await api.grant(first, context), undefined);
});

test("the A2A transport gets the remaining time and only the task reference; failures keep their bodies private", async () => {
  let sent: OutsideRequest | undefined;
  const { api, references } = await fixture(async outgoing => {
    sent = outgoing;
    throw Error("remote diagnostic containing credential material");
  });
  await assert.rejects(api.rpc(task, context, threadItem.grant, { method: "send", messageId: "task", text: "Help" }), {
    code: "unavailable", message: "The outside agent could not be reached within the connection's time limit.",
  });
  assert.equal(sent?.timeoutMs, 5);
  assert.deepEqual(sent.rules, { privateNetworks: false, loopback: false });
  const request = JSON.parse(sent.body!);
  assert.deepEqual(request.params.message.parts[1].data.credential, { reference: "one-use", tokenEndpoint: "https://workspace.test/workspace-api/oauth/token" });
  assert.equal(references(), 1);
});

test("following a remote task refuses another task's answer and an address changed since admission", async () => {
  let calls = 0;
  const { api, repository } = await fixture(async request => {
    calls++;
    const body = JSON.parse(request.body!);
    return { status: 200, headers: {}, truncated: false, text: JSON.stringify({ id: body.id, jsonrpc: "2.0",
      result: { id: "other", status: { state: "TASK_STATE_WORKING" } } }) };
  });
  const poll = { method: "get", remote: "expected" } as const;
  await assert.rejects(api.rpc(task, context, threadItem.grant, poll), { code: "invalid_input" });
  await repository.putConnector({ ...connector, address: "https://new.example.org/", version: 2 }, 1);
  await assert.rejects(api.rpc(task, context, threadItem.grant, poll), { code: "forbidden" });
  assert.equal(calls, 1);
});

test("lowering an agent's time limit shortens the original task deadline across polls", async () => {
  const budgets: number[] = [];
  const { api, repository } = await fixture(async request => {
    budgets.push(request.timeoutMs);
    return { status: 200, headers: {}, truncated: false, text: JSON.stringify({ id: JSON.parse(request.body!).id, jsonrpc: "2.0",
      result: { id: "remote", status: { state: "TASK_STATE_WORKING" } } }) };
  });
  assert.equal(await api.timeoutMs(connector), 30_000);
  assert.equal(await api.timeoutMs({ ...connector, timeoutMs: 60_000 }), 30_000);
  const running = { ...task, dispatchStartedAt: 0, deadline: 30_000 };
  const poll = { method: "get", remote: "remote" } as const;
  await repository.putConnector({ ...connector, version: 2, timeoutMs: 6 }, 1);
  await api.rpc(running, context, threadItem.grant, poll);
  assert.deepEqual(budgets, [3]);
  await repository.putConnector({ ...connector, version: 3, timeoutMs: 2 }, 2);
  await assert.rejects(api.rpc(running, context, threadItem.grant, poll), { code: "precondition_failed" });
  assert.deepEqual(budgets, [3]);
});
