import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import type { DirectoryEntry, PersonCardData } from "@open-workspace/core/people";
import type { Authorization } from "@open-workspace/server-core/authorization";
import { createRegistry } from "@open-workspace/server-core/capabilities";
import type { LocalizationService } from "@open-workspace/server-core/localization";
import { memoryOrganization } from "./memory.ts";
import { peopleCapabilities } from "./people.ts";

/*
 * The directory (PE1; PEO-001, PEO-002, PEO-003, PEO-008): who may find whom, finding names by how they are read, the
 * place's people first, and the person card. Chinese names are test data, escaped.
 */

const zhangWei = "\u5f20\u4f1f";
const people = [
  { id: "u-ada", name: "Ada Lovelace", email: "ada@example.com" },
  { id: "u-grace", name: "Grace Hopper", email: "grace@example.com" },
  { id: "u-greg", name: "Greg Gray", email: "greg@example.com" },
  { id: "u-wei", name: zhangWei, email: "wei@example.com" },
  { id: "u-gus", name: "Gus Guest", email: "gus@elsewhere.test" },
  { id: "u-sam", name: "Sam Suspended", email: "sam@example.com" },
];

// One document is Gus's way in: Ada owns it, Grace and the Sales group may open it.
const authorization = {
  async sharedWith(context: ExecutionContext) { return context.actor.id === "u-gus" ? ["doc-1"] : []; },
  async administer(context: ExecutionContext, resource: { id: string }) {
    assert.equal(context.role, "admin");
    if (resource.id !== "doc-1") throw new WorkspaceError("not_found", "No such file.");
    return { owner: "u-ada", grants: [{ subject: { kind: "user", id: "u-grace" }, role: "editor" }, { subject: { kind: "group", id: "g-sales" }, role: "viewer" }, { subject: { kind: "user", id: "u-gus" }, role: "commenter" }], settings: [] };
  },
  async check(context: ExecutionContext, resource: { id: string }) {
    const readers = ["u-ada", "u-grace", "u-gus", "u-greg"];
    if (resource.id !== "doc-1" || !readers.includes(context.actor.id)) throw new WorkspaceError("not_found", "No such file.");
    return {};
  },
} as unknown as Authorization;
const localization = { resolve: async ({ user }: { user?: string }) => ({ timeZone: user === "u-wei" ? "Asia/Shanghai" : "Europe/London" }) } as unknown as LocalizationService;

async function setup() {
  const repository = memoryOrganization(people, 1);
  const roles: [string, WorkspaceRole][] = [["u-ada", "owner"], ["u-grace", "member"], ["u-greg", "member"], ["u-wei", "member"], ["u-gus", "guest"], ["u-sam", "member"]];
  for (const [id, role] of roles) await repository.putMember("default", id, role, id === "u-sam" ? "suspended" : "active", "test", 1);
  await repository.putGroup({ id: "g-sales", workspace: "default", name: "Sales", email: "sales@example.com", createdAt: 1 });
  await repository.addGroupMember("default", "g-sales", "user", "u-greg");
  const registry = createRegistry({ checkOutputs: true });
  registry.register(peopleCapabilities(repository, {
    pinyin: (text) => text === zhangWei ? ["zhang", "wei"] : [], authorization: () => authorization, localization: () => localization,
  }));
  const as = (id: string, role: WorkspaceRole, locale = "en-US"): ExecutionContext => ({
    workspace: "default", role, actor: { id, name: id, kind: "person" }, scopes: ["read"], channel: "page", requestId: "r",
    localization: { uiLocale: locale } as ExecutionContext["localization"],
  });
  const search = (input: object, context: ExecutionContext) => registry.execute("organization.people.search", input, context) as Promise<DirectoryEntry[]>;
  const get = (input: object, context: ExecutionContext) => registry.execute("organization.people.get", input, context) as Promise<PersonCardData[]>;
  return { repository, search, get, as };
}
const names = (entries: { name: string }[]) => entries.map((entry) => entry.name);

test("a member finds people and groups by name, address and reading, and nobody suspended (PEO-001, PAT-09)", async () => {
  const { search, as } = await setup();
  const ada = as("u-ada", "owner");
  assert.deepEqual(names(await search({ query: "gr" }, ada)), ["Grace Hopper", "Greg Gray"]);
  assert.deepEqual(names(await search({ query: "sales" }, ada)), ["Sales"]);
  assert.deepEqual(names(await search({ query: "greg@" }, ada)), ["Greg Gray"]);
  assert.deepEqual(names(await search({ query: "sam" }, ada)), []);
  // The full pinyin reading of a Chinese name, then its initial letters, find it.
  assert.deepEqual(names(await search({ query: "zhangwei" }, ada)), [zhangWei]);
  assert.deepEqual(names(await search({ query: "zw" }, ada)), [zhangWei]);
  assert.deepEqual(names(await search({ query: "zhang w" }, ada)), [zhangWei]);
  assert.deepEqual(names(await search({ query: "gr", kinds: ["group"] }, ada)), []);
});

test("the place's people come first, then the recent ones, then the directory (PEO-003, PAT-01)", async () => {
  const { search, as, repository } = await setup();
  const ada = as("u-ada", "owner");
  await repository.touch("default", "u-ada", [{ kind: "person", id: "u-greg" }], 10);
  // In a conversation whose people the place names (Chat, to-dos), and in a document whose people the server knows.
  const inChat = await search({ query: "g", near: ["u-gus"] }, ada);
  assert.deepEqual(inChat.map(({ name, reason }) => [name, reason]), [["Gus Guest", "place"], ["Greg Gray", "recent"], ["Grace Hopper", "directory"]]);
  const inDocument = await search({ query: "gr", resource: { type: "drive.file", id: "doc-1" } }, ada);
  assert.deepEqual(inDocument.map(({ name, reason }) => [name, reason]), [["Grace Hopper", "place"], ["Greg Gray", "place"]]);
  // A place the caller cannot open says nothing of its people.
  const outside = await search({ query: "gr", resource: { type: "drive.file", id: "doc-1" } }, as("u-wei", "member"));
  assert.deepEqual(outside.map(({ reason }) => reason), ["directory", "directory"]);
  // An empty query offers the place's and the recent people first.
  assert.deepEqual((await search({ query: "", near: ["u-wei"], limit: 2 }, ada)).map(({ name }) => name), [zhangWei, "Greg Gray"]);
});

test("a guest finds only the people they share a document with, and no groups (PAT-02, PAT-08)", async () => {
  const { search, get, as } = await setup();
  const gus = as("u-gus", "guest");
  // Ada owns it, Grace was given it, Greg has it through Sales; Wei does not.
  assert.deepEqual(names(await search({ query: "" , limit: 50 }, gus)), ["Ada Lovelace", "Grace Hopper", "Greg Gray", "Gus Guest"]);
  assert.deepEqual(names(await search({ query: "zw" }, gus)), []);
  assert.deepEqual(names(await search({ query: "sales" }, gus)), []);
  assert.deepEqual((await get({ ids: ["u-ada", "u-wei", "g-sales"] }, gus)).map(({ id }) => id), ["u-ada"]);
  // A guest of the organization is marked so for the others.
  assert.equal((await search({ query: "gus" }, as("u-ada", "owner")))[0].guest, true);
});

test("the person card has the groups, the local time zone and, for a place, whether each can open it (PEO-002, PEO-005)", async () => {
  const { get, as } = await setup();
  const ada = as("u-ada", "owner");
  const cards = await get({ ids: ["u-greg", "u-wei", "g-sales", "nobody"], resource: { type: "drive.file", id: "doc-1" } }, ada);
  assert.deepEqual(cards.map(({ id, kind, canOpen }) => [id, kind, canOpen ?? null]), [["u-greg", "person", true], ["u-wei", "person", false], ["g-sales", "group", null]]);
  assert.deepEqual(cards[0].groups, [{ id: "g-sales", name: "Sales" }]);
  assert.equal(cards[1].timeZone, "Asia/Shanghai");
  // Asking about a place one cannot open tells nothing.
  await assert.rejects(get({ ids: ["u-ada"], resource: { type: "drive.file", id: "doc-1" } }, as("u-wei", "member")), { code: "not_found" });
});
