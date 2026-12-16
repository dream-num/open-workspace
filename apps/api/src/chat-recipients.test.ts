import { WorkspaceError } from "@open-workspace/core/errors";
import type { Recipient } from "@open-workspace/core/recipient";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { FORWARD_RULE_FLOWS, type ForwardRuleFlows } from "@open-workspace/server-core/forward-rule-flows";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * The conversation with oneself (BRG-012) and the recipients a person may send to (BRG-011) through the server's
 * ways in, HTTP and MCP, on both databases, with the Matrix stand-in of tests/support as the organization's
 * homeserver: nobody else reads one's own conversation, and a guest is offered only what a guest may reach. What a
 * person sees of both is in tests/chat-recipients.spec.ts.
 */

interface ConversationView { id: string; kind: string; people: { id: string }[]; may: Record<string, { allowed: boolean; why?: string }> }
interface ChatMessage { id: string; text: string; sender: { name: string }; thread?: string }

const MATRIX_KEY = "chat-recipients-test-key";
const support = (file: string) => fileURLToPath(new URL(`../../../tests/support/${file}`, import.meta.url));

/** The stand-in homeserver as a program of its own, on a free port. */
async function homeserver(context: TestContext) {
  const child = spawn(process.execPath, [support("matrix-homeserver.mjs")], {
    env: { ...process.env, PORT: "0", MATRIX_JWT_KEY: MATRIX_KEY, MATRIX_JWT_ISSUER: "open-workspace", MATRIX_JWT_AUDIENCE: "open-workspace-chat", MATRIX_SERVER_NAME: "chat.test" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(() => new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.kill(); }));
  return new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => { const found = /(http:\/\/\S+)/.exec(chunk.toString()); if (found) resolve(found[1]); });
    child.once("exit", (code) => reject(new Error(`The stand-in stopped with ${code}.`)));
  });
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: a personal thread filter and exact reaction starters follow current Chat membership`, async t => {
    const matrix = await homeserver(t), pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const site = await accountsServer(t, { WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,automation", WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) });
    if (pg) t.after(() => pg.stop());
    const ada = await site.person("ada", "member"), bob = await site.person("bob", "member"), outsider = await site.person("grace", "member");
    const ok = async (id: string, input: object, who = ada) => {
      const result = await site.capability(id, input, who);
      assert.equal(result.status, 200, id + ": " + JSON.stringify(result.body));
      return result.body;
    };
    const pending = async (who = ada) => {
      const answer = (await site.mcp("tools/call", { name: "chat_thread_list", arguments: { filter: "awaitingReply" } }, who)).body.result;
      assert.ok(!answer.isError, answer.content[0].text);
      return (answer.structuredContent ?? JSON.parse(answer.content[0].text)).map((message: { id: string }) => message.id);
    };
    const dm = await ok("chat.conversation.create", { kind: "direct", people: ["ada"] }, bob);
    const send = (conversation: string, text: string, who = bob, thread?: string) => ok("chat.message.send", { conversation, text, thread }, who);
    await send(dm.id, "Earlier question");
    const latest = await send(dm.id, "Please confirm the total.");
    await ok("chat.read.mark", { conversation: dm.id });
    assert.deepEqual(await pending(), [latest.id], "reading a DM does not answer it");
    await send(dm.id, "Confirmed", ada);
    assert.deepEqual(await pending(), []);
    const room = await ok("chat.conversation.create", { kind: "space", name: "Design", people: ["ada"] }, bob);
    const root = await send(room.id, "Feedback");
    await ok("chat.thread.follow", { conversation: room.id, thread: root.id, following: true });
    await send(room.id, "Please review this.", bob, root.id);
    assert.deepEqual(await pending(), [root.id]);
    assert.deepEqual(await pending(outsider), []);
    await send(room.id, "Reviewed", ada, root.id);
    assert.deepEqual(await pending(), []);
    const mentioned = await ok("chat.message.send", { conversation: room.id, text: "@ada Can you confirm?", mentions: [
      { start: 0, length: 4, ref: { kind: "person", id: "ada", resource: { workspace: "default", type: "chat.conversation", id: room.id } } },
    ] }, bob);
    assert.deepEqual(await pending(), [mentioned.id]);
    const types = ["chat.reaction.added", "chat.reaction.removed"];
    const definition = (type: string) => ({ document: { dsl: "1.0.0", namespace: "default", name: "changes", version: "1.0.0" },
      schedule: { on: { one: { with: { type, data: { emoji: "👍", conversation: room.id } } } } }, do: [{ note: { set: { received: true } } }] });
    const inaccessible = await ok("automation.flow.create", { definition: definition(types[0]) }, outsider);
    const denied = await ok("automation.flow.verify", { id: inaccessible.id, revision: inaccessible.draftRevision }, outsider);
    assert.ok(denied.findings.some((f: { code: string }) => f.code === "reaction_source"));
    const enable = async (type: string, who = ada): Promise<string> => {
      const flow = await ok("automation.flow.create", { definition: definition(type) }, who);
      await ok("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision }, who);
      return flow.id;
    };
    const flows = [await enable(types[0]), await enable(types[1])];
    const reaction = (action: string, emoji: string) => ok("chat.reaction." + action, { conversation: room.id, message: root.id, emoji }, bob);
    await reaction("add", "❤️");
    await reaction("add", "👍");
    await reaction("add", "👍");
    await reaction("remove", "👍");
    const runs = (id: string, who = ada) => ok("automation.run.list", { format: "document", flow: id }, who);
    const completedOnce = async (flow: string, who = ada) => {
      const deadline = Date.now() + 15_000;
      while (!(await runs(flow, who)).some((run: { state: string }) => run.state === "done") && Date.now() < deadline) await delay(50);
      assert.deepEqual((await runs(flow, who)).map((run: { state: string }) => run.state), ["done"]);
    };
    for (const flow of flows) await completedOnce(flow);
    const stillReadable = await enable(types[1], bob);
    await ok("chat.member.remove", { conversation: room.id, user: "ada" }, bob);
    assert.deepEqual(await pending(), []);
    await reaction("add", "👍");
    await reaction("remove", "👍");
    await completedOnce(stillReadable, bob);
    for (const flow of flows) assert.equal((await runs(flow)).length, 1);
  });

  test(`${engine}: one's own conversation is read by nobody else, and recipients are only what the caller may send to, over HTTP and MCP (BRG-011, BRG-012)`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const matrix = await homeserver(t);
    const { capability, mcp, person, database } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,rtc,chat", WORKSPACE_TESTING: "1",
      WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-chat-recipient-tests",
      WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) t.after(() => pg.stop()); });
    const ada = await person("ada", "owner"), grace = await person("grace", "member"), bob = await person("bob", "member");
    const hedy = await person("hedy", "guest");
    const ok = async <T>(id: string, input: object, actor: Headers) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const refused = async (id: string, input: object, actor: Headers) => (await capability(id, input, actor)).status;
    const tool = async <T>(name: string, input: object, actor: Headers) => {
      const { result } = (await mcp("tools/call", { name, arguments: input }, actor)).body as { result: { isError?: boolean; content: { text: string }[]; structuredContent?: T } };
      return { isError: Boolean(result.isError), value: (result.structuredContent ?? (result.isError ? undefined : JSON.parse(result.content[0]?.text ?? "null"))) as T, text: result.content[0]?.text ?? "" };
    };

    // Nobody claims Ada's own conversation beforehand: create takes no id of its form, over HTTP or MCP, even from
    // someone who knows the organization's key and works the id out.
    const derived = `self:${createHmac("sha256", MATRIX_KEY).update("chat.self\u0000default\u0000ada").digest("base64url").slice(0, 32)}`;
    const squat = await ok<ConversationView>("chat.conversation.create", { kind: "direct", people: ["ada"], id: derived }, grace);
    assert.notEqual(squat.id, derived);
    const squatSpace = await tool<ConversationView>("chat_conversation_create", { kind: "space", name: "Squat", people: [], id: derived }, grace);
    assert.equal(squatSpace.isError, false, squatSpace.text);
    assert.notEqual(squatSpace.value.id, derived);
    assert.equal(await refused("chat.conversation.create", { kind: "self", people: [] }, grace), 400);

    // Ada's own conversation, made on first use over HTTP and found again over MCP: one, with her alone, never another.
    const own = await ok<ConversationView>("chat.conversation.self", {}, ada);
    assert.deepEqual([own.id, own.kind, own.people.map((entry) => entry.id)], [derived, "self", ["ada"]]);
    const again = await tool<ConversationView>("chat_conversation_self", {}, ada);
    assert.equal(again.isError, false, again.text);
    assert.equal(again.value.id, own.id);
    assert.equal(own.may.addMembers.allowed, false);

    const note = await ok<ChatMessage>("chat.message.send", { conversation: own.id, text: "Quarterly numbers to check" }, ada);
    const selection = { conversation: own.id, message: note.id, recipients: [{ recipient: { kind: "me" } }, { recipient: { kind: "member", id: "ada" } }] };
    const preview = await ok<{ preview: string; destinations: { text: string }[] }>("chat.forward.preview", selection, ada);
    assert.equal(preview.destinations.length, 1);
    assert.equal(preview.destinations[0].text, note.text);
    const fromMcp = await tool<typeof preview>("chat_forward_preview", selection, ada);
    assert.equal(fromMcp.isError, false, fromMcp.text);
    assert.deepEqual(fromMcp.value, preview);
    assert.equal(await refused("chat.forward.preview", selection, grace), 404);
    const send = { ...selection, operation: "forward-receipt-oneself", preview: preview.preview };
    const forwarded = await ok<{ deliveries: { state: string; message: string }[] }>("chat.message.forward", send, ada);
    assert.equal(forwarded.deliveries.length, 1);
    assert.equal(forwarded.deliveries[0].state, "sent");
    const replay = await tool<typeof forwarded>("chat_message_forward", send, ada);
    assert.equal(replay.isError, false, replay.text);
    assert.deepEqual(replay.value, forwarded);
    const toGrace = { ...selection, recipients: [{ recipient: { kind: "member", id: "grace" } }] };
    const gracePreview = await ok<typeof preview>("chat.forward.preview", toGrace, ada);
    const partnerSend = await ok<typeof forwarded>("chat.message.forward", { ...toGrace, preview: gracePreview.preview, operation: "to-colleague-once" }, ada);
    const directForReader = await ok<ConversationView>("chat.conversation.create", { kind: "direct", people: ["ada"] }, grace);
    const shownTo = (actor: Headers) => ok<{ forwarded: { authorName: string; conversationName: string; sentAt: number; source?: unknown } }>("chat.message.get",
      { conversation: directForReader.id, message: partnerSend.deliveries[0].message }, actor);
    assert.equal((await shownTo(grace)).forwarded.authorName, note.sender.name);
    assert.equal((await shownTo(grace)).forwarded.source, undefined);
    assert.deepEqual((await shownTo(ada)).forwarded.source, { conversation: own.id, message: note.id });
    const replacement = { ...selection, note: "Different note" };
    const changed = await ok<typeof preview>("chat.forward.preview", replacement, ada);
    assert.equal(await refused("chat.message.forward", { ...send, ...replacement, preview: changed.preview }, ada), 409);
    const reply = await tool<ChatMessage>("chat_message_send", { conversation: own.id, thread: note.id, text: "and the forecast" }, ada);
    assert.equal(reply.isError, false, reply.text);
    const listed = await ok<ConversationView[]>("chat.conversation.list", {}, ada);
    assert.equal(listed[0]?.id, own.id, "listed first once it holds anything");
    const found = await ok<{ results: ChatMessage[] }>("chat.message.search", { query: "quarterly" }, ada);
    assert.deepEqual(new Set(found.results.map((entry) => entry.id)), new Set([note.id, forwarded.deliveries[0].message, partnerSend.deliveries[0].message]));

    // Nobody else reads it, joins it, posts in it or is added to it, over either way in.
    assert.equal(await refused("chat.conversation.get", { conversation: own.id }, grace), 404);
    assert.equal(await refused("chat.message.list", { conversation: own.id }, grace), 404);
    assert.equal(await refused("chat.conversation.join", { conversation: own.id }, grace), 404);
    assert.equal(await refused("chat.member.add", { conversation: own.id, people: ["grace"] }, ada), 403);
    // Nor an administrator, and nobody is called there.
    assert.equal(await refused("chat.admin.member.remove", { conversation: own.id, user: "ada" }, ada), 403);
    assert.equal(await refused("chat.admin.conversation.delete", { conversation: own.id }, ada), 400);
    assert.equal(await refused("chat.conversation.delete", { conversation: own.id }, ada), 403);
    assert.equal(own.may.call.allowed, false);
    assert.ok((await capability("chat.call.start", { conversation: own.id }, ada)).status >= 400);
    assert.equal((await tool("chat_call_start", { conversation: own.id }, ada)).isError, true);
    assert.equal((await tool("chat_message_list", { conversation: own.id }, grace)).isError, true);
    assert.equal((await tool("chat_message_send", { conversation: own.id, text: "hi" }, grace)).isError, true);
    assert.deepEqual((await ok<{ results: ChatMessage[] }>("chat.message.search", { query: "quarterly" }, grace)).results.map(item => item.id), [partnerSend.deliveries[0].message]);
    assert.ok(!(await ok<ConversationView[]>("chat.conversation.list", {}, grace)).some((entry) => entry.id === own.id));

    // Recipients: Me first, then Ada's spaces and people of the organization; nothing outside before targets exist.
    const partners = await ok<ConversationView>("chat.conversation.create", { kind: "space", name: "Partners", people: ["grace", "hedy"], allowsGuests: true }, ada);
    const internal = await ok<ConversationView>("chat.conversation.create", { kind: "space", name: "Internal", people: ["grace", "bob"] }, ada);
    const mine = await ok<{ results: Recipient[]; more: boolean }>("chat.recipient.search", {}, ada);
    assert.deepEqual(mine.results[0], { kind: "me", name: "ada" });
    for (const id of [partners.id, internal.id]) assert.ok(mine.results.some((entry) => entry.kind === "conversation" && entry.id === id), id);
    for (const id of ["grace", "bob", "hedy"]) assert.ok(mine.results.some((entry) => entry.kind === "member" && entry.id === id), id);
    assert.equal(mine.results.find((entry) => entry.id === "hedy")?.external, true);
    assert.ok(!mine.results.some((entry) => entry.kind === "target" || entry.kind === "outsidePerson"));
    const overMcp = await tool<{ results: Recipient[] }>("chat_recipient_search", { query: "int" }, ada);
    assert.equal(overMcp.isError, false, overMcp.text);
    assert.deepEqual(overMcp.value.results.map((entry) => [entry.kind, entry.id]), [["conversation", internal.id]]);

    const tiles = mine.results.find(entry => entry.id === internal.id)?.avatarPeople;
    assert.deepEqual(tiles?.map(person => person.id).sort(), ["ada", "bob", "grace"]);
    assert.deepEqual(overMcp.value.results[0]?.avatarPeople, tiles);

    // A guest is offered Me, the space that admits them and the people they share it with; never the internal space or Bob.
    const guest = await ok<{ results: Recipient[] }>("chat.recipient.search", {}, hedy);
    const offered = guest.results.map((entry) => `${entry.kind}:${entry.id ?? ""}`);
    assert.equal(offered[0], "me:");
    assert.ok(offered.includes(`conversation:${partners.id}`), offered.join());
    assert.ok(!offered.includes(`conversation:${internal.id}`), offered.join());
    assert.ok(!offered.includes("member:bob"), offered.join());
    assert.ok(!guest.results.some(entry => entry.avatarPeople?.some(person => person.id === "bob")));
    assert.ok(!guest.results.some((entry) => entry.kind === "target" || entry.kind === "outsidePerson"));
    const guestOverMcp = await tool<{ results: Recipient[] }>("chat_recipient_search", { query: "int" }, hedy);
    assert.equal(guestOverMcp.isError, false, guestOverMcp.text);
    assert.deepEqual(guestOverMcp.value.results, []);
    // The guest's own conversation is theirs, and Ada's stays Ada's.
    const theirs = await ok<ConversationView>("chat.conversation.self", {}, hedy);
    assert.notEqual(theirs.id, own.id);
    assert.equal(await refused("chat.message.list", { conversation: own.id }, hedy), 404);
    // A source conversation is one the caller reads.
    assert.equal(await refused("chat.recipient.search", { from: own.id }, bob), 404);
    // A rule and a shared flow are never offered Me (BRG-041); a rule's recipients are a manager's of its space (BRG-032).
    assert.ok(!(await ok<{ results: Recipient[] }>("chat.recipient.search", { purpose: "rule", from: internal.id }, ada)).results.some((entry) => entry.kind === "me"));
    assert.equal(await refused("chat.recipient.search", { purpose: "rule", from: internal.id }, grace), 403);
    assert.equal(await refused("chat.recipient.search", { purpose: "rule" }, ada), 400);
    assert.equal((await tool("chat_recipient_search", { purpose: "rule", from: internal.id }, grace)).isError, true);
    assert.ok(!(await tool<{ results: Recipient[] }>("chat_recipient_search", { purpose: "flow", shared: true }, ada)).value.results.some((entry) => entry.kind === "me"));
    // A suspended member is offered to nobody.
    await database.organization.putMember("default", "bob", "member", "suspended", "test", Date.now());
    assert.ok(!(await ok<{ results: Recipient[] }>("chat.recipient.search", { query: "bob" }, ada)).results.some((entry) => entry.id === "bob"));
    // A message from an encrypted conversation is offered no outside recipient; inside ones stay offered (BRG-014).
    const stored = (await database.chat.conversation("default", internal.id))!;
    await database.chat.atomically("default", (store) => store.putConversation({ ...stored, encrypted: true }));
    const locked = await ok<{ results: Recipient[] }>("chat.recipient.search", { from: internal.id }, ada);
    assert.ok(locked.results.some((entry) => entry.kind === "me" && !("unavailable" in entry)));
    assert.ok(locked.results.every((entry) => !("unavailable" in entry)), "nothing outside exists yet, and nothing inside is refused");
  });
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: BAT-06: handing a forwarding rule to Flows sends each position once with the edited fields`,
    { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async t => {
      const pg = engine === "postgres" ? await startTestPostgres() : undefined;
      const matrix = await homeserver(t);
      let events!: Events, tasks!: Tasks, flows!: ForwardRuleFlows;
      const fixture: ServerModule = {
        manifest: { id: "handoverfixture", testing: true, version: "1.0.0", platform: PLATFORM_API, requires: [EVENTS, TASKS, FORWARD_RULE_FLOWS] },
        start(_context, services) {
          events = services.get(EVENTS);
          tasks = services.get(TASKS);
          flows = services.get(FORWARD_RULE_FLOWS);
          return {};
        },
      };
      const ws = await accountsServer(t, { WORKSPACE_MODULES: "organization,authorization,admin,files,drive,automation,chat,handoverfixture", WORKSPACE_TESTING: "1",
        WORKSPACE_WORKER: "off", WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
        ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
      }, [...installed, fixture]).finally(() => { if (pg) t.after(() => pg.stop()); });
      const manager = await ws.person("ada", "owner"), member = await ws.person("bob", "member");
      async function call<T>(capability: string, input: object, who = manager) {
        const answer = await ws.capability(capability, input, who);
        assert.equal(answer.status, 200, `${capability}: ${JSON.stringify(answer.body)}`);
        return answer.body as T;
      }
      async function drain() {
        const deadline = Date.now() + 10_000;
        do {
          await events.dispatch();
          await tasks.tick();
          await tasks.idle();
          // A finished worker may have emitted another event or parked its receipt until Retry-After.
          if (await events.dispatch()) continue;
          const pending = (await Promise.all(["events", "automation"].map(queue =>
            ws.database.work.tasks.list({ workspace: "default", queue, states: ["queued", "running", "waiting", "retrying"], limit: 1 })))).flat();
          if (!pending.length) return;
          const wait = Math.min(...pending.map(task => task.runAfter)) - Date.now();
          if (wait > 0) await delay(Math.min(40, wait));
        } while (Date.now() < deadline);
        assert.fail("The forwarding outbox and task queue did not drain.");
      }
      const make = (name: string) => call<{ id: string }>("chat.conversation.create", { name, kind: "space", people: ["bob"] });
      const source = await make("Customer requests"), target = await make("Quotes");
      const rule = await call<{ rule: { id: string }; version: number }>("chat.forwardrule.create", { conversation: source.id, recipient: { kind: "conversation", id: target.id }, operation: "make-quote-rule" });
      const request = { rule: rule.rule.id, expectedVersion: rule.version };
      const post = (text: string) => call("chat.message.send", { conversation: source.id, text }, member);
      const inbox = async () => (await call<{ messages: { text: string; notice?: unknown }[] }>("chat.message.list", { conversation: target.id })).messages.filter(message => !message.notice).map(message => message.text);
      assert.notEqual((await ws.capability("chat.forwardrule.customize", request, member)).status, 200);
      const fake = await ws.capability("chat.message.send", { conversation: source.id, id: "rule-flow-proposed", text: "Client message under a reserved ID" }, member);
      assert.equal(fake.status, 400);
      // A second rule from the recipient back to the source never treats a converted delivery as a new original.
      await call("chat.forwardrule.create", { conversation: target.id, recipient: { kind: "conversation", id: source.id }, operation: "antiloop-rule" });
      await post("Accepted before the switch");
      const { flow } = await call<{ flow: string }>("chat.forwardrule.customize", request);
      const replay = await ws.mcp("tools/call", { name: "chat_forwardrule_customize", arguments: request }, manager);
      assert.notEqual(replay.body.result.isError, true, JSON.stringify(replay.body));
      assert.equal(JSON.parse(replay.body.result.content[0].text).flow, flow);
      const dispatch = flows.dispatch.bind(flows);
      let availableAt: number | undefined;
      const interrupted = t.mock.method(flows, "dispatch", async (...args: Parameters<ForwardRuleFlows["dispatch"]>) => {
        availableAt ??= Date.now() + 1_000;
        if (Date.now() < availableAt) throw new WorkspaceError("unavailable", "The Flow service is busy.", { retryAfter: 1 });
        return dispatch(...args);
      });
      await post("First editable Flow message");
      await drain();
      assert.deepEqual(await inbox(), ["Accepted before the switch", "First editable Flow message"]);
      assert.ok(interrupted.mock.callCount() >= 2);
      interrupted.mock.restore();
      interface FlowView { enabled: boolean; draftRevision: number; definition: { schedule: unknown; do: object[] } }
      const current = await call<FlowView>("automation.flow.get", { id: flow });
      assert.equal(current.enabled, true);
      assert.deepEqual(current.definition.schedule, { on: { one: { with: { type: "chat.forwardrule.message", data: { conversation: source.id, rule: rule.rule.id, flow } } } } });
      const definition = { ...current.definition, do: [current.definition.do[0], { send: { call: "chat.flowmessage.send:1@default",
        with: { recipients: [{ kind: "conversation", id: target.id }], text: '${ $context.forward.destinations[0].text | split("|") | .[0] + " / " + .[1] }' } } }] };
      const saved = await call<FlowView>("automation.flow.update", { id: flow, expectedRevision: current.draftRevision, definition });
      await call("automation.flow.turnon", { id: flow, revision: saved.draftRevision });
      await post("Grace|Q-481|private amount 6800");
      await post("Ada|Q-482|private amount 1300");
      await drain();
      assert.deepEqual(await inbox(), ["Accepted before the switch", "First editable Flow message", "Grace / Q-481", "Ada / Q-482"]);
      const offers = await events.list({ workspace: "default", type: "chat.forwardrule.message", limit: 10 });
      assert.equal(offers.length, 3);
      for (const offer of offers) assert.deepEqual(Object.keys(offer.data as object).sort(), ["conversation", "flow", "message", "rule", "sender"]);
      const parallel = await make("Program-staged handover");
      const second = await call<{ rule: { id: string }; version: number }>("chat.forwardrule.create", { conversation: parallel.id, recipient: { kind: "conversation", id: target.id }, operation: "mcp-staged-rule" });
      const offered = await ws.mcp("tools/call", { name: "chat_forwardrule_customize", arguments: { rule: second.rule.id, expectedVersion: second.version } }, manager);
      assert.notEqual(offered.body.result.isError, true, JSON.stringify(offered.body));
      const stage = JSON.parse(offered.body.result.content[0].text) as { flow: string; needsActivation: boolean };
      assert.equal(stage.needsActivation, true);
      await call("chat.member.update", { conversation: parallel.id, user: "bob", role: "manager" });
      assert.equal((await ws.capability("chat.forwardrule.customize", { rule: second.rule.id, expectedVersion: second.version }, member)).status, 409);
      const file = await call<FlowView>("automation.flow.get", { id: stage.flow });
      assert.equal(file.enabled, false);
      await call("chat.message.send", { conversation: parallel.id, text: "Legacy while awaiting human activation" }, member);
      await drain();
      assert.equal((await inbox()).at(-1), "Legacy while awaiting human activation");
      await call("automation.flow.turnon", { id: stage.flow, revision: file.draftRevision });
      await drain();
      const state = await call<{ rules: { flow?: string }[] }>("chat.forwardrule.list", { conversation: parallel.id });
      assert.equal(state.rules[0].flow, stage.flow);
      await call("automation.flow.turnoff", { id: stage.flow });
      await drain();
      const paused = await call<{ rules: { rule: { state: string }; version: number }[] }>("chat.forwardrule.list", { conversation: parallel.id });
      assert.equal(paused.rules[0].rule.state, "paused");
      await call("chat.message.send", { conversation: parallel.id, text: "Private while the editable flow is off" }, member);
      await call("automation.flow.turnon", { id: stage.flow, revision: file.draftRevision });
      await drain();
      await call("chat.message.send", { conversation: parallel.id, text: "Approved in the manager's session" }, member);
      await drain();
      assert.deepEqual((await inbox()).slice(-2), ["Legacy while awaiting human activation", "Approved in the manager's session"]);
      // Declining creation must leave the active rule available to another eligible manager.
      const later = await make("Requests after policy change");
      await call("chat.member.update", { conversation: later.id, user: "bob", role: "manager" });
      const third = await call<{ rule: { id: string }; version: number }>("chat.forwardrule.create", { conversation: later.id, recipient: { kind: "conversation", id: target.id }, operation: "deny-initial-flow" });
      const convert = { rule: third.rule.id, expectedVersion: third.version };
      await call("admin.setting.change", { key: "automation.allowFlows", value: false, expectedVersion: 0 });
      assert.equal((await ws.capability("chat.forwardrule.customize", convert, member)).status, 403);
      await call("admin.setting.change", { key: "automation.allowFlows", value: true, expectedVersion: 1 });
      const replacement = await call<{ flow: string }>("chat.forwardrule.customize", convert);
      assert.ok(replacement.flow);

    });
}
