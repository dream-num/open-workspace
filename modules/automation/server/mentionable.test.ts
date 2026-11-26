import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryAutomation } from "./memory.ts";
import { mentionableConnectors } from "./mentionable.ts";
import type { Connector } from "./repository.ts";

test("list and lookup expose only the reviewed connector admitted here for this person", async () => {
  const repository = memoryAutomation();
  let on = true;
  const mentions = mentionableConnectors(repository, { groupsOf: async (_, person) => person === "bob" ? ["sales"] : [] }, async () => on);
  const poll: Connector = {
    workspace: "one", id: "poll", name: "Poll", kind: "agent", enabled: true, review: "allowed",
    card: { name: "Poll", description: "Create a poll\nin Chat", skills: [], fetchedAt: 1 },
    address: "https://example.org", signIn: { kind: "none" }, operations: [], data: { kinds: [], private: false },
    audience: { everyone: false, people: ["ada"], groups: ["sales"], places: ["chat"] },
    createdAt: 1, changedAt: 1, changedBy: "admin", version: 1,
  };
  await repository.putConnector(poll);
  const offered = { id: "poll", name: "Poll", kind: "agent", description: "Create a poll in Chat" };
  for (const person of ["ada", "bob"]) {
    assert.deepEqual(await mentions.list("one", person, "chat"), [offered]);
    assert.deepEqual(await mentions.get("one", person, "chat", "poll"), offered);
  }
  async function hidden(workspace = "one", person = "ada") {
    assert.deepEqual(await mentions.list(workspace, person, "chat"), []);
    assert.equal(await mentions.get(workspace, person, "chat", "poll"), undefined);
  }
  await hidden("two");
  await hidden("one", "carol");
  await repository.putConnector({ ...poll, audience: { ...poll.audience, everyone: true } }, poll.version);
  assert.deepEqual(await mentions.list("one", "carol", "chat"), [offered]);
  on = false;
  await hidden();
  on = true;
  for (const change of [{ enabled: false }, { review: "waiting" }, { review: "changed" }, { kind: "mcp", review: undefined, card: undefined }, { audience: { ...poll.audience, places: [] } }] satisfies Partial<Connector>[]) {
    await repository.putConnector({ ...poll, ...change }, poll.version);
    await hidden();
  }
  const tool: Connector = { ...poll, id: "lookup", kind: "mcp", review: undefined, card: undefined,
    operations: [{ name: "read", reads: true, input: { type: "object" }, state: "allowed", seenAt: 1 }] };
  await repository.putConnector(poll, poll.version);
  await repository.putConnector(tool);
  const picker = mentionableConnectors(repository, undefined, async () => true, async (workspace, person) => {
    assert.equal(workspace, "one");
    assert.equal(person, "ada");
    return on;
  });
  on = false;
  const listed = async () => (await picker.list("one", "ada", "chat")).map(item => item.id).sort();
  assert.deepEqual(await listed(), ["lookup", "poll"]);
  assert.deepEqual(await picker.get("one", "ada", "chat", poll.id), offered);
  assert.equal(await picker.get("one", "ada", "chat", tool.id), undefined);
  on = true;
  assert.equal((await picker.get("one", "ada", "chat", tool.id))?.kind, "mcp");
  await repository.putConnector({ ...tool, operations: tool.operations.map(operation => ({ ...operation, state: "off" })) }, tool.version);
  assert.deepEqual(await listed(), ["poll"]);
  assert.equal(await picker.get("one", "ada", "chat", tool.id), undefined);
});
