import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { toolName } from "@open-workspace/core/capability";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { homeserver, knowledgeStandIn as knowledge, MATRIX_KEY, spaceAgentFixture } from "./chat-space-agent.testing.ts";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Public answers of a space's agent through the server's ways in (CA2; requirements-agent-host, AGH-210 to AGH-215),
 * over HTTP and MCP on both databases: HAT-75 to HAT-78 and HAT-18 as a program sees them. The keeper of
 * appointments and the agent's run are the chat module's stand-ins, and the knowledge module's answers a stand-in that
 * knows which file holds which words and asks Chat, as Knowledge does, whether it may use each; the stand-in run gives
 * its answer through chat.agent.answer, as Copilot's does. The words of the answers are proven with Knowledge itself
 * in apps/api/src/organization-goals.test.ts; what a person sees is tests/chat-space-agent.spec.ts.
 */

interface Message { id: string; text: string; thread?: string; sender: { kind: string; id: string }; files: { id: string; state: string; name?: string }[]; mentions: { ref: { id: string } }[]; agentAnswer?: { disputed?: true; mine?: string }; replies?: { resolved?: { by: string } } }

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: a space's agent answers in the thread from what everyone may read, hands over, learns frequent questions and keeps its limits (HAT-75 to HAT-78, HAT-18)`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const matrix = await homeserver(t);
    const files = { refund: "", board: "" };
    const fixture = spaceAgentFixture({ answers: knowledge(() => files) });
    const server = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,notifications,spaceagentfixture", WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
      WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, [...installed, fixture.module]).finally(() => { if (pg) t.after(() => pg.stop()); });
    const { database } = server;
    const owner = await server.person("olive", "owner", "default", 3_600_000);
    const until = async <T>(read: () => Promise<T | undefined | false>, what: string): Promise<T> => {
      for (let tries = 0; tries < 300; tries++) {
        const found = await read();
        if (found) return found;
        await wait(50);
      }
      assert.fail(`${what} did not happen`);
    };
    // The managed wait is a setting: a second here, two minutes by default.
    for (const [key, value] of [["chat.agents.waitSeconds", 1], ["chat.agents.perHour", 3]] as const) {
      const own = (await server.capability("admin.setting.list", { scope: "organization" }, owner)).body.find((entry: { key: string }) => entry.key === key);
      assert.equal((await server.capability("admin.setting.change", { key, value, expectedVersion: own?.own?.version ?? 0 }, owner)).status, 200, key);
    }

    for (const channel of ["http", "mcp"] as const) await t.test(channel, async () => {
      const id = (name: string) => `${name}-${channel}`;
      const session = (name: string) => server.person(id(name), "member", "default", 3_600_000);
      const ada = await session("ada"), grace = await session("grace"), bob = await session("bob"), mei = await session("mei");
      assert.ok(await database.accounts.putAgentAccount({ workspace: "default", id: id("agent-ada"), person: id("ada"), name: `Mochi${channel}`, createdAt: Date.now(), updatedAt: Date.now() }));
      async function call(capability: string, input: object, who: Headers) {
        if (channel === "http") {
          const answer = await server.capability(capability, input, who);
          return { body: answer.body, error: answer.status >= 400 };
        }
        const { result, error } = (await server.mcp("tools/call", { name: toolName(capability), arguments: input }, who)).body;
        assert.ok(result, `${capability}: ${error?.message}`);
        return { body: result.isError ? result.structuredContent : JSON.parse(result.content[0].text), error: Boolean(result.isError) };
      }
      const ok = async <T>(capability: string, input: object, who: Headers) => {
        const { body, error } = await call(capability, input, who);
        assert.equal(error, false, `${capability}: ${JSON.stringify(body)}`);
        return body as T;
      };
      const refused = async (capability: string, input: object, who: Headers) => {
        const { body, error } = await call(capability, input, who);
        assert.equal(error, true, `${capability} was allowed`);
        return body as { code: string };
      };
      const mochi = id("agent-ada");
      const conversation = (await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: `Sales ${channel}`, people: [id("grace"), id("bob"), id("mei")] }, ada)).id;
      const mention = (text: string, who: Headers, thread?: string) => ok<Message>("chat.message.send", {
        conversation, text: `@Mochi${channel} ${text}`, ...(thread ? { thread } : {}),
        mentions: [{ ref: { kind: "agent", id: mochi, resource: { workspace: "default", type: "chat.conversation", id: conversation } }, start: 0, length: `@Mochi${channel}`.length }],
      }, who);
      const answers = async (thread: string, who: Headers = bob) => (await ok<{ messages: Message[] }>("chat.message.list", { conversation, thread }, who)).messages.filter((message) => message.sender.kind === "app");
      const answered = (thread: string, count = 1, who: Headers = bob) => until(async () => { const found = await answers(thread, who); return found.length >= count && found; }, `the agent's answer in ${thread}`);

      // Files: the refund policy everyone in the space may open, the board minutes only Grace may.
      // Set up over HTTP: sharing is not a tool offered to agents (drive.access.grant).
      const setup = async <T>(capability: string, input: object, who: Headers) => {
        const answer = await server.capability(capability, input, who);
        assert.equal(answer.status, 200, `${capability}: ${JSON.stringify(answer.body)}`);
        return answer.body as T;
      };
      const refund = await setup<{ id: string }>("drive.folder.create", { name: `Refund policy ${channel}` }, ada);
      const board = await setup<{ id: string }>("drive.folder.create", { name: `Board minutes ${channel}` }, ada);
      files.refund = refund.id; files.board = board.id;
      for (const person of ["grace", "bob", "mei"]) await setup("drive.access.grant", { id: refund.id, subject: { kind: "user", id: id(person) }, role: "viewer" }, ada);
      await setup("drive.access.grant", { id: board.id, subject: { kind: "user", id: id("grace") }, role: "viewer" }, ada);
      await ok("chat.message.send", { conversation, text: "Our policy", files: [refund.id] }, ada);
      await ok("chat.agent.appoint", { conversation, duties: ["answering"], sources: [{ type: "drive.file", id: board.id }], contacts: [{ topic: "billing", person: id("mei") }] }, ada);

      // HAT-75. A reply in the thread with a file card as its citation.
      const asked = await mention("what is the refund window?", grace);
      const [answer] = await answered(asked.id);
      assert.deepEqual([answer.text, answer.thread, answer.sender.id, answer.files.map((card) => [card.id, card.state, card.name])], ["Refunds are accepted within 30 days.", asked.id, mochi, [[refund.id, "ok", `Refund policy ${channel}`]]], JSON.stringify(answer.files));
      assert.deepEqual(fixture.state.failures, []);
      // HAT-76. The answer is only in a file one member cannot open.
      const margin = await mention("what is our margin?", grace);
      const [cannot] = await answered(margin.id);
      assert.equal(cannot.text, "I cannot answer that here: what answers it is not something everyone in this space may read.");
      assert.ok(!JSON.stringify(await ok("chat.message.list", { conversation, thread: margin.id }, grace)).includes("42 percent"));
      // HAT-77. The sources do not answer, and the space names Mei for billing: she is mentioned once.
      const billing = await mention("why was my billing doubled?", bob);
      const [handed] = await answered(billing.id);
      assert.deepEqual([handed.text, handed.mentions.map((each) => each.ref.id)], [`I don't know the answer from this space's sources. @${id("mei")} can help with billing.`, [id("mei")]]);

      // HAT-78. A thread is resolved; its entry is proposed, accepted, and cited by the next answer; a wrong answer is disputed.
      const root = await ok<Message>("chat.message.send", { conversation, text: "When is the offsite?" }, grace);
      await ok("chat.message.send", { conversation, thread: root.id, text: "The offsite is on May 4." }, bob);
      assert.equal((await refused("chat.thread.resolve", { conversation, thread: root.id }, mei)).code, "forbidden");
      await ok("chat.thread.resolve", { conversation, thread: root.id }, grace);
      assert.equal((await ok<Message>("chat.message.get", { conversation, message: root.id }, mei)).replies?.resolved?.by, id("grace"));
      const [proposed] = (await ok<{ entries: { id: string; state: string; question: string; answer: string; version: number }[] }>("chat.faq.list", { conversation }, ada)).entries;
      assert.deepEqual([proposed.state, proposed.question, proposed.answer], ["proposed", "When is the offsite?", "The offsite is on May 4."]);
      assert.deepEqual((await ok<{ entries: unknown[] }>("chat.faq.list", { conversation }, bob)).entries, []);
      assert.equal((await refused("chat.faq.update", { conversation, faq: proposed.id, version: proposed.version, action: "accept" }, bob)).code, "forbidden");
      await ok("chat.faq.update", { conversation, faq: proposed.id, version: proposed.version, action: "accept" }, ada);
      const again = await mention("when is the offsite this year?", mei);
      const [cited] = await answered(again.id);
      assert.ok(cited.text.startsWith("The offsite is on May 4.\n\nFrom this space's frequent questions: "), cited.text);
      assert.ok(cited.text.includes(root.id));
      const wrong = await ok<{ disputed?: true; mine?: string }>("chat.agent.feedback", { conversation, message: cited.id, verdict: "wrong" }, bob);
      assert.deepEqual([wrong.disputed, wrong.mine], [true, "wrong"]);
      assert.deepEqual((await answers(again.id, grace))[0].agentAnswer, { disputed: true });
      assert.equal((await refused("chat.agent.feedback", { conversation, message: cited.id, verdict: "corrected" }, bob)).code, "forbidden");
      await ok("chat.agent.feedback", { conversation, message: cited.id, verdict: "corrected" }, ada);
      assert.deepEqual((await answers(again.id, grace))[0].agentAnswer, {});
      // Only the appointed agent's run answers in public: a person's call is refused, and the tool is not offered.
      if (channel === "mcp") assert.ok((await server.mcp("tools/call", { name: toolName("chat.agent.answer"), arguments: { conversation, message: again.id } }, ada)).body.result?.isError ?? true);
      else assert.notEqual((await server.capability("chat.agent.answer", { conversation, message: again.id }, ada)).status, 200);

      // HAT-18. Managed mode: questions nobody answers are answered after the wait, three an hour here; past it the managers are told.
      await ok("chat.agent.mode.set", { conversation, mode: "managed" }, ada);
      const questions: Message[] = [];
      for (let index = 0; index < 6; index++) questions.push(await ok<Message>("chat.message.send", { conversation, text: `Is the refund window ${index} days?` }, index % 2 ? grace : bob));
      await until(async () => {
        let given = 0;
        for (const question of questions) given += (await answers(question.id)).length;
        return given >= 3;
      }, "three unprompted answers");
      await wait(1_500);
      let given = 0;
      for (const question of questions) given += (await answers(question.id)).length;
      assert.equal(given, 3);
      const told = await until(async () => {
        const list = (await server.capability("notifications.notification.list", { app: "chat" }, ada)).body.notifications as { title: string }[];
        return list.find((entry) => entry.title === "A space's agent stopped answering for now");
      }, "the managers told of the limit");
      assert.ok(told);
      await ok("chat.agent.mode.set", { conversation, mode: "mentioned" }, ada);
    });
  });
}
