import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { AUTOMATION_REPOSITORY, type Connector } from "@open-workspace/automation-server/repository";
import { mentionableConnectors } from "@open-workspace/automation-server/testing";
import { toolName } from "@open-workspace/core/capability";
import { CHAT_POSTS, type ChatPosts } from "@open-workspace/server-core/chat-posts";
import { MENTION_TASKS, type MentionTasks } from "@open-workspace/server-core/mention-tasks";
import { MENTIONABLE } from "@open-workspace/server-core/mentionable";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

const [engine, directory, mode] = process.argv.slice(2);
assert.ok(directory && ["sqlite", "postgres"].includes(engine) && ["tasks-first", "chat-first", "no-tasks"].includes(mode));
const withTasks = mode !== "no-tasks";

test(engine + ": Chat with " + mode + " through the workspace server", async (t) => {
  const { createHomeserver } = await import(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url).href);
  const key = "chat-mentions-fixture-key";
  const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
  const port = await matrix.listen(0);
  let getPosts!: () => ChatPosts;
  const started: Parameters<MentionTasks["start"]>[0][] = [];
  let lookups = 0;
  const provider: ServerModule = {
    manifest: { id: "mentionfixture", version: "0.1.0", platform: PLATFORM_API, testing: true,
      provides: [withTasks ? MENTION_TASKS : MENTIONABLE], optional: [CHAT_POSTS] },
    start(host, services) {
      if (withTasks) {
        const order = host.modules!.map((module) => module.id);
        assert.equal(order.indexOf("mentionfixture") < order.indexOf("chat"), mode === "tasks-first");
        getPosts = () => {
          const posts = services.find(CHAT_POSTS);
          assert.ok(posts, "Chat is installed when the task posts");
          return posts;
        };
        services.provide(MENTION_TASKS, { async start(input) {
          await getPosts().post({ ...input, id: "answer-" + input.message, text: "@Poll has an answer", task: "task-" + input.message });
          started.push(input);
        } });
      } else services.provide(MENTIONABLE, {
        async list() { lookups++; return []; },
        async get() { lookups++; return undefined; },
      });
      return {};
    },
  };
  // Exercise Chat's optional handoff in both orders, with the real connector directory and a recording task provider.
  const directoryFixture: ServerModule = {
    manifest: { id: "connectorfixture", version: "0.1.0", platform: PLATFORM_API, testing: true,
      requires: [AUTOMATION_REPOSITORY, MEMBERSHIPS], provides: [MENTIONABLE] },
    start(host, services) {
      services.provide(MENTIONABLE, mentionableConnectors(services.get(AUTOMATION_REPOSITORY), services.get(MEMBERSHIPS), host.isOn));
      return {};
    },
  };
  const modules = installed.filter((module) => module.manifest.id !== "automation");
  if (withTasks) modules.push(directoryFixture);
  const server = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,admin,chat,mentionfixture" + (withTasks ? ",connectorfixture,directoryfixture" : ""),
    WORKSPACE_TESTING: "1", WORKSPACE_DATA: directory, WORKSPACE_DATABASE: engine,
    ...(engine === "postgres" && { WORKSPACE_DATABASE_URL: process.env.WORKSPACE_TEST_DATABASE_URL! }),
    WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + port, WORKSPACE_CHAT_MATRIX_JWT_KEY: key,
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
  }, mode === "tasks-first" ? [provider, ...modules] : [...modules, provider])
    .finally(() => t.after(() => matrix.close()));

  const owner = await server.person("ada", "owner", "default", 3_600_000);
  const guest = await server.person("guest", "guest", "default", 3_600_000);
  const member = await server.person("bob", "member", "default", 3_600_000);
  const events = (type: string) => server.database.work.outbox.list({ workspace: "default", type, limit: 100 });

  for (const channel of ["http", "mcp"]) await t.test(channel, async () => {
    async function call(id: string, input: object, who: Headers = owner) {
      if (channel === "http") {
        const answer = await server.capability(id, input, who);
        return { body: answer.body, error: answer.status >= 400 };
      }
      const { result, error } = (await server.mcp("tools/call", { name: toolName(id), arguments: input }, who)).body;
      assert.ok(result, id + ": " + error?.message);
      return { body: result.isError ? result.structuredContent : JSON.parse(result.content[0].text), error: !!result.isError };
    }
    async function ok(id: string, input: object, who: Headers = owner) {
      const { error, body } = await call(id, input, who);
      assert.equal(error, false, id + ": " + body?.message);
      return body;
    }
    const conversation = (await ok("chat.conversation.create", { kind: "space", name: channel, people: ["bob", "guest"], allowsGuests: true })).id;
    const view = (who: Headers = owner) => ok("chat.conversation.get", { conversation }, who);
    const read = (message: string, who: Headers = owner) => ok("chat.message.get", { conversation, message }, who);
    const resource = { workspace: "default", type: "chat.conversation", id: conversation };
    const id = "poll-" + channel;
    const draft = { conversation, text: "@Poll", mentions: [{ ref: { kind: "connector", id, resource }, start: 0, length: 5 }] };
    if (!withTasks) {
      assert.deepEqual((await view()).mentionableConnectors, []);
      assert.ok((await call("chat.message.send", draft)).error);
      assert.equal(lookups, 0);
      return;
    }

    const connector: Connector = {
      workspace: "default", id, name: "Poll", kind: "agent", address: "https://agent.test", signIn: { kind: "none" },
      enabled: true, review: "allowed", card: { name: "Poll", description: "Run a poll", skills: [], fetchedAt: 1 },
      audience: { everyone: true, people: [], groups: [], places: [] }, data: { kinds: [], private: false }, operations: [],
      createdAt: 1, changedAt: 1, changedBy: "ada", version: 1,
    };
    const registry = server.database.automation;
    assert.ok(await registry.putConnector(connector));
    assert.deepEqual((await view()).mentionableConnectors, []);
    assert.ok((await call("chat.message.send", draft)).error, "a reviewed connector needs admission specifically for Chat");
    const admitted: Connector = { ...connector, audience: { ...connector.audience, places: ["chat"] }, version: 2 };
    assert.ok(await registry.putConnector(admitted, connector.version));
    assert.deepEqual((await view()).mentionableConnectors, [{ id, kind: "agent", name: "Poll", description: "Run a poll" }]);
    assert.deepEqual((await view(guest)).mentionableConnectors, []);
    const guestAnswer = await call("chat.message.send", draft, guest);
    assert.ok(guestAnswer.error);
    assert.match(guestAnswer.body.message, /guest/i);

    const before = (await events("chat.mention.created")).length;
    const send = { ...draft, id: randomUUID() };
    const first = await ok("chat.message.send", send);
    const sent = await events("chat.mention.created");
    assert.equal(sent.length, before + 1);
    const { mention, author, readable } = sent[0].data as { mention: object; author: { id: string }; readable: boolean };
    assert.deepEqual(mention, { ...draft.mentions[0].ref, anchor: { kind: "message", id: first.id } });
    assert.equal(author.id, "ada");
    assert.equal(readable, false);
    assert.equal((await ok("chat.message.send", send)).id, first.id);
    const source = await read(first.id);
    assert.deepEqual(source.mentions[0].ref, mention);
    await ok("chat.message.send", { conversation, text: source.text, mentions: source.mentions });
    await ok("chat.message.send", { conversation, text: "@Poll" });
    await ok("chat.message.edit", { ...draft, message: first.id, everyone: false });

    const target = { workspace: "default", conversation, thread: first.id, connector: id, requester: "ada" };
    const until = Date.now() + 10_000;
    while (!started.some((entry) => entry.message === first.id)) {
      assert.ok(Date.now() < until, "the mention reached the task handler and the handler posted its answer");
      await wait(50);
    }
    assert.deepEqual(started.filter((entry) => entry.conversation === conversation), [{ ...target, message: first.id }]);
    const task = "task-" + first.id;
    const posted = { ...target, id: "answer-" + first.id, text: "@Poll has an answer", task };
    const reply = posted.id;
    const answer = await read(reply, member);
    assert.equal(await getPosts().post(posted), reply);
    assert.deepEqual(answer.sender, { kind: "app", id, name: "Poll" });
    assert.equal(answer.text, posted.text);
    const state = await getPosts().setState({ ...target, task, state: "queued", sequence: 0 });
    assert.equal(await getPosts().setState({ ...target, task, state: "running", sequence: 1 }), state);
    for (const sequence of [0, 1]) assert.equal(await getPosts().setState({ ...target, task, state: "failed", sequence }), state);
    assert.deepEqual((await read(state)).task, { task, state: "running", requester: "ada", canCancel: true });
    assert.equal((await read(state, member)).task.canCancel, false);
    assert.equal(await getPosts().setState({ ...target, task, state: "completed", sequence: 2 }), state);
    assert.equal((await read(state)).task.canCancel, false);

    assert.equal((await events("chat.mention.created")).length, before + 1, "replay, copy, plain text, edit and app posts are inert");
    // Encryption has no public setter yet. Set the stored property and exercise the normal readers and writers.
    const room = await server.database.chat.conversation("default", conversation);
    assert.ok(room);
    await server.database.chat.putConversation({ ...room, encrypted: true });
    assert.deepEqual((await view()).mentionableConnectors, []);
    const encrypted = await call("chat.message.send", draft);
    assert.ok(encrypted.error);
    assert.match(encrypted.body.message, /encrypt/i);
    await assert.rejects(getPosts().post({ ...posted, id: randomUUID() }));
    await server.database.chat.putConversation(room);
    assert.equal((await server.capability("workspace.module.turn", { module: "chat", on: false }, owner)).status, 200);
    await assert.rejects(getPosts().post(posted));
    await assert.rejects(getPosts().setState({ ...target, task, state: "completed", sequence: 2 }));
    assert.equal((await server.capability("workspace.module.turn", { module: "chat", on: true }, owner)).status, 200);
    assert.ok(await registry.putConnector({ ...admitted, enabled: false, version: 3 }, admitted.version));
    await assert.rejects(getPosts().post({ ...posted, id: randomUUID() }));
    await assert.rejects(getPosts().setState({ ...target, task, state: "failed", sequence: 3 }));
    const audit = await server.database.work.audit.list({ workspace: "default", actor: id, capability: "chat.app.post", limit: 10 });
    for (const record of [audit.find((entry) => entry.outcome === "done"), audit.find((entry) => entry.outcome !== "done")]) {
      assert.ok(record);
      assert.equal(record.actor.kind, "service");
      assert.equal(record.operation?.onBehalfOf, target.requester);
      assert.equal(record.operation?.parent?.id, conversation);
      assert.equal(record.taskId, task);
    }
    const notifications = (await events("chat.notification.created")).length;
    const person = { conversation, text: "@bob", mentions: [{ ref: { kind: "person", id: "bob", resource }, start: 0, length: 4 }], id: randomUUID() };
    await ok("chat.message.send", person);
    await ok("chat.message.send", person);
    assert.equal((await events("chat.notification.created")).length, notifications + 1);
    assert.equal((await events("chat.mention.created")).length, before + 2);

    // The directory owns the label. A changed group's name also moves the next mention's UTF-16 range.
    const group = await server.capability("organization.group.save", { name: "Team" }, owner);
    assert.equal(group.status, 200);
    const agent = "agent-" + channel;
    await ok("directoryfixture.agent.add", { id: agent, name: "Assistant", of: "bob" });
    const groupRef = { kind: "group", id: group.body.id, resource };
    const agentRef = { kind: "agent", id: agent, resource };
    const combined = await ok("chat.message.send", {
      conversation, text: "@Team @Assistant",
      mentions: [{ ref: groupRef, start: 0, length: 5 }, { ref: agentRef, start: 6, length: 10 }],
    });
    assert.equal((await server.capability("organization.group.save", { id: group.body.id, name: "Engineering" }, owner)).status, 200);
    const renamed = await read(combined.id);
    assert.equal(renamed.text, "@Engineering @Assistant");
    const anchor = { kind: "message", id: combined.id };
    assert.deepEqual(renamed.mentions, [
      { ref: { ...groupRef, anchor }, start: 0, length: 12 },
      { ref: { ...agentRef, anchor }, start: 13, length: 10 },
    ]);
    assert.equal((await events("chat.mention.created")).length, before + 4);
  });
});
