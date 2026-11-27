import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { automationModule } from "@open-workspace/automation-server";
import type { Connector } from "@open-workspace/automation-server/repository";
import { TASK_REFERENCE_TOKEN_TYPE, TASK_TOKEN_EXCHANGE } from "@open-workspace/core/api";
import { toolName } from "@open-workspace/core/capability";
import { CHAT_POSTS, type ChatPosts } from "@open-workspace/server-core/chat-posts";
import { MENTIONABLE } from "@open-workspace/server-core/mentionable";
import { TASK_CREDENTIALS } from "@open-workspace/server-core/task-credentials";
import { approveMentionConsent } from "./mention-task-fixture.ts";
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
  let lookups = 0;
  const sentMentions: string[] = [];
  const automation = automationModule(async request => {
    const { id, method, params } = JSON.parse(request.body!);
    assert.equal(method, "SendMessage");
    const data = params.message.parts.find((part: { data?: object }) => part.data).data;
    const exchanged = await server.token({ grant_type: TASK_TOKEN_EXCHANGE,
      subject_token_type: TASK_REFERENCE_TOKEN_TYPE, subject_token: data.credential.reference, client_id: data.credential.clientId });
    assert.equal(exchanged.status, 200, "the real task reached Identity's credential issuer after startup");
    sentMentions.push(data.thread.id);
    const result = { task: { id: params.message.messageId, status: { state: "TASK_STATE_COMPLETED" },
      artifacts: [{ parts: [{ text: "@Poll has an answer" }] }] } };
    return { status: 200, headers: {}, truncated: false, text: JSON.stringify({ jsonrpc: "2.0", id, result }) };
  });
  const startAutomation = automation.start;
  let credentialLookups = 0;
  automation.start = async (host, services) => {
    let started = false;
    const running = await startAutomation(host, {
      ...services,
      find(wanted) {
        if (wanted.key === TASK_CREDENTIALS.key) {
          assert.ok(started, "Automation must resolve the credential provider when the task uses it");
          credentialLookups++;
        }
        return services.find(wanted);
      },
    });
    started = true;
    return running;
  };
  const fixture: ServerModule = {
    manifest: { id: "mentionfixture", version: "0.1.0", platform: PLATFORM_API, testing: true,
      provides: withTasks ? [] : [MENTIONABLE], optional: [CHAT_POSTS] },
    start(host, services) {
      if (withTasks) {
        const order = host.modules!.map(module => module.id);
        assert.ok(order.includes("chat") && order.includes("automation"));
        assert.equal(order.indexOf("automation") < order.indexOf("chat"), mode === "tasks-first");
        getPosts = () => services.find(CHAT_POSTS)!;
      } else services.provide(MENTIONABLE, {
        async list() { lookups++; return []; },
        async get() { lookups++; return undefined; },
      });
      return {};
    },
  };
  const modules = installed.filter(module => module.manifest.id !== "automation" && module.manifest.id !== "chat");
  const chat = installed.find(module => module.manifest.id === "chat")!;
  const ordered = withTasks ? (mode === "tasks-first" ? [automation, chat] : [chat, automation]) : [chat];
  const server: Awaited<ReturnType<typeof accountsServer>> = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,admin,chat,mentionfixture" + (withTasks ? ",files,drive,office,automation,directoryfixture,models,copilot" : ""),
    WORKSPACE_TESTING: "1", WORKSPACE_DATA: directory, WORKSPACE_DATABASE: engine,
    ...(engine === "postgres" && { WORKSPACE_DATABASE_URL: process.env.WORKSPACE_TEST_DATABASE_URL! }),
    WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + port, WORKSPACE_CHAT_MATRIX_JWT_KEY: key,
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_COPILOT_AGENT_EXTERNAL_ACTIONS: "allowed",
  }, [...ordered, ...modules, fixture])
    .finally(() => t.after(() => matrix.close()));

  const owner = await server.person("ada", "owner", "default", 3_600_000);
  const guest = await server.person("guest", "guest", "default", 3_600_000);
  const member = await server.person("bob", "member", "default", 3_600_000);
  const events = (type: string) => server.database.work.outbox.list({ workspace: "default", type, limit: 100 });

  if (withTasks) assert.equal((await server.capability("copilot.policy.update", { key: "copilot.agentAutonomy", value: "forMeAndOthers", expectedVersion: 0 }, owner)).status, 200);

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
    // An empty thread root names no thread. Taken as given it dropped the act on the conversation, and Chat then posted
    // in the main timeline: it is refused instead, by every capability that names a thread (AGP-085).
    if (withTasks) {
      const before = (await ok("chat.message.list", { conversation })).messages.length;
      for (const [capability, input] of [["chat.message.send", { conversation, text: "In no thread", thread: "" }], ["chat.message.list", { conversation, thread: "" }],
        ["chat.thread.follow", { conversation, thread: "", following: true }], ["chat.read.mark", { conversation, thread: "" }]] as const) {
        const refused = await call(capability, input);
        assert.equal(refused.error, true, capability);
        assert.equal(refused.body.code, "invalid_input", capability);
      }
      assert.equal((await ok("chat.message.list", { conversation })).messages.length, before);
    }
    if (!withTasks) {
      assert.deepEqual((await view()).mentionableConnectors, []);
      assert.ok((await call("chat.message.send", draft)).error);
      assert.equal(lookups, 0);
      return;
    }

    const connector: Connector = {
      workspace: "default", id, name: "Poll", kind: "agent", address: "https://agent.test", signIn: { kind: "none" },
      enabled: true, review: "allowed", card: { name: "Poll", description: "Run a poll", skills: [], fetchedAt: 1 },
      audience: { everyone: true, people: [], groups: [], places: [] }, data: { kinds: ["chat"], private: false }, operations: [],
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
    assert.equal(await server.database.apps.client(id), undefined);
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

    const target = { workspace: "default", conversation, thread: first.id, connector: id, requester: "ada" };
    const until = Date.now() + 10_000;
    let realTask = await registry.mentionTaskFor("default", first.id, id);
    let approved = false;
    while (realTask?.state !== "completed") {
      if (realTask?.state === "failed") assert.fail(realTask.reason);
      if (!approved && realTask?.waitReason === "grant") {
        const view = await ok("automation.mentiontask.get", { id: realTask.id });
        assert.equal(await approveMentionConsent(server, view.grantUrl, owner), "/#/chat/" + conversation + "/task/" + realTask.id);
        approved = true;
      }
      assert.ok(Date.now() < until, "Automation did not finish the mention");
      await wait(50);
      realTask = await registry.mentionTaskFor("default", first.id, id);
    }
    assert.equal(approved, true);
    assert.ok(credentialLookups > 0);
    assert.deepEqual(sentMentions.filter(message => message === first.id), [first.id]);
    await ok("chat.message.edit", { ...draft, message: first.id, everyone: false });
    const task = realTask.id;
    const posted = { ...target, id: task + "-answer-0", text: "@Poll has an answer", task };
    const reply = posted.id;
    // A guest is in this room, and the reply item is for the organization's people: the task kept its answer (CHAT-103).
    assert.equal((await call("chat.message.get", { conversation, message: reply }, member)).error, true);
    assert.equal((await registry.mentionTask("default", task))?.kept, "audience");
    // An app's post without a limit on whom it reaches goes in, as before.
    assert.equal(await getPosts().post(posted), reply);
    const answer = await read(reply, member);
    assert.deepEqual(answer.sender, { kind: "app", id, name: "Poll" });
    assert.equal(answer.text, posted.text);
    const orderedTask = "sequences-" + task;
    const state = await getPosts().setState({ ...target, task: orderedTask, state: "queued", sequence: 0 });
    assert.equal(await getPosts().setState({ ...target, task: orderedTask, state: "running", sequence: 1 }), state);
    for (const sequence of [0, 1]) assert.equal(await getPosts().setState({ ...target, task: orderedTask, state: "failed", sequence }), state);
    assert.deepEqual((await read(state)).task, { task: orderedTask, state: "running", requester: "ada", canCancel: true });
    assert.equal((await read(state, member)).task.canCancel, false);
    assert.equal(await getPosts().setState({ ...target, task: orderedTask, state: "completed", sequence: 2 }), state);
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
