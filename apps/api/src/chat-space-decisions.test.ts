import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { standInModels } from "@open-workspace/chat-server/space-agent-testing";
import { toolName } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WORKTREES_OFFERED } from "@open-workspace/core/office-review";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { homeserver, MATRIX_KEY, spaceAgentFixture } from "./chat-space-agent.testing.ts";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * A space's decision log through the server's ways in (CA5; requirements-agent-host, AGH-243, AGH-227; HAT-91), over
 * HTTP and MCP on both databases, with Office's own documents, review and worktrees, Drive's sharing, the chat
 * module's stand-ins of the keeper and the run, and the models module's stand-in. The managers set adding to the log
 * to be done through the stand-in keeper, which AX1's My agents will offer.
 */

interface Message { id: string; text: string; sender: { kind: string; id: string }; files: { id: string; state: string; shared?: string }[] }

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: decisions go into the space's decision log with their threads; a person's edit stays; with review on the addition is in a worktree (HAT-91)`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const matrix = await homeserver(t);
    const models = standInModels();
    const fixture = spaceAgentFixture({ models: models.port, agentsChangeFiles: true });
    const server = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,exchange,office,features,chat,notifications,spaceagentfixture", WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
      WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, [...installed, fixture.module]).finally(() => { if (pg) t.after(() => pg.stop()); });
    const { database } = server;
    const owner = await server.person("olive", "owner", "default", 3_600_000);
    assert.equal((await server.capability("admin.setting.change", { key: WORKTREES_OFFERED, value: true, expectedVersion: 0 }, owner)).status, 200);
    // Isolate the per-document strict setting (AGP-050) from the Part N autonomous-pending default tested in pending-changes-bp60.test.ts.
    assert.equal((await server.capability("admin.setting.change", { key: "copilot.pendingChanges.autonomous", value: "direct", expectedVersion: 0 }, owner)).status, 200);
    const until = async <T>(read: () => Promise<T | undefined | false>, what: string): Promise<T> => {
      for (let tries = 0; tries < 400; tries++) {
        const found = await read().catch(() => undefined);
        if (found) return found;
        await wait(50);
      }
      assert.fail(`${what} did not happen`);
    };

    for (const channel of ["http", "mcp"] as const) await t.test(channel, async () => {
      const id = (name: string) => `${name}-${channel}-log`;
      const session = (name: string) => server.person(id(name), "member", "default", 3_600_000);
      const ada = await session("ada"), grace = await session("grace"), bob = await session("bob");
      assert.ok(await database.accounts.putAgentAccount({ workspace: "default", id: id("agent-ada"), person: id("ada"), name: `Mochi${channel}`, createdAt: Date.now(), updatedAt: Date.now() }));
      async function call(capability: string, input: object, who: Headers) {
        if (channel === "http") {
          const answer = await server.capability(capability, input, who);
          return { body: answer.body, error: answer.status >= 400 };
        }
        const { result, error } = (await server.mcp("tools/call", { name: toolName(capability), arguments: input }, who)).body;
        if (!result) return { body: error, error: true };
        return { body: result.isError ? result.structuredContent : JSON.parse(result.content[0].text), error: Boolean(result.isError) };
      }
      const ok = async <T>(capability: string, input: object, who: Headers) => {
        const { body, error } = await call(capability, input, who);
        assert.equal(error, false, `${capability}: ${JSON.stringify(body)}`);
        return body as T;
      };
      const conversation = (await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: `Sales ${channel}`, people: [id("grace"), id("bob")] }, ada)).id;
      const { delegation } = await ok<{ delegation: { id: string; revision: number; free: string[]; ask: string[] } }>("chat.agent.appoint", { conversation, duties: ["summaries"] }, ada);
      await ok("chat.agent.mode.set", { conversation, mode: "managed" }, ada);
      // Ada, who appointed it, sets adding to the decision log to be done (AGH-227): it starts as a proposal.
      assert.ok(delegation.ask.includes("chat.agent.decision"));
      const appointer: ExecutionContext = { workspace: "default", role: "member", actor: { id: id("ada"), name: id("ada"), kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "set-free" };
      await fixture.delegations().update(appointer, delegation.id, delegation.revision,
        { free: [...delegation.free, "chat.agent.decision"], ask: delegation.ask.filter((each) => each !== "chat.agent.decision") });
      const decide = async (question: string, decision: string, who: Headers) => {
        const root = await ok<Message>("chat.message.send", { conversation, text: question }, grace);
        await ok("chat.message.send", { conversation, thread: root.id, text: decision }, who);
        await ok("chat.thread.resolve", { conversation, thread: root.id }, grace);
        return root;
      };
      const card = () => until(async () => (await ok<{ messages: Message[] }>("chat.message.list", { conversation }, bob)).messages.find((message) => message.sender.kind === "app" && message.files.length), "the decision log's card");
      // Read over HTTP: a person reads the log in Docs.
      const read = async (file: string, who: Headers) => {
        const answer = await server.capability("office.doc.read", { id: file }, who);
        assert.equal(answer.status, 200, JSON.stringify(answer.body));
        const text = typeof answer.body === "string" && answer.body.startsWith("\"") ? JSON.parse(answer.body) as string : String(answer.body);
        return text.split("\n").filter((line) => line.trim());
      };

      const first = await decide("Which price for renewals?", "We decided on a 5 percent increase", ada);
      const posted = await card();
      const file = posted.files[0].id;
      // The card shares the log with the conversation as "can edit": Bob opens and edits it although nobody gave it to him by name.
      assert.deepEqual(posted.files.map((each) => [each.state, each.shared]), [["ok", "editor"]]);
      const entries = await until(async () => { const lines = await read(file, bob); return lines.length === 1 && lines[0].includes("We decided") && lines; }, "the first entry");
      assert.match(entries[0], new RegExp(`We decided on a 5 percent increase · Decided by .+ · #/chat/c/${conversation}/t/${first.id}$`));

      // Ada edits the first entry; the next decision is added after it and her edit stays (RTC-047).
      // She edits in Docs, as a person does: over HTTP, as the page does.
      assert.equal((await server.capability("office.doc.write", { id: file, text: entries[0].replace("5 percent", "5 percent, from March"), mode: "replace" }, ada)).status, 200);
      const second = await decide("Who runs the offsite?", "We decided that Grace runs the offsite", bob);
      const both = await until(async () => { const lines = await read(file, ada); return lines.length === 2 && lines; }, "the second entry");
      assert.ok(both[0].includes("5 percent, from March"), "a person's edit was overwritten");
      assert.ok(both[1].includes("We decided that Grace runs the offsite") && both[1].includes(`/t/${second.id}`));

      // With review on, the agent's next addition waits in its worktree; the log itself is unchanged.
      const review = await ok<{ version?: number }>("office.review.get", { id: file }, ada);
      await ok("office.review.update", { id: file, expectedVersion: review.version ?? 0, enabled: true }, ada);
      await decide("Which booth?", "We decided on booth B", grace);
      const worktrees = await until(async () => { const found = await ok<{ id: string }[]>("office.worktree.list", { id: file }, ada); return found.length > 0 && found; }, "the agent's worktree");
      assert.equal(worktrees.length, 1);
      await wait(300);
      assert.equal((await read(file, ada)).length, 2);
      // One card, posted once.
      assert.equal((await ok<{ messages: Message[] }>("chat.message.list", { conversation }, bob)).messages.filter((message) => message.files.length).length, 1);
    });
  });
}
