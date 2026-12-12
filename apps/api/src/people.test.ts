import assert from "node:assert/strict";
import { test } from "node:test";
import { toolName } from "@open-workspace/core/capability";
import { peopleCapabilities, type DirectoryCard, type PeopleSearchResult } from "@open-workspace/core/people";
import type { ServiceAccountIssue } from "@open-workspace/core/service-account";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, bearer, type Headers } from "./testing.ts";

/*
 * The directory as capabilities (PE1; PEO-001, PEO-003, PEO-008), over HTTP and MCP, on SQLite and PostgreSQL: who may
 * find whom for a member, a guest, a service account and someone of another organization; readings (PAT-09); someone
 * found before they ever signed in (PAT-10). The directory's fixture stands for the places Chat, Drive and to-dos will
 * say guests share (modules/organization/server/fixture.ts).
 */

const engines = ["sqlite", "postgres"] as const;
const { search, get, update } = peopleCapabilities;
const basic = (id: string, secret: string): Headers => ({ authorization: `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}` });

for (const engine of engines) test(`${engine}: the directory answers each caller by who they may find, over HTTP and MCP (PAT-02, PAT-08, PAT-09, PAT-10)`, { timeout: 120_000 }, async (t) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const server = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,admin,authorization,localization,directoryfixture", WORKSPACE_DATABASE: engine, WORKSPACE_TESTING: "1",
    ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  });
  const { capability, mcp, person, organization, app, database, call } = server;
  const ok = async <T>(id: string, input: object, who: Headers) => {
    const answer = await capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const tool = async <T>(who: Headers, id: string, args: object) => {
    const answer = (await mcp("tools/call", { name: toolName(id), arguments: args }, who)).body.result as { isError?: boolean; content: { text: string }[] };
    assert.equal(answer.isError ?? false, false, answer.content?.[0]?.text);
    return JSON.parse(answer.content[0].text) as T;
  };
  const found = (result: PeopleSearchResult) => result.results.map(({ kind, id }) => `${kind}:${id}`);

  const ada = await person("ada", "owner");
  const grace = await person("grace", "member");
  const greta = await person("greta", "member");
  const bob = await person("bob", "member");
  const wang = await person("wang", "member");
  const vera = await person("vera", "guest");
  await organization("acme", "Acme");
  const olga = await person("olga", "owner", "acme");
  // Wen's account was made a minute ago and Wen never signed in: no session (PAT-10).
  await database.accounts.putUser({ id: "wen", name: "Wen Li", email: "wen.li@example.com" }, Date.now(), false);
  await database.organization.putMember("default", "wen", "member", "active", "invitation", Date.now());
  for (const [id, name] of [["grace", "Grace Hopper"], ["greta", "Greta Garbo"], ["bob", "Bob Grant"], ["wang", "王小明"], ["vera", "Vera Visitor"], ["olga", "Olga Outside"]]) {
    await database.accounts.putUser({ id, name, email: `${id}@example.com` }, Date.now(), true);
  }
  const sales = (await ok<{ id: string }>("organization.group.save", { name: "Growth" }, ada)).id;

  // A member finds the organization, from the second character, by the start of a name or of a word of it.
  assert.deepEqual(found(await ok(search.id, { query: "gr" }, ada)), ["person:bob", "person:grace", "person:greta", "group:" + sales]);
  // Resolving visible cells uses the same directory policy without expanding full group cards.
  assert.deepEqual(found(await ok(search.id, { ids: [sales, "grace", "olga", "missing", "grace"] }, ada)), ["person:grace", "group:" + sales]);
  assert.deepEqual(found(await ok(search.id, { ids: [], kinds: ["group"] }, ada)), []);
  assert.deepEqual(found(await ok(search.id, { ids: [sales], kinds: ["group"] }, ada)), ["group:" + sales]);
  // PAT-10: by the start of the name and of the address, before Wen ever signed in.
  assert.deepEqual(found(await ok(search.id, { query: "we" }, ada)), ["person:wen"]);
  assert.deepEqual(found(await ok(search.id, { query: "wen.l" }, ada)), ["person:wen"]);
  // PAT-01's order: the place first, then recent, then the directory.
  assert.deepEqual((await ok<PeopleSearchResult>(search.id, { query: "gr", kinds: ["person"], among: ["greta"], recent: ["grace"] }, ada)).results.map(({ id, rank }) => `${id}:${rank}`),
    ["greta:place", "grace:recent", "bob:directory"]);

  // PAT-09: Wang gives the reading of his name himself; he is found by the full pinyin and by its initial letter.
  assert.equal((await ok<DirectoryCard>(update.id, { reading: "Wang Xiaoming" }, wang)).reading, "Wang Xiaoming");
  assert.equal((await capability(update.id, { userId: "bob", reading: "Bao Bo" }, wang)).status, 403, "only an administrator sets another's");
  for (const query of ["wangxiaoming", "Wang Xiaoming", "w", "wx"]) assert.ok(found(await ok(search.id, { query }, ada)).includes("person:wang"), query);
  const changed = await database.work.outbox.list({ workspace: "default", type: "organization.member.changed", limit: 5 });
  assert.deepEqual(changed.map(({ data }) => data), [{ userId: "wang", role: "member", state: "active", reading: "Wang Xiaoming" }]);

  // Over MCP, the same answers for a member's assistant.
  const assistant = await app("Ada's assistant", ada);
  assert.deepEqual(found(await tool(assistant.headers, search.id, { query: "wangxiaoming" })), ["person:wang"]);
  assert.deepEqual(found(await tool(assistant.headers, search.id, { query: "w", kinds: ["person"] })), ["person:wen", "person:wang"], "a name before a reading");

  // A member's agent is offered, marked with its person (decision 0032).
  await ok("directoryfixture.agent.add", { id: "agent-bob", name: "Bob's agent", of: "bob" }, ada);
  assert.deepEqual((await ok<PeopleSearchResult>(search.id, { query: "bob", kinds: ["agent"] }, ada)).results, [{ kind: "agent", id: "agent-bob", name: "Bob's agent", of: "bob", ofName: "Bob Grant", ofState: "active", rank: "directory" }]);

  // PAT-02 and PAT-08: a guest finds only the people of the places they share, themselves included; no group, no agent.
  const verasApp = await app("Vera's assistant", vera);
  assert.deepEqual(found(await tool(verasApp.headers, search.id, {})), ["person:vera"]);
  await ok("directoryfixture.place.share", { people: ["vera", "grace"] }, ada);
  assert.deepEqual(found(await ok(search.id, { query: "gr" }, vera)), ["person:grace"]);
  assert.deepEqual(found(await tool(verasApp.headers, search.id, { query: "gr" })), ["person:grace"]);
  assert.deepEqual(found(await tool(verasApp.headers, search.id, { query: "gr", among: ["greta", "bob"], recent: ["ada"] })), ["person:grace"], "naming people never widens");
  assert.deepEqual(found(await tool(verasApp.headers, search.id, { query: "bob" })), []);
  assert.deepEqual(found(await tool(verasApp.headers, search.id, { ids: ["grace", "bob", sales, "olga"] })), ["person:grace"]);
  // Someone hidden from her and someone who does not exist are answered alike.
  const hidden = await tool<{ people: DirectoryCard[] }>(verasApp.headers, get.id, { ids: ["bob"] });
  const missing = await tool<{ people: DirectoryCard[] }>(verasApp.headers, get.id, { ids: ["nobody-at-all"] });
  assert.deepEqual(hidden, missing);
  assert.deepEqual(hidden, { people: [] });
  const graceCard = (await tool<{ people: DirectoryCard[] }>(verasApp.headers, get.id, { ids: ["grace", sales, "agent-bob"] })).people;
  assert.deepEqual(graceCard.map(({ id, groups }) => [id, groups]), [["grace", undefined]], "no group and no agent, and no groups on the card");
  assert.deepEqual((await ok<{ people: DirectoryCard[] }>(get.id, { ids: ["grace", sales, "wen", "olga"] }, ada)).people.map(({ id }) => id), ["grace", sales, "wen"]);

  // Someone of another organization finds nobody here, by name or by id.
  assert.deepEqual(found(await ok(search.id, { query: "ada" }, olga)), []);
  assert.deepEqual(await ok(get.id, { ids: ["ada", "grace", sales] }, olga), { people: [] });

  // A service account stands as a guest of its organization: it finds nobody it shares no place with.
  const issued = await ok<ServiceAccountIssue>("identity.serviceaccount.create", { name: "Robot", purpose: "Reads the directory in a test", responsible: "ada" }, ada);
  const granted = await call("POST", "/workspace-api/oauth/token", new URLSearchParams({ grant_type: "client_credentials", scope: "read" }).toString(),
    { "content-type": "application/x-www-form-urlencoded", ...basic(issued.account.id, issued.credential.secret!) });
  assert.equal(granted.status, 200, JSON.stringify(granted.body));
  const robot = bearer(granted.body.access_token as string);
  assert.deepEqual(found(await tool(robot, search.id, { query: "gr" })), []);
  assert.deepEqual(await tool(robot, get.id, { ids: ["ada", "grace"] }), { people: [] });
  void [greta, bob];
});
