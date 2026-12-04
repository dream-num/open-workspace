import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { audiencePlaces, audienceVerdictSchema, readableByAll, type AudiencePrincipal, type AudienceVerdict } from "@open-workspace/core/audience";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { KnowledgePassage, KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import { resourceRefSchema, type ResourceRef } from "@open-workspace/core/resource";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AUDIENCES } from "@open-workspace/server-core/audiences";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Audience safety on the port (AX2; requirements-agent-host, AGH-010 to AGH-012; HAT-05 to HAT-07), on both
 * databases, over HTTP and MCP, with the worker in the server and the Matrix stand-in as the homeserver. Drive,
 * Chat, Knowledge and the authorization service are the real modules: files are shared as people share them, a
 * member is added to a space without its history, and each source is asked of the module that owns it.
 *
 * The call is a stand-in, as the package's brief has it: a module made for this test lists who was admitted, and
 * gives the port to the test as a capability, since the port itself is for modules and not for programs. The space
 * is Chat's own, with Chat's own answer of who its members are. MA3 and CA2 prove the same end to end.
 */

const KEY = "audience-safety-test-key";

async function homeserver(context: TestContext) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url))], {
    env: { ...process.env, PORT: "0", MATRIX_JWT_KEY: KEY, MATRIX_JWT_ISSUER: "open-workspace", MATRIX_JWT_AUDIENCE: "open-workspace-chat", MATRIX_SERVER_NAME: "chat.test" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(() => new Promise<void>(resolve => { child.once("exit", () => resolve()); child.kill(); }));
  return new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => { const found = /(http:\/\/\S+)/.exec(chunk.toString()); if (found) resolve(found[1]); });
    child.once("exit", code => reject(new Error(`The stand-in stopped with ${code}.`)));
  });
}

interface Checked { revision?: string; verdicts: AudienceVerdict[] }
interface Answered { chosen: Checked; speaking: Checked; spoke: boolean }

/** A call whose participants the test admits, and the port as a capability: what an answer does, in its two steps. */
function audienceFixture(options: { calls: boolean } = { calls: true }): ServerModule {
  const calls = new Map<string, Set<string>>();
  const place = { type: "object", required: ["type", "id"], additionalProperties: false, properties: { type: { enum: [...audiencePlaces] }, id: { type: "string" } } } as const;
  const checked = { type: "object", required: ["verdicts"], additionalProperties: false, properties: { revision: { type: "string" }, verdicts: { type: "array", items: audienceVerdictSchema } } } as const;
  const base = { version: 1, module: "audiencefixture", kind: "command", effect: "write", idempotent: false, execution: "inline", openWorld: false,
    acts: [{ act: "edit", resource: "test.fixture" }], channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["write"] } } as const;
  const present: CapabilityDefinition = { ...base, id: "audiencefixture.call.set",
    description: "Says who is admitted to the test's call now. A fixture of the tests.",
    input: { type: "object", required: ["call", "people"], additionalProperties: false, properties: { call: { type: "string" }, people: { type: "array", items: { type: "string" } } } },
    output: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } } };
  const answer: CapabilityDefinition = { ...base, id: "audiencefixture.answer.check",
    description: "Checks sources for the people present in a place as an answer does: when its candidates are chosen and again immediately before it is given. `joins` admits someone to the test's call between the two. A fixture of the tests.",
    input: { type: "object", required: ["place", "resources"], additionalProperties: false, properties: {
      place, resources: { type: "array", items: resourceRefSchema }, mode: { enum: ["candidate"] }, joins: { type: "string" },
    } },
    output: { type: "object", required: ["chosen", "speaking", "spoke"], additionalProperties: false, properties: { chosen: checked, speaking: checked, spoke: { type: "boolean" } } } };
  return {
    manifest: { id: "audiencefixture", version: "0.0.0", platform: PLATFORM_API, testing: true, requires: [AUDIENCES], optional: [MEMBERSHIPS] },
    start(_host, services) {
      const audiences = services.get(AUDIENCES), memberships = services.find(MEMBERSHIPS);
      if (options.calls) audiences.register({ place: "rtc.call", async present(workspace, id) {
        const people = calls.get(id);
        if (!people) return undefined;
        const roles = await memberships?.roles?.(workspace, [...people]);
        return { workspace, place: { type: "rtc.call", id }, revision: "",
          principals: [...people].map((person): AudiencePrincipal => ({ id: person, role: roles?.get(person) ?? "guest" })) };
      } });
      return { capabilities: [{
        definition: present,
        async run(input) {
          const { call, people } = input as { call: string; people: string[] };
          calls.set(call, new Set(people));
          return { ok: true };
        },
      }, {
        definition: answer,
        async run(input, context) {
          const { place, resources, mode, joins } = input as { place: { type: string; id: string }; resources: ResourceRef[]; mode?: "candidate"; joins?: string };
          const ref = { workspace: context.workspace, ...place };
          const check = async (): Promise<Checked> => {
            const audience = await audiences.of(ref);
            return audience ? { revision: audience.revision, verdicts: await audiences.readable(audience, resources, mode) } : { verdicts: [] };
          };
          const chosen = await check();
          if (joins) calls.get(place.id)?.add(joins);
          // Immediately before it is given: who is present is read again, and every source asked about again.
          const speaking = await check();
          return { chosen, speaking, spoke: speaking.revision !== undefined && speaking.verdicts.length > 0 && speaking.verdicts.every(verdict => verdict.readable) } satisfies Answered;
        },
      }] };
    },
  };
}

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": in a shared place a source counts only when everyone present may read it, checked again when the answer is given, over HTTP and MCP (HAT-05 to HAT-07)", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const matrix = await homeserver(t);
  const { capability, mcp, person, app } = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,office,exchange,chat,knowledge,audiencefixture",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_TESTING: "1",
    WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: KEY,
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }, [...installed, audienceFixture()]).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await person("ada", "owner"), bob = await person("bob", "member"), gus = await person("gus", "guest");
  const call = async (id: string, input: object, actor: Headers = ada) => {
    const answer = await capability(id, input, actor);
    assert.equal(answer.status, 200, id + ": " + JSON.stringify(answer.body));
    return answer.body;
  };
  const program = (await app("Ada's meeting tool", ada)).headers;
  /** The same check over HTTP and over MCP: both must say the same of the same sources. */
  async function answered(input: object): Promise<Answered> {
    const http: Answered = await call("audiencefixture.answer.check", input);
    const told = (await mcp("tools/call", { name: "audiencefixture_answer_check", arguments: input }, program)).body.result;
    assert.notEqual(told.isError, true, JSON.stringify(told));
    const tool: Answered = JSON.parse(told.content[0].text);
    assert.deepEqual([tool.chosen.verdicts, tool.speaking.verdicts, tool.spoke], [http.chosen.verdicts, http.speaking.verdicts, http.spoke]);
    return http;
  }
  const present = (people: string[]) => call("audiencefixture.call.set", { call: "standup", people });
  const search = async (query: string, actor: Headers) => (await call("knowledge.search", { query }, actor) as KnowledgeSearchPage).passages;
  async function until(query: string, count: number, actor: Headers): Promise<KnowledgePassage[]> {
    const end = Date.now() + 30_000;
    for (;;) {
      const passages = await search(query, actor);
      if (passages.length === count) return passages;
      assert.ok(Date.now() < end, query + ": " + JSON.stringify(passages));
      await wait(75);
    }
  }
  const file = (id: string): ResourceRef => ({ workspace: "default", type: "drive.file", id });
  const message = (id: string): ResourceRef => ({ workspace: "default", type: "chat.message", id });
  const passage = (hit: KnowledgePassage): ResourceRef => ({ workspace: "default", type: "knowledge.passage", id: hit.id });
  const reasons = (checked: Checked) => checked.verdicts.map(verdict => verdict.readable ? "readable" : verdict.reason);

  // The figure is only in a file the guest may not read; the agenda is shared with everyone in the call.
  const figures = await call("office.document.create", { kind: "doc", name: "Forecast", text: "Quartzline revenue was 4.2 million" });
  const agenda = await call("office.document.create", { kind: "doc", name: "Agenda", text: "Quartzline review at ten" });
  await call("drive.access.grant", { id: figures.id, subject: { kind: "user", id: "bob" }, role: "viewer" });
  for (const id of ["bob", "gus"]) await call("drive.access.grant", { id: agenda.id, subject: { kind: "user", id }, role: "viewer" });
  const found = await until("Quartzline", 2, bob);
  assert.equal((await until("Quartzline", 1, gus))[0].resource.id, agenda.id);
  const figure = found.find(hit => hit.resource.id === figures.id)!, item = found.find(hit => hit.resource.id === agenda.id)!;
  const sources = [file(figures.id), passage(figure), file(agenda.id), passage(item)];

  // HAT-05. Ada, Bob and the guest Gus are in the call; Bob asks for the figure.
  await present(["ada", "bob", "gus"]);
  const withGuest = await answered({ place: { type: "rtc.call", id: "standup" }, resources: sources });
  assert.deepEqual(reasons(withGuest.chosen), ["unreadable", "unreadable", "readable", "readable"]);
  assert.deepEqual(reasons(withGuest.speaking), reasons(withGuest.chosen));
  assert.equal(withGuest.spoke, false);
  assert.deepEqual(readableByAll(withGuest.speaking.verdicts), [file(agenda.id), passage(item)]);
  // The answer names no person and nothing of the file but the reference that was asked about.
  const said = JSON.stringify(withGuest);
  for (const hidden of ['"gus"', '"bob"', '"ada"', "Forecast", "4.2 million", "guest"]) assert.equal(said.includes(hidden), false, hidden);
  // The cheaper check before a source's text is opened answers the same here.
  assert.deepEqual(reasons((await answered({ place: { type: "rtc.call", id: "standup" }, resources: sources, mode: "candidate" })).chosen), reasons(withGuest.chosen));
  // A source of a person's own product is nobody else's, whoever is present (AGH-012).
  assert.deepEqual(reasons((await answered({ place: { type: "rtc.call", id: "standup" }, resources: [{ workspace: "default", type: "mail.message", id: "m1" }, { workspace: "default", type: "knowledge.passage", id: "source.x.y" }] })).chosen), ["unreadable", "unreadable"]);

  // HAT-06. Gus leaves and Bob asks again: every source is readable, and the answer is given.
  await present(["ada", "bob"]);
  const without = await answered({ place: { type: "rtc.call", id: "standup" }, resources: sources });
  assert.deepEqual(reasons(without.speaking), ["readable", "readable", "readable", "readable"]);
  assert.equal(without.spoke, true);
  assert.notEqual(without.chosen.revision, withGuest.chosen.revision);

  // Someone who joins between the choice of the candidates and the answer is in the audience the answer is checked for.
  const joined = await call("audiencefixture.answer.check", { place: { type: "rtc.call", id: "standup" }, resources: sources, joins: "gus" }) as Answered;
  assert.deepEqual(reasons(joined.chosen), ["readable", "readable", "readable", "readable"]);
  assert.deepEqual(reasons(joined.speaking), ["unreadable", "unreadable", "readable", "readable"]);
  assert.equal(joined.spoke, false);
  assert.notEqual(joined.speaking.revision, joined.chosen.revision);
  // Access taken away while the same people are present is seen too: nothing is kept past the answer's own time.
  await present(["ada", "bob"]);
  await call("drive.access.revoke", { id: agenda.id, subject: { kind: "user", id: "bob" } });
  await wait(5_100);
  assert.deepEqual(reasons((await answered({ place: { type: "rtc.call", id: "standup" }, resources: sources })).speaking), ["readable", "readable", "unreadable", "unreadable"]);
  // A place nobody answers for has no audience, so nothing is used there.
  assert.equal((await call("audiencefixture.answer.check", { place: { type: "rtc.call", id: "ended" }, resources: sources }) as Answered).chosen.revision, undefined);

  // HAT-07. A space where Mei was added without earlier history, and one of its sources is a file Mei cannot open.
  const space = await call("chat.conversation.create", { kind: "space", name: "Launch", people: ["bob"] });
  const early = await call("chat.message.send", { conversation: space.id, text: "Orchidplan was decided in March" });
  const mei = await person("mei", "member");
  await call("chat.member.add", { conversation: space.id, people: ["mei"], history: { mode: "none" } });
  const late = await call("chat.message.send", { conversation: space.id, text: "Orchidplan budget is approved" }, bob);
  const both = await until("Orchidplan", 2, bob);
  assert.deepEqual((await until("Orchidplan", 1, mei)).map(hit => hit.resource.id), [late.id]);
  const digest = [message(early.id), passage(both.find(hit => hit.resource.id === early.id)!), message(late.id), passage(both.find(hit => hit.resource.id === late.id)!), file(figures.id)];
  const members = await answered({ place: { type: "chat.conversation", id: space.id }, resources: digest });
  // The digest uses only messages every current member may read; the file is not used.
  assert.deepEqual(reasons(members.speaking), ["unreadable", "unreadable", "readable", "readable", "unreadable"]);
  assert.deepEqual(readableByAll(members.speaking.verdicts), [message(late.id), passage(both.find(hit => hit.resource.id === late.id)!)]);
  for (const hidden of ['"mei"', '"bob"', "March", "Forecast"]) assert.equal(JSON.stringify(members).includes(hidden), false, hidden);
  // A removed message is no source for anyone, and once Mei has left the space the earlier one counts again.
  await call("chat.message.remove", { conversation: space.id, message: late.id }, bob);
  await call("chat.member.remove", { conversation: space.id, user: "mei" });
  const afterwards = await answered({ place: { type: "chat.conversation", id: space.id }, resources: [message(early.id), message(late.id)] });
  assert.deepEqual(reasons(afterwards.speaking), ["readable", "unreadable"]);
  assert.notEqual(afterwards.chosen.revision, members.chosen.revision);

  // A file in the trash is no source for anyone, though everyone present could open it before.
  await call("audiencefixture.call.set", { call: "retro", people: ["ada", "bob"] });
  const kept = [file(figures.id), passage(figure)];
  assert.deepEqual(reasons((await answered({ place: { type: "rtc.call", id: "retro" }, resources: kept })).speaking), ["readable", "readable"]);
  await call("drive.file.trash", { id: figures.id });
  await call("audiencefixture.call.set", { call: "review", people: ["ada", "bob"] });
  assert.deepEqual(reasons((await answered({ place: { type: "rtc.call", id: "review" }, resources: kept })).speaking), ["unreadable", "unreadable"]);
});

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": a real call's rows say who is present, someone admitted later is seen by a held audience, and a suspended member present leaves nothing readable, in a call and in a space (AGH-010, AGH-011)", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const matrix = await homeserver(t);
  const { database, capability, person } = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,rtc,chat,audiencefixture", WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-audience-tests",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_TESTING: "1",
    WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: KEY,
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }, [...installed, audienceFixture({ calls: false })]).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await person("ada", "owner"), bob = await person("bob", "member"), sam = await person("sam", "member");
  const call = async (id: string, input: object, actor: Headers = ada) => {
    const answer = await capability(id, input, actor);
    assert.equal(answer.status, 200, id + ": " + JSON.stringify(answer.body));
    return answer.body;
  };
  const reasons = (checked: Checked) => checked.verdicts.map(verdict => verdict.readable ? "readable" : verdict.reason);
  const check = (place: { type: string; id: string }, resources: ResourceRef[]) =>
    call("audiencefixture.answer.check", { place, resources }) as Promise<Answered>;

  // A plan Bob may read and Sam may not; a space of the three, where a call is started.
  const plan = await call("drive.folder.create", { name: "Plan" });
  await call("drive.access.grant", { id: plan.id, subject: { kind: "user", id: "bob" }, role: "viewer" });
  const sources = [{ workspace: "default", type: "drive.file", id: plan.id }];
  const space = await call("chat.conversation.create", { kind: "space", name: "Launch", people: ["bob", "sam"] });
  const note = await call("chat.message.send", { conversation: space.id, text: "Launch is on Monday" });
  const started = await call("chat.call.start", { conversation: space.id }, ada);
  const place = { type: "rtc.call", id: started.call.id };
  await call("rtc.call.join", { call: started.call.id }, ada);
  await call("rtc.call.join", { call: started.call.id }, bob);

  // Who is admitted is present; Sam, rung and not admitted, is not, and hears nothing.
  const two = await check(place, sources);
  assert.deepEqual(reasons(two.speaking), ["readable"]);
  // Sam joins: the audience the answer was made for is no longer the one present, and the plan is not readable to it.
  await call("rtc.call.join", { call: started.call.id }, sam);
  const three = await check(place, sources);
  assert.notEqual(three.chosen.revision, two.chosen.revision);
  assert.deepEqual(reasons(three.speaking), ["unreadable"]);
  // Sam leaves: readable again.
  await call("rtc.call.leave", { call: started.call.id }, sam);
  assert.deepEqual(reasons((await check(place, sources)).speaking), ["readable"]);

  // Bob is suspended while he is in the call and in the space: the place still lists him, and nothing is readable
  // there until he has left it, since someone present who is no member now is answered for by nobody.
  await database.organization.putMember("default", "bob", "member", "suspended", "test", Date.now());
  assert.deepEqual(reasons((await check(place, sources)).speaking), ["unreadable"]);
  const inSpace = await check({ type: "chat.conversation", id: space.id }, [{ workspace: "default", type: "chat.message", id: note.id }]);
  assert.deepEqual(reasons(inSpace.speaking), ["unreadable"]);
  await database.organization.putMember("default", "bob", "member", "active", "test", Date.now());
  assert.deepEqual(reasons((await check(place, sources)).speaking), ["readable"]);
  // The call's end ends its audience: nothing is used there any more.
  await call("rtc.call.end", { call: started.call.id }, ada);
  const ended = await check(place, sources);
  assert.deepEqual([ended.chosen.revision, ended.spoke], [undefined, false]);
});
