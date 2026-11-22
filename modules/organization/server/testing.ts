import assert from "node:assert/strict";
import { test } from "node:test";
import type { OrganizationRepository } from "./repository.ts";

/*
 * What every store of organizations must do, as tests. Each database's implementation runs them
 * (platform/database). `make` hands over a store whose database knows the people `people` names, with no member yet
 * in any organization but the first one the database starts with.
 */
const plain = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));

export function organizationRepositoryContract(name: string, make: (people: { id: string; name: string; email?: string }[]) => OrganizationRepository | Promise<OrganizationRepository>) {
  const people = [
    { id: "u-ada", name: "Ada", email: "ada@example.com" },
    { id: "u-grace", name: "Grace", email: "grace@example.com" },
    { id: "u-eve", name: "Eve" },
  ];

  test(`${name}: a deployment starts with its first organization, open to everyone it lets sign in`, async () => {
    const store = await make(people);
    const first = await store.organization("default");
    assert.equal(first?.joinPolicy, "anyone");
    assert.deepEqual(await store.openOrganizations(), ["default"]);
    await store.putOrganization({ id: "w-2", name: "Second", joinPolicy: "invitation", createdAt: 5, createdBy: "u-ada" });
    assert.deepEqual((await store.organizations()).map((entry) => `${entry.id}:${entry.members}`).sort(), ["default:0", "w-2:0"]);
    await store.rename("w-2", "Renamed");
    await store.setJoinPolicy("w-2", "domain");
    assert.deepEqual(plain(await store.organization("w-2")), { id: "w-2", name: "Renamed", joinPolicy: "domain", createdAt: 5 });
  });

  test(`${name}: a person's memberships are each their own, with a role and a state`, async () => {
    const store = await make(people);
    await store.putOrganization({ id: "w-2", name: "Second", joinPolicy: "invitation", createdAt: 5, createdBy: "u-ada" });
    await store.putMember("default", "u-ada", "owner", "active", "first", 10);
    await store.putMember("w-2", "u-ada", "member", "active", "invitation", 20);
    await store.putMember("default", "u-grace", "member", "active", "open", 15);
    assert.deepEqual(plain(await store.membershipsOf("u-ada")), [
      { workspace: "default", name: "My organization", role: "owner", state: "active" },
      { workspace: "w-2", name: "Second", role: "member", state: "active" },
    ]);
    // Suspended in one organization, untouched in the other (AT-04); the date they joined stays.
    await store.putMember("w-2", "u-ada", "member", "suspended", "ignored", 99);
    assert.deepEqual(plain(await store.member("w-2", "u-ada")), { userId: "u-ada", name: "Ada", email: "ada@example.com", role: "member", state: "suspended", source: "invitation", joinedAt: 20 });
    assert.equal((await store.member("default", "u-ada"))?.state, "active");
    assert.deepEqual((await store.members("default")).map((member) => member.name), ["Ada", "Grace"]);
    assert.equal(await store.owners("default"), 1);
    await store.removeMember("default", "u-grace");
    assert.equal(await store.member("default", "u-grace"), undefined);
  });

  test(`${name}: an invitation is to one address in one organization, and is renewed rather than repeated`, async () => {
    const store = await make(people);
    await store.putInvitation({ id: "i-1", workspace: "default", email: "New@Example.com", role: "member", invitedBy: "u-ada", createdAt: 1, expiresAt: 100 });
    await store.putInvitation({ id: "i-2", workspace: "default", email: "new@example.com", role: "admin", invitedBy: "u-ada", createdAt: 2, expiresAt: 200 });
    assert.deepEqual((await store.invitations("default")).map((entry) => [entry.id, entry.email, entry.role]), [["i-2", "new@example.com", "admin"]]);
    assert.deepEqual(plain(await store.invitationsFor("NEW@example.com", 150)), [{
      id: "i-2", workspace: "default", email: "new@example.com", role: "admin", invitedBy: "u-ada", createdAt: 2, expiresAt: 200,
      workspaceName: "My organization", invitedByName: "Ada",
    }]);
    assert.deepEqual(await store.invitationsFor("new@example.com", 200), [], "an invitation has ended at its expiry");
    await store.removeInvitation("i-2");
    assert.equal(await store.invitation("i-2"), undefined);
  });

  test(`${name}: a domain is one organization's`, async () => {
    const store = await make(people);
    await store.putOrganization({ id: "w-2", name: "Second", joinPolicy: "invitation", createdAt: 5, createdBy: "u-ada" });
    await store.putDomain({ domain: "Example.com", workspace: "default", verification: "t1", addedAt: 3 });
    await store.putDomain({ domain: "example.com", workspace: "w-2", verification: "stolen", verifiedAt: 4, addedAt: 4 });
    assert.deepEqual(plain(await store.domain("example.com")), { domain: "example.com", workspace: "default", verification: "t1", addedAt: 3 });
    await store.putDomain({ domain: "example.com", workspace: "default", verification: "t1", verifiedAt: 9, addedAt: 3 });
    assert.equal((await store.domains("default"))[0].verifiedAt, 9);
    assert.deepEqual(await store.domains("w-2"), []);
    await store.removeDomain("EXAMPLE.com");
    assert.equal(await store.domain("example.com"), undefined);
  });

  test(`${name}: groups hold people and groups, and a person is in every group above theirs`, async () => {
    const store = await make(people);
    await store.putMember("default", "u-ada", "owner", "active", "first", 1);
    await store.putMember("default", "u-grace", "member", "active", "open", 2);
    for (const [id, title] of [["g-eng", "Engineering"], ["g-all", "Everyone"], ["g-ops", "Operations"]]) {
      await store.putGroup({ id, workspace: "default", name: title, createdAt: 1 });
    }
    await store.addGroupMember("default", "g-eng", "user", "u-ada");
    await store.addGroupMember("default", "g-eng", "user", "u-ada");
    await store.addGroupMember("default", "g-all", "group", "g-eng");
    await store.addGroupMember("default", "g-ops", "user", "u-grace");
    // A circle ends rather than going round.
    await store.addGroupMember("default", "g-eng", "group", "g-all");
    assert.deepEqual(await store.groupsOf("default", "u-ada"), ["g-all", "g-eng"]);
    assert.deepEqual(await store.groupsOf("default", "u-grace"), ["g-ops"]);
    assert.deepEqual(await store.groupsHolding("default", "g-eng"), ["g-all", "g-eng"]);
    assert.deepEqual(plain(await store.groupMembers("default", "g-eng")), [
      { kind: "user", id: "u-ada", name: "Ada", email: "ada@example.com" },
      { kind: "group", id: "g-all", name: "Everyone" },
    ]);
    assert.deepEqual((await store.groups("default")).map((entry) => [entry.name, entry.memberCount]), [["Engineering", 2], ["Everyone", 1], ["Operations", 1]]);
    await store.removeGroupMember("default", "g-eng", "group", "g-all");
    await store.removeGroup("default", "g-all");
    assert.deepEqual(await store.groupsOf("default", "u-ada"), ["g-eng"]);
    assert.equal(await store.group("default", "g-all"), undefined);
  });

  test(`${name}: a group's administrators go with the group and with their membership (W16)`, async () => {
    const store = await make(people);
    await store.putOrganization({ id: "w-2", name: "Second", joinPolicy: "invitation", createdAt: 5, createdBy: "u-ada" });
    await store.putMember("default", "u-grace", "member", "active", "open", 2);
    await store.putMember("default", "u-eve", "member", "active", "open", 3);
    await store.putMember("w-2", "u-grace", "member", "active", "invitation", 4);
    await store.putGroup({ id: "g-sales", workspace: "default", name: "Sales", createdAt: 1 });
    await store.putGroup({ id: "g-ops", workspace: "default", name: "Operations", createdAt: 1 });
    await store.putGroup({ id: "g-other", workspace: "w-2", name: "Elsewhere", createdAt: 1 });
    await store.putGroupAdministrator("default", "g-sales", "u-grace", "u-ada", 10);
    await store.putGroupAdministrator("default", "g-sales", "u-grace", "u-ada", 99);
    await store.putGroupAdministrator("default", "g-sales", "u-eve", "u-ada", 11);
    await store.putGroupAdministrator("default", "g-ops", "u-grace", "u-ada", 12);
    await store.putGroupAdministrator("w-2", "g-other", "u-grace", "u-ada", 13);
    // A group of another organization is not administered from this one.
    await store.putGroupAdministrator("default", "g-other", "u-eve", "u-ada", 14);
    assert.deepEqual(plain(await store.groupAdministrators("default", "g-sales")), [
      { group: "g-sales", userId: "u-eve", name: "Eve", grantedBy: "u-ada", grantedAt: 11 },
      { group: "g-sales", userId: "u-grace", name: "Grace", email: "grace@example.com", grantedBy: "u-ada", grantedAt: 10 },
    ]);
    assert.deepEqual(plain(await store.administeredBy("u-grace")), [
      { workspace: "default", group: "g-ops" }, { workspace: "default", group: "g-sales" }, { workspace: "w-2", group: "g-other" },
    ]);
    assert.deepEqual(plain(await store.administeredBy("u-eve")), [{ workspace: "default", group: "g-sales" }]);
    await store.removeGroupAdministrator("default", "g-sales", "u-eve");
    await store.removeGroup("default", "g-ops");
    await store.removeMember("w-2", "u-grace");
    assert.deepEqual(plain(await store.administeredBy("u-grace")), [{ workspace: "default", group: "g-sales" }]);
    assert.deepEqual(await store.administeredBy("u-eve"), []);
  });

  test(`${name}: whom a person worked with lately comes back the newest first (PE1)`, async () => {
    const store = await make(people);
    await store.putOrganization({ id: "w-2", name: "Second", joinPolicy: "invitation", createdAt: 5, createdBy: "u-ada" });
    await store.touch("default", "u-ada", [{ kind: "person", id: "u-grace" }, { kind: "group", id: "g-sales" }], 10);
    await store.touch("default", "u-ada", [{ kind: "person", id: "u-eve" }], 20);
    // An older touch leaves the newer as it is; touching oneself is not working with someone.
    await store.touch("default", "u-ada", [{ kind: "person", id: "u-eve" }, { kind: "person", id: "u-ada" }], 5);
    await store.touch("default", "u-ada", [{ kind: "person", id: "u-grace" }], 30);
    await store.touch("w-2", "u-ada", [{ kind: "person", id: "u-eve" }], 40);
    assert.deepEqual(plain(await store.recent("default", "u-ada", 10)), [
      { kind: "person", id: "u-grace", at: 30 }, { kind: "person", id: "u-eve", at: 20 }, { kind: "group", id: "g-sales", at: 10 },
    ]);
    assert.deepEqual(plain(await store.recent("default", "u-ada", 1)), [{ kind: "person", id: "u-grace", at: 30 }]);
    assert.deepEqual(await store.recent("default", "u-grace", 10), []);
  });

  test(`${name}: a change made atomically is kept whole or not at all`, async () => {
    const store = await make(people);
    await assert.rejects(store.atomically(async (inside) => {
      await inside.putMember("default", "u-ada", "owner", "active", "first", 1);
      throw new Error("changed my mind");
    }), /changed my mind/);
    assert.equal(await store.member("default", "u-ada"), undefined);
  });
}
