import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { defaultGroupSettings } from "@open-workspace/core/groups";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import { GROUP_CARD_MEMBERS, type DirectoryEntry } from "@open-workspace/core/people";
import { loadDeployment } from "@open-workspace/server-core/config/loader";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets, sealer } from "@open-workspace/server-core/config/secrets";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import type { AgentSource, SharedPlaces } from "@open-workspace/server-core/directory";
import { departmentSettings } from "./departments.ts";
import { createDirectoryAdmin, directoryAdminSettings } from "./directory-admin.ts";
import { memoryOrganization } from "./memory.ts";
import { peopleDirectory } from "./people.ts";

/*
 * The directory and the rule of who may find whom (PE1; PEO-001, PEO-003, PEO-008; PAT-02, PAT-08 to PAT-10), on the
 * store kept in memory. The same capabilities over HTTP and MCP, on SQLite and PostgreSQL, are in
 * apps/api/src/people.test.ts.
 */

const people = [
  { id: "ada", name: "Ada Lovelace", email: "ada@example.com" },
  { id: "bob", name: "Bob Grant", email: "bob@example.com" },
  { id: "grace", name: "Grace Hopper", email: "grace@example.com" },
  { id: "greta", name: "Greta Garbo", email: "greta@example.com" },
  { id: "wang", name: "王小明", email: "xm.wang@example.com" },
  { id: "hanako", name: "山田花子", email: "hanako@example.com" },
  { id: "wen", name: "Wen Li", email: "wen.li@example.com" },
  { id: "vera", name: "Vera Guest", email: "vera@partner.example" },
  { id: "sam", name: "Sam Suspended", email: "sam@example.com" },
  { id: "olga", name: "Olga Outside", email: "olga@other.example" },
];

const context = (id: string, role: WorkspaceRole | undefined, more: Partial<ExecutionContext> = {}): ExecutionContext =>
  ({ workspace: "default", ...(role ? { role } : {}), actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "page", requestId: "r", ...more });

async function setup(places: SharedPlaces[] = [], agents: AgentSource[] = []) {
  const repository = memoryOrganization(people);
  const roles: [string, WorkspaceRole][] = [["ada", "owner"], ["bob", "member"], ["grace", "member"], ["greta", "member"], ["wang", "member"], ["hanako", "member"], ["wen", "member"], ["vera", "guest"], ["sam", "member"]];
  for (const [id, role] of roles) await repository.putMember("default", id, role, "active", "test", 1);
  await repository.putMember("default", "sam", "member", "suspended", "test", 2);
  await repository.putOrganization({ id: "other", name: "Other", joinPolicy: "invitation", createdAt: 1, createdBy: "olga" });
  await repository.putMember("other", "olga", "owner", "active", "test", 1);
  await repository.putGroup({ workspace: "default", id: "g-sales", name: "Growth team", email: "growth@example.com", createdAt: 1 });
  await repository.addGroupMember("default", "g-sales", "user", "grace");
  await repository.setReading("default", "wang", "Wang Xiaoming");
  await repository.setReading("default", "hanako", "やまだ はなこ");
  const errors: unknown[] = [];
  const directory = peopleDirectory(repository, { places: () => places, agents: () => agents, timeZone: async (_workspace, user) => user === "grace" ? "America/New_York" : undefined, log: (error) => errors.push(error) });
  return { repository, directory, errors };
}
const ids = (entries: DirectoryEntry[]) => entries.map((entry) => `${entry.kind}:${entry.id}`);

test("a member finds the organization by the start of a name, of a word of it, and of an address; guests marked, the suspended and other organizations never", async () => {
  const { directory } = await setup();
  const ada = context("ada", "owner");
  assert.deepEqual(ids((await directory.search({ query: "gr" }, ada)).results), ["person:bob", "person:grace", "person:greta", "group:g-sales"],
    "Bob Grant by the start of his second name, Grace and Greta by the first, the group by its name");
  assert.deepEqual(ids((await directory.search({ query: "gr", kinds: ["person"] }, ada)).results), ["person:bob", "person:grace", "person:greta"]);
  const guest = (await directory.search({ query: "ve" }, ada)).results;
  assert.deepEqual(guest.map(({ id, guest: marked }) => [id, marked]), [["vera", true]]);
  assert.deepEqual((await directory.search({ query: "sam" }, ada)).results, [], "a suspended member is found by nobody");
  assert.deepEqual((await directory.search({ query: "olga" }, ada)).results, [], "nobody of another organization");
  assert.deepEqual(ids((await directory.search({ query: "grace@ex" }, ada)).results), ["person:grace"], "a whole address, once an @ is typed");
  assert.deepEqual((await directory.search({ query: "example" }, ada)).results, [], "not by the domain alone");
});

test("PAT-10: someone whose account was just made is offered from the second character, by the start of the name or of the address", async () => {
  const { directory, repository } = await setup();
  await repository.putMember("default", "nina", "member", "active", "invitation", 3);
  const ada = context("ada", "owner");
  assert.deepEqual(ids((await directory.search({ query: "we" }, ada)).results), ["person:wen"]);
  assert.deepEqual(ids((await directory.search({ query: "wen.l" }, ada)).results), ["person:wen"], "the address before the @, in pieces");
  assert.deepEqual(ids((await directory.search({ query: "li" }, ada)).results), ["person:wen"], "a later word of the name");
  assert.deepEqual(ids((await directory.search({ query: "ni" }, ada)).results), ["person:nina"], "a membership with no name yet is found by its id as its name");
});

test("PAT-09: a Chinese name is found by its full pinyin reading, by its initial letter and its initials; a Japanese one by kana in either script", async () => {
  const { directory } = await setup();
  const ada = context("ada", "owner", { localization: { uiLocale: "zh-CN" } as ExecutionContext["localization"] });
  for (const query of ["Wang Xiaoming", "wangxiaoming", "wang", "w", "wx", "王", "xm"]) {
    assert.deepEqual(ids((await directory.search({ query, kinds: ["person"] }, ada)).results).filter((id) => id === "person:wang"), ["person:wang"], query);
  }
  const wang = (await directory.search({ query: "wangxiaoming" }, ada)).results;
  assert.deepEqual(wang.map(({ reading }) => reading), ["Wang Xiaoming"]);
  for (const query of ["やまだ", "ヤマダ", "はな", "山田", "yh"]) {
    const found = ids((await directory.search({ query, kinds: ["person"] }, ada)).results);
    if (query === "yh") assert.ok(!found.includes("person:hanako"), "initials are those of the reading's letters, and kana has no Latin ones");
    else assert.ok(found.includes("person:hanako"), query);
  }
});

test("PAT-01: the people in the place first, then recent ones, then the directory; naming someone there never widens what is found", async () => {
  const { directory } = await setup();
  const ada = context("ada", "owner");
  const found = (await directory.search({ query: "gr", kinds: ["person"], among: ["greta", "olga"], recent: ["grace"] }, ada)).results;
  assert.deepEqual(found.map(({ id, rank }) => `${id}:${rank}`), ["greta:place", "grace:recent", "bob:directory"]);
  const empty = (await directory.search({ among: ["wen"], recent: ["bob"], limit: 3, kinds: ["person"] }, ada));
  assert.deepEqual(empty.results.map(({ id, rank }) => `${id}:${rank}`), ["wen:place", "bob:recent", "ada:directory"]);
  assert.equal(empty.more, true);
});

test("directory pages keep the search order and count only visible matches", async () => {
  const { directory } = await setup();
  const ada = context("ada", "owner");
  const search = { query: "gr", among: ["greta"], limit: 2 };
  const first = await directory.search(search, ada);
  assert.deepEqual(ids(first.results), ["person:greta", "person:bob"]);
  assert.equal(first.more, true);
  const next = await directory.search({ ...search, offset: 2 }, ada);
  assert.deepEqual(ids(next.results), ["person:grace", "group:g-sales"]);
  assert.equal(next.more, false);
  assert.deepEqual(await directory.search({ offset: 1 }, context("vera", "guest")), { results: [], more: false });
});

test("exact directory matches honor visibility, kind and search filters without returning an agent's owner", async () => {
  const { repository } = await setup();
  await repository.updateDirectoryProfile("default", "bob", { hiddenFromDirectory: true });
  await repository.putGroup({ workspace: "default", id: "dept", name: "Department", kind: "department", departmentId: "hidden", createdAt: 1 });
  const directory = peopleDirectory(repository, {
    places: () => [{ module: "chat", peopleSharedWith: async () => ["grace"] }],
    agents: () => [{ module: "copilot", agents: async () => [
      { id: "ag", name: "Grace's agent", of: "grace" }, { id: "ab", name: "Bob's agent", of: "bob" },
    ] }],
    visibleDepartments: async () => new Set(),
  });
  const member = context("wen", "member");
  const input = { ids: ["ag", "ab", "sam", "olga", "missing", "bob", "dept", "g-sales", "g-sales"], among: ["grace"] };
  assert.deepEqual(ids((await directory.search(input, member)).results), ["group:g-sales", "agent:ag"]);
  assert.deepEqual(await directory.search({ ...input, query: "growth", kinds: ["person"] }, member), { results: [], more: false });
  assert.deepEqual(ids((await directory.search({ ...input, ids: [...input.ids, "grace", "greta"] }, context("vera", "guest"))).results), ["person:grace"]);
  assert.deepEqual(ids((await directory.search({ ids: ["bob"] }, context("ada", "owner"))).results), ["person:bob"]);
});

test("Swedish name prefixes distinguish A from both spellings of A with a ring", async () => {
  const repository = memoryOrganization([{ id: "one", name: "\u00c5ke" }, { id: "two", name: "A\u030ake" }]);
  for (const id of ["one", "two"]) await repository.putMember("default", id, "member", "active", "test", 1);
  const directory = peopleDirectory(repository, { places: () => [], agents: () => [] });
  const reader = context("one", "member", { localization: { uiLocale: "sv-SE" } as ExecutionContext["localization"] });
  assert.deepEqual(ids((await directory.search({ query: "a" }, reader)).results), []);
  assert.deepEqual(ids((await directory.search({ query: "\u00e5" }, reader)).results), ["person:one", "person:two"]);
});

test("a failed directory policy read cannot broaden a lookup", async () => {
  const { repository } = await setup();
  const definitions = [...directoryAdminSettings, ...departmentSettings];
  const config = memoryConfig();
  const configuration = createConfiguration({
    definitions, deployment: loadDeployment(definitions, {}),
    repository: { ...config, get: async () => { throw new Error("Policy unavailable"); } },
    secrets: sealedSecrets(config, sealer(() => Buffer.alloc(32, 1))),
  });
  const { effectiveSettings } = createDirectoryAdmin({ repository, configuration, memberNews: async () => {} });
  const directory = peopleDirectory(repository, { places: () => [], agents: () => [], directorySettings: effectiveSettings });
  await assert.rejects(directory.search({ query: "Grace" }, context("wen", "member")), /Policy unavailable/);
});

test("undiscoverable groups stay private across suggestions, exact ids and cards", async () => {
  const { repository, directory } = await setup();
  await repository.putGroupSettings({ ...defaultGroupSettings, workspace: "default", groupId: "g-sales", discoverable: false, updatedAt: 1 });
  const outsider = context("wen", "member");
  const ids = ["g-sales"];
  assert.deepEqual(await directory.search({ query: "Growth", recent: ids }, outsider), { results: [], more: false });
  assert.deepEqual(await directory.search({ ids }, outsider), { results: [], more: false });
  assert.deepEqual(await directory.get({ ids }, outsider), { people: [] });
  for (const viewer of [context("grace", "member"), context("ada", "owner")]) {
    assert.equal((await directory.search({ ids }, viewer)).results[0]?.id, "g-sales");
  }
});

test("exact directory requests batch only the requested ids and never read a whole directory for an empty list", async () => {
  const { repository } = await setup();
  const calls: (string[] | undefined)[] = [];
  const directory = peopleDirectory({
    ...repository,
    members: (workspace, selected) => { calls.push(selected); return repository.members(workspace, selected); },
    groups: (workspace, selected) => { calls.push(selected); return repository.groups(workspace, selected); },
  }, { places: () => [], agents: () => [] });
  const member = context("wen", "member");
  assert.deepEqual(await directory.search({ ids: [] }, member), { results: [], more: false });
  assert.deepEqual(ids((await directory.search({ kinds: ["person"], ids: ["grace", "grace", "sam"] }, member)).results), ["person:grace"]);
  assert.deepEqual(ids((await directory.search({ kinds: ["group"], ids: ["g-sales"] }, member)).results), ["group:g-sales"]);
  assert.deepEqual(calls, [["grace", "sam"], ["g-sales"]]);
});

test("directory paging retains late ranking matches and skips later kinds when a person page has more", async () => {
  const { repository } = await setup();
  const grace = (await repository.member("default", "grace"))!;
  const entries = Array.from({ length: 10_000 }, (_, i) => {
    const id = String(9999 - i).padStart(4, "0");
    return { ...grace, userId: id, name: `Member ${id}` };
  });
  let groupsRead = 0;
  const directory = peopleDirectory({
    ...repository,
    members: async () => entries,
    groups: async () => { groupsRead++; return []; },
  }, { places: () => [], agents: () => [] });
  const input = { among: ["7000"], recent: ["8000"], limit: 3 };
  const member = context("wen", "member");
  const first = await directory.search(input, member);
  assert.deepEqual(ids(first.results), ["person:7000", "person:8000", "person:0000"]);
  assert.equal(first.more, true);
  assert.deepEqual(ids((await directory.search({ ...input, offset: 3 }, member)).results), ["person:0001", "person:0002", "person:0003"]);
  assert.equal(groupsRead, 0);
  const last = await directory.search({ ...input, offset: 9999 }, member);
  assert.deepEqual(ids(last.results), ["person:9999"]);
  assert.equal(last.more, false);
});

test("PAT-02: a guest finds only the people they share a place with, and themselves; no group, no agent; no place, nobody else", async () => {
  const agents: AgentSource[] = [{ module: "copilot", agents: async () => [{ id: "agent-grace", name: "Grace's agent", of: "grace" }] }];
  const alone = await setup([], agents);
  const vera = context("vera", "guest");
  assert.deepEqual(ids((await alone.directory.search({}, vera)).results), ["person:vera"]);
  const places: SharedPlaces[] = [
    { module: "chat", peopleSharedWith: async (_workspace, user) => user === "vera" ? ["grace", "olga", "sam"] : [] },
    { module: "broken", peopleSharedWith: async () => { throw new Error("down"); } },
  ];
  const shared = await setup(places, agents);
  assert.deepEqual(ids((await shared.directory.search({ query: "gr" }, vera)).results), ["person:grace"]);
  assert.deepEqual(ids((await shared.directory.search({}, vera)).results), ["person:grace", "person:vera"], "not the suspended, not another organization's");
  assert.deepEqual(ids((await shared.directory.search({ query: "gr", among: ["bob", "greta"], recent: ["ada"] }, vera)).results), ["person:grace"]);
  assert.equal(shared.errors.length > 0, true, "a module that cannot answer is left out and logged");
  // A service account stands as a guest; a member's agent acts with its person's standing.
  const service = context("svc", "guest", { actor: { id: "svc", name: "Robot", kind: "service" } });
  assert.deepEqual(ids((await shared.directory.search({ query: "g" }, service)).results), []);
  assert.deepEqual(ids((await shared.directory.search({ query: "grace" }, context("ada", "owner"))).results), ["person:grace", "agent:agent-grace"]);
  assert.deepEqual(ids((await shared.directory.search({}, context("system", undefined, { actor: { id: "system", name: "system", kind: "system" } }))).results), []);
});

test("a card is read only for whom the caller may find; someone hidden and someone who does not exist are answered alike", async () => {
  const { directory } = await setup([{ module: "chat", peopleSharedWith: async (_w, user) => user === "vera" ? ["grace"] : [] }]);
  const ada = context("ada", "owner");
  const cards = (await directory.get({ ids: ["grace", "g-sales", "nobody", "olga", "sam"] }, ada)).people;
  assert.deepEqual(cards.map(({ id }) => id), ["grace", "g-sales"]);
  assert.deepEqual(cards[0].groups, [{ id: "g-sales", name: "Growth team" }]);
  assert.equal(cards[0].timeZone, "America/New_York");
  const vera = context("vera", "guest");
  const seen = (await directory.get({ ids: ["grace", "bob", "g-sales", "missing"] }, vera)).people;
  assert.deepEqual(seen.map(({ id }) => id), ["grace"]);
  assert.equal(seen[0].groups, undefined, "a guest sees no groups");
  const hidden = await directory.get({ ids: ["bob"] }, vera);
  const unknown = await directory.get({ ids: ["no-such-person"] }, vera);
  assert.deepEqual(hidden, unknown);
  assert.deepEqual(await directory.search({ query: "bob" }, vera), await directory.search({ query: "nosuch" }, vera));
});

test("PAT-05: a card reads the name as it is now", async () => {
  const renamed = people.map((person) => person.id === "bob" ? { ...person, name: "Robert Grant" } : person);
  const repository = memoryOrganization(renamed);
  await repository.putMember("default", "bob", "member", "active", "test", 1);
  const directory = peopleDirectory(repository, { places: () => [], agents: () => [] });
  assert.deepEqual((await directory.get({ ids: ["bob"] }, context("bob", "member"))).people.map(({ name }) => name), ["Robert Grant"]);
});

test("each member sets their own reading; an administrator sets anyone's; nobody else does", async () => {
  const { directory } = await setup();
  assert.equal((await directory.update({ reading: "  Bao   Bo " }, context("bob", "member"))).reading, "Bao Bo");
  await assert.rejects(directory.update({ userId: "grace", reading: "x" }, context("bob", "member")), { code: "forbidden" });
  await assert.rejects(directory.update({ userId: "nobody", reading: "x" }, context("bob", "member")), { code: "forbidden" }, "the same refusal whether or not the person exists");
  assert.equal((await directory.update({ userId: "grace", reading: "Ge Lei Si" }, context("ada", "admin"))).reading, "Ge Lei Si");
  await assert.rejects(directory.update({ userId: "sam", reading: "x" }, context("ada", "admin")), { code: "not_found" });
  await assert.rejects(directory.update({ userId: "olga", reading: "x" }, context("ada", "admin")), { code: "not_found" });
  assert.equal((await directory.update({ reading: "" }, context("bob", "member"))).reading, undefined);
  assert.equal((await directory.update({ reading: "Wei La" }, context("vera", "guest"))).reading, "Wei La", "a guest names their own reading too");
});

test("PAT-11: a group's card shows its description, size, and members with a held group's members under it", async () => {
  const { directory, repository } = await setup();
  await repository.putGroup({ workspace: "default", id: "g-east", name: "East", createdAt: 2 });
  await repository.addGroupMember("default", "g-east", "user", "wen");
  await repository.addGroupMember("default", "g-east", "user", "sam");
  await repository.addGroupMember("default", "g-sales", "group", "g-east");
  await repository.addGroupMember("default", "g-sales", "user", "vera");
  await repository.putGroup({ workspace: "default", id: "g-sales", name: "Growth team", email: "growth@example.com", description: "Finds new customers", createdAt: 1 });
  const card = async (reader: ExecutionContext, id = "g-sales") => (await directory.get({ ids: [id] }, reader)).people[0];

  const greta = await card(context("greta", "member"));
  assert.deepEqual(greta, {
    kind: "group", id: "g-sales", name: "Growth team", email: "growth@example.com", memberCount: 3, description: "Finds new customers",
    administers: false, membersVisible: true,
    members: [
      { kind: "person", id: "grace", name: "Grace Hopper", email: "grace@example.com" },
      { kind: "person", id: "vera", name: "Vera Guest", email: "vera@partner.example", guest: true },
      // Wen is in Growth team through East, and shown under it; the suspended Sam is shown nowhere.
      { kind: "group", id: "g-east", name: "East", memberCount: 2, members: [{ kind: "person", id: "wen", name: "Wen Li", email: "wen.li@example.com" }] },
    ],
  });
  assert.equal((await card(context("bob", "member"))).administers, false);
  assert.equal((await card(context("ada", "owner"))).administers, true, "the organization's administrator");
  assert.deepEqual((await directory.get({ ids: ["wen"] }, context("greta", "member"))).people[0].groups?.map(({ id }) => id), ["g-east", "g-sales"]);
  assert.deepEqual((await directory.get({ ids: ["g-sales"] }, context("vera", "guest"))).people, [], "a guest sees no group");

  // The organization keeps a group's members to the people in it: others see its name, description and size only.
  await repository.setGroupMembers("default", "members");
  const hidden = await card(context("greta", "member"));
  assert.deepEqual(hidden, {
    kind: "group", id: "g-sales", name: "Growth team", email: "growth@example.com", memberCount: 3, description: "Finds new customers",
    administers: false, membersVisible: false,
  });
  assert.deepEqual((await directory.get({ ids: ["wen", "grace"] }, context("greta", "member"))).people.map(({ groups }) => groups), [[], []],
    "nor does someone's card tell her which of those groups they are in");
  assert.equal((await card(context("wen", "member"))).membersVisible, true, "Wen is in it through East");
  assert.deepEqual((await directory.get({ ids: ["grace"] }, context("wen", "member"))).people[0].groups?.map(({ id }) => id), ["g-sales"]);
  assert.equal((await card(context("wen", "member"), "g-east")).membersVisible, true);
  assert.equal((await card(context("grace", "member"), "g-east")).membersVisible, false, "Grace is in Growth team, not in East");
  await repository.setGroupAvatar("default", "g-sales", "thumbnail");
  await repository.setGroupAvatar("default", "g-east", "child");
  const parent = await card(context("grace", "member"));
  assert.equal(parent.picture, "data:image/png;base64,thumbnail");
  const child = parent.members?.find(member => member.id === "g-east");
  assert.equal(child?.picture, "data:image/png;base64,child");
  assert.deepEqual(child?.members?.map(member => member.id), ["wen"], "Wen belongs to the parent through East");
  assert.equal((await card(context("grace", "member"), "g-east")).members, undefined);
  assert.equal((await card(context("ada", "admin"))).membersVisible, true, "the organization's administrator sees them");
});

test("a group card lists at most GROUP_CARD_MEMBERS members and says that there are more", async () => {
  const { directory, repository } = await setup();
  await repository.putGroup({ workspace: "default", id: "g-all", name: "Everyone", createdAt: 3 });
  for (let index = 0; index < 55; index++) {
    const id = `p-${String(index).padStart(2, "0")}`;
    await repository.putMember("default", id, "member", "active", "test", 1);
    await repository.addGroupMember("default", "g-all", "user", id);
  }
  const [card] = (await directory.get({ ids: ["g-all"] }, context("ada", "owner"))).people;
  assert.equal(card.memberCount, 55);
  assert.equal(card.members?.length, GROUP_CARD_MEMBERS);
  assert.equal(card.membersMore, true);
  const [small] = (await directory.get({ ids: ["g-sales"] }, context("ada", "owner"))).people;
  assert.equal(small.membersMore, undefined);
});
