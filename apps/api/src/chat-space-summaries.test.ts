import assert from "node:assert/strict";
import { test } from "node:test";
import { standInModels } from "@open-workspace/chat-server/space-agent-testing";
import { toolName } from "@open-workspace/core/capability";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { homeserver, MATRIX_KEY, spaceAgentFixture } from "./chat-space-agent.testing.ts";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * A space agent's summaries through the server's ways in (CA5; requirements-agent-host, AGH-240 to AGH-243), over HTTP
 * and MCP on both databases. The keeper of appointments and the agent's run are the chat module's stand-ins, and the
 * models module a stand-in that quotes each message it is given and keeps what reached it, so that a test reads
 * exactly what a reader's summary was made from. What a person sees is tests/chat-space-summaries.spec.ts.
 */

interface Message { id: string; text: string; thread?: string; sender: { kind: string; id: string } }
interface CatchUp { conversation: string; count: number; points: { text: string; links: { message: string; thread?: string }[] }[] }

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: a reader catches up on their unread messages, alone and from what they may read (HAT-88)`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const matrix = await homeserver(t);
    const models = standInModels();
    const fixture = spaceAgentFixture({ models: models.port });
    const server = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,notifications,spaceagentfixture", WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
      WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, [...installed, fixture.module]).finally(() => { if (pg) t.after(() => pg.stop()); });
    const { database } = server;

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
      const conversation = (await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: `Sales ${channel}`, people: [id("grace"), id("bob")] }, ada)).id;
      await ok("chat.agent.appoint", { conversation, duties: ["answering"] }, ada);
      for (let index = 0; index < 3; index++) await ok("chat.message.send", { conversation, text: `Before Mei: the old pricing plan ${index}` }, grace);
      await ok("chat.member.add", { conversation, people: [id("mei")], history: { mode: "none" } }, ada);
      const sent: Message[] = [];
      for (let index = 0; index < 40; index++) sent.push(await ok<Message>("chat.message.send", { conversation, text: `Update ${index + 1} on the quote` }, index % 2 ? grace : bob));

      // Without the duty of summaries, a catch-up is not offered; with it, Mei's is hers alone.
      assert.equal((await refused("chat.agent.catchup", { conversation }, mei)).code, "precondition_failed");
      const revision = (await ok<{ agent: { revision: number } }>("chat.agent.get", { conversation }, ada)).agent.revision;
      await ok("chat.agent.update", { conversation, revision, duties: ["answering", "summaries"] }, ada);
      assert.equal((await ok<{ agent?: { summaries?: true } }>("chat.conversation.get", { conversation }, mei)).agent?.summaries, true);
      const calls = models.calls.length;
      const caught = await ok<CatchUp>("chat.agent.catchup", { conversation }, mei);
      assert.equal(caught.count, 40);
      assert.ok(caught.points[0].text.endsWith(": Update 1 on the quote"), caught.points[0].text);
      assert.deepEqual(caught.points[0].links, [{ message: sent[0].id }]);
      assert.equal(models.calls.length, calls + 1);
      const made = models.calls.at(-1)!;
      assert.deepEqual([made.use, made.actor], ["chat.catchUp", id("mei")]);
      assert.ok(!made.prompt.includes("old pricing plan"), "a message from before Mei's history reached the model");
      // Nothing was posted.
      const timeline = (await ok<{ messages: Message[] }>("chat.message.list", { conversation }, bob)).messages;
      assert.ok(!timeline.some((message) => message.sender.kind === "app"));

      // Read, nothing is unread: no model is asked; off, the feature refuses with its reason.
      await ok("chat.read.mark", { conversation }, mei);
      assert.deepEqual(await ok<CatchUp>("chat.agent.catchup", { conversation }, mei), { conversation, count: 0, points: [] });
      assert.equal(models.calls.length, calls + 1);
      models.state.available["chat.catchUp"] = { state: "not_enabled", reason: "Catch-up in Chat is turned off." };
      assert.equal((await refused("chat.agent.catchup", { conversation }, grace)).code, "not_enabled");
      delete models.state.available["chat.catchUp"];
      // Someone who is not in the space learns nothing of it.
      const lee = await session("lee");
      assert.equal((await refused("chat.agent.catchup", { conversation }, lee)).code, "not_found");
    });
  });
}
