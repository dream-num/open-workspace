import assert from "node:assert/strict";
import { test } from "node:test";
import { peopleDirectory } from "./people.ts";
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

  test(`${name}: directory candidates preserve localized matches, initials, emails and ranking`, async () => {
    const store = await make([...people, { id: "u-jose", name: "José" }, { id: "u-wang", name: "王小明" }]);
    for (const id of ["u-ada", "u-grace", "u-eve", "u-jose", "u-wang"]) await store.putMember("default", id, "member", "active", "test", 1);
    await store.setReading("default", "u-wang", "Wang Xiao Ming");
    const directory = peopleDirectory(store, { places: () => [], agents: () => [] });
    for (const [query, id] of [["jose", "u-jose"], ["王", "u-wang"], ["wxm", "u-wang"], ["wangx", "u-wang"], ["grace@exam", "u-grace"]]) {
      const page = await directory.search({ query, kinds: ["person"], limit: 1 }, {
        workspace: "default", role: "member", actor: { kind: "person", id: "u-ada", name: "Ada" }, scopes: ["read"], channel: "page", requestId: "directory",
      });
      assert.deepEqual(page.results.map(entry => entry.id), [id], query);
    }
  });

  test(`${name}: active role ids respect membership, department state and organization boundaries`, async () => {
    const store = await make(people);
    await store.putMember("default", "u-ada", "member", "active", "test", 1);
    await store.createDepartment({ id: "sales", workspaceId: "default", parentId: null, name: "Sales", sortOrder: 0, path: "/sales", state: "active", createdAt: 1, updatedAt: 1, version: 1 });
    const fields = { workspaceId: "default", createdAt: 1, updatedAt: 1, createdBy: "u-ada" };
    for (const id of ["root", "regional"]) {
      await store.createOrgRole({ ...fields, id, name: id, description: "", version: 1 });
      await store.putOrgRoleHolder({ ...fields, id, roleId: id, userId: "u-ada", departmentId: "sales", scope: "department_only" });
    }
    await store.putOrgRoleHolder({ ...fields, id: "both", roleId: "root", userId: "u-ada", departmentId: null, scope: "department_and_below" });
    const read = () => store.activeOrgRoleIds("default", "u-ada");
    assert.deepEqual(await read(), ["regional", "root"]);
    assert.deepEqual(await store.activeOrgRoleIds("elsewhere", "u-ada"), []);
    assert.deepEqual(await store.activeOrgRoleIds("default", "u-grace"), []);
    await store.updateDepartment("default", "sales", { name: "Sales", sortOrder: 0, state: "archived", updatedAt: 2, version: 2 });
    assert.deepEqual(await read(), ["root"]);
    await store.putMember("default", "u-ada", "guest", "active", "test", 3);
    assert.deepEqual(await read(), []);
    await store.putMember("default", "u-ada", "member", "suspended", "test", 4);
    assert.deepEqual(await read(), []);
  });

  test(`${name}: delegated admin scopes are stored per organization and removed with member or group deletion`, async () => {
    const store = await make(people);
    await store.putMember("default", "u-ada", "owner", "active", "test", 1);
    await store.putMember("default", "u-grace", "member", "active", "test", 1);
    await store.putGroup({ workspace: "default", id: "ops", name: "Ops", createdAt: 1 });
    await store.createDepartment({ id: "d-sales", workspaceId: "default", parentId: null, name: "Sales", sortOrder: 0, path: "/d-sales", state: "active", createdAt: 1, updatedAt: 1, version: 1 });
    await store.putAdminScope({
      id: "sc-1", workspaceId: "default", principalKind: "user", principalId: "u-grace", role: "department_admin",
      scopes: [{ departmentId: "d-sales", includeDescendants: true }], privileges: ["departments.manage", "settings.department"],
      createdAt: 10, createdBy: "u-ada", updatedAt: 10, version: 1,
    });
    await store.putAdminScope({
      id: "sc-2", workspaceId: "default", principalKind: "group", principalId: "ops", role: "department_admin",
      scopes: [{ departmentId: "d-sales", includeDescendants: false }], privileges: ["reports.read"],
      createdAt: 11, createdBy: "u-ada", updatedAt: 11, version: 1,
    });
    const list = await store.adminScopes("default");
    assert.equal(list.length, 2);
    assert.equal(list[0].principalName, "Grace");
    assert.equal(list[1].principalName, "Ops");
    assert.deepEqual((await store.adminScope("default", "sc-1"))?.privileges, ["departments.manage", "settings.department"]);
    assert.equal(await store.removeAdminScope("elsewhere", "sc-1"), false);
    assert.equal(await store.removeAdminScope("default", "sc-1"), true);
    assert.equal(await store.adminScope("default", "sc-1"), undefined);
    await store.removeGroup("default", "ops");
    assert.equal((await store.adminScopes("default")).length, 0);
  });

  test(`${name}: a member's reading is kept with their membership in one organization, and removed again`, async () => {
    const store = await make(people);
    await store.putOrganization({ id: "w-2", name: "Second", joinPolicy: "invitation", createdAt: 5, createdBy: "u-ada" });
    await store.putMember("default", "u-ada", "member", "active", "test", 1);
    await store.putMember("w-2", "u-ada", "member", "active", "test", 2);
    assert.equal(await store.setReading("default", "u-ada", "Ai Da"), true);
    assert.equal(await store.setReading("default", "u-eve", "Yi Fu"), false, "nobody who is not a member gets a reading");
    assert.equal((await store.member("default", "u-ada"))?.reading, "Ai Da");
    assert.equal((await store.member("w-2", "u-ada"))?.reading, undefined, "each organization keeps its own");
    assert.deepEqual((await store.members("default", ["u-ada"])).map((entry) => entry.reading), ["Ai Da"]);
    // Changing the role keeps the reading; it goes only when removed.
    await store.putMember("default", "u-ada", "admin", "active", "test", 3);
    assert.equal((await store.member("default", "u-ada"))?.reading, "Ai Da");
    assert.equal(await store.setReading("default", "u-ada", undefined), true);
    assert.equal("reading" in plain(await store.member("default", "u-ada")), false);
  });

  test(`${name}: a deployment starts with its first organization, open to everyone it lets sign in`, async () => {
    const store = await make(people);
    const first = await store.organization("default");
    assert.equal(first?.joinPolicy, "anyone");
    assert.deepEqual(await store.openOrganizations(), ["default"]);
    await store.putOrganization({ id: "w-2", name: "Second", joinPolicy: "invitation", createdAt: 5, createdBy: "u-ada" });
    assert.deepEqual((await store.organizations()).map((entry) => `${entry.id}:${entry.members}`).sort(), ["default:0", "w-2:0"]);
    await store.rename("w-2", "Renamed");
    await store.setJoinPolicy("w-2", "domain");
    assert.deepEqual(plain(await store.organization("w-2")), { id: "w-2", name: "Renamed", joinPolicy: "domain", createdAt: 5, groupMembers: "organization" });
    // Who sees a group's members is each organization's own (PE2).
    await store.setGroupMembers("w-2", "members");
    assert.equal((await store.organization("w-2"))?.groupMembers, "members");
    assert.equal((await store.organization("default"))?.groupMembers, "organization");
    assert.deepEqual((await store.organizations()).map((entry) => `${entry.id}:${entry.groupMembers}`).sort(), ["default:organization", "w-2:members"]);
    await store.setGroupMembers("w-2", "organization");
    assert.equal((await store.organization("w-2"))?.groupMembers, "organization");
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
    const roster = ["u-grace", "u-ada", "missing", "u-ada"];
    const active = await store.activeRoles("default", roster);
    assert.equal(active.length, 2);
    assert.deepEqual(new Map(active.map(({ userId, role }) => [userId, role])),
      new Map([["u-ada", "owner"], ["u-grace", "member"]]));
    assert.deepEqual(await store.activeRoles("w-2", roster), []);
    const [ownerRoles, otherRoles, suspended] = await Promise.all([
      store.activeRoles("default", ["u-ada", "u-ada"]),
      store.activeRoles("default", ["missing", "u-grace"]),
      store.activeRoles("w-2", ["u-ada"]),
    ]);
    assert.deepEqual(ownerRoles, [{ userId: "u-ada", role: "owner" }]);
    assert.deepEqual(otherRoles, [{ userId: "u-grace", role: "member" }]);
    assert.deepEqual(suspended, []);
    assert.deepEqual(await store.activeRoles("default", []), []);
    assert.deepEqual((await store.members("default")).map((member) => member.name), ["Ada", "Grace"]);
    assert.deepEqual((await store.members("default", ["u-grace", "absent", "u-grace"])).map(({ name }) => name), ["Grace"]);
    assert.deepEqual(await store.members("default", []), []);
    assert.deepEqual((await store.members("w-2", ["u-grace", "u-ada"])).map(({ userId, state }) => [userId, state]), [["u-ada", "suspended"]]);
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

  test(`${name}: an invitation's link is taken once, and renewing the invitation takes the link away (K7)`, async () => {
    const store = await make(people);
    await store.putInvitation({ id: "i-1", workspace: "default", email: "bob@example.com", role: "member", invitedBy: "u-ada", createdAt: 1, expiresAt: 100 });
    await store.setInvitationLink("i-1", "h-1");
    assert.deepEqual(plain(await store.invitationByLink("h-1", 50)), {
      id: "i-1", workspace: "default", email: "bob@example.com", role: "member", invitedBy: "u-ada", createdAt: 1, expiresAt: 100, workspaceName: "My organization", invitedByName: "Ada",
    });
    assert.equal(await store.invitationByLink("h-1", 100), undefined, "a link ends with its invitation");
    assert.equal(await store.invitationByLink("h-other", 50), undefined);
    const taken = await Promise.all([store.takeInvitationByLink("h-1", 50), store.takeInvitationByLink("h-1", 50)]);
    assert.deepEqual(taken.filter(Boolean).map((entry) => entry!.id), ["i-1"]);
    assert.equal(await store.invitation("i-1"), undefined);

    await store.putInvitation({ id: "i-2", workspace: "default", email: "grace@example.com", role: "member", invitedBy: "u-ada", createdAt: 1, expiresAt: 100 });
    await store.setInvitationLink("i-2", "h-2");
    await store.putInvitation({ id: "i-3", workspace: "default", email: "grace@example.com", role: "admin", invitedBy: "u-ada", createdAt: 2, expiresAt: 200 });
    assert.equal(await store.invitationByLink("h-2", 50), undefined, "the renewed invitation has no link until it is given one");
    assert.equal((await store.invitation("i-3"))?.role, "admin");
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

  test(`${name}: trusted partner domains are scoped per organization and normalized`, async () => {
    const store = await make(people);
    await store.putOrganization({ id: "w-2", name: "Second", joinPolicy: "invitation", createdAt: 5, createdBy: "u-ada" });
    await store.putTrustedDomain("default", { domain: "Partner.Example", note: "Design studio", addedBy: "u-ada", addedAt: 10 });
    await store.putTrustedDomain("default", { domain: "alpha.example", addedBy: "u-ada", addedAt: 11 });
    await store.putTrustedDomain("w-2", { domain: "partner.example", note: "Other org", addedBy: "u-ada", addedAt: 12 });
    assert.deepEqual(plain(await store.trustedDomains("default")), [
      { domain: "alpha.example", addedBy: "u-ada", addedAt: 11 },
      { domain: "partner.example", note: "Design studio", addedBy: "u-ada", addedAt: 10 },
    ]);
    assert.deepEqual(plain(await store.trustedDomain("w-2", "PARTNER.EXAMPLE")), {
      domain: "partner.example", note: "Other org", addedBy: "u-ada", addedAt: 12,
    });
    await store.putTrustedDomain("default", { domain: "partner.example", note: "Updated", addedBy: "u-grace", addedAt: 20 });
    assert.deepEqual(plain(await store.trustedDomain("default", "partner.example")), {
      domain: "partner.example", note: "Updated", addedBy: "u-grace", addedAt: 20,
    });
    assert.equal(await store.removeTrustedDomain("default", "PARTNER.EXAMPLE"), true);
    assert.equal(await store.removeTrustedDomain("default", "partner.example"), false);
    assert.equal(await store.trustedDomain("default", "partner.example"), undefined);
    assert.ok(await store.trustedDomain("w-2", "partner.example"), "removing from one org leaves another org untouched");
  });

  test(`${name}: groups hold people and groups, and a person is in every group above theirs`, async () => {
    const store = await make(people);
    await store.putMember("default", "u-ada", "owner", "active", "first", 1);
    await store.putMember("default", "u-grace", "member", "active", "open", 2);
    for (const [id, title] of [["g-eng", "Engineering"], ["g-all", "Everyone"], ["g-ops", "Operations"]]) {
      await store.putGroup({ id, workspace: "default", name: title, createdAt: 1 });
    }
    await store.setGroupAvatar("default", "g-eng", "thumbnail");
    await store.setGroupAvatar("other", "g-eng", "other");
    assert.deepEqual([...(await store.groupAvatars("default", ["g-eng", "g-all"]))], [["g-eng", "thumbnail"]]);
    assert.equal((await store.groupAvatars("other", ["g-eng"])).size, 0);
    await store.setGroupAvatar("default", "g-eng", null);
    assert.equal((await store.groupAvatars("default", ["g-eng"])).size, 0);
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
    assert.deepEqual((await store.groups("default", ["g-ops", "g-eng", "g-eng", "absent"])).map((entry) => [entry.name, entry.memberCount]), [["Engineering", 2], ["Operations", 1]]);
    assert.deepEqual(await store.groups("default", []), []);
    assert.deepEqual(await store.groups("other", ["g-eng"]), []);
    await store.removeGroupMember("default", "g-eng", "group", "g-all");
    await store.removeGroup("default", "g-all");
    assert.deepEqual(await store.groupsOf("default", "u-ada"), ["g-eng"]);
    assert.equal(await store.group("default", "g-all"), undefined);
  });

  test(`${name}: departments support trees, subtree path rewrites, heads, primary/secondary membership and profile fields`, async () => {
    const store = await make(people);
    await store.putMember("default", "u-ada", "owner", "active", "first", 1);
    await store.putMember("default", "u-grace", "member", "active", "open", 2);
    await store.putMember("default", "u-eve", "member", "active", "open", 3);

    await store.createDepartment({ id: "d-eng", workspaceId: "default", parentId: null, name: "Engineering", code: "ENG", sortOrder: 0, path: "/d-eng", state: "active", createdAt: 10, updatedAt: 10, version: 1 });
    await store.createDepartment({ id: "d-plat", workspaceId: "default", parentId: "d-eng", name: "Platform", sortOrder: 0, path: "/d-eng/d-plat", state: "active", createdAt: 11, updatedAt: 11, version: 1 });
    await store.createDepartment({ id: "d-core", workspaceId: "default", parentId: "d-plat", name: "Core", sortOrder: 0, path: "/d-eng/d-plat/d-core", state: "active", createdAt: 12, updatedAt: 12, version: 1 });
    await store.createDepartment({ id: "d-sales", workspaceId: "default", parentId: null, name: "Sales", code: "SLS", sortOrder: 1, path: "/d-sales", state: "active", createdAt: 13, updatedAt: 13, version: 1 });

    await store.setDepartmentHeads("default", "d-eng", ["u-ada", "u-grace"]);
    assert.deepEqual((await store.departmentHeads("default", "d-eng")).map((h) => [h.memberId, h.sortOrder]), [["u-ada", 0], ["u-grace", 1]]);

    await store.setMemberDepartments("default", "u-grace", "d-core", ["d-sales"], 20);
    await store.setMemberDepartments("default", "u-ada", "d-eng", [], 20);
    assert.deepEqual(await store.memberDepartments("default", "u-grace"), { primaryDepartmentId: "d-core", secondaryDepartmentIds: ["d-sales"] });
    assert.equal(await store.departmentMemberCount("default", "d-core"), 1);

    // Subtree vs direct members
    assert.deepEqual(await store.departmentMembers("default", "unknown", false), []);
    assert.deepEqual(await store.departmentMembers("default", "unknown", true), []);
    assert.deepEqual((await store.departmentMembers("default", "d-eng", false)).map((m) => m.memberId), ["u-ada"]);
    assert.deepEqual((await store.departmentMembers("default", "d-eng", true)).map((m) => m.memberId), ["u-ada", "u-grace"]);
    assert.deepEqual((await store.departmentMembers("default", "d-sales", false)).map((m) => [m.memberId, m.isPrimary]), [["u-grace", false]]);

    // Move subtree /d-eng/d-plat under /d-sales
    const moved = await store.atomically((tx) => tx.moveDepartmentSubtree("default", "d-plat", "d-sales", 0, "/d-eng/d-plat", "/d-sales/d-plat", 30));
    assert.deepEqual(moved, ["d-plat", "d-core"]);
    assert.equal((await store.department("default", "d-plat"))?.path, "/d-sales/d-plat");
    assert.equal((await store.department("default", "d-core"))?.path, "/d-sales/d-plat/d-core");
    assert.deepEqual((await store.departmentMembers("default", "d-eng", true)).map((m) => m.memberId), ["u-ada"]);
    assert.deepEqual((await store.departmentMembers("default", "d-sales", true)).map((m) => m.memberId), ["u-grace"]);

    // Profile fields and clearing manager on removal
    assert.equal(await store.updateMemberProfile("default", "u-grace", { title: "Staff Engineer", managerId: "u-ada", employeeId: "E-10", costCenter: "CC-1" }), true);
    assert.equal(await store.updateMemberProfile("default", "u-eve", { managerId: "u-grace" }), true);
    assert.deepEqual((await store.reportIds("default", "u-ada")).sort(), ["u-eve", "u-grace"]);
    assert.deepEqual(await store.reportIds("w-2", "u-ada"), []);
    await store.updateMemberProfile("default", "u-ada", { managerId: "u-eve" });
    assert.deepEqual((await store.reportIds("default", "u-ada")).sort(), ["u-eve", "u-grace"]);
    await store.updateMemberProfile("default", "u-ada", { managerId: null });
    await store.putMember("default", "u-grace", "member", "suspended", "open", 2);
    assert.deepEqual(await store.reportIds("default", "u-ada"), []);
    await store.putMember("default", "u-grace", "member", "active", "open", 2);
    const grace = await store.member("default", "u-grace");
    assert.equal(grace?.title, "Staff Engineer");
    assert.equal(grace?.managerId, "u-ada");
    assert.equal(grace?.employeeId, "E-10");
    assert.equal(grace?.costCenter, "CC-1");

    await store.removeMember("default", "u-grace");
    assert.equal((await store.member("default", "u-eve"))?.managerId, undefined);
    assert.equal(await store.departmentMemberCount("default", "d-core"), 0);
  });

  test(`${name}: department path prefix queries stay strictly within the subtree across punctuation boundaries`, async () => {
    const store = await make(people);
    await store.putMember("default", "u-ada", "owner", "active", "first", 1);
    await store.putMember("default", "u-grace", "member", "active", "open", 2);
    await store.putMember("default", "u-eve", "member", "active", "open", 3);

    await store.createDepartment({ id: "d-a", workspaceId: "default", parentId: null, name: "Alpha", sortOrder: 0, path: "/d-a", state: "active", createdAt: 10, updatedAt: 10, version: 1 });
    await store.createDepartment({ id: "d-child", workspaceId: "default", parentId: "d-a", name: "Child", sortOrder: 0, path: "/d-a/d-child", state: "active", createdAt: 11, updatedAt: 11, version: 1 });
    await store.createDepartment({ id: "d-ab", workspaceId: "default", parentId: null, name: "Alpha B", sortOrder: 1, path: "/d-ab", state: "active", createdAt: 12, updatedAt: 12, version: 1 });
    await store.createDepartment({ id: "d-a-0", workspaceId: "default", parentId: null, name: "Alpha Dash Zero", sortOrder: 2, path: "/d-a-0", state: "active", createdAt: 13, updatedAt: 13, version: 1 });
    await store.createDepartment({ id: "d-a0", workspaceId: "default", parentId: null, name: "Alpha Zero", sortOrder: 3, path: "/d-a0", state: "active", createdAt: 14, updatedAt: 14, version: 1 });

    await store.setMemberDepartments("default", "u-ada", "d-child", [], 20);
    await store.setMemberDepartments("default", "u-grace", "d-a-0", ["d-ab"], 20);
    await store.setMemberDepartments("default", "u-eve", "d-a0", [], 20);

    assert.deepEqual((await store.departmentSubtree("default", "/d-a")).map((d) => d.id), ["d-a", "d-child"]);
    assert.deepEqual((await store.departmentMembers("default", "d-a", true)).map((m) => m.memberId), ["u-ada"]);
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
