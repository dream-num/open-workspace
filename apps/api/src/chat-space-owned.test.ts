import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { KnowledgePassage } from "@open-workspace/core/knowledge";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";

interface ChatMessage { sender: { id: string; kind: string; name: string; face?: { shape: string; color: string; eyes: string }; spaceAgent?: boolean }; text: string }

test("a space-owned agent answers from shared files and messages through the model queue after a manager change (CA9)", async t => {
  const site = await accountsServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,authorization,admin,localization,files,drive,office,exchange,knowledge,calendar,todos,chat,notifications,automation,models,copilot",
  });
  const admin = await site.person("ada", "owner"), bob = await site.person("bob", "member"), lee = await site.person("lee", "member");
  const ok = async (id: string, input: object, who: Headers = admin) => {
    const response = await site.capability(id, input, who);
    assert.equal(response.status, 200, id + " " + response.body.code);
    return response.body;
  };
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const prompts: string[] = [];
  const model = await startModelStub({ onChat(prompt: string) { prompts.push(prompt); } });
  t.after(() => model.close());
  await site.database.accounts.addAdministrator("ada@example.com", Date.now());
  await site.database.accounts.claimAdministrator("ada@example.com", "ada");
  const connection = await ok("models.connection.create", { preset: "openai-compatible", name: "Space answers", address: model.url, key: model.key });
  assert.equal((await ok("models.connection.test", { id: connection.id })).ok, true);
  await ok("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
  await turnOnWithDefaults((id, args) => site.capability(id, args, admin), ["knowledge.answers"]);
  const { id: conversation } = await ok("chat.conversation.create", { kind: "space", name: "Sales", people: ["bob", "lee"] });
  const other = await ok("chat.conversation.create", { kind: "space", name: "Operations", people: ["bob", "lee"] });
  const { id } = (await ok("chat.agent.get", { conversation })).offers.space;
  await ok("chat.agent.appoint", { conversation, agent: id, duties: ["answering", "summaries"] });
  await ok("chat.member.update", { conversation, user: "bob", role: "manager" });
  assert.equal((await site.capability("chat.member.update", { conversation, user: "ada", role: "member" }, bob)).status, 403);
  await ok("chat.member.update", { conversation, user: "bob", role: "owner" });
  await ok("chat.member.update", { conversation, user: "ada", role: "member" }, bob);
  assert.equal((await site.capability("chat.agent.stop", { conversation }, admin)).status, 200);
  // An organization administrator can stop any space. The new owner can restart the same identity.
  await ok("chat.agent.appoint", { conversation, agent: id, duties: ["answering"] }, bob);
  await ok("chat.member.update", { conversation, user: "lee", role: "owner" }, bob);
  await ok("chat.member.update", { conversation, user: "bob", role: "member" }, lee);
  assert.equal((await site.capability("chat.agent.stop", { conversation }, bob)).status, 403);
  const { agent } = await ok("chat.agent.get", { conversation }, lee);
  const name = "Studio Guide";
  const face = { shape: "cat", color: "#14b3a5", eyes: "#202124" };
  await ok("chat.agent.update", { conversation, revision: agent.revision, duration: "P7D", displayName: name, face }, lee);
  assert.deepEqual((await ok("identity.delegation.list", {}, bob)).appointments, []);
  for (const [module, word, code] of [["chat", "Maplequartz", "BLUE-839"], ["drive", "Owlbirch", "GREEN-642"]]) {
    const text = word + " team code is " + code + ".";
    await ok("chat.message.send", { conversation: other.id, text: word + " other code is RED-712." });
    const source = module === "chat" ? await ok("chat.message.send", { conversation, text })
      : await ok("office.document.create", { kind: "doc", name: "Brief", text });
    if (module === "drive") {
      await ok("chat.file.grant", { conversation, files: [source.id], to: "conversation", role: "viewer" });
      await ok("chat.message.send", { conversation, text: "Shared brief", files: [source.id] });
    }
    const deadline = Date.now() + 30_000;
    while (!(await ok("knowledge.search", { query: word, module }, bob)).passages.some((entry: KnowledgePassage) => entry.resource.id === source.id)) {
      assert.ok(Date.now() < deadline, "indexed the " + module + " source");
      await wait(100);
    }
    const response = await fetch(`http://127.0.0.1:${model.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4.1", responses: [{ text: JSON.stringify({ found: true, answer: code, used: [1] }) }] }) });
    assert.equal(response.status, 200);
    const question = await ok("chat.message.send", { conversation, text: `@${name} What is the ${word} team code?`,
      mentions: [{ ref: { kind: "agent", id, resource: { workspace: "default", type: "chat.conversation", id: conversation } }, start: 0, length: name.length + 1 }] }, bob);
    let reply: ChatMessage | undefined;
    while (!reply) {
      reply = (await ok("chat.message.list", { conversation, thread: question.id }, bob)).messages.find((entry: ChatMessage) => entry.sender.id === id);
      assert.ok(Date.now() < deadline, "answered from " + module);
      if (!reply) await wait(100);
    }
    assert.ok(reply.sender.kind === "app" && reply.sender.spaceAgent);
    assert.equal(reply.sender.name, name);
    assert.deepEqual(reply.sender.face, face);
    assert.equal(reply.text, code);
    assert.ok(prompts.at(-1)?.includes(code));
    assert.ok(!prompts.at(-1)?.includes("RED-712"));
  }
});
