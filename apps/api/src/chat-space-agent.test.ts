import assert from "node:assert/strict";
import { spaceAgentId } from "@open-workspace/server-core/space-agents";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { toolName } from "@open-workspace/core/capability";
import { SPACE_ROLE_ACTS } from "@open-workspace/core/space-agent";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { homeserver, MATRIX_KEY, spaceAgentFixture } from "./chat-space-agent.testing.ts";
import { installed } from "./server.ts";
import { accountsServer, almostNothing, type Headers } from "./testing.ts";

/*
 * A space's agent through the server's ways in (CA1; requirements-agent-host, AGH-200 to AGH-204), over HTTP and MCP
 * on both databases: HAT-71 to HAT-74 as a program sees them, with the Matrix stand-in as the organization's
 * homeserver. The keeper of appointments (AX1) and the module that runs an agent are the chat module's stand-ins,
 * provided by a module made for the tests; the stand-in agent answers through the capability registry, so its posts
 * pass the pipeline. What a person sees of the same scenarios is tests/chat-space-agent.spec.ts.
 */

interface Agent { kind: string; id: string; name: string; person?: string }
interface View { conversation: string; agent: Agent; mode: string; duties: string[]; sources: { type: string; id: string; name?: string; restricted?: true; unreadableBy?: number }[]; tone?: string; appointedBy: string; revision: number; expiresAt?: number }
interface Delegation { id: string; place: { type: string; id: string }; role: string; agent: Agent; appointedBy: string; free: string[]; never: string[]; startsAt: number; expiresAt?: number; ended?: string; endedBy?: string }
interface Message { id: string; text: string; thread?: string; sender: { kind: string; id: string; name: string; personalAgent?: true; of?: string }; notice?: { kind: string; change?: string; by?: string; reason?: string; agent?: Agent & { of?: string } } }
interface Conversation { id: string; agent?: { face?: { shape: string; color: string; eyes: string }; kind: string; id: string; name: string; of?: { id: string; name: string }; mode: string }; may: { appointAgent: { allowed: boolean; why?: string; reason?: string } } }

const OLIVES_AGENT = "agent-olive";

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: a manager appoints an agent to a space, members see it, it answers when mentioned, and it stops when its appointer leaves (HAT-71 to HAT-74)`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const matrix = await homeserver(t);
    const fixture = spaceAgentFixture();
    const server = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,notifications,spaceagentfixture", WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
      WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, [...installed, fixture.module]).finally(() => { if (pg) t.after(() => pg.stop()); });
    const { database } = server;
    const owner = await server.person("olive", "owner", "default", 3_600_000);
    assert.ok(await database.accounts.putAgentAccount({ workspace: "default", id: OLIVES_AGENT, person: "olive", name: "Juniper", createdAt: Date.now(), updatedAt: Date.now() }));
    const events = (type: string) => database.work.outbox.list({ workspace: "default", type, limit: 200 });
    const until = async <T>(read: () => Promise<T | undefined | false>, what: string): Promise<T> => {
      for (let tries = 0; tries < 200; tries++) {
        const found = await read();
        if (found) return found;
        await wait(50);
      }
      assert.fail(`${what} did not happen`);
    };

    for (const channel of ["http", "mcp"] as const) await t.test(channel, async () => {
      // People of this channel's own, since one of them leaves the organization.
      const id = (name: string) => `${name}-${channel}`;
      const session = (name: string, role: "member" | "guest" | "admin" = "member") => server.person(id(name), role, "default", 3_600_000);
      const ada = await session("ada"), grace = await session("grace"), bob = await session("bob"), gus = await session("gus", "guest"), lee = await session("lee", "admin");
      for (const [person, name] of [["ada", `Mochi${channel}`], ["grace", `Pico${channel}`]] as const) {
        assert.ok(await database.accounts.putAgentAccount({ workspace: "default", id: id(`agent-${person}`), person: id(person), name, createdAt: Date.now(), updatedAt: Date.now() }));
      }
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
        return body as { code: string; message: string; detail?: { rule?: string } };
      };
      const mochi = id("agent-ada");
      const space = await ok<Conversation>("chat.conversation.create", { kind: "space", name: `Sales ${channel}`, people: [id("grace"), id("bob"), id("gus")], allowsGuests: true }, ada);
      const conversation = space.id;
      const view = (who: Headers) => ok<Conversation>("chat.conversation.get", { conversation }, who);
      const read = (who: Headers) => ok<{ agent?: View; offers?: { own?: { id: string; name: string }; organization: { id: string; name: string }[] } }>("chat.agent.get", { conversation }, who);
      const messages = async (who: Headers, thread?: string) => (await ok<{ messages: Message[] }>("chat.message.list", { conversation, ...(thread ? { thread } : {}) }, who)).messages;
      const notices = async (who: Headers) => (await messages(who)).flatMap((message) => message.notice?.kind === "agent" ? [message.notice] : []);
      const stopped = async () => (await events("chat.agent.stopped")).map((event) => event.data as { conversation: string; reason: string; by?: string }).filter((data) => data.conversation === conversation);

      // HAT-71. Ada, a manager, appoints her own agent.
      assert.deepEqual((await view(ada)).may.appointAgent, { allowed: true });
      assert.deepEqual((await read(ada)).offers, { space: { id: spaceAgentId("default", conversation), name: "Group Assistant" }, own: { id: mochi, name: `Mochi${channel}` }, organization: [] });
      const file = await ok<{ id: string }>("drive.folder.create", { name: `Price lists ${channel}` }, ada);
      const appointed = await ok<{ agent: View; delegation: Delegation }>("chat.agent.appoint", { conversation, duties: ["answering"], sources: [{ type: "drive.folder", id: file.id }], tone: "Plain" }, ada);
      assert.deepEqual([appointed.agent.agent, appointed.agent.mode, appointed.agent.duties, appointed.agent.tone, appointed.agent.appointedBy],
        [{ kind: "personal", id: mochi, name: `Mochi${channel}`, person: id("ada") }, "mentioned", ["answering"], "Plain", id("ada")]);
      assert.deepEqual([appointed.delegation.place, appointed.delegation.role, appointed.delegation.free], [{ type: "chat.conversation", id: conversation }, "spaceAgent", SPACE_ROLE_ACTS.filter((act) => act.starts === "free").map((act) => act.capability)]);
      assert.equal(appointed.delegation.expiresAt! - appointed.delegation.startsAt, 90 * 86_400_000);
      assert.ok(appointed.delegation.never.includes("chat.agent.mode.set") && appointed.delegation.never.includes("chat.member.remove"));
      // Its header and member list: every member reads the agent, whose it is and its mode, a guest included.
      for (const who of [ada, grace, gus]) assert.deepEqual((await view(who)).agent, { kind: "personal", id: mochi, name: `Mochi${channel}`, of: { id: id("ada"), name: id("ada") }, owner: { kind: "person", id: id("ada"), name: id("ada") }, mode: "mentioned" });
      assert.deepEqual((await notices(bob)).map((notice) => [notice.change, notice.by, notice.agent?.id, notice.agent?.of]), [["appointed", id("ada"), mochi, id("ada")]]);
      assert.ok((await events("chat.agent.appointed")).some((event) => (event.data as { delegation: string }).delegation === appointed.delegation.id));
      // A source's name goes to whoever may open it; how many cannot, to the managers alone.
      assert.deepEqual(appointed.agent.sources, [{ type: "drive.folder", id: file.id, name: `Price lists ${channel}`, unreadableBy: 3 }]);
      assert.deepEqual((await read(grace)).agent?.sources, [{ type: "drive.folder", id: file.id, restricted: true }]);
      assert.equal((await read(grace)).offers, undefined);

      // HAT-72. A question without a mention gets no reply; one that mentions the agent gets one, in its thread.
      fixture.state.answers = (wake) => `Answer to ${wake.author}`;
      fixture.state.restored = channel === "mcp";
      const wakes = fixture.runs.wakes.length;
      const plain = await ok<Message>("chat.message.send", { conversation, text: "What is the refund window?" }, grace);
      const asked = await ok<Message>("chat.message.send", {
        conversation, text: `@Mochi${channel} what is the refund window?`,
        mentions: [{ ref: { kind: "agent", id: mochi, resource: { workspace: "default", type: "chat.conversation", id: conversation } }, start: 0, length: `@Mochi${channel}`.length }],
      }, grace);
      const [reply] = await until(async () => { const replies = await messages(bob, asked.id); return replies.length ? replies : undefined; }, "the agent's reply");
      assert.deepEqual(fixture.state.failures, []);
      assert.deepEqual([reply.text, reply.thread, reply.sender.kind, reply.sender.id, reply.sender.name, reply.sender.personalAgent, reply.sender.of],
        [`Answer to ${id("grace")}`, asked.id, "app", mochi, `Mochi${channel}`, true, id("ada")]);
      assert.equal(fixture.runs.wakes.length, wakes + 1);
      assert.deepEqual(await messages(bob, plain.id), []);
      const woken = fixture.runs.wakes.at(-1)!;
      assert.deepEqual([woken.wake.reason, woken.wake.message, woken.context.actor.id, woken.context.actor.agent?.id], ["mentioned", asked.id, id("ada"), mochi]);
      // Managed mode is a manager's to turn on, and the space is told.
      const managed = await ok<{ agent: View }>("chat.agent.mode.set", { conversation, mode: "managed" }, ada);
      assert.equal(managed.agent.mode, "managed");
      assert.deepEqual((await notices(gus)).map((notice) => notice.change), ["appointed", "managed"]);
      assert.equal((await view(bob)).agent?.mode, "managed");
      assert.ok((await events("chat.agent.mode.changed")).some((event) => { const data = event.data as { conversation: string; mode: string }; return data.conversation === conversation && data.mode === "managed"; }));

      // HAT-73. A member, then a guest, are refused with the reason; so is an app that was given almost nothing.
      for (const [who, said] of [[grace, /Only the space's managers/], [gus, /Guests can't appoint/]] as const) {
        const may = (await view(who)).may.appointAgent;
        assert.equal(may.allowed, false);
        for (const [capability, input] of [["chat.agent.appoint", {}], ["chat.agent.mode.set", { mode: "mentioned" }], ["chat.agent.update", { revision: managed.agent.revision, duties: [] }]] as const) {
          const refusal = await refused(capability, { conversation, ...input }, who);
          assert.equal(refusal.code, "forbidden", capability);
          assert.match(refusal.message, said, capability);
        }
        assert.equal((await refused("chat.agent.stop", { conversation }, who)).code, "forbidden");
      }
      const app = await server.app(`Helper ${channel}`, ada, almostNothing);
      assert.equal((await refused("chat.agent.mode.set", { conversation, mode: "mentioned" }, app.headers)).code, "forbidden");
      // An app Ada gave plain read and write is refused too: appointing, changing and stopping are her own acts in person.
      const assistant = await server.app(`Assistant ${channel}`, ada, "read write");
      assert.equal((await read(assistant.headers)).offers, undefined, "an app is offered nothing to appoint");
      for (const [capability, input] of [["chat.agent.appoint", {}], ["chat.agent.mode.set", { mode: "mentioned" }], ["chat.agent.update", { revision: managed.agent.revision, duties: [] }], ["chat.agent.stop", {}]] as const) {
        const refusal = await refused(capability, { conversation, ...input }, assistant.headers);
        assert.equal(refusal.code, "forbidden", capability);
        assert.match(refusal.message, /An app acting for a person does not/, capability);
      }
      const other = await ok<Conversation>("chat.conversation.create", { kind: "space", name: `Apps ${channel}`, people: [id("grace")] }, ada);
      assert.match((await refused("chat.agent.appoint", { conversation: other.id }, assistant.headers)).message, /An app acting for a person does not/);
      assert.equal((await ok<Conversation>("chat.conversation.get", { conversation: other.id }, ada)).agent, undefined);
      assert.deepEqual([(await read(ada)).agent?.mode, (await read(ada)).agent?.revision], ["managed", managed.agent.revision]);
      // An encrypted space says why it has no agent; a group conversation offers none.
      const secret = await ok<Conversation>("chat.conversation.create", { kind: "space", name: `Secret ${channel}`, people: [id("grace")] }, ada);
      await database.chat.putConversation({ ...(await database.chat.conversation("default", secret.id))!, encrypted: true });
      const sealed = (await ok<Conversation>("chat.conversation.get", { conversation: secret.id }, ada)).may.appointAgent;
      assert.deepEqual([sealed.allowed, sealed.why], [false, "agentEncrypted"]);
      assert.match((await refused("chat.agent.appoint", { conversation: secret.id }, ada)).message, /encrypted space has no agent/);
      const group = await ok<Conversation>("chat.conversation.create", { kind: "group", people: [id("grace"), id("bob")] }, ada);
      assert.deepEqual([group.may.appointAgent.allowed, group.may.appointAgent.why], [false, "notSpace"]);
      assert.equal((await refused("chat.agent.appoint", { conversation: group.id }, ada)).code, "precondition_failed");

      // HAT-74. The organization's agent is appointed only where its administrators gave it the space.
      await ok("chat.member.update", { conversation, user: id("grace"), role: "manager" }, ada);
      assert.equal((await refused("chat.agent.appoint", { conversation }, grace)).code, "conflict");
      const account = (await server.capability("identity.serviceaccount.create", { name: `Atlas ${channel}`, responsible: "olive", purpose: "Answers for the organization" }, owner)).body.account as { id: string };
      const elsewhere = await ok<Conversation>("chat.conversation.create", { kind: "space", name: `Given ${channel}`, people: [id("grace")] }, owner);
      assert.equal((await refused("chat.agent.appoint", { conversation: elsewhere.id, agent: account.id }, owner)).code, "not_found");
      // The owner appoints her own agent there first; the organization's, once given the space, replaces it.
      const own = await ok<{ agent: View; delegation: Delegation }>("chat.agent.appoint", { conversation: elsewhere.id }, owner);
      assert.equal(own.agent.agent.id, OLIVES_AGENT);
      assert.equal((await server.capability("chat.announcement.publisher", { conversation: elsewhere.id, account: account.id, enabled: true }, owner)).status, 200);
      const organization = await ok<{ agent: View; delegation: Delegation }>("chat.agent.appoint", { conversation: elsewhere.id, agent: account.id }, owner);
      assert.deepEqual(organization.agent.agent, { kind: "organization", id: account.id, name: `Atlas ${channel}` });
      assert.equal((await fixture.delegations().get("default", own.delegation.id))?.ended, "replaced");
      const swapped = (await ok<{ messages: Message[] }>("chat.message.list", { conversation: elsewhere.id }, grace)).messages.flatMap((message) => message.notice?.kind === "agent" ? [message.notice] : []);
      assert.deepEqual(swapped.map((notice) => [notice.change, notice.agent?.id, notice.reason]), [["appointed", OLIVES_AGENT, undefined], ["stopped", OLIVES_AGENT, "replaced"], ["appointed", account.id, undefined]]);
      assert.deepEqual((await events("chat.agent.stopped")).map((event) => event.data as { conversation: string; reason: string }).filter((data) => data.conversation === elsewhere.id).map((data) => data.reason), ["replaced"]);
      // The space records the new appointment, which its managers change and its agent's mention wakes.
      assert.equal((await ok<{ agent: View }>("chat.agent.mode.set", { conversation: elsewhere.id, mode: "managed" }, owner)).agent.mode, "managed");
      assert.equal((await ok<{ agent: View }>("chat.agent.mode.set", { conversation: elsewhere.id, mode: "mentioned" }, owner)).agent.mode, "mentioned");
      assert.equal((await fixture.delegations().inForce("default", { type: "chat.conversation", id: elsewhere.id })).length, 1);
      // Given one space, it is offered in no other, and taken back it stops.
      assert.equal((await refused("chat.agent.stop", { conversation: elsewhere.id }, grace)).code, "forbidden");
      assert.equal((await server.capability("chat.announcement.publisher", { conversation: elsewhere.id, account: account.id, enabled: false }, owner)).status, 200);
      assert.equal((await ok<Conversation>("chat.conversation.get", { conversation: elsewhere.id }, owner)).agent, undefined);

      // Ada leaves the organization: the agent stops, the space and its remaining manager are told.
      assert.equal((await server.capability("organization.member.remove", { userId: id("ada") }, owner)).status, 200);
      await until(async () => (await stopped()).length > 0, "the end of the appointment");
      assert.deepEqual(await stopped(), [{ conversation, agent: mochi, reason: "appointer_left" }]);
      assert.equal((await fixture.delegations().get("default", appointed.delegation.id))?.ended, "appointer_left");
      assert.equal((await view(grace)).agent, undefined);
      assert.deepEqual((await notices(grace)).at(-1), { kind: "agent", change: "stopped", people: [id("ada")], agent: { kind: "personal", id: mochi, name: `Mochi${channel}`, of: id("ada") }, reason: "appointer_left" });
      const told = await until(async () => {
        const list = (await server.capability("notifications.notification.list", { app: "chat" }, grace)).body.notifications as { title: string; body?: string; link?: string }[];
        return list.find((entry) => entry.title === "A space's agent stopped");
      }, "the notification to the remaining manager");
      assert.match(told.body ?? "", new RegExp(`Mochi${channel} no longer acts in the space`));
      // Nothing more is posted for a mention of the agent that is gone.
      const before = fixture.runs.wakes.length;
      await ok("chat.message.send", { conversation, text: `@Mochi${channel} are you there?`,
        mentions: [{ ref: { kind: "agent", id: mochi, resource: { workspace: "default", type: "chat.conversation", id: conversation } }, start: 0, length: `@Mochi${channel}`.length }] }, grace).catch(() => undefined);
      // Grace appoints: her own agent manages, with what the space kept, and none of what was Ada's own.
      const next = await ok<{ agent: View; delegation: Delegation }>("chat.agent.appoint", { conversation }, grace);
      assert.deepEqual([next.agent.agent, next.agent.mode, next.agent.duties, next.agent.tone, next.agent.sources.map((source) => source.id)],
        [{ kind: "personal", id: id("agent-grace"), name: `Pico${channel}`, person: id("grace") }, "mentioned", ["answering"], "Plain", [file.id]]);
      assert.equal(fixture.runs.wakes.length, before);
      // An administrator who is not in the space stops an agent there, and stopping again finds none.
      const ended = await ok<{ delegation: Delegation }>("chat.agent.stop", { conversation }, lee);
      assert.deepEqual([ended.delegation.id, ended.delegation.ended, ended.delegation.endedBy], [next.delegation.id, "stopped", id("lee")]);
      assert.equal((await refused("chat.agent.stop", { conversation }, lee)).code, "not_found");
      // CA9. A manager chooses only the principal offered for this space.
      const local = spaceAgentId("default", conversation);
      const foreign = spaceAgentId("default", other.id);
      assert.notEqual(local, foreign);
      assert.equal((await refused("chat.agent.appoint", { conversation, agent: foreign }, grace)).code, "not_found");
      const dedicated = await ok<{ agent: View }>("chat.agent.appoint", { conversation, agent: local }, grace);
      assert.deepEqual(dedicated.agent.agent, { kind: "space", id: local, name: "Group Assistant" });
      assert.equal(dedicated.agent.mode, "mentioned");
      assert.equal((await view(grace)).agent?.kind, "space");
      const face = { shape: "rocket", color: "#14b3a5", eyes: "#202124" };
      await ok("chat.agent.update", { conversation, revision: dedicated.agent.revision, displayName: "Studio Guide", face }, grace);
      assert.deepEqual((await read(grace)).agent?.agent, { kind: "space", id: local, name: "Studio Guide", face });
      assert.deepEqual((await view(grace)).agent?.face, face);
      await ok("chat.agent.stop", { conversation }, grace);
      // The outbox lists the newest first.
      assert.deepEqual((await stopped()).map((data) => [data.reason, data.by]).reverse(), [["appointer_left", undefined], ["stopped", id("lee")], ["stopped", id("grace")]]);
    });
  });
}
