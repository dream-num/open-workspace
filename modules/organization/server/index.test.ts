import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import { createRegistry } from "@open-workspace/server-core/capabilities";
import { membershipsOf, organizationCapabilities } from "./index.ts";
import { memoryOrganization } from "./memory.ts";

/*
 * Organizations as people meet them: who is let in when they sign in (ID-02, ID-03, AT-03), memberships that are each
 * their own (AT-04), and what an organization's administrators may and may not do to its members (AUTH-01).
 */

const people = [
  { id: "u-ada", name: "Ada", email: "ada@example.com" },
  { id: "u-grace", name: "Grace", email: "grace@example.com" },
  { id: "u-mallory", name: "Mallory", email: "mallory@elsewhere.test" },
  { id: "u-eve", name: "Eve", email: "eve@example.com" },
];
const person = (id: string) => people.find((entry) => entry.id === id)!;

function setup(dns: Record<string, string[][]> = {}) {
  const repository = memoryOrganization(people, 1);
  const memberships = membershipsOf(repository);
  const registry = createRegistry({ checkOutputs: true });
  registry.register(organizationCapabilities(repository, { verifyDomain: async (domain) => dns[domain] ?? [] }));
  const as = (userId: string, workspace: string, role: WorkspaceRole, admin = false): ExecutionContext =>
    ({ workspace, role, actor: { id: userId, name: userId, kind: "person" }, scopes: admin ? ["read", "write", "admin"] : ["read", "write"], channel: "page", requestId: "r" });
  return { repository, memberships, registry, as };
}
const refusal = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { if (error instanceof WorkspaceError) return error.code; throw error; }
  assert.fail("it was not refused");
};
const admitted = (memberships: ReturnType<typeof membershipsOf>, id: string, emailVerified = true) =>
  memberships.admit({ user: person(id), emailVerified, administrator: id === "u-ada" }, 10);

test("the deployment's administrator owns the first organization, which lets in everyone the deployment lets sign in", async () => {
  const { memberships } = setup();
  await admitted(memberships, "u-grace", false);
  await admitted(memberships, "u-ada");
  assert.deepEqual(await memberships.of("u-ada"), [{ id: "default", name: "My organization", role: "owner" }]);
  assert.deepEqual(await memberships.of("u-grace"), [{ id: "default", name: "My organization", role: "member" }]);
});

test("a roster reads requested active organization roles in one query", async (context) => {
  const { memberships, registry, repository, as } = setup();
  for (const user of people) await admitted(memberships, user.id);
  const owner = as("u-ada", "default", "owner");
  await registry.execute("organization.member.update", { userId: "u-grace", state: "suspended" }, owner);
  await registry.execute("organization.member.update", { userId: "u-eve", role: "guest" }, owner);
  const read = context.mock.method(repository, "members");

  const roles = await memberships.roles?.("default", ["u-ada", "u-grace", "u-eve", "unknown"]);
  assert.deepEqual(roles && Object.fromEntries(roles), { "u-ada": "owner", "u-eve": "guest" });
  assert.equal(read.mock.callCount(), 1);
});

test("an organization made later lets in only whom it invites, by a verified address, or its verified domain (AT-03)", async () => {
  const dns: Record<string, string[][]> = {};
  const { memberships, registry, as } = setup(dns);
  await admitted(memberships, "u-ada");
  const made = await registry.execute("organization.organization.create", { name: "Studio" }, as("u-ada", "default", "owner", true)) as { id: string };
  const studio = (role: WorkspaceRole = "owner") => as("u-ada", made.id, role);
  // Signing in at the company's provider makes nobody a member.
  await admitted(memberships, "u-mallory");
  assert.deepEqual((await memberships.of("u-mallory")).map((entry) => entry.id), ["default"]);
  // An invitation admits the address it names once its person signs in with it verified, and only then.
  const invited = await registry.execute("organization.invitation.create", { email: "Grace@Example.com", role: "admin" }, studio()) as { id: string };
  await admitted(memberships, "u-grace", false);
  assert.ok(!(await memberships.of("u-grace")).some((entry) => entry.id === made.id), "an address that is not verified admits nobody");
  assert.deepEqual((await memberships.invitations({ user: person("u-grace"), emailVerified: true }, 10)).map((entry) => entry.id), [invited.id]);
  await admitted(memberships, "u-grace");
  assert.deepEqual((await memberships.of("u-grace")).find((entry) => entry.id === made.id), { id: made.id, name: "Studio", role: "admin" });
  assert.deepEqual(await registry.execute("organization.invitation.list", {}, studio()), [], "an invitation is used once");
  // A domain admits nobody until it is verified, and then only where the organization's policy lets it.
  const domain = await registry.execute("organization.domain.add", { domain: "example.com" }, studio()) as { verification: string; record: string };
  assert.equal(domain.record, `open-workspace-verification=${domain.verification}`);
  assert.equal(await refusal(registry.execute("organization.domain.verify", { domain: "example.com" }, studio())), "precondition_failed");
  // DNS hands a long TXT record back in pieces.
  dns["example.com"] = [["unrelated"], ["open-workspace-", `verification=${domain.verification}`]];
  assert.ok((await registry.execute("organization.domain.verify", { domain: "example.com" }, studio()) as { verifiedAt?: number }).verifiedAt);
  await admitted(memberships, "u-eve");
  assert.ok(!(await memberships.of("u-eve")).some((entry) => entry.id === made.id), "an organization that only invites lets nobody in by domain");
  await registry.execute("organization.organization.update", { joinPolicy: "domain" }, studio());
  await admitted(memberships, "u-eve");
  assert.deepEqual((await memberships.of("u-eve")).find((entry) => entry.id === made.id)?.role, "member");
  // Opening an organization to everyone is the deployment's decision.
  assert.equal(await refusal(registry.execute("organization.organization.update", { joinPolicy: "anyone" }, studio())), "forbidden");
  // Another organization of the deployment cannot claim the same domain.
  assert.equal(await refusal(registry.execute("organization.domain.add", { domain: "EXAMPLE.com" }, as("u-ada", "default", "owner"))), "conflict");
});

test("a membership is its own: suspended in one organization, untouched in another (AT-04)", async () => {
  const { memberships, registry, as } = setup();
  await admitted(memberships, "u-ada");
  await admitted(memberships, "u-grace");
  const made = await registry.execute("organization.organization.create", { name: "Studio" }, as("u-ada", "default", "owner", true)) as { id: string };
  await registry.execute("organization.invitation.create", { email: "grace@example.com" }, as("u-ada", made.id, "owner"));
  await admitted(memberships, "u-grace");
  await registry.execute("organization.member.update", { userId: "u-grace", state: "suspended" }, as("u-ada", made.id, "owner"));
  assert.deepEqual((await memberships.of("u-grace")).map((entry) => entry.id), ["default"]);
  await registry.execute("organization.member.update", { userId: "u-grace", state: "active" }, as("u-ada", made.id, "owner"));
  assert.deepEqual((await memberships.of("u-grace")).map((entry) => entry.id).sort(), ["default", made.id].sort());
});

test("administrators keep members within the rules: owners touch owners, and one owner stays (AUTH-01)", async () => {
  const { memberships, registry, as } = setup();
  await admitted(memberships, "u-ada");
  await admitted(memberships, "u-grace");
  await admitted(memberships, "u-eve");
  const owner = as("u-ada", "default", "owner");
  await registry.execute("organization.member.update", { userId: "u-grace", role: "admin" }, owner);
  const admin = as("u-grace", "default", "admin");
  // A member does not administer; a guest does not see the directory.
  assert.equal(await refusal(registry.execute("organization.member.update", { userId: "u-eve", role: "admin" }, as("u-eve", "default", "member"))), "forbidden");
  assert.equal(await refusal(registry.execute("organization.member.list", {}, as("u-eve", "default", "guest"))), "forbidden");
  assert.equal((await registry.execute("organization.member.list", {}, as("u-eve", "default", "member")) as unknown[]).length, 3);
  // An administrator who is not an owner cannot make or change owners.
  assert.equal(await refusal(registry.execute("organization.member.update", { userId: "u-eve", role: "owner" }, admin)), "forbidden");
  assert.equal(await refusal(registry.execute("organization.member.remove", { userId: "u-ada" }, admin)), "forbidden");
  assert.equal(await refusal(registry.execute("organization.invitation.create", { email: "new@example.com", role: "owner" }, admin)), "forbidden");
  await registry.execute("organization.member.update", { userId: "u-eve", role: "guest" }, admin);
  // The last owner stays one.
  assert.equal(await refusal(registry.execute("organization.member.update", { userId: "u-ada", role: "member" }, owner)), "conflict");
  assert.equal(await refusal(registry.execute("organization.member.remove", { userId: "u-ada" }, owner)), "conflict");
  await registry.execute("organization.member.update", { userId: "u-grace", role: "owner" }, owner);
  await registry.execute("organization.member.update", { userId: "u-ada", role: "member" }, owner);
  assert.deepEqual(await memberships.of("u-ada"), [{ id: "default", name: "My organization", role: "member" }]);
  assert.deepEqual(await registry.execute("organization.member.remove", { userId: "u-eve" }, as("u-grace", "default", "owner")), { removed: "u-eve" });
  assert.deepEqual(await memberships.of("u-eve"), []);
});

test("groups hold members and groups, and never come to hold themselves", async () => {
  const { memberships, registry, as, repository } = setup();
  await admitted(memberships, "u-ada");
  await admitted(memberships, "u-grace");
  const owner = as("u-ada", "default", "owner");
  const engineering = await registry.execute("organization.group.save", { name: "Engineering", email: "eng@example.com" }, owner) as { id: string };
  const everyone = await registry.execute("organization.group.save", { name: "Everyone" }, owner) as { id: string };
  await registry.execute("organization.group.add", { id: engineering.id, kind: "user", member: "u-grace" }, owner);
  await registry.execute("organization.group.add", { id: everyone.id, kind: "group", member: engineering.id }, owner);
  assert.equal(await refusal(registry.execute("organization.group.add", { id: engineering.id, kind: "group", member: everyone.id }, owner)), "conflict");
  assert.equal(await refusal(registry.execute("organization.group.add", { id: engineering.id, kind: "user", member: "u-mallory" }, owner)), "not_found");
  assert.deepEqual((await repository.groupsOf("default", "u-grace")).sort(), [engineering.id, everyone.id].sort());
  assert.deepEqual((await registry.execute("organization.group.list", {}, as("u-grace", "default", "member")) as { name: string; memberCount: number }[])
    .map((entry) => [entry.name, entry.memberCount]), [["Engineering", 1], ["Everyone", 1]]);
  await registry.execute("organization.group.delete", { id: everyone.id }, owner);
  assert.deepEqual(await repository.groupsOf("default", "u-grace"), [engineering.id]);
});

test("an invitation is answered only by the person at its verified address", async () => {
  const { memberships, registry, as } = setup();
  await admitted(memberships, "u-ada");
  const made = await registry.execute("organization.organization.create", { name: "Studio" }, as("u-ada", "default", "owner", true)) as { id: string };
  const invitation = await registry.execute("organization.invitation.create", { email: "grace@example.com" }, as("u-ada", made.id, "owner")) as { id: string };
  await assert.rejects(memberships.answer({ user: person("u-eve"), emailVerified: true }, invitation.id, true, 10), /not for your verified address/);
  await assert.rejects(memberships.answer({ user: person("u-grace"), emailVerified: false }, invitation.id, true, 10), /not for your verified address/);
  assert.deepEqual(await memberships.answer({ user: person("u-grace"), emailVerified: true }, invitation.id, true, 10), { id: made.id, name: "Studio", role: "member" });
  await assert.rejects(memberships.answer({ user: person("u-grace"), emailVerified: true }, invitation.id, true, 10), /expired/);
});

test("the organization's administrators make members administrators of a group, and of nothing else (W16)", async () => {
  const { memberships, registry, as } = setup();
  for (const user of people) await admitted(memberships, user.id);
  const owner = as("u-ada", "default", "owner");
  const sales = await registry.execute("organization.group.save", { name: "Sales" }, owner) as { id: string };
  const finance = await registry.execute("organization.group.save", { name: "Finance" }, owner) as { id: string };
  // Only the organization's administrators give the role, and only to its active members who are not guests.
  assert.equal(await refusal(registry.execute("organization.group.administrator.add", { id: sales.id, userId: "u-grace" }, as("u-grace", "default", "member"))), "forbidden");
  await registry.execute("organization.member.update", { userId: "u-eve", role: "guest" }, owner);
  assert.equal(await refusal(registry.execute("organization.group.administrator.add", { id: sales.id, userId: "u-eve" }, owner)), "invalid_input");
  assert.equal(await refusal(registry.execute("organization.group.administrator.add", { id: sales.id, userId: "nobody" }, owner)), "not_found");
  assert.equal(await refusal(registry.execute("organization.group.administrator.add", { id: "no-such-group", userId: "u-grace" }, owner)), "not_found");
  const administrators = await registry.execute("organization.group.administrator.add", { id: sales.id, userId: "u-grace" }, owner) as { userId: string; grantedBy: string }[];
  assert.deepEqual(administrators.map(({ userId, grantedBy }) => [userId, grantedBy]), [["u-grace", "u-ada"]]);
  // Members see who administers a group; guests see nothing of the directory.
  assert.equal((await registry.execute("organization.group.administrators", { id: sales.id }, as("u-mallory", "default", "member")) as unknown[]).length, 1);
  assert.equal(await refusal(registry.execute("organization.group.administrators", { id: sales.id }, as("u-eve", "default", "guest"))), "forbidden");
  // Grace's session names the group she administers, and the port answers it for Admin; Finance is not hers.
  assert.deepEqual((await memberships.of("u-grace")).find((entry) => entry.id === "default")?.administers, [sales.id]);
  assert.deepEqual(await memberships.groupsAdministered?.("default", "u-grace"), [sales.id]);
  assert.equal(await memberships.hasGroup?.("default", finance.id), true);
  assert.equal(await memberships.hasGroup?.("default", "no-such-group"), false);
  // Administering a group gives no administration of the organization.
  assert.equal(await refusal(registry.execute("organization.group.add", { id: sales.id, kind: "user", member: "u-mallory" }, as("u-grace", "default", "member"))), "forbidden");
  // Suspended, she administers nothing; removed from the organization, she is no longer the group's.
  await registry.execute("organization.member.update", { userId: "u-grace", state: "suspended" }, owner);
  assert.deepEqual(await memberships.groupsAdministered?.("default", "u-grace"), []);
  await registry.execute("organization.member.update", { userId: "u-grace", state: "active" }, owner);
  await registry.execute("organization.group.administrator.remove", { id: sales.id, userId: "u-grace" }, owner);
  assert.equal((await memberships.of("u-grace")).find((entry) => entry.id === "default")?.administers, undefined);
  await registry.execute("organization.group.administrator.add", { id: sales.id, userId: "u-grace" }, owner);
  await registry.execute("organization.member.remove", { userId: "u-grace" }, owner);
  assert.deepEqual(await registry.execute("organization.group.administrators", { id: sales.id }, owner), []);
});
