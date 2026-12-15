import assert from "node:assert/strict";
import { test } from "node:test";
import { outputSettings, type Role } from "@open-workspace/core/access";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import type { Placement } from "@open-workspace/server-core/authorization";
import { memoryAccess } from "./memory.ts";
import { createAuthorization, type AccessPolicy, type AuthorizationOptions } from "./service.ts";

/* The decisions (docs/design/permissions.md, sections 3 to 6): AT-05, AT-07, and the rules of giving access. */

// Ada owns a folder "plans" with "budget" in it, and a file "notes" at the top. Bob is in the group "finance".
const tree = new Map<string, Placement>([
  ["plans", { owner: "ada", parents: [] }], ["budget", { owner: "ada", parents: ["plans"] }], ["notes", { owner: "ada", parents: [] }],
  ["archive", { owner: "ada", parents: [] }],
]);
const as = (id: string, role: WorkspaceRole = "member"): ExecutionContext => ({ workspace: "acme", role, actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r" });
const file = (id: string) => ({ workspace: "acme", type: "drive.file", id });

function setup(policy: Partial<AccessPolicy> = {}, placement = (id: string, _context: ExecutionContext) => tree.get(id),
  options: Partial<Pick<AuthorizationOptions, "repository" | "changed" | "departmentsOf" | "groupsOf">> = {}) {
  const authorization = createAuthorization({
    repository: memoryAccess(), groupsOf: async (_workspace, user) => user === "bob" ? ["finance"] : [],
    isMember: async (_workspace, user) => user !== "stranger", policy: async () => ({ floors: {}, shareWithMembers: true, ...policy }), now: () => 1000, ...options,
  });
  authorization.register({
    type: "drive.file",
    async resolve(_workspace, ids, context) {
      const found = new Map<string, Placement>();
      for (const id of ids) {
        const entry = placement(id, context);
        if (entry) found.set(id, entry);
      }
      return found;
    },
  });
  return authorization;
}
test("file checks and lists read the same current inputs including parents and re-evaluate membership", async () => {
  const store = memoryAccess();
  let member = true;
  const pages: string[][] = [];
  const authorization = setup({}, undefined, {
    repository: {
      ...store,
      async readerRules(workspace, type, ids) {
        pages.push(ids);
        return { grants: await store.grants(workspace, type, ids), settings: await store.settings(workspace, type, ids) };
      },
    },
    groupsOf: async (_workspace, id) => member && id === "bob" ? ["finance"] : [],
  });
  const subject = { kind: "group" as const, id: "finance" };
  await store.putGrant("acme", { type: "drive.file", resource: "plans", subject, role: "viewer", grantedAt: 1, grantedBy: "ada" });
  const list = await authorization.readableAmong!(as("bob"), "drive.file", ["budget", "notes", "budget"]);
  assert.deepEqual([...list!.readable], ["budget"]);
  assert.deepEqual(pages, [["budget", "notes", "plans"]]);
  assert.equal((await authorization.check(as("bob"), file("budget"), "read")).role, "viewer");
  assert.equal((await refused(authorization.check(as("grace"), file("budget"), "read"))).code, "not_found");
  member = false;
  assert.equal((await refused(authorization.check(as("bob"), file("budget"), "read"))).code, "not_found");
});

test("live checks share grants and settings, with an independent current decision for each principal", async () => {
  const repository = memoryAccess();
  let grants = 0;
  let settings = 0;
  const authorization = setup({}, undefined, { repository: {
    ...repository,
    grants(...args) { grants++; return repository.grants(...args); },
    settings(...args) { settings++; return repository.settings(...args); },
  } });
  const visible = new Set(["ada", "bob"]);
  const placement = (context: ExecutionContext): Placement => ({
    owner: "", parents: [], boundary: visible.has(context.actor.id) ? { id: "x", role: "viewer" } : { id: "x", hidden: true },
  });
  authorization.register({
    type: "test.room",
    async resolve(_workspace, ids, context) { return new Map(ids.map(id => [id, placement(context)])); },
    async resolveReaders(_workspace, _id, readers) { return new Map(readers.map(context => [context, placement(context)])); },
  });
  const readers = [as("ada"), as("bob"), as("stranger"), { ...as("ada"), workspace: "other" }];
  const room = { workspace: "acme", type: "test.room", id: "x" };
  assert.deepEqual(await Promise.all(authorization.readChecks!(room, readers)!), [true, true, false, false]);
  assert.deepEqual([grants, settings], [1, 1]);
  visible.delete("bob");
  assert.deepEqual(await Promise.all(authorization.readChecks!(room, readers)!), [true, false, false, false]);
  assert.deepEqual([grants, settings], [2, 2]);
  assert.deepEqual(await authorization.readBatch!(room, readers), [true, false, false, false]);
  assert.deepEqual([grants, settings], [3, 3]);
  assert.equal(authorization.readChecks!(file("notes"), readers), undefined);
  const agent = { ...as("ada"), actor: { ...as("ada").actor, agent: { id: "bot", name: "Helper" } } };
  await assert.rejects(authorization.readChecks!(room, [agent])![0]);
  authorization.register({
    type: "test.restricted",
    async resolve() { return new Map(); },
    async resolveReaders(_workspace, _id, contexts) {
      return new Map(contexts.map(context => [context, { ...placement(context), restrictions: { denyAll: true } }]));
    },
  });
  assert.deepEqual(await Promise.all(authorization.readChecks!({ ...room, type: "test.restricted" }, [as("ada")])!), [false]);
});

const refused = async (work: Promise<unknown>) => {
  try { await work; } catch (error) { return { code: (error as { code: string }).code, message: (error as Error).message }; }
  assert.fail("it was allowed");
};

test("search projects inherited grants once and expands only the caller when memberships change", async () => {
  const users: string[] = [];
  const authorization = setup({}, undefined, {
    groupsOf: async (_workspace, id) => users.includes(id) ? ["finance"] : [],
    departmentsOf: async () => ["company", "sales"],
  });
  authorization.registerSubjects!({
    kind: "organization.role", exists: async () => true,
    of: async (_workspace, id) => users.includes(id) ? [{ id: "treasurer" }] : [],
  });
  authorization.registerSubjects!({
    kind: "chat.conversation", exists: async () => true,
    of: async (_workspace, id) => users.includes(id) ? [{ id: "contracts" }] : [],
  });
  authorization.registerSearchMemberships!(async context => users.includes(context.actor.id) ? ["drive:accounts"] : []);
  const ada = as("ada"), bob = as("bob"), budget = file("budget");
  await authorization.grant(ada, file("plans"), { kind: "group", id: "finance" }, "viewer");
  await authorization.grant(ada, budget, { kind: "organization.role", id: "treasurer" }, "viewer");
  const projection = await authorization.indexTokensFor!(budget);
  assert.deepEqual([...projection.allow].sort(), ["group:finance", "role:treasurer", "user:ada"]);
  assert.equal((await authorization.callerTokensFor!(bob)).allow.some(token => projection.allow.includes(token)), false);
  users.push("bob");
  const tokens = await authorization.callerTokensFor!({ ...bob, actor: { ...bob.actor, agent: { id: "helper", name: "Helper" } },
    delegation: { client: "app", grant: "grant", name: "App", rules: { blockedSensitivityLabels: [" Confidential ", "FIN"] } } });
  assert.deepEqual([...tokens.allow].sort(), ["dept:company", "dept:sales", "drive:accounts", "group:finance", "org:acme", "public:any", "role:treasurer", "space:contracts", "user:bob"]);
  assert.deepEqual(tokens.blockedLabels, ["label:confidential", "label:fin"]);
  const guest = await authorization.callerTokensFor!(as("bob", "guest"));
  assert.deepEqual([...guest.allow].sort(), ["drive:accounts", "group:finance", "public:any", "space:contracts", "user:bob"]);
  assert.deepEqual(await authorization.indexTokensFor!(budget), projection);
  assert.equal((await authorization.check(bob, budget, "read")).role, "viewer");
  users.pop();
  assert.equal((await refused(authorization.check(bob, budget, "read"))).code, "not_found");
  assert.equal((await authorization.callerTokensFor!(bob)).allow.some(token => projection.allow.includes(token)), false);
});

test("search tokens keep guests, service accounts and administrators outside private documents", async () => {
  const authorization = setup();
  const bob = as("bob", "admin");
  const service = await authorization.callerTokensFor!({ ...bob, actor: { ...bob.actor, kind: "service" } });
  assert.deepEqual([...service.allow].sort(), ["public:any", "user:bob"]);
  assert.deepEqual([...(await authorization.callerTokensFor!(as("bob", "guest"))).allow].sort(), ["group:finance", "public:any", "user:bob"]);
  assert.equal((await authorization.callerTokensFor!(bob)).allow.includes("user:ada"), false);
  const resource = file("budget");
  authorization.registerSearchTokens!(resource.type, async () => ({ allow: ["drive:team"], labels: ["label:confidential"], parents: ["plans"] }));
  await authorization.grant(as("ada"), file("plans"), { kind: "user", id: "bob" }, "viewer");
  const old = await authorization.indexTokensFor!(resource);
  assert.deepEqual(old, { allow: ["drive:team", "user:bob"], labels: ["label:confidential"] });
  await authorization.revoke(as("ada"), file("plans"), { kind: "user", id: "bob" });
  assert.ok(old.allow.includes("user:bob"));
  assert.equal((await refused(authorization.check(bob, resource, "read"))).code, "not_found");
  assert.deepEqual((await authorization.indexTokensFor!(resource)).allow, ["drive:team"]);
  assert.deepEqual(await authorization.indexTokensFor!({ ...resource, type: "other.dynamic" }), { allow: ["public:any"], labels: [], dynamic: true });
});

test("source-qualified ids never inherit grants or audiences from a different source", async () => {
  const authorization = setup();
  const resource = file("budget");
  await authorization.grant(as("ada"), resource, { kind: "user", id: "bob" }, "viewer");
  authorization.registerSearchTokens!(resource.type, async ref => ({ allow: ["user:" + ref.source?.id], labels: [] }));
  const source = { connection: "private", id: "cy" };
  assert.deepEqual(await authorization.indexTokensFor!({ ...resource, source }), { allow: ["user:cy"], labels: [] });
});

test("the owner manages; someone without a role is told nothing exists", async () => {
  const authorization = setup();
  const mine = await authorization.check(as("ada"), file("budget"), "delete");
  assert.deepEqual([mine.role, mine.owner, mine.capabilities.canManageAccess], ["manager", true, true]);
  assert.deepEqual(await refused(authorization.check(as("grace"), file("budget"), "read")), { code: "not_found", message: "There is no such file, or it has not been shared with you." });
  assert.equal((await refused(authorization.check(as("grace"), file("nothing-here"), "read"))).code, "not_found");
  // Another organization's file is not there either.
  assert.equal((await refused(authorization.check({ ...as("ada"), workspace: "other" }, file("budget"), "read"))).code, "not_found");
});

test("ordinary reads resolve the current memberships referenced by the file and its parents", async () => {
  const repository = memoryAccess();
  const consulted: string[] = [];
  let joined = true;
  const authorization = createAuthorization({
    repository, groupsOf: async () => { consulted.push("group"); return ["finance"]; },
    isMember: async () => true, policy: async () => ({ floors: {}, shareWithMembers: true }),
  });
  authorization.register({ type: "drive.file", async resolve() { return tree; } });
  authorization.registerSubjects!({
    kind: "chat.conversation", exists: async () => true,
    of: async () => { consulted.push("chat"); return joined ? [{ id: "room", ceiling: "viewer" }] : []; },
  });
  const resource = file("budget");
  const parentGrant = { resource: "plans", type: resource.type, grantedBy: "ada", grantedAt: 1, role: "manager" as const };
  assert.equal((await authorization.check(as("ada"), resource, "read")).owner, true);
  assert.deepEqual(await authorization.sharedWith(as("bob"), resource.type), []);
  assert.deepEqual(consulted, []);
  await repository.putGrant("acme", { ...parentGrant, subject: { kind: "group", id: "finance" } });
  assert.equal((await authorization.check(as("bob"), resource, "read")).role, "manager");
  assert.deepEqual(consulted.splice(0), ["group"]);
  assert.deepEqual(await authorization.sharedWith(as("bob"), resource.type), ["plans"]);
  assert.deepEqual(consulted.splice(0), ["group"]);
  await repository.removeGrant("acme", resource.type, "plans", { kind: "group", id: "finance" });
  await repository.putGrant("acme", { ...parentGrant, subject: { kind: "chat.conversation", id: "room" } });
  assert.equal((await authorization.check(as("bob"), resource, "read")).role, "viewer");
  joined = false;
  assert.equal((await refused(authorization.check(as("bob"), resource, "read"))).code, "not_found");
  assert.deepEqual(consulted, ["chat", "chat"]);
});

test("a scoped check keeps grant, setting and subject queries on one sequential path", async () => {
  const store = memoryAccess();
  const calls: string[] = [];
  let busy = false;
  async function query<T>(name: string, read: () => Promise<T>) {
    assert.equal(busy, false, name);
    busy = true;
    calls.push(name);
    try { return await read(); }
    finally { busy = false; }
  }
  const authorization = setup({}, undefined, {
    repository: {
      ...store,
      withTransactionReads: work => work(),
      readerRules: async () => assert.fail("A joined check cannot use the shared batch."),
      grants: (...args) => query("grants", () => store.grants(...args)),
      settings: (...args) => query("settings", () => store.settings(...args)),
    },
    groupsOf: () => query("groups", async () => []),
  });
  await authorization.withTransactionReads!(() => authorization.check(as("ada"), file("budget"), "read"));
  assert.deepEqual(calls, ["grants", "settings", "groups"]);
});

test("a scoped authorization check requires the group lookup to succeed", async () => {
  const authorization = createAuthorization({
    repository: { ...memoryAccess(), withTransactionReads: (work) => work() },
    groupsOf: async () => { throw new Error("The group directory is unavailable."); },
    isMember: async () => true,
    policy: async () => ({ floors: {}, shareWithMembers: true }),
  });
  authorization.register({ type: "drive.file", async resolve() { return tree; } });
  const ownerCheck = () => authorization.check(as("ada"), file("budget"), "move");
  assert.equal((await ownerCheck()).owner, true);
  assert.ok(authorization.withTransactionReads);
  await assert.rejects(authorization.withTransactionReads(ownerCheck), /group directory is unavailable/);
  assert.equal((await ownerCheck()).owner, true);
});

test("a refusal on a later source rolls back the earlier viewer grant", async () => {
  const repository = { ...memoryAccess(), withTransactionReads: <T>(work: () => Promise<T>) => work() };
  const authorization = setup({}, undefined, { repository });
  const bob = { kind: "user" as const, id: "bob" };
  assert.ok(authorization.withGrantChanges);
  await assert.rejects(authorization.withGrantChanges(async () => {
    await authorization.grant(as("ada"), file("budget"), bob, "viewer");
    await authorization.grant(as("ada"), file("missing"), bob, "viewer");
  }));
  assert.deepEqual(await repository.grantsOf("acme", bob), []);
});

test("a scoped authorization check propagates failures from a conversation membership provider", async () => {
  const authorization = createAuthorization({
    repository: { ...memoryAccess(), withTransactionReads: (work) => work() },
    groupsOf: async () => [], isMember: async () => true,
    policy: async () => ({ floors: {}, shareWithMembers: true }),
  });
  authorization.register({ type: "drive.file", async resolve() { return tree; } });
  authorization.registerSubjects!({
    kind: "chat.conversation", async of() { throw new Error("Chat membership is unavailable."); }, async exists() { return true; },
  });
  const ownerCheck = () => authorization.check(as("ada"), file("budget"), "move");
  assert.equal((await ownerCheck()).owner, true);
  assert.ok(authorization.withTransactionReads);
  await assert.rejects(authorization.withTransactionReads(ownerCheck), /Chat membership is unavailable/);
  assert.equal((await ownerCheck()).owner, true);
});

test("a viewer reads and cannot edit or manage, whatever it sends (AT-05)", async () => {
  const authorization = setup();
  await authorization.grant(as("ada"), file("notes"), { kind: "user", id: "grace" }, "viewer");
  const reach = await authorization.check(as("grace"), file("notes"), "read");
  assert.deepEqual([reach.role, reach.capabilities.canEdit, reach.capabilities.canDownload, reach.capabilities.canShare, reach.capabilities.canSeeAccess], ["viewer", false, true, false, true]);
  assert.deepEqual(await refused(authorization.check(as("grace"), file("notes"), "edit")), { code: "forbidden", message: "Changing it needs an editor's access." });
  assert.equal((await refused(authorization.check(as("grace"), file("notes"), "trash"))).code, "forbidden");
  assert.equal((await refused(authorization.grant(as("grace"), file("notes"), { kind: "user", id: "bob" }, "viewer"))).code, "forbidden");
});

test("access comes down from folders, and a file moved into another folder answers by its new place (AT-07)", async () => {
  const authorization = setup();
  await authorization.grant(as("ada"), file("plans"), { kind: "group", id: "finance" }, "editor");
  assert.equal((await authorization.check(as("bob"), file("budget"), "edit")).role, "editor");
  const explained = await authorization.explain(as("bob"), file("budget"));
  assert.deepEqual(explained.sources, [{ via: "folder", on: "plans", role: "editor", subject: { kind: "group", id: "finance" } }]);
  // Moved out of the folder, it is no longer Bob's to see; moved back, it is.
  tree.set("budget", { owner: "ada", parents: ["archive"] });
  try {
    assert.equal((await refused(authorization.check(as("bob"), file("budget"), "read"))).code, "not_found");
  } finally {
    tree.set("budget", { owner: "ada", parents: ["plans"] });
  }
  assert.equal((await authorization.check(as("bob"), file("budget"), "read")).role, "editor");
});

test("everyone in the organization can be given access, guests apart, when the policy lets files be shared that way", async () => {
  const authorization = setup();
  await authorization.grant(as("ada"), file("notes"), { kind: "members" }, "commenter");
  assert.equal((await authorization.check(as("grace"), file("notes"), "comment")).role, "commenter");
  assert.equal((await refused(authorization.check(as("guest", "guest"), file("notes"), "read"))).code, "not_found");
  const closed = setup({ shareWithMembers: false });
  assert.match((await refused(closed.grant(as("ada"), file("notes"), { kind: "members" }, "viewer"))).message, /does not let files be shared with all of its members/);
  assert.match((await refused(closed.grant(as("ada"), file("notes"), { kind: "user", id: "stranger" }, "viewer"))).message, /not in this organization/);
});

test("adding people goes no higher than one's own role; changing or removing them is managing; anyone may leave", async () => {
  const authorization = setup();
  await authorization.grant(as("ada"), file("notes"), { kind: "user", id: "grace" }, "editor");
  // Editors add people by default, up to editor.
  await authorization.grant(as("grace"), file("notes"), { kind: "user", id: "eve" }, "viewer");
  assert.match((await refused(authorization.grant(as("grace"), file("notes"), { kind: "user", id: "mallory" }, "manager"))).message, /at most the access you have yourself: editor/);
  assert.equal((await refused(authorization.grant(as("grace"), file("notes"), { kind: "user", id: "eve" }, "editor"))).code, "forbidden");
  assert.equal((await refused(authorization.revoke(as("grace"), file("notes"), { kind: "user", id: "eve" }))).code, "forbidden");
  await authorization.revoke(as("eve"), file("notes"), { kind: "user", id: "eve" });
  assert.equal((await refused(authorization.check(as("eve"), file("notes"), "read"))).code, "not_found");
  const list = await authorization.access(as("ada"), file("notes"));
  assert.deepEqual(list.grants.map((grant) => [grant.subject, grant.role]), [[{ kind: "user", id: "grace" }, "editor"]]);
  assert.equal(list.owner, "ada");
});

test("each output action has its own threshold under the shared floor (AUTH-06)", async () => {
  for (const action of outputSettings) {
    const authorization = setup();
    await authorization.grant(as("ada"), file("plans"), { kind: "user", id: "bob" }, "editor");
    await authorization.setSetting(as("ada"), file("budget"), action, "manager", 0);
    for (const other of outputSettings) {
      if (action === other) assert.equal((await refused(authorization.check(as("bob"), file("budget"), other))).code, "forbidden");
      else assert.equal((await authorization.check(as("bob"), file("budget"), other)).role, "editor");
    }
    await authorization.check(as("bob"), file("budget"), "copy");
    await authorization.setSetting(as("ada"), file("plans"), "take_out", "manager", 0);
    for (const other of outputSettings) {
      assert.equal((await refused(authorization.check(as("bob"), file("budget"), other))).code, "forbidden");
      assert.equal((await refused(authorization.setSetting(as("ada"), file("budget"), other, "editor", 0))).code, "forbidden");
    }
    await authorization.setSetting(as("ada"), file("plans"), "take_out", "viewer", 1);
    assert.equal((await refused(authorization.check(as("bob"), file("budget"), action))).code, "forbidden");
    await authorization.check(as("ada"), file("budget"), action);
  }
});

test("a setting moves a line, a folder's setting is a ceiling for what is inside, and the policy a floor", async () => {
  const authorization = setup({ floors: { copy: "editor" } });
  await authorization.grant(as("ada"), file("plans"), { kind: "user", id: "grace" }, "viewer");
  assert.equal((await authorization.check(as("grace"), file("budget"), "download")).role, "viewer");
  const set = await authorization.setSetting(as("ada"), file("plans"), "take_out", "editor", 0);
  assert.equal(set.settings.find((setting) => setting.key === "take_out")?.value, "editor");
  assert.deepEqual(await refused(authorization.check(as("grace"), file("budget"), "download")),
    { code: "forbidden", message: "Downloading it is limited to editors and above by the folder it is in." });
  const inside = (await authorization.access(as("ada"), file("budget"))).settings.find((setting) => setting.key === "take_out")!;
  assert.deepEqual([inside.value, inside.from, inside.where, inside.choices.map((choice) => [choice.value, choice.available])],
    ["editor", "folder", "plans", [["viewer", false], ["editor", true], ["manager", true]]]);
  // The file itself cannot go below its folder, and a stale save is refused.
  assert.match((await refused(authorization.setSetting(as("ada"), file("budget"), "take_out", "viewer", 0))).message, /folder this is in does not allow/);
  assert.equal((await refused(authorization.setSetting(as("ada"), file("plans"), "take_out", "manager", 0))).code, "conflict");
  // The organization's floor holds everywhere.
  assert.deepEqual(await refused(authorization.check(as("grace"), file("budget"), "copy")), { code: "forbidden", message: "Copying from it is limited to editors and above by your organization's policy." });
  assert.equal((await refused(authorization.setSetting(as("ada"), file("notes"), "copy", "viewer", 0))).code, "forbidden");
  // Only managers change settings.
  assert.equal((await refused(authorization.setSetting(as("grace"), file("plans"), "take_out", "viewer", 1))).code, "forbidden");
});

test("what is shared with someone is found by them, their groups and their membership; lists reach only what they may see (AT-19)", async () => {
  const authorization = setup();
  await authorization.grant(as("ada"), file("notes"), { kind: "user", id: "grace" }, "viewer");
  await authorization.grant(as("ada"), file("plans"), { kind: "group", id: "finance" }, "viewer");
  assert.deepEqual(await authorization.sharedWith(as("grace"), "drive.file"), ["notes"]);
  assert.deepEqual(await authorization.sharedWith(as("bob"), "drive.file"), ["plans"]);
  const reached = await authorization.reach(as("bob"), "drive.file", tree);
  assert.deepEqual([...reached.keys()].sort(), ["budget", "plans"]);
  assert.deepEqual([...reached.values()].map((reach) => reach.role as Role), ["viewer", "viewer"]);
  await authorization.forget("acme", "drive.file", ["notes"]);
  assert.deepEqual(await authorization.sharedWith(as("grace"), "drive.file"), []);
});

test("an administrator manages a file they have no role on, and locks a setting its managers then cannot change (W13, ADM-03, AUTH-01)", async () => {
  const authorization = setup({ floors: { copy: "editor" } });
  const hedy = as("hedy", "admin");
  await authorization.grant(as("ada"), file("budget"), { kind: "user", id: "grace" }, "editor");
  // Hedy has no role on Ada's file: she cannot open it, and Admin shows her who has access all the same.
  assert.equal((await refused(authorization.check(hedy, file("budget"), "read"))).code, "not_found");
  const seen = await authorization.administer(hedy, file("budget"));
  assert.deepEqual([seen.owner, seen.grants.map((grant) => `${grant.subject.kind === "user" ? grant.subject.id : grant.subject.kind} ${grant.role}`)], ["ada", ["grace editor"]]);
  // A member is refused Admin's view, and so is anyone outside the organization's administration.
  assert.equal((await refused(authorization.administer(as("grace"), file("budget")))).code, "forbidden");
  assert.equal((await refused(authorization.administer(hedy, file("nothing-here")))).code, "not_found");

  // She tightens taking copies out and locks it, with a reason; the policy and the folders still bind her.
  assert.equal((await refused(authorization.administerSetting(hedy, file("budget"), "copy", "viewer", 0))).code, "forbidden");
  assert.equal((await refused(authorization.administerSetting(hedy, file("budget"), "take_out", "manager", 0, "  "))).code, "invalid_input");
  const locked = await authorization.administerSetting(hedy, file("budget"), "take_out", "manager", 0, "Customer data stays inside");
  const takeOut = locked.settings.find((setting) => setting.key === "take_out")!;
  assert.deepEqual([takeOut.value, takeOut.from, takeOut.byAdministrator, takeOut.locked], ["manager", "document", { id: "hedy", at: 1000 }, { reason: "Customer data stays inside", by: "hedy", at: 1000 }]);
  // Ada, who manages the file, sees it and cannot change it; Grace, an editor, can no longer download.
  const forAda = (await authorization.access(as("ada"), file("budget"))).settings.find((setting) => setting.key === "take_out")!;
  assert.equal(forAda.locked?.reason, "Customer data stays inside");
  assert.deepEqual(await refused(authorization.setSetting(as("ada"), file("budget"), "take_out", "viewer", takeOut.version)),
    { code: "forbidden", message: "An administrator locked this setting: Customer data stays inside" });
  assert.equal((await refused(authorization.check(as("grace"), file("budget"), "download"))).code, "forbidden");
  // Lifted, Ada changes it again, and the change is hers.
  const lifted = await authorization.administerSetting(hedy, file("budget"), "take_out", "manager", takeOut.version, null);
  const open = lifted.settings.find((setting) => setting.key === "take_out")!;
  assert.equal(open.locked, undefined);
  const back = (await authorization.setSetting(as("ada"), file("budget"), "take_out", "viewer", open.version)).settings.find((setting) => setting.key === "take_out")!;
  assert.deepEqual([back.value, back.byAdministrator], ["viewer", undefined]);

  // She adds a manager and removes someone's access, as a manager would, and still cannot open the file.
  await authorization.administerGrant(hedy, file("budget"), { kind: "user", id: "bob" }, "manager");
  const after = await authorization.administerRevoke(hedy, file("budget"), { kind: "user", id: "grace" });
  assert.deepEqual(after.grants.map((grant) => `${grant.subject.kind === "user" ? grant.subject.id : grant.subject.kind} ${grant.role}`), ["bob manager"]);
  assert.equal((await refused(authorization.check(as("grace"), file("budget"), "read"))).code, "not_found");
  assert.equal((await refused(authorization.administerGrant(hedy, file("budget"), { kind: "user", id: "stranger" }, "viewer"))).code, "invalid_input");
  assert.equal((await refused(authorization.check(hedy, file("budget"), "read"))).code, "not_found");
});


test("a handover only clears the successor's named grant while they actually own the file", async () => {
  let owner = "ada";
  const change: Record<string, unknown>[] = [];
  const repository = memoryAccess();
  let transfer = false;
  repository.withTransactionReads = async read => {
    if (transfer) owner = "grace";
    return read();
  };
  const authorization = setup({}, () => ({ owner, parents: [] }), {
    repository, changed: async (_context, _resource, event) => { change.push(event); },
  });
  const admin = as("hedy", "admin");
  const grace = { kind: "user", id: "grace" } as const;
  const budget = file("budget");
  await authorization.administerGrant(admin, budget, grace, "viewer");
  const before = await authorization.administerRevoke(admin, budget, grace, "ownership-transfer");
  assert.ok(before.grants.some(grant => grant.subject.kind === "user" && grant.subject.id === grace.id));
  transfer = true;
  const after = await authorization.administerRevoke(admin, budget, grace, "ownership-transfer");
  assert.equal(after.owner, grace.id);
  assert.deepEqual(change.at(-1), { subject: grace, owner: grace.id, byAdministrator: true });
  assert.deepEqual(after.grants, []);
  assert.equal((await authorization.check(as(grace.id), budget, "read")).owner, true);
});

test("team Drive membership controls content management and applies copy ceilings to file actions (W15)", async () => {
  const roles: Record<string, Role | undefined> = {
    ada: "manager", bob: "editor", contributor: "editor", grace: "commenter", viewer: "viewer",
  };
  let removed = false;
  const authorization = setup({}, (id, context) => {
    if (id !== "budget") return;
    const user = context.actor.id;
    const manages = user === "ada";
    const organizes = manages || user === "bob";
    return {
      owner: "team", parents: [],
      boundary: {
        id: "team", role: roles[user], hidden: user === "grace" && removed,
        actions: { move: organizes, trash: organizes, restore: organizes, delete: manages },
        floors: { copy: "editor", take_out: "editor" },
        permitsGrant: async (subject) => subject.kind === "user" && subject.id in roles,
      },
    };
  });
  const budget = file("budget");
  assert.equal((await authorization.check(as("ada"), budget, "delete")).owner, false);
  assert.equal((await authorization.check(as("bob"), budget, "move")).role, "editor");
  assert.equal((await refused(authorization.check(as("bob"), budget, "delete"))).code, "forbidden");
  assert.equal((await authorization.check(as("contributor"), budget, "edit")).role, "editor");
  assert.equal((await refused(authorization.check(as("contributor"), budget, "trash"))).code, "forbidden");
  assert.equal((await authorization.check(as("grace"), budget, "comment")).role, "commenter");
  assert.equal((await refused(authorization.check(as("grace"), budget, "edit"))).code, "forbidden");
  assert.equal((await refused(authorization.check(as("viewer"), budget, "comment"))).code, "forbidden");
  for (const action of ["copy", "duplicate", "print", "download", "export"] as const) {
    assert.match((await refused(authorization.check(as("grace"), budget, action))).message, /its project/);
    assert.equal((await refused(authorization.check(as("viewer"), budget, action))).code, "forbidden");
  }
  const explanation = await authorization.explain(as("grace"), budget);
  assert.deepEqual(explanation.sources, [{ via: "drive", on: "team", role: "commenter" }]);
  assert.equal(explanation.actions.download.limitedBy?.where, "team");
  assert.equal((await refused(authorization.grant(as("ada"), budget, { kind: "user", id: "outside" }, "viewer"))).code, "forbidden");
  await authorization.grant(as("ada"), budget, { kind: "user", id: "grace" }, "editor");
  assert.equal((await authorization.check(as("grace"), budget, "edit")).role, "editor");
  removed = true;
  assert.equal((await refused(authorization.check(as("grace"), budget, "read"))).code, "not_found");
  assert.deepEqual(await authorization.sharedWith(as("grace"), "drive.file"), []);
});

test("a team Drive can replace or revoke a creator's default manager grant (W15, DRV-02)", async () => {
  let creatorsManage = true;
  const authorization = setup({}, (id, context) => {
    if (id !== "plans" && id !== "budget") return;
    return {
      owner: "team", parents: id === "budget" ? ["plans"] : [],
      boundary: {
        id: "team", role: context.actor.id === "ada" ? "manager" : "editor", creatorsManage,
        creators: [{ resource: "plans", user: "grace", createdAt: 10 }],
      },
    };
  });
  const creator = { kind: "user", id: "grace" } as const;
  const plans = file("plans");
  const budget = file("budget");
  assert.equal((await authorization.check(as("grace"), budget, "manage_access")).role, "manager");
  assert.equal((await authorization.access(as("ada"), plans)).grants[0].role, "manager");
  creatorsManage = false;
  assert.equal((await refused(authorization.check(as("grace"), budget, "manage_access"))).code, "forbidden");
  creatorsManage = true;
  await authorization.grant(as("ada"), plans, creator, "editor");
  assert.equal((await authorization.check(as("grace"), budget, "edit")).role, "editor");
  assert.equal((await refused(authorization.check(as("grace"), plans, "manage_access"))).code, "forbidden");
  creatorsManage = false;
  await authorization.revoke(as("ada"), plans, creator);
  creatorsManage = true;
  assert.deepEqual((await authorization.access(as("ada"), plans)).grants, []);
  assert.equal((await authorization.check(as("grace"), budget, "edit")).role, "editor");
  assert.equal((await refused(authorization.check(as("grace"), budget, "manage_access"))).code, "forbidden");
});

test("a grant to a set of people a module keeps follows its membership, within the ceiling the module gives (decision 0026)", async () => {
  const authorization = setup();
  // A conversation of Bob and Hedy, a guest, whose policy lets guests read at most.
  const members = new Map([["bob", { id: "room-1" }], ["hedy", { id: "room-1", ceiling: "viewer" as Role }]]);
  authorization.registerSubjects!({
    kind: "chat.conversation",
    of: async (_workspace, user) => members.has(user) ? [members.get(user)!] : [],
    exists: async (_workspace, id) => id === "room-1",
  });
  assert.equal((await refused(authorization.grant(as("ada"), file("notes"), { kind: "chat.conversation", id: "room-9" }, "viewer"))).code, "invalid_input");
  await authorization.grant(as("ada"), file("notes"), { kind: "chat.conversation", id: "room-1" }, "editor");
  assert.equal((await authorization.check(as("bob"), file("notes"), "edit")).role, "editor");
  const guest = await authorization.check(as("hedy", "guest"), file("notes"), "read");
  assert.equal(guest.role, "viewer");
  assert.equal((await refused(authorization.check(as("hedy", "guest"), file("notes"), "edit"))).code, "forbidden");
  assert.deepEqual(await authorization.sharedWith(as("bob"), "drive.file"), ["notes"]);
  // Whoever leaves the conversation loses what it was given.
  members.delete("bob");
  assert.equal((await refused(authorization.check(as("bob"), file("notes"), "read"))).code, "not_found");
  assert.throws(() => authorization.registerSubjects!({ kind: "chat.conversation", of: async () => [], exists: async () => false }), /Two modules/);
});

test("a service account has what it was given by name and nothing else, whatever role its organization lets it hold (K6, AGF-031)", async () => {
  // "robot" is a service account of acme and in a group by mistake; "stranger" is nobody of the organization.
  const authorization = createAuthorization({
    repository: memoryAccess(), groupsOf: async (_workspace, user) => user === "robot" ? ["finance"] : [],
    isMember: async (_workspace, user) => !["stranger", "robot", "theirs"].includes(user), isServiceAccount: async (workspace, id) => workspace === "acme" && id === "robot",
    policy: async () => ({ floors: {}, shareWithMembers: true }), now: () => 1000,
  });
  authorization.register({ type: "drive.file", resolve: async (_workspace, ids) => new Map(ids.flatMap((id) => tree.has(id) ? [[id, tree.get(id)!] as const] : [])) });
  const robot = (role: WorkspaceRole = "guest"): ExecutionContext => ({ ...as("robot", role), actor: { id: "robot", name: "Invoices import", kind: "service" } });

  // A grant names it as it names a member; a service account of another organization, or nobody's, is not there to name.
  await authorization.grant(as("ada"), file("budget"), { kind: "user", id: "robot" }, "editor");
  assert.equal((await refused(authorization.grant(as("ada"), file("budget"), { kind: "user", id: "theirs" }, "viewer"))).code, "invalid_input");
  assert.equal((await refused(authorization.administerGrant(as("hedy", "admin"), file("notes"), { kind: "user", id: "stranger" }, "viewer"))).code, "invalid_input");
  assert.equal((await authorization.check(robot(), file("budget"), "edit")).role, "editor");
  assert.deepEqual(await refused(authorization.check(robot(), file("budget"), "manage_access")), { code: "forbidden", message: "Changing who has access needs a manager's access." });

  // What every member has, and what a group has, was not given to it by name: with a guest's standing, and equally
  // when its organization lets it administer.
  await authorization.grant(as("ada"), file("notes"), { kind: "members" }, "editor");
  await authorization.grant(as("ada"), file("archive"), { kind: "group", id: "finance" }, "viewer");
  for (const role of ["guest", "member", "admin"] as const) {
    assert.equal((await refused(authorization.check(robot(role), file("notes"), "read"))).code, "not_found", role);
    assert.equal((await refused(authorization.check(robot(role), file("archive"), "read"))).code, "not_found", role);
    assert.deepEqual(await authorization.sharedWith(robot(role), "drive.file"), ["budget"], role);
    assert.deepEqual([...(await authorization.reach(robot(role), "drive.file", tree)).keys()], ["budget"], role);
  }
  assert.equal((await authorization.check(as("grace"), file("notes"), "read")).role, "editor", "a member still has what every member has");

  // Its administrators see what it was given, by name and role; nobody else does, and the removals of default grants are not grants.
  await authorization.administerGrant(as("hedy", "admin"), file("plans"), { kind: "user", id: "robot" }, "viewer");
  assert.deepEqual(await authorization.grantedTo!(as("hedy", "admin"), { kind: "user", id: "robot" }),
    [{ type: "drive.file", id: "budget", role: "editor" }, { type: "drive.file", id: "plans", role: "viewer" }]);
  assert.equal((await refused(authorization.grantedTo!(as("ada"), { kind: "user", id: "robot" }))).code, "forbidden");
  assert.deepEqual(await authorization.grantedTo!({ ...as("hedy", "admin"), workspace: "other" }, { kind: "user", id: "robot" }), []);
});

/*
 * A person's Workspace Agent (WA1; WSA-002, WSA-065; decisions 0032 and 0042): decided as its person, never wider, then
 * cut to its rules; refused outright when it is not its person's, its person left, or nothing holds it to rules.
 */
test("a person's agent holds its person's access at most, cut to its rules, and nothing once its person leaves", async () => {
  const members = new Set(["ada", "bob", "grace"]);
  const accounts = new Map([["agent-bob", { person: "bob", active: true }], ["agent-ada", { person: "ada", active: true }]]);
  let drive: "off" | "read" | "change" = "change";
  const authorization = createAuthorization({
    repository: memoryAccess(), groupsOf: async (_workspace, user) => user === "bob" ? ["finance"] : [],
    isMember: async (_workspace, user) => members.has(user), policy: async () => ({ floors: {}, shareWithMembers: true }), now: () => 1000,
    agentAccount: async (_workspace, id) => accounts.get(id),
  });
  authorization.register({ type: "drive.file", async resolve(_workspace, ids) { return new Map(ids.filter((id) => tree.has(id)).map((id) => [id, tree.get(id)!])); } });
  let call = 0;
  // Each call is a request of its own: what an agent may do is read again for each.
  const agentOf = (person: string, agent = `agent-${person}`): ExecutionContext => ({ ...as(person), requestId: `call-${++call}`, actor: { id: person, name: person, kind: "person", agent: { id: agent, name: `Mochi · ${person}'s agent` } } });

  // Nothing holds agents to rules yet: an agent may do nothing, while its person may.
  await authorization.grant(as("ada"), file("budget"), { kind: "group", id: "finance" }, "editor");
  assert.equal((await authorization.check(as("bob"), file("budget"), "edit")).role, "editor");
  assert.equal((await refused(authorization.check(agentOf("bob"), file("budget"), "read"))).code, "forbidden");

  const asked: string[] = [];
  authorization.registerAgentLimits!({ async limit(context, module) { asked.push(`${context.actor.agent!.id}:${module}`); return { access: drive, rule: "copilot.agentAppDrive", level: drive === "change" ? "default" : "organization" }; } });
  assert.throws(() => authorization.registerAgentLimits!({ limit: async () => ({ access: "change" }) }), /Two modules/);
  // With every app open to it, the agent has exactly its person's access: an editor's, and no manager's.
  const reach = await authorization.check(agentOf("bob"), file("budget"), "edit");
  assert.deepEqual([reach.role, reach.capabilities.canEdit, reach.capabilities.canManageAccess], ["editor", true, false]);
  assert.equal((await refused(authorization.check(agentOf("bob"), file("notes"), "read"))).code, "not_found", "what its person cannot open, it cannot");
  assert.deepEqual(asked.slice(-1), ["agent-bob:drive"]);
  // An agent that is not the caller's, or is unknown, is refused, whatever the person may do.
  assert.match((await refused(authorization.check(agentOf("ada", "agent-bob"), file("budget"), "read"))).message, /does not act for you/);
  assert.match((await refused(authorization.check(agentOf("ada", "agent-nobody"), file("budget"), "read"))).message, /does not act for you/);
  // It never administers, even for an owner.
  assert.match((await refused(authorization.administer({ ...agentOf("ada"), role: "owner" }, file("budget")))).message, /does not administer/);

  // Read only in Drive: reading stays, changing and sharing go, with the rule and the level.
  drive = "read";
  assert.equal((await authorization.check(agentOf("bob"), file("budget"), "read")).capabilities.canEdit, false);
  const writing = await refused(authorization.check(agentOf("bob"), file("budget"), "edit"));
  assert.equal(writing.code, "forbidden");
  assert.match(writing.message, /may only read here, by copilot\.agentAppDrive, set by the organization/);
  assert.equal((await refused(authorization.grant(agentOf("ada"), file("budget"), { kind: "user", id: "grace" }, "viewer"))).code, "forbidden");
  assert.equal((await refused(authorization.revoke(agentOf("bob"), file("budget"), { kind: "group", id: "finance" }))).code, "forbidden");
  const explained = await authorization.explain(agentOf("bob"), file("budget"));
  assert.deepEqual(explained.actions.edit.limitedBy, { kind: "agent", rule: "copilot.agentAppDrive", level: "organization" });
  // The person themselves is not touched by their agent's rules.
  assert.equal((await authorization.check(as("bob"), file("budget"), "edit")).capabilities.canEdit, true);

  // Off: a list shows it nothing, and nothing is shared with it.
  drive = "off";
  assert.equal((await authorization.reach(agentOf("bob"), "drive.file", new Map([["budget", tree.get("budget")!]]))).size, 0);
  assert.deepEqual(await authorization.sharedWith(agentOf("bob"), "drive.file"), []);
  assert.equal((await refused(authorization.check(agentOf("bob"), file("budget"), "read"))).code, "forbidden");

  // Its person leaves the organization: the agent is refused at once, before any rule (WAT-09).
  drive = "change";
  members.delete("bob");
  assert.match((await refused(authorization.check(agentOf("bob"), file("budget"), "read"))).message, /suspended/);
  members.add("bob");
  accounts.set("agent-bob", { person: "bob", active: false });
  assert.match((await refused(authorization.check(agentOf("bob"), file("budget"), "read"))).message, /suspended/);
});

test("who gains by a move: those the new place gives a role or a higher one, the mover left out, told only to who may list access (issue #481)", async () => {
  const authorization = setup();
  const at = (parents: string[], boundary?: Placement["boundary"]): Placement => ({ owner: "ada", parents, ...(boundary ? { boundary } : {}) });
  // Ada's budget is in plans and shared with Grace as a viewer; Ada's archive gives Grace editor and Hedy viewer.
  await authorization.grant(as("ada"), file("budget"), { kind: "user", id: "grace" }, "viewer");
  await authorization.grant(as("ada"), file("archive"), { kind: "user", id: "hedy" }, "viewer");
  await authorization.grant(as("ada"), file("archive"), { kind: "user", id: "grace" }, "editor");
  const before = tree.get("budget")!;
  assert.deepEqual(await authorization.gains!(as("ada"), file("budget"), before, at(["archive"])), [
    { subject: { kind: "user", id: "grace" }, role: "editor", had: "viewer" },
    { subject: { kind: "user", id: "hedy" }, role: "viewer" },
  ]);
  // Back to where it is, or into a folder that gives nobody more, nobody gains.
  assert.deepEqual(await authorization.gains!(as("ada"), file("budget"), before, before), []);
  assert.deepEqual(await authorization.gains!(as("ada"), file("budget"), before, at([])), []);

  // A shared drive's members come with the drive: those who see the file already at that role gain nothing, and the
  // mover, a member as well, is not counted.
  const drive = (members: [string, Role][]) => ({ id: "drive", role: "manager" as const, members: async () => members.map(([id, role]) => ({ subject: { kind: "user" as const, id }, role })) });
  assert.deepEqual(await authorization.gains!(as("ada"), file("budget"), before, at(["drive"], drive([["ada", "manager"], ["grace", "viewer"], ["bob", "editor"]]))), [
    { subject: { kind: "user", id: "bob" }, role: "editor" },
  ]);
  // Out of a shared drive into the mover's own files, the mover becomes its owner and nobody else gains.
  assert.deepEqual(await authorization.gains!(as("ada"), file("budget"), at(["drive"], drive([["ada", "manager"], ["bob", "editor"]])), at([])), []);

  // Who may not list who has access where the file would go is told nothing of it.
  await authorization.setSetting(as("ada"), file("archive"), "collaborators.view", "manager", 0);
  await authorization.grant(as("ada"), file("plans"), { kind: "user", id: "grace" }, "editor");
  assert.equal((await refused(authorization.gains!(as("grace"), file("budget"), before, at(["archive"])))).code, "forbidden");
  assert.equal((await refused(authorization.gains!(as("stranger"), file("budget"), before, at(["archive"])))).code, "not_found");
});
