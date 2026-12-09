import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { AgentOwnerBadge } from "@open-workspace/core/agent-face";
import { toolName } from "@open-workspace/core/capability";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { homeserver, MATRIX_KEY, spaceAgentFixture } from "./chat-space-agent.testing.ts";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * AGV1 (#1256): Composite agent avatar owner metadata over HTTP and MCP on SQLite and PostgreSQL.
 * Verifies:
 * - ChatAuthor.owner and ConversationAgent.owner are populated for personal space agents (id, name, picture).
 * - ChatAuthor.owner and ConversationAgent.owner are populated for organization space agents ({ kind: "organization" }).
 */

interface Message {
  id: string;
  text: string;
  thread?: string;
  sender: {
    kind: string;
    id: string;
    name: string;
    personalAgent?: true;
    organizationAgent?: true;
    of?: string;
    owner?: AgentOwnerBadge;
  };
}

interface Conversation {
  id: string;
  agent?: {
    kind: "personal" | "organization";
    id: string;
    name: string;
    of?: { id: string; name: string; picture?: string };
    owner?: AgentOwnerBadge;
    mode: string;
  };
}

const ADA_PICTURE = "https://avatar.example.test/ada.png";

for (const engine of ["sqlite", "postgres"] as const) {
  test(
    `${engine}: ChatAuthor.owner and ConversationAgent.owner carry personal and organization owner metadata (AGV1)`,
    { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL },
    async (t) => {
      const pg = engine === "postgres" ? await startTestPostgres() : undefined;
      const matrix = await homeserver(t);
      const fixture = spaceAgentFixture();
      const server = await accountsServer(
        t,
        {
          WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,notifications,spaceagentfixture",
          WORKSPACE_TESTING: "1",
          WORKSPACE_WORKER: "embedded",
          WORKSPACE_WORKER_INTERVAL: "50",
          WORKSPACE_CHAT_MATRIX_URL: matrix,
          WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
          ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
        },
        [...installed, fixture.module],
      ).finally(() => {
        if (pg) t.after(() => pg.stop());
      });
      const { database } = server;
      const owner = await server.person("olive", "owner", "default", 3_600_000);

      const until = async <T>(read: () => Promise<T | undefined | false>, what: string): Promise<T> => {
        for (let tries = 0; tries < 200; tries++) {
          const found = await read();
          if (found) return found;
          await wait(50);
        }
        assert.fail(`${what} did not happen`);
      };

      for (const channel of ["http", "mcp"] as const) {
        await t.test(channel, async () => {
          const id = (name: string) => `${name}-${channel}`;
          const ada = await server.person(id("ada"), "member", "default", 3_600_000);
          const grace = await server.person(id("grace"), "member", "default", 3_600_000);
          // Give Ada a profile name and picture so owner.name and owner.picture flow through Chat projections.
          await database.accounts.putUser(
            { id: id("ada"), name: "Ada Lovelace", email: `${id("ada")}@example.test`, picture: ADA_PICTURE },
            Date.now(),
            true,
          );
          const mochiId = id("agent-ada");
          const mochiName = `Mochi${channel}`;
          assert.ok(
            await database.accounts.putAgentAccount({
              workspace: "default",
              id: mochiId,
              person: id("ada"),
              name: mochiName,
              createdAt: Date.now(),
              updatedAt: Date.now(),
            }),
          );

          async function ok<T>(capability: string, input: object, who: Headers): Promise<T> {
            if (channel === "http") {
              const answer = await server.capability(capability, input, who);
              assert.equal(answer.status, 200, `${capability}: ${JSON.stringify(answer.body)}`);
              return answer.body as T;
            }
            const { result, error } = (await server.mcp("tools/call", { name: toolName(capability), arguments: input }, who)).body;
            assert.ok(result, `${capability}: ${error?.message}`);
            assert.equal(Boolean(result.isError), false, `${capability}: ${JSON.stringify(result.structuredContent)}`);
            return JSON.parse(result.content[0].text) as T;
          }

          // 1. Personal space agent: ConversationAgent.owner + ChatAuthor.owner include id, name, picture.
          const personalSpace = await ok<Conversation>(
            "chat.conversation.create",
            { kind: "space", name: `Personal ${channel}`, people: [id("grace")] },
            ada,
          );
          await ok("chat.agent.appoint", { conversation: personalSpace.id, duties: ["answering"] }, ada);
          const personalView = await ok<Conversation>("chat.conversation.get", { conversation: personalSpace.id }, grace);
          assert.deepEqual(personalView.agent?.owner, {
            kind: "person",
            id: id("ada"),
            name: "Ada Lovelace",
            picture: ADA_PICTURE,
          });
          assert.equal(personalView.agent?.of?.picture, ADA_PICTURE);

          fixture.state.answers = (wake) => `Personal reply for ${wake.author}`;
          const personalAsk = await ok<Message>(
            "chat.message.send",
            {
              conversation: personalSpace.id,
              text: `@${mochiName} hello`,
              mentions: [
                {
                  ref: { kind: "agent", id: mochiId, resource: { workspace: "default", type: "chat.conversation", id: personalSpace.id } },
                  start: 0,
                  length: mochiName.length + 1,
                },
              ],
            },
            grace,
          );
          const [personalReply] = await until(async () => {
            const list = (await ok<{ messages: Message[] }>("chat.message.list", { conversation: personalSpace.id, thread: personalAsk.id }, grace)).messages;
            return list.length ? list : undefined;
          }, "personal agent reply");
          assert.equal(personalReply.sender.kind, "app");
          assert.equal(personalReply.sender.personalAgent, true);
          assert.equal(personalReply.sender.of, "Ada Lovelace");
          assert.deepEqual(personalReply.sender.owner, {
            kind: "person",
            id: id("ada"),
            name: "Ada Lovelace",
            picture: ADA_PICTURE,
          });

          // 2. Organization space agent: ConversationAgent.owner + ChatAuthor.owner carry { kind: "organization" }.
          const serviceAccount = (
            await server.capability(
              "identity.serviceaccount.create",
              { name: `Atlas${channel}`, responsible: "olive", purpose: "Organization space helper" },
              owner,
            )
          ).body.account as { id: string; name: string };
          const orgSpace = await ok<Conversation>(
            "chat.conversation.create",
            { kind: "space", name: `Company ${channel}`, people: [id("grace")] },
            owner,
          );
          assert.equal(
            (await server.capability("chat.announcement.publisher", { conversation: orgSpace.id, account: serviceAccount.id, enabled: true }, owner)).status,
            200,
          );
          await ok("chat.agent.appoint", { conversation: orgSpace.id, agent: serviceAccount.id, duties: ["answering"] }, owner);
          const orgView = await ok<Conversation>("chat.conversation.get", { conversation: orgSpace.id }, grace);
          assert.deepEqual(orgView.agent?.owner, { kind: "organization" });

          fixture.state.answers = (wake) => `Organization reply for ${wake.author}`;
          const orgAsk = await ok<Message>(
            "chat.message.send",
            {
              conversation: orgSpace.id,
              text: `@${serviceAccount.name} status?`,
              mentions: [
                {
                  ref: { kind: "agent", id: serviceAccount.id, resource: { workspace: "default", type: "chat.conversation", id: orgSpace.id } },
                  start: 0,
                  length: serviceAccount.name.length + 1,
                },
              ],
            },
            grace,
          );
          const [orgReply] = await until(async () => {
            const list = (await ok<{ messages: Message[] }>("chat.message.list", { conversation: orgSpace.id, thread: orgAsk.id }, grace)).messages;
            return list.length ? list : undefined;
          }, "organization agent reply");
          assert.equal(orgReply.sender.kind, "app");
          assert.equal(orgReply.sender.organizationAgent, true);
          assert.deepEqual(orgReply.sender.owner, { kind: "organization" });
        });
      }
    },
  );
}
