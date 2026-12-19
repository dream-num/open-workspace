import assert from "node:assert/strict";
import { test } from "node:test";
import { toolName } from "@open-workspace/core/capability";
import type { SharedAgents, SharedAgentUpdate } from "@open-workspace/core/service-account";
import { accountsServerOn, type Headers } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: shared agents use scoped administrators, revocable direct grants and member handover`, async t => {
    const { capability, person, mcp, organization } = await accountsServerOn(t, engine);
    const admin = await person("ada", "owner");
    const lead = await person("lee", "member");
    const delegated = await person("dana", "member");
    const it = await person("ian", "member");
    const peer = await person("pat", "member");
    const guest = await person("visitor", "guest");
    await organization("outside", "Other");
    const outsider = await person("ollie", "owner", "outside");
    const ok = async <T>(name: string, input: object, who = admin) => {
      const answer = await capability(name, input, who);
      assert.equal(answer.status, 200, `${name}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const tool = async <T>(name: string, input: object, who: Headers) => {
      const { result, error } = (await mcp("tools/call", { name: toolName(name), arguments: input }, who)).body;
      assert.ok(result && !result.isError, JSON.stringify(error ?? result?.structuredContent));
      return (result.structuredContent ?? JSON.parse(result.content[0].text)) as T;
    };
    const list = (who = admin) => ok<SharedAgents>("identity.sharedagent.list", {}, who);
    const request = { name: "Expenses", purpose: "Check claims", responsible: "lee" };
    const change = (id: string, expectedVersion: number, patch: Partial<SharedAgentUpdate>, who = lead) =>
      ok("identity.sharedagent.update", { id, expectedVersion, ...patch }, who);
    const finance = await ok<{ id: string }>("organization.department.create", { name: "Finance" });
    const payroll = await ok<{ id: string }>("organization.department.create", { name: "Payroll", parentId: finance.id });
    const tech = await ok<{ id: string }>("organization.department.create", { name: "Technology" });
    await ok("organization.member.departments.set", { userId: "lee", primaryDepartmentId: finance.id });
    await ok("organization.member.departments.set", { userId: "ian", primaryDepartmentId: tech.id });
    const assignment = await ok<{ id: string }>("organization.adminscope.assign", {
      principalKind: "user", principalId: "dana", role: "local_agents", privileges: ["identity.sharedagents.manage"],
      scopes: [{ departmentId: finance.id, includeDescendants: true }],
    });
    const previewFor = async (userId: string) => {
      const [person] = await ok<{ responsibilities: { adminAssignments?: string[] } }[]>(
        "organization.member.list", { responsibilitiesFor: userId });
      return person.responsibilities.adminAssignments ?? [];
    };
    assert.deepEqual(await previewFor("dana"), [assignment.id]);
    assert.equal((await capability("organization.member.list", { responsibilitiesFor: "ian" }, delegated)).status, 403);
    assert.equal((await capability("organization.adminscope.assign", {
      principalKind: "user", principalId: "ian", role: "local_agents", privileges: ["identity.sharedagents.manage"],
      scopes: [{ departmentId: payroll.id, includeDescendants: false }],
    }, delegated)).status, 403);
    const scoped = await list(delegated);
    assert.equal(scoped.organization, false);
    assert.deepEqual(scoped.departments.map(unit => unit.id).sort(), [finance.id, payroll.id].sort());
    for (const input of [request, { ...request, departmentId: tech.id }]) {
      assert.equal((await capability("identity.sharedagent.create", input, delegated)).status, 403);
    }
    const root = await ok<{ id: string }>("identity.sharedagent.create", { ...request, name: "Help" });
    const { id } = await tool<{ id: string }>("identity.sharedagent.create", { ...request, departmentId: payroll.id }, delegated);
    assert.deepEqual((await list(delegated)).accounts.map(account => account.id), [id]);
    assert.equal((await list(outsider)).accounts.length, 0);
    assert.equal((await capability("identity.sharedagent.list", {}, guest)).status, 403);
    const security = await ok<{ accounts: { credentials: unknown[] }[] }>("identity.serviceaccount.list", {});
    assert.ok(security.accounts.every(account => !account.credentials.length));
    for (const user of ["visitor", "ollie", id, "lee"]) {
      assert.equal((await capability("identity.sharedagent.update", { id, expectedVersion: 1, addMaintainer: user }, lead)).status, 400);
    }
    await ok("localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: 0 } } }, lead);
    const rejected = await capability("identity.sharedagent.update", { id, expectedVersion: 1, addMaintainer: "visitor" }, lead);
    assert.match(JSON.stringify(rejected.body), /请选择本组织的在职内部成员/);
    await change(id, 1, { addMaintainer: "ian" });
    await change(id, 2, { addMaintainer: "pat" });
    await change(root.id, 1, { addMaintainer: "ian" });
    await change(root.id, 2, { addMaintainer: "pat" });
    const mine = await tool<SharedAgents>("identity.sharedagent.list", {}, it);
    assert.equal(mine.accounts.length, 2);
    assert.ok(mine.accounts.every(entry => entry.isMaintainer));
    assert.ok((await list()).accounts.every(entry => !entry.isMaintainer));
    assert.ok(mine.accounts.every(entry => !entry.canManage && !entry.maintainers && !("credentials" in entry) && !("scopes" in entry)));
    assert.equal((await list(lead)).accounts.find(account => account.id === id)?.maintainers?.length, 2);
    assert.equal((await capability("identity.serviceaccount.list", {}, it)).status, 403);
    for (const patch of [{ addMaintainer: "dana" }, { responsible: "ian" }, { state: "disabled" }]) {
      assert.equal((await capability("identity.sharedagent.update", { id, expectedVersion: 3, ...patch }, it)).status, 403);
    }
    await tool("identity.sharedagent.update", { id, expectedVersion: 3, name: "Reimbursements" }, it);
    const history = await tool<{ tasks: unknown[] }>("identity.sharedagent.activity.list", { account: id }, it);
    assert.deepEqual(history.tasks, []);
    const personal = await ok<{ agents: { id: string }[] }>("identity.agent.list", {}, it);
    assert.ok(personal.agents.every(agent => agent.id !== id && agent.id !== root.id));
    assert.equal((await capability("identity.sharedagent.update", {
      id, expectedVersion: 4, agentProfile: { ...mine.accounts.find(entry => entry.id === id)!.agentProfile, homeSpace: "private" },
    }, it)).status, 403);
    assert.equal((await capability("identity.sharedagent.update", { id, expectedVersion: 3, purpose: "Stale" }, peer)).status, 409);
    await change(id, 4, { removeMaintainer: "ian" });
    assert.equal((await capability("identity.sharedagent.activity.list", { account: id }, it)).status, 404);
    assert.equal((await capability("identity.sharedagent.update", { id, expectedVersion: 5, name: "Revoked" }, it)).status, 404);
    assert.deepEqual((await list(it)).accounts.map(account => account.id), [root.id]);
    await ok("organization.adminscope.revoke", { id: assignment.id });
    assert.deepEqual(await previewFor("dana"), []);
    assert.equal((await list(delegated)).accounts.length, 0);
    assert.equal((await capability("identity.sharedagent.update", { id, expectedVersion: 5, name: "Lost scope" }, delegated)).status, 404);
    await ok("organization.member.update", { userId: "pat", state: "suspended" });
    await ok("organization.member.update", { userId: "pat", state: "active" });
    assert.equal((await list(peer)).accounts.length, 0);
    await ok("organization.member.update", { userId: "ian", role: "guest" });
    await ok("organization.member.update", { userId: "ian", role: "member" });
    assert.equal((await list(it)).accounts.length, 0);
    await change(id, 5, { addMaintainer: "ian" });
    const preview = await ok<{ responsibilities: { assets: { role: string }[] } }[]>("organization.member.list", { responsibilitiesFor: "lee" });
    assert.deepEqual(preview[0].responsibilities.assets.map(asset => asset.role), ["responsible", "responsible"]);
    for (const name of ["organization.member.offboard", "organization.member.remove"]) {
      assert.equal((await capability(name, { userId: "lee" }, admin)).status, 409);
    }
    assert.equal((await capability("organization.member.update", { userId: "lee", role: "guest" }, admin)).status, 409);
    await change(id, 6, { responsible: "ian" });
    assert.equal((await list(it)).accounts[0].maintainers?.length, 0);
    await change(id, 7, { responsible: "pat" }, it);
    assert.equal((await list(it)).accounts.length, 0);
    await ok("organization.member.update", { userId: "lee", state: "suspended" });
    assert.equal((await list()).accounts.find(account => account.id === root.id)?.responsible.active, false);
    await ok("drive.admin.owner.transfer", { from: "lee", to: "pat" });
    assert.equal((await list(peer)).accounts.filter(account => account.canManage).length, 2);
    await ok("organization.member.offboard", { userId: "lee" });
    await change(id, 8, { state: "disabled" }, admin);
    assert.equal((await list(peer)).accounts.find(account => account.id === id)?.state, "disabled");
    const original = await ok<{ account: { id: string } }>("identity.serviceaccount.create", { name: "Legacy", purpose: "Import", responsible: "pat" });
    await change(original.account.id, 1, { addMaintainer: "ian" }, peer);
    await ok("identity.serviceaccount.update", { id: original.account.id, expectedVersion: 2, responsible: "ian" });
    await change(original.account.id, 3, { responsible: "pat" }, it);
    assert.equal((await list(it)).accounts.length, 0, "an old editor grant cannot survive two ownership changes");
    const concurrent = await Promise.all(["ian", "dana"].map((addMaintainer, index) => capability("identity.sharedagent.update", {
      id: original.account.id, expectedVersion: 4, addMaintainer,
    }, index ? admin : peer)));
    assert.deepEqual(concurrent.map(answer => answer.status).sort(), [200, 409]);
    const retained = (await list(peer)).accounts.find(entry => entry.id === original.account.id)!;
    assert.equal(retained.maintainers?.length, 1);
    const former = retained.maintainers![0].id;
    await ok("organization.member.offboard", { userId: former });
    assert.deepEqual((await list(peer)).accounts.find(entry => entry.id === retained.id)?.maintainers, []);
    await ok("organization.member.rehire", { userId: former, role: "member" });
    assert.deepEqual((await list(peer)).accounts.find(entry => entry.id === retained.id)?.maintainers, []);
    const returning = await person(former, "member");
    assert.deepEqual((await list(returning)).accounts, []);
    assert.equal((await capability("identity.sharedagent.update", {
      id: retained.id, expectedVersion: retained.version, name: "After rehire",
    }, returning)).status, 404);
    // Explicit maintenance and department administration are independent sources of access.
    const support = await ok<{ id: string }>("identity.sharedagent.create", { ...request, responsible: "pat", departmentId: finance.id });
    const access = await ok<{ id: string }>("organization.adminscope.assign", {
      principalKind: "user", principalId: former, role: "finance_agents", privileges: ["identity.sharedagents.manage"],
      scopes: [{ departmentId: finance.id, includeDescendants: false }],
    });
    await change(support.id, 1, { addMaintainer: former }, peer);
    const assigned = await list(returning);
    assert.deepEqual(assigned.accounts.map(account => account.id), [support.id]);
    assert.equal(assigned.accounts[0].canDisable, true);
    await ok("organization.adminscope.revoke", { id: access.id });
    const remaining = (await list(returning)).accounts[0];
    assert.equal(remaining.canManage, false);
    await change(support.id, 2, { purpose: "Support claims" }, returning);
    await change(support.id, 3, { state: "disabled" }, admin);
    assert.equal((await capability("identity.sharedagent.update", {
      id: support.id, expectedVersion: 4, name: "Disabled",
    }, returning)).status, 403);
    await ok("organization.member.remove", { userId: former });
    assert.deepEqual((await list(peer)).accounts.find(entry => entry.id === support.id)?.maintainers, []);
    const manager = await person("sue", "member");
    const group = await ok<{ id: string }>("organization.group.create", { name: "Billing" }, peer);
    await ok("organization.group.member.add", { id: group.id, kind: "user", member: "sue", role: "manager" }, peer);
    const duties = async (userId: string) => {
      const [member] = await ok<{ responsibilities: { groups: { id: string; name: string; role: string; lastOwner: boolean }[] } }[]>(
        "organization.member.list", { responsibilitiesFor: userId });
      return member.responsibilities.groups;
    };
    assert.deepEqual(await duties("sue"), [{ id: group.id, name: "Billing", role: "manager", lastOwner: false }]);
    const coOwned = await ok<{ id: string }>("organization.group.create", { name: "Budget" }, peer);
    await ok("organization.group.member.add", { id: coOwned.id, kind: "user", member: "sue", role: "owner" }, peer);
    assert.equal((await duties("pat")).find(entry => entry.id === coOwned.id)?.lastOwner, false);
    await ok("organization.member.update", { userId: "sue", state: "suspended" });
    assert.equal((await duties("pat")).find(entry => entry.id === coOwned.id)?.lastOwner, true);
    await ok("organization.member.update", { userId: "sue", state: "active" });
    await change(root.id, (await list(peer)).accounts.find(entry => entry.id === root.id)!.version, { addMaintainer: "sue" }, peer);
    await ok("organization.member.update", { userId: "sue", role: "guest" });
    await ok("organization.member.update", { userId: "sue", role: "member" });
    assert.deepEqual((await list(manager)).accounts, []);
    assert.deepEqual(await duties("sue"), []);
    assert.equal((await duties("pat")).find(entry => entry.id === coOwned.id)?.lastOwner, true);
    const roster = await ok<{ id: string; role?: string }[]>("organization.group.members", { id: group.id });
    const retainedMember = roster.find(entry => entry.id === "sue");
    assert.ok(retainedMember);
    assert.equal(retainedMember.role ?? "member", "member");
    assert.equal((await capability("organization.group.settings.update", { id: group.id, name: "Old rights" }, manager)).status, 403);
  });
}
