import assert from "node:assert/strict";
import { test } from "node:test";
import { toolName } from "@open-workspace/core/capability";
import type { Organization } from "@open-workspace/core/organization";
import { peopleCapabilities, type DirectoryCard } from "@open-workspace/core/people";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * The group card as a capability (PE2; PEO-009, PAT-11), over HTTP and MCP, on SQLite and PostgreSQL: a group's card
 * from organization.people.get with its description, size, members (a held group's members under it) and
 * administrators; then the organization shows a group's members only to the people in it, and someone outside sees the
 * count and no names, through the card, someone's card and organization.group.members alike; the group's administrator
 * still sees them and is told they administer it. The card changes nothing: the directory's capabilities only read.
 */

const engines = ["sqlite", "postgres"] as const;
const { get } = peopleCapabilities;

for (const engine of engines) test(`${engine}: a group's card follows who may see its members, over HTTP and MCP (PAT-11)`, { timeout: 120_000 }, async (t) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const server = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,admin,authorization,localization", WORKSPACE_DATABASE: engine,
    ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  });
  const { capability, mcp, person, app, database } = server;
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
  const card = async (who: Headers, id: string) => (await ok<{ people: DirectoryCard[] }>(get.id, { ids: [id] }, who)).people[0];

  // Hedy administers the organization; Bob and Wen are in Sales, Wen through East; Grace administers Sales without being in it.
  const hedy = await person("hedy", "owner");
  const ada = await person("ada", "member");
  const bob = await person("bob", "member");
  const wen = await person("wen", "member");
  const grace = await person("grace", "member");
  for (const [id, name] of [["hedy", "Hedy Lamarr"], ["ada", "Ada Lovelace"], ["bob", "Bob Grant"], ["wen", "Wen Li"], ["grace", "Grace Hopper"]]) {
    await database.accounts.putUser({ id, name, email: `${id}@example.com` }, Date.now(), true);
  }
  const sales = (await ok<{ id: string }>("organization.group.save", { name: "Sales", description: "Closes deals", email: "sales@example.com" }, hedy)).id;
  const east = (await ok<{ id: string }>("organization.group.save", { name: "East" }, hedy)).id;
  await ok("organization.group.add", { id: sales, kind: "user", member: "bob" }, hedy);
  await ok("organization.group.add", { id: east, kind: "user", member: "wen" }, hedy);
  await ok("organization.group.add", { id: sales, kind: "group", member: east }, hedy);
  await ok("organization.group.admin.add", { groupId: sales, userId: "grace" }, hedy);

  const shown = {
    kind: "group", id: sales, name: "Sales", email: "sales@example.com", memberCount: 2, description: "Closes deals", administers: false, membersVisible: true,
    members: [
      { kind: "person", id: "bob", name: "Bob Grant", email: "bob@example.com" },
      { kind: "group", id: east, name: "East", memberCount: 1, members: [{ kind: "person", id: "wen", name: "Wen Li", email: "wen@example.com" }] },
    ],
    administrators: [{ id: "grace", name: "Grace Hopper", email: "grace@example.com" }],
  };
  assert.deepEqual(await card(ada, sales), shown);
  const adasApp = await app("Ada's assistant", ada);
  assert.deepEqual((await tool<{ people: DirectoryCard[] }>(adasApp.headers, get.id, { ids: [sales] })).people, [shown], "the same card over MCP");
  assert.deepEqual((await card(ada, "bob")).groups, [{ id: sales, name: "Sales" }], "Sales on Bob's card");
  assert.equal((await card(grace, sales)).administers, true, "Grace administers it");
  assert.equal((await card(hedy, sales)).administers, true, "so does the organization's administrator");

  // The organization shows a group's members only to the people in it; it is a change programs are told of.
  assert.equal((await capability("organization.organization.update", { groupMembers: "members" }, ada)).status, 403, "only its administrators decide");
  assert.equal((await ok<Organization>("organization.organization.update", { groupMembers: "members" }, hedy)).groupMembers, "members");
  assert.equal((await ok<Organization>("organization.organization.get", {}, ada)).groupMembers, "members");
  const told = await database.work.outbox.list({ workspace: "default", type: "organization.organization.changed", limit: 5 });
  assert.deepEqual(told.map(({ data }) => data), [{ fields: ["groupMembers"], groupMembers: "members" }]);
  await ok("organization.organization.update", { groupMembers: "members" }, hedy);
  assert.equal((await database.work.outbox.list({ workspace: "default", type: "organization.organization.changed", limit: 5 })).length, 1, "nothing changed, nothing told");

  const counted = { kind: "group", id: sales, name: "Sales", email: "sales@example.com", memberCount: 2, description: "Closes deals", administers: false, membersVisible: false };
  assert.deepEqual(await card(ada, sales), counted, "Ada, who is not in Sales, sees the count and no names");
  assert.deepEqual((await tool<{ people: DirectoryCard[] }>(adasApp.headers, get.id, { ids: [sales, "bob"] })).people.map(({ id, groups, members }) => [id, groups, members]),
    [[sales, undefined, undefined], ["bob", [], undefined]], "nor over MCP, nor on Bob's card");
  assert.equal((await capability("organization.group.members", { id: sales }, ada)).status, 403, "nor through the group's members");
  const refused = (await mcp("tools/call", { name: toolName("organization.group.members"), arguments: { id: sales } }, adasApp.headers)).body.result as { isError?: boolean };
  assert.equal(refused.isError, true, "nor over MCP");

  // Wen is in Sales through East; Grace administers it; Hedy administers the organization: each still sees who is in it.
  assert.deepEqual((await card(wen, sales)).members, shown.members);
  const graces = await card(grace, sales);
  assert.deepEqual([graces.membersVisible, graces.administers, graces.administrators], [true, true, shown.administrators]);
  assert.equal((await ok<unknown[]>("organization.group.members", { id: sales }, grace)).length, 2);
  assert.deepEqual((await card(hedy, sales)).members, shown.members);

  // The directory's capabilities only read: nothing about the group changed by reading its card.
  assert.deepEqual((await ok<{ id: string; memberCount: number }[]>("organization.group.list", {}, hedy)).find(({ id }) => id === sales)?.memberCount, 2);
  assert.equal(get.effect, "none");
  void bob;
});
