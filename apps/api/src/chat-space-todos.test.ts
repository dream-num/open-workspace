import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { standInModels } from "@open-workspace/chat-server/space-agent-testing";
import { toolName } from "@open-workspace/core/capability";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { homeserver, MATRIX_KEY, spaceAgentFixture } from "./chat-space-agent.testing.ts";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * To-dos in a Chat space through the server's ways in (CA4; requirements-agent-host, AGH-230 to AGH-234;
 * HAT-84 to HAT-87), over HTTP and MCP on both SQLite and PostgreSQL. Uses the real AX1 appointment keeper, real
 * Todos and Chat modules, and the stand-in models module so every commitment extraction, reminder, completion, and
 * weekly list runs deterministically against an injectable clock. What a person sees is tests/chat-space-todos.spec.ts.
 */

interface Message {
  id: string;
  text: string;
  thread?: string;
  sender: { kind: string; id: string };
  todoReminder?: {
    todo: string;
    title: string;
    owner: { id: string; name?: string };
    kind: "before_due" | "overdue";
    state: "open" | "done";
    due?: string;
    canComplete: boolean;
  };
}
interface BoardItem {
  id: string;
  list: string;
  owner: { id: string; name?: string };
  title: string;
  state: "pending" | "open" | "done" | "dismissed";
  due?: { date: string };
  overdue: boolean;
  source?: { type: string; id?: string; anchor?: { kind: string; id: string; thread?: string }; available: boolean };
  completedBy?: string;
}
interface BoardView {
  conversation: string;
  list: string;
  items: BoardItem[];
  pending: BoardItem[];
  canCreate: boolean;
  remindInPrivate: boolean;
}

const DAY = 86_400_000;

/** Returns an epoch ms for the next occurrence of `utcWeekday` (0=Sun..6=Sat) at `hour`:00:00Z after `base`. */
function nextUtcWeekdayAt(base: number, utcWeekday: number, hour: number): number {
  const date = new Date(base);
  date.setUTCHours(hour, 0, 0, 0);
  if (date.getTime() <= base) date.setUTCDate(date.getUTCDate() + 1);
  while (date.getUTCDay() !== utcWeekday) date.setUTCDate(date.getUTCDate() + 1);
  return date.getTime();
}

const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

for (const engine of ["sqlite", "postgres"] as const) {
  test(
    `${engine}: commitments are proposed to their owner, confirmed onto the space board, reminded in the thread, and completed by the owner alone (HAT-84, HAT-85, HAT-86)`,
    { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL },
    async (t) => {
      const real = Date.now.bind(Date);
      // Anchor on a Wednesday at 10:00 UTC so "Friday" is deterministically two days ahead.
      let offset = nextUtcWeekdayAt(real(), 3, 10) - real();
      t.mock.method(Date, "now", () => real() + offset);
      const pg = engine === "postgres" ? await startTestPostgres() : undefined;
      const matrix = await homeserver(t);
      const models = standInModels();
      const fixture = spaceAgentFixture({ models: models.port, useAnswer: true });
      const server = await accountsServer(
        t,
        {
          WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,todos,notifications,spaceagentfixture",
          WORKSPACE_TESTING: "1",
          WORKSPACE_WORKER: "embedded",
          WORKSPACE_WORKER_INTERVAL: "50",
          WORKSPACE_CHAT_MATRIX_URL: matrix,
          WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
          ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
        },
        [...installed, fixture.module],
      ).finally(() => { if (pg) t.after(() => pg.stop()); });
      const { database } = server;
      const until = async <T>(read: () => Promise<T | undefined | false>, what: string): Promise<T> => {
        for (let tries = 0; tries < 300; tries++) {
          const found = await read();
          if (found) return found;
          await wait(50);
        }
        assert.fail(`${what} did not happen`);
      };

      for (const channel of ["http", "mcp"] as const) {
        await t.test(channel, async () => {
          // Reset clock to a Wednesday 10:00 UTC at the start of each channel subtest.
          offset = nextUtcWeekdayAt(Date.now() + DAY, 3, 10) - real();
          const wednesday = Date.now();
          const friday = isoDate(wednesday + 2 * DAY);
          const fridayMorning = Date.parse(`${friday}T09:00:05.000Z`);
          const saturdayMidnight = Date.parse(`${isoDate(wednesday + 3 * DAY)}T00:00:05.000Z`);

          const id = (name: string) => `${name}-${channel}-todos`;
          const session = (name: string) => server.person(id(name), "member", "default", 90 * DAY);
          const ada = await session("ada"), bob = await session("bob"), carol = await session("carol"), lee = await session("lee");
          assert.ok(await database.accounts.putAgentAccount({
            workspace: "default", id: id("agent-ada"), person: id("ada"), name: `Mochi${channel}`, createdAt: Date.now(), updatedAt: Date.now(),
          }));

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
          const refused = async (capability: string, input: object, who: Headers) => {
            const { body, error } = await call(capability, input, who);
            assert.equal(error, true, `${capability} was allowed`);
            return body as { code: string };
          };

          // AGH-231: A space's task board exists without any agent; members add by hand; non-members are refused.
          const conversation = (await ok<{ id: string }>("chat.conversation.create", {
            kind: "space", name: `Sales ${channel}`, people: [id("bob"), id("carol")],
          }, ada)).id;
          const initial = await ok<BoardView>("chat.todos.board", { conversation }, carol);
          assert.equal(initial.list, `space:${conversation}`);
          assert.equal(initial.canCreate, true);
          assert.deepEqual(initial.items, []);
          assert.deepEqual(initial.pending, []);
          assert.equal((await refused("chat.todos.board", { conversation }, lee)).code, "not_found");
          assert.equal((await refused("todos.item.list", { list: initial.list, view: "all" }, lee)).code, "not_found");

          // Carol adds a manual to-do on the space board; Bob sees it too, and deleting the space list is refused.
          const manual = await ok<BoardItem & { version: number }>("todos.item.create", {
            list: initial.list, title: "Prepare renewal deck", due: friday,
          }, carol);
          assert.equal(manual.owner.id, id("carol"));
          const bobsBoard = await ok<BoardView>("chat.todos.board", { conversation }, bob);
          assert.ok(bobsBoard.items.some((item) => item.id === manual.id));
          assert.equal((await refused("todos.list.delete", { list: initial.list }, ada)).code, "forbidden");

          // The post contains a mention and a native reference. A bad reference must not leave a bare mention.
          const text = "@" + id("carol");
          const resource = { workspace: "default", type: "chat.conversation", id: conversation };
          const mentions = [{ ref: { kind: "person", id: id("carol"), resource }, start: 0, length: text.length }];
          const ref = { workspace: "default", type: "todos.item", id: manual.id };
          const post = { conversation, text, mentions, links: [{ url: "#/tasks/item/" + manual.id, ref }] };
          const message = await ok<Message & { links: { name: string; details: { canFollow: boolean } }[] }>("chat.message.send", post, bob);
          assert.ok(!message.text.includes(manual.title));
          assert.equal(message.links[0].name, manual.title);
          assert.equal(message.links[0].details.canFollow, true);
          assert.equal((await refused("chat.message.send", { ...post, links: [{ url: "#/tasks/item/other", ref }] }, bob)).code, "not_enabled");

          // Following a task is personal, idempotent and never grants access to the original.
          const follow = { item: manual.id, following: true, message: message.id };
          const unrelated = await ok<Message>("chat.message.send", { conversation, text: "Unrelated note" }, bob);
          assert.equal((await refused("todos.item.follow", { ...follow, message: unrelated.id }, bob)).code, "not_found");
          const followed = await ok<BoardItem & { following: boolean; version: number }>("todos.item.follow", follow, bob);
          assert.equal(followed.following, true);
          assert.equal(followed.version, manual.version);
          assert.deepEqual(followed.source, { type: "chat.conversation", id: conversation, anchor: { kind: "message", id: message.id }, available: true });
          assert.equal((await ok<BoardItem>("todos.item.get", { item: manual.id }, carol)).source, undefined);
          assert.equal(followed.owner.id, id("carol"));
          assert.equal((await ok<{ version: number }>("todos.item.follow", follow, bob)).version, followed.version);
          assert.equal((await ok<{ following?: boolean }>("todos.item.get", { item: manual.id }, ada)).following, undefined);
          assert.equal((await refused("todos.item.follow", follow, lee)).code, "not_found");
          assert.equal((await refused("todos.item.complete", { item: manual.id }, bob)).code, "forbidden");
          assert.equal((await ok<{ following?: boolean }>("todos.item.follow", { ...follow, following: false }, bob)).following, undefined);

          const readChanges = async (person: string) => {
            const events = await database.work.outbox.list({
              workspace: "default", type: "todos.item.following", limit: 100, reader: { kind: "person", id: id(person) },
            });
            return events.map(event => event.data as { item: string; following: boolean })
              .filter(data => data.item === manual.id).map(data => data.following).reverse();
          };
          assert.deepEqual(await readChanges("bob"), [true, false]);
          assert.deepEqual(await readChanges("carol"), []);

          // A regular list can also be shared with a chat.conversation subject.
          const customList = await ok<{ id: string }>("todos.list.create", { title: `Shared ${channel}` }, ada);
          await ok("todos.list.share", { list: customList.id, subject: { kind: "chat.conversation", id: conversation }, level: "read" }, ada);
          assert.ok((await ok<{ id: string }[]>("todos.list.list", {}, bob)).some((entry) => entry.id === customList.id));
          assert.ok(!(await ok<{ id: string }[]>("todos.list.list", {}, lee)).some((entry) => entry.id === customList.id));

          // Agent-only acts are never callable directly by people or programs over HTTP or MCP.
          for (const capability of ["chat.agent.todos.propose", "chat.agent.todos.remind", "chat.agent.todos.weekly"]) {
            assert.equal((await call(capability, { conversation, message: "x", todo: "x", kind: "before_due", dueKey: friday, period: friday }, ada)).error, true);
          }

          // Appoint Mochi with the `todos` duty in managed mode.
          await ok("chat.agent.appoint", { conversation, duties: ["todos"] }, ada);
          await ok("chat.agent.mode.set", { conversation, mode: "managed" }, ada);
          assert.equal((await ok<{ agent?: { todos?: true } }>("chat.conversation.get", { conversation }, bob)).agent?.todos, true);

          // Carol opts into private reminders so her manual task reminds her privately instead of in the thread.
          assert.equal((await ok<{ remindInPrivate: boolean }>("chat.todos.preferences.set", { conversation, remindInPrivate: true }, carol)).remindInPrivate, true);

          // HAT-84 (AGH-230): Bob writes a commitment; Mochi proposes a pending to-do to Bob alone.
          const commitment = await ok<Message>("chat.message.send", { conversation, text: "I'll send the quote on Friday" }, bob);
          const proposed = await until(async () => {
            const view = await ok<BoardView>("chat.todos.board", { conversation }, bob);
            return view.pending.length === 1 ? view.pending[0] : undefined;
          }, "Bob's proposed to-do");
          assert.equal(proposed.owner.id, id("bob"));
          assert.equal(proposed.state, "pending");
          assert.equal(proposed.due?.date, friday);
          assert.equal(proposed.source?.available, true);
          assert.equal(proposed.source?.id, conversation);
          assert.equal(proposed.source?.anchor?.id, commitment.id);

          // Nothing appears on the space board until Bob confirms, and Carol cannot confirm Bob's pending item.
          const carolBeforeConfirm = await ok<BoardView>("chat.todos.board", { conversation }, carol);
          assert.ok(!carolBeforeConfirm.items.some((item) => item.id === proposed.id));
          assert.equal(carolBeforeConfirm.pending.length, 0);
          assert.equal((await refused("todos.item.confirm", { item: proposed.id }, carol)).code, "not_found");

          // Bob confirms -> visible on the space board for both Bob and Carol, and in Todos.
          const confirmed = await ok<BoardItem>("todos.item.confirm", { item: proposed.id }, bob);
          assert.equal(confirmed.state, "open");
          const carolAfterConfirm = await ok<BoardView>("chat.todos.board", { conversation }, carol);
          assert.ok(carolAfterConfirm.items.some((item) => item.id === proposed.id && item.state === "open"));
          const bobTodos = await ok<{ items: BoardItem[] }>("todos.item.list", { list: initial.list, view: "all" }, bob);
          assert.ok(bobTodos.items.some((item) => item.id === proposed.id && item.state === "open"));

          // HAT-85 (AGH-232): Before-due reminder arrives ONCE in Bob's thread; Carol's reminder goes in private.
          const threadMessages = async (who: Headers) => (await ok<{ messages: Message[] }>("chat.message.list", { conversation, thread: commitment.id }, who)).messages;
          offset += fridayMorning - Date.now();
          const beforeCard = await until(async () => {
            const msgs = await threadMessages(bob);
            return msgs.find((msg) => msg.sender.kind === "app" && msg.todoReminder?.todo === proposed.id && msg.todoReminder.kind === "before_due");
          }, "before-due reminder in Bob's thread");
          assert.equal(beforeCard.todoReminder?.state, "open");
          assert.equal(beforeCard.todoReminder?.canComplete, true);

          // Carol sees the reminder card too, but cannot complete Bob's to-do.
          const carolReminder = (await threadMessages(carol)).find((msg) => msg.id === beforeCard.id);
          assert.equal(carolReminder?.todoReminder?.canComplete, false);
          // Carol's manual task had remindInPrivate: true -> never posted as a public message in the space.
          await wait(300);
          const allSpace = (await ok<{ messages: Message[] }>("chat.message.list", { conversation }, bob)).messages;
          assert.ok(!allSpace.some((msg) => msg.sender.kind === "app" && msg.todoReminder?.todo === manual.id));
          assert.equal((await threadMessages(bob)).filter((msg) => msg.todoReminder?.kind === "before_due").length, 1);

          // Advance past due date -> ONE overdue reminder in Bob's thread.
          offset += saturdayMidnight - Date.now();
          const overdueCard = await until(async () => {
            const msgs = await threadMessages(bob);
            return msgs.find((msg) => msg.sender.kind === "app" && msg.todoReminder?.todo === proposed.id && msg.todoReminder.kind === "overdue");
          }, "overdue reminder in Bob's thread");
          assert.equal(overdueCard.todoReminder?.state, "open");
          await wait(300);
          assert.equal((await threadMessages(bob)).filter((msg) => msg.todoReminder?.kind === "overdue").length, 1);

          // HAT-86 (AGH-234): Another member cannot complete Bob's to-do via API, reaction, or reply.
          assert.equal((await refused("todos.item.complete", { item: proposed.id }, carol)).code, "forbidden");
          await ok("chat.reaction.add", { conversation, message: overdueCard.id, emoji: "✅" }, carol);
          await ok("chat.message.send", { conversation, thread: commitment.id, text: "done" }, carol);
          await wait(300);
          assert.equal((await ok<BoardItem>("todos.item.get", { item: proposed.id }, bob)).state, "open");

          // Bob reacts with ✅ -> completes the to-do as Bob (`todos.item.complete`), updating both Todos and the card.
          await ok("chat.reaction.add", { conversation, message: overdueCard.id, emoji: "✅" }, bob);
          const completed = await until(async () => {
            const item = await ok<BoardItem>("todos.item.get", { item: proposed.id }, bob);
            return item.state === "done" ? item : undefined;
          }, "Bob's to-do completed via check-mark reaction");
          assert.equal(completed.completedBy, id("bob"));
          const boardDone = await ok<BoardView>("chat.todos.board", { conversation }, carol);
          assert.ok(boardDone.items.some((item) => item.id === proposed.id && item.state === "done"));
          const updatedCard = (await threadMessages(bob)).find((msg) => msg.id === overdueCard.id);
          assert.equal(updatedCard?.todoReminder?.state, "done");
          assert.equal(updatedCard?.todoReminder?.canComplete, false);

          // Replying "done" in the reminder's thread as the owner also completes the to-do.
          const secondCommitment = await ok<Message>("chat.message.send", { conversation, text: "I'll share the invoice on Friday" }, bob);
          const secondPending = await until(async () => {
            const view = await ok<BoardView>("chat.todos.board", { conversation }, bob);
            return view.pending.find((item) => item.source?.anchor?.id === secondCommitment.id);
          }, "Bob's second proposed to-do");
          await ok("todos.item.confirm", { item: secondPending.id }, bob);
          const secondDue = secondPending.due!.date;
          offset += Date.parse(`${secondDue}T09:00:05.000Z`) - Date.now();
          await until(async () => {
            const msgs = (await ok<{ messages: Message[] }>("chat.message.list", { conversation, thread: secondCommitment.id }, bob)).messages;
            return msgs.find((msg) => msg.sender.kind === "app" && msg.todoReminder?.todo === secondPending.id);
          }, "reminder for second to-do");
          await ok("chat.message.send", { conversation, thread: secondCommitment.id, text: "Done!" }, bob);
          const secondDone = await until(async () => {
            const item = await ok<BoardItem>("todos.item.get", { item: secondPending.id }, bob);
            return item.state === "done" ? item : undefined;
          }, "second to-do completed by replying done");
          assert.equal(secondDone.completedBy, id("bob"));

          // Leaving the space immediately removes access to its shared task board and list (AGH-231).
          await ok("todos.item.follow", { item: proposed.id, following: true }, carol);
          // The assigner remains related after a hand-off, even after losing access to the board (CAL-007).
          await ok("todos.item.assign", { item: manual.id, to: id("bob") }, carol);
          await ok("todos.item.confirm", { item: manual.id }, bob);
          await ok("todos.item.follow", { item: manual.id, following: true }, carol);
          await ok("chat.member.remove", { conversation, user: id("carol") }, ada);
          assert.equal((await refused("todos.item.get", { item: proposed.id }, carol)).code, "not_found");
          assert.equal((await ok<{ following?: boolean }>("todos.item.follow", { item: manual.id, following: false }, carol)).following, undefined);
          assert.equal((await refused("todos.item.follow", { item: manual.id, following: true }, carol)).code, "not_found");
          assert.equal((await refused("chat.todos.board", { conversation }, carol)).code, "not_found");
          assert.equal((await refused("todos.item.list", { list: initial.list, view: "all" }, carol)).code, "not_found");
        });
      }
    },
  );
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(
    `${engine}: weekly list runs on the first working day, stays quiet when nothing is open, and mentioned mode proposes only on mention (HAT-87)`,
    { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL },
    async (t) => {
      const real = Date.now.bind(Date);
      // Start on a Sunday at 10:00 UTC so Monday 09:00 UTC is the next morning.
      let offset = nextUtcWeekdayAt(real(), 0, 10) - real();
      t.mock.method(Date, "now", () => real() + offset);
      const pg = engine === "postgres" ? await startTestPostgres() : undefined;
      const matrix = await homeserver(t);
      const models = standInModels();
      const fixture = spaceAgentFixture({ models: models.port, useAnswer: true });
      const server = await accountsServer(
        t,
        {
          WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,todos,notifications,spaceagentfixture",
          WORKSPACE_TESTING: "1",
          WORKSPACE_WORKER: "embedded",
          WORKSPACE_WORKER_INTERVAL: "50",
          WORKSPACE_CHAT_MATRIX_URL: matrix,
          WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
          ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
        },
        [...installed, fixture.module],
      ).finally(() => { if (pg) t.after(() => pg.stop()); });
      const { database } = server;
      const until = async <T>(read: () => Promise<T | undefined | false>, what: string): Promise<T> => {
        for (let tries = 0; tries < 300; tries++) {
          const found = await read();
          if (found) return found;
          await wait(50);
        }
        assert.fail(`${what} did not happen`);
      };

      for (const channel of ["http", "mcp"] as const) {
        await t.test(channel, async () => {
          offset = nextUtcWeekdayAt(Date.now() + DAY, 0, 10) - real();
          const sunday = Date.now();
          const monday = isoDate(sunday + DAY);
          const mondayNine = Date.parse(`${monday}T09:00:05.000Z`);
          const nextMonday = isoDate(sunday + 8 * DAY);
          const nextMondayNine = Date.parse(`${nextMonday}T09:00:05.000Z`);
          const yesterday = isoDate(sunday - DAY);
          const nextWednesday = isoDate(sunday + 3 * DAY);

          const id = (name: string) => `${name}-${channel}-weekly`;
          const session = (name: string) => server.person(id(name), "member", "default", 90 * DAY);
          const ada = await session("ada"), bob = await session("bob"), carol = await session("carol");
          const agentId = id("agent-ada");
          const agentName = `Mochi${channel}W`;
          assert.ok(await database.accounts.putAgentAccount({
            workspace: "default", id: agentId, person: id("ada"), name: agentName, createdAt: Date.now(), updatedAt: Date.now(),
          }));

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

          const conversation = (await ok<{ id: string }>("chat.conversation.create", {
            kind: "space", name: `Weekly ${channel}`, people: [id("bob"), id("carol")],
          }, ada)).id;
          const board = await ok<BoardView>("chat.todos.board", { conversation }, bob);
          const bobsOverdue = await ok<BoardItem>("todos.item.create", { list: board.list, title: "Sign the contract", due: yesterday }, bob);
          const carolsOpen = await ok<BoardItem>("todos.item.create", { list: board.list, title: "Draft launch notes", due: nextWednesday }, carol);

          await ok("chat.agent.appoint", { conversation, duties: ["todos"] }, ada);
          await ok("chat.agent.mode.set", { conversation, mode: "managed" }, ada);

          // First Monday 09:00: weekly list is posted grouped by owner with overdue marked (AGH-233, HAT-87).
          offset += mondayNine - Date.now();
          const weeklyMsg = await until(async () => {
            const msgs = (await ok<{ messages: Message[] }>("chat.message.list", { conversation }, bob)).messages;
            return msgs.find((msg) => msg.sender.kind === "app" && msg.text.startsWith(`Open tasks · ${monday}`));
          }, "Monday weekly list of open items");
          assert.ok(weeklyMsg.text.includes("Sign the contract"), weeklyMsg.text);
          assert.ok(weeklyMsg.text.includes("overdue"), weeklyMsg.text);
          assert.ok(weeklyMsg.text.includes("Draft launch notes"), weeklyMsg.text);

          // Complete all open tasks -> next Monday 09:00 posts nothing (AGH-233, HAT-87).
          await ok("todos.item.complete", { item: bobsOverdue.id }, bob);
          await ok("todos.item.complete", { item: carolsOpen.id }, carol);
          offset += nextMondayNine - Date.now();
          await wait(600);
          const allWeekly = (await ok<{ messages: Message[] }>("chat.message.list", { conversation }, bob)).messages
            .filter((msg) => msg.sender.kind === "app" && msg.text.startsWith("Open tasks · "));
          assert.equal(allWeekly.length, 1);

          // Switch to mentioned mode: a commitment without a mention proposes nothing; mentioning the agent proposes it (HAT-87).
          await ok("chat.agent.mode.set", { conversation, mode: "mentioned" }, ada);
          const unmentioned = await ok<Message>("chat.message.send", { conversation, text: "I'll review the budget on Friday" }, bob);
          await wait(400);
          assert.equal((await ok<BoardView>("chat.todos.board", { conversation }, bob)).pending.length, 0);

          // Carol mentions @Mochi in Bob's thread to track it -> Mochi proposes it to Bob (the commitment's owner).
          const mentionText = `@${agentName} please track this`;
          await ok("chat.message.send", {
            conversation,
            thread: unmentioned.id,
            text: mentionText,
            mentions: [{ start: 0, length: agentName.length + 1, ref: { kind: "agent", id: agentId, resource: { workspace: "default", type: "chat.conversation", id: conversation } } }],
          }, carol);
          const promptedProposal = await until(async () => {
            const view = await ok<BoardView>("chat.todos.board", { conversation }, bob);
            return view.pending.find((item) => item.source?.anchor?.id === unmentioned.id);
          }, "mentioned-mode to-do proposal for Bob");
          assert.equal(promptedProposal.owner.id, id("bob"));
          // Carol still sees nothing pending or on the board until Bob confirms.
          assert.equal((await ok<BoardView>("chat.todos.board", { conversation }, carol)).pending.length, 0);

          // Stopped agent proposes nothing even when mentioned.
          await ok("chat.agent.stop", { conversation }, ada);
          await ok("chat.message.send", { conversation, text: "I'll file the report on Friday" }, bob);
          await wait(400);
          assert.equal((await ok<BoardView>("chat.todos.board", { conversation }, bob)).pending.length, 1);
        });
      }
    },
  );
}
