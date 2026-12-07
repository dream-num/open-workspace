import assert from "node:assert/strict";
import { test } from "node:test";
import type { AdminRole, AdminRoleAssignment } from "@open-workspace/core/admin-roles";
import type { Group } from "@open-workspace/core/organization";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { homeserver, MATRIX_KEY } from "./chat-matrix.testing.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Regression tests for BP57 privilege enforcement across modules that previously re-checked raw
 * DB `memberships.role`, plus Audit reader access to `admin.role.list`:
 *  1. `prebuilt:services` (and custom admin roles granting the exact privilege) succeed on:
 *     - `knowledge.ontology.change` (`knowledge.ontology.manage`)
 *     - `admin.indexing.change` (`admin.indexing.manage`)
 *     - `chat.admin.department.set` (`chat.spaces.manage`)
 *     - `mail.admin.binding.set` (`mail.mailboxes.manage`)
 *  2. `prebuilt:audit_reader` succeeds on read-only `admin.role.list` (for Access Review dropdown)
 *     while still getting 403 on write operations (`admin.role.create`).
 *  3. Regular members without an admin role and members whose role was revoked receive 403.
 */

const engines = ["sqlite", "postgres"] as const;

for (const engine of engines) {
  test(`${engine}: BP57 Services & custom admin roles succeed on ontology, indexing, chat dept & mail sender binding; Audit reader lists admin roles`, { timeout: 180_000 }, async (t) => {
    const { firstDayInbox } = await import(new URL("../../../tests/support/first-day-inbox.ts", import.meta.url).href);
    const inbox = await firstDayInbox();
    t.after(() => inbox.stop());
    const matrix = await homeserver(t);
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());

    const server = await accountsServer(t, {
      WORKSPACE_TESTING: "1",
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,knowledge,chat,mail,notifications",
      WORKSPACE_CHAT_MATRIX_URL: matrix,
      WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    });

    const ok = async <T = any>(id: string, input: object, who: Headers): Promise<T> => {
      const answer = await server.capability(id, input, who);
      assert.equal(answer.status, 200, `${id} failed (${answer.status}): ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };

    const owner = await server.person("ada", "owner");
    const svcMember = await server.person("svc", "member");
    const customMember = await server.person("custom", "member");
    const auditor = await server.person("auditor", "member");
    const plainMember = await server.person("plain", "member");

    // Configure test Stalwart mail server and fixtures (group, chat space, service account).
    for (const [name, value] of [["mode", "test"], ["url", inbox.url], ["secret", inbox.secret]]) {
      await ok("admin.setting.change", { key: "mail.stalwart." + name, value, expectedVersion: 0 }, owner);
    }
    const group = await ok<Group>("organization.group.save", { name: "Ops Team" }, owner);
    const space = await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: "Ops Space", people: ["svc"] }, owner);
    const { account: serviceAccount } = await ok<{ account: { id: string } }>("identity.serviceaccount.create", {
      name: "Ops Mailer",
      responsible: "ada",
      purpose: "Send ops notifications",
    }, owner);

    const sampleMapping = {
      id: "org.ProductCode",
      kind: "type",
      source: "Document",
      description: "Internal product code",
      fields: [{ name: "label", source: "name" }],
    };

    // Baseline: plain member without any admin role is refused on all 5 capabilities.
    assert.equal((await server.capability("knowledge.ontology.change", { expectedWorkspace: "default", expectedRevision: 0, action: "draft", mappings: [sampleMapping] }, plainMember)).status, 403);
    assert.equal((await server.capability("admin.indexing.change", { module: "drive", enabled: false, expectedVersion: 0, expectedWorkspace: "default" }, plainMember)).status, 403);
    assert.equal((await server.capability("chat.admin.department.set", { conversation: space.id, expectedDepartment: null, department: group.id }, plainMember)).status, 403);
    assert.equal((await server.capability("mail.admin.binding.set", { serviceAccount: serviceAccount.id, address: "alice@openworkspace.test", bound: true }, plainMember)).status, 403);
    assert.equal((await server.capability("admin.role.list", {}, plainMember)).status, 403);

    // 1. Assign `prebuilt:services` to `svc` (a regular non-admin member).
    const svcAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
      roleId: "prebuilt:services",
      principalKind: "user",
      principalId: "svc",
      scopeKind: "organization",
    }, owner);

    // Services holder succeeds on Knowledge ontology draft + publish.
    const draft1 = await ok<{ revision: number }>("knowledge.ontology.change", {
      expectedWorkspace: "default",
      expectedRevision: 0,
      action: "draft",
      mappings: [sampleMapping],
    }, svcMember);
    assert.ok(draft1.revision > 0);
    const pub1 = await ok<{ revision: number; published: number }>("knowledge.ontology.change", {
      expectedWorkspace: "default",
      expectedRevision: draft1.revision,
      action: "publish",
    }, svcMember);
    assert.ok(pub1.published > 0);

    // Services holder succeeds on Admin indexing toggle (off and back on).
    const idxOff = await ok<{ version: number; enabled: boolean }>("admin.indexing.change", {
      module: "drive",
      enabled: false,
      expectedVersion: 0,
      expectedWorkspace: "default",
    }, svcMember);
    assert.equal(idxOff.enabled, false);
    const idxOn = await ok<{ version: number; enabled: boolean }>("admin.indexing.change", {
      module: "drive",
      enabled: true,
      expectedVersion: idxOff.version,
      expectedWorkspace: "default",
    }, svcMember);
    assert.equal(idxOn.enabled, true);

    // Services holder succeeds on Chat space department binding.
    const boundChat = await ok<{ conversation: string; department: string | null }>("chat.admin.department.set", {
      conversation: space.id,
      expectedDepartment: null,
      department: group.id,
    }, svcMember);
    assert.equal(boundChat.department, group.id);

    // Services holder succeeds on Mail service-account sender binding.
    await ok("mail.admin.binding.set", {
      serviceAccount: serviceAccount.id,
      address: "alice@openworkspace.test",
      bound: true,
    }, svcMember);

    // Revoking `prebuilt:services` immediately restores 403 on all 4 operations.
    await ok("admin.role.assignment.revoke", { id: svcAssign.id }, owner);
    assert.equal((await server.capability("knowledge.ontology.change", { expectedWorkspace: "default", expectedRevision: pub1.revision, action: "draft", mappings: [] }, svcMember)).status, 403);
    assert.equal((await server.capability("admin.indexing.change", { module: "drive", enabled: false, expectedVersion: idxOn.version, expectedWorkspace: "default" }, svcMember)).status, 403);
    assert.equal((await server.capability("chat.admin.department.set", { conversation: space.id, expectedDepartment: group.id, department: null }, svcMember)).status, 403);
    assert.equal((await server.capability("mail.admin.binding.set", { serviceAccount: serviceAccount.id, address: "alice@openworkspace.test", bound: false }, svcMember)).status, 403);

    // 2. Custom admin role with the four targeted privileges also succeeds on all 4 operations.
    const customRole = await ok<AdminRole>("admin.role.create", {
      name: "Knowledge Chat Mail Ops",
      privileges: ["knowledge.ontology.manage", "admin.indexing.manage", "chat.spaces.manage", "mail.mailboxes.manage"],
    }, owner);
    const customAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
      roleId: customRole.id,
      principalKind: "user",
      principalId: "custom",
      scopeKind: "organization",
    }, owner);

    const draft2 = await ok<{ revision: number }>("knowledge.ontology.change", {
      expectedWorkspace: "default",
      expectedRevision: pub1.revision,
      action: "draft",
      mappings: [{ ...sampleMapping, description: "Updated by custom role" }],
    }, customMember);
    assert.ok(draft2.revision > pub1.revision);

    const idxOff2 = await ok<{ version: number; enabled: boolean }>("admin.indexing.change", {
      module: "drive",
      enabled: false,
      expectedVersion: idxOn.version,
      expectedWorkspace: "default",
    }, customMember);
    assert.equal(idxOff2.enabled, false);

    const unboundChat = await ok<{ conversation: string; department: string | null }>("chat.admin.department.set", {
      conversation: space.id,
      expectedDepartment: group.id,
      department: null,
    }, customMember);
    assert.equal(unboundChat.department, null);

    await ok("mail.admin.binding.set", {
      serviceAccount: serviceAccount.id,
      address: "alice@openworkspace.test",
      bound: false,
    }, customMember);

    await ok("admin.role.assignment.revoke", { id: customAssign.id }, owner);
    await ok("admin.role.delete", { id: customRole.id }, owner);

    // 3. `prebuilt:audit_reader` CAN read `admin.role.list` (for Access Review by Admin Role)
    //    while remaining strictly read-only (403 on `admin.role.create`).
    const auditAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
      roleId: "prebuilt:audit_reader",
      principalKind: "user",
      principalId: "auditor",
      scopeKind: "organization",
    }, owner);
    const rolesForAuditor = await ok<{ roles: AdminRole[] }>("admin.role.list", {}, auditor);
    assert.ok(rolesForAuditor.roles.some((role) => role.id === "prebuilt:audit_reader"));
    assert.ok(rolesForAuditor.roles.some((role) => role.id === "prebuilt:services"));
    assert.equal((await server.capability("admin.role.create", { name: "Forbidden Write", privileges: ["audit.read"] }, auditor)).status, 403);
    await ok("admin.role.assignment.revoke", { id: auditAssign.id }, owner);
    assert.equal((await server.capability("admin.role.list", {}, auditor)).status, 403);
  });
}
