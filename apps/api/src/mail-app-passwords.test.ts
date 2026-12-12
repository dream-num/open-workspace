import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import { openWorkspaceDatabase } from "@open-workspace/database/open";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { hashAppPassword, type MailRepository, verifyAppPasswordHash } from "@open-workspace/mail-server/repository";
import { memoryMail } from "@open-workspace/mail-server/memory";
import { accountsServer } from "./testing.ts";

/*
 * App passwords (`mail_app_passwords`) + native mail engine tests (decision 0105).
 * Covers Memory, SQLite, and PostgreSQL repositories, Argon2id PHC hashing, HTTP capabilities,
 * MCP exclusion of secret creation, gateway /auth integration, and native mail mode switching.
 */

let pg: TestPostgres | undefined;

before(async () => {
  pg = await startTestPostgres();
});

after(async () => {
  await pg?.stop();
});

async function assertRepositoryContract(repo: MailRepository, workspace = "ws-repo") {
  const secret = `owap_${randomBytes(4).toString("hex")}_${randomBytes(24).toString("base64url")}`;
  const prefix = secret.slice(0, 13);
  const secretHash = await hashAppPassword(secret);
  assert.match(secretHash, /^\$argon2id\$v=19\$m=\d+,t=\d+,p=\d+\$/);
  assert.equal(await verifyAppPasswordHash(secret, secretHash), true);
  assert.equal(await verifyAppPasswordHash(`${prefix}_wrong`, secretHash), false);

  await repo.createAppPassword({
    id: "pw-1", workspace, user: "alice", name: "Thunderbird", prefix, secretHash, createdAt: 1000,
  });
  await repo.createAppPassword({
    id: "pw-2", workspace, user: "alice", name: "iOS Mail", prefix: "owap_00000001", secretHash: await hashAppPassword("owap_00000001_other"), createdAt: 2000,
  });

  const listed = await repo.listAppPasswords(workspace, "alice");
  assert.deepEqual(listed.map((r) => [r.id, r.name]), [["pw-2", "iOS Mail"], ["pw-1", "Thunderbird"]]);

  const verified = await repo.verifyAppPassword(prefix, secret);
  assert.equal(verified?.id, "pw-1");
  assert.equal(await repo.verifyAppPassword(prefix, `${prefix}_invalid`), undefined);

  await repo.touchAppPassword(workspace, "pw-1", 5000);
  const afterTouch = (await repo.listAppPasswords(workspace, "alice")).find((r) => r.id === "pw-1");
  assert.equal(afterTouch?.lastUsedAt, 5000);

  // Cross-workspace address lookup helpers used by internal gateway
  await repo.putBinding({ workspace, user: "alice", address: "alice@acme.test", provider: "native", state: "active", createdAt: 1 });
  await repo.addSharedMailbox({ workspace, address: "team@acme.test", name: "Team", provider: "native", createdBy: "alice", createdAt: 2 });
  await repo.addAlias({ workspace, alias: "hi@acme.test", mailbox: "alice@acme.test", createdBy: "alice", createdAt: 3 });
  assert.equal((await repo.bindingsByAddress("ALICE@ACME.TEST")).length, 1);
  assert.equal((await repo.sharedMailboxByAddress("TEAM@ACME.TEST")).length, 1);
  assert.equal((await repo.aliasByAddress("HI@ACME.TEST")).length, 1);

  assert.equal(await repo.revokeAppPassword(workspace, "alice", "pw-1", 6000), true);
  assert.equal(await repo.revokeAppPassword(workspace, "alice", "pw-1", 7000), false);
  assert.equal(await repo.verifyAppPassword(prefix, secret), undefined);

  assert.equal(await repo.revokeAllAppPasswords(workspace, "alice", 8000), 1);
  assert.deepEqual(await repo.listAppPasswords(workspace, "alice"), []);
}

test("mail_app_passwords repository contract passes on Memory, SQLite, and PostgreSQL", async (t) => {
  await assertRepositoryContract(memoryMail(), "ws-mem");

  const sqliteHost = await accountsServer(t);
  await sqliteHost.database.organization.putOrganization({ id: "ws-sql", name: "SQLite Org", joinPolicy: "invitation", createdAt: 1, createdBy: "test" });
  await assertRepositoryContract(sqliteHost.database.mail, "ws-sql");

  assert.ok(pg, "PostgreSQL test instance is started");
  const pgDb = await openWorkspaceDatabase("postgres", { directory: sqliteHost.data, url: await pg!.database() });
  t.after(() => pgDb.close());
  await pgDb.organization.putOrganization({ id: "ws-pg", name: "PG Org", joinPolicy: "invitation", createdAt: 1, createdBy: "test" });
  await assertRepositoryContract(pgDb.mail, "ws-pg");
});

for (const engine of ["sqlite", "postgres"] as const) {
  test(`app passwords lifecycle, MCP exclusion, gateway auth, and native mail mode (${engine})`, async (t: TestContext) => {
    const gatewaySecret = "e2e-internal-gateway-secret";
    const dbVars: Record<string, string> = engine === "postgres"
      ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg!.database() }
      : {};
    const srv = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,mail",
      WORKSPACE_MAIL_INTERNAL_SECRET: gatewaySecret,
      ...dbVars,
    });
    assert.equal(srv.config.nativeMail.engine, "native");
    assert.equal(srv.config.nativeMail.engineExplicit, false);

    const admin = await srv.person("admin", "owner");
    const alice = await srv.person("alice", "member");
    await srv.database.mail.putBinding({
      workspace: "default", user: "alice", address: "alice@acme.test", provider: "native", state: "active", createdAt: Date.now(),
    });

    // Switching mail.native.mode resolves to native provider
    const setNative = await srv.capability("admin.setting.change", {
      key: "mail.native.mode", value: "test", expectedVersion: 0,
    }, admin);
    assert.equal(setNative.status, 200);
    const nativeStatus = await srv.capability("mail.status.get", {}, admin);
    assert.equal(nativeStatus.status, 200);
    assert.equal(nativeStatus.body.provider, "native");
    await srv.capability("admin.setting.change", { key: "mail.native.mode", value: "off", expectedVersion: 1 }, admin);

    // Disabled IMAP + POP refuses appPassword.create
    const disableRes = await srv.capability("mail.access.policy.set", { imapEnabled: false, popEnabled: false }, admin);
    assert.equal(disableRes.status, 200);
    const blockedCreate = await srv.capability("mail.app.password.create", { name: "Blocked Client" }, alice);
    assert.equal(blockedCreate.status, 403);

    // Enable IMAP again
    await srv.capability("mail.access.policy.set", { imapEnabled: true, popEnabled: false }, admin);

    // Create app password over HTTP -> secret returned once
    const created = await srv.capability("mail.app.password.create", { name: "MacBook Mail" }, alice);
    assert.equal(created.status, 200);
    assert.ok(created.body.secret.startsWith("owap_"));
    assert.equal(created.body.appPassword.name, "MacBook Mail");

    // List omits secret and hash
    const listed = await srv.capability("mail.app.password.list", {}, alice);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.length, 1);
    assert.equal(listed.body[0].id, created.body.appPassword.id);
    assert.equal(listed.body[0].secret, undefined);
    assert.equal(listed.body[0].secretHash, undefined);

    // Gateway /auth accepts the newly minted app password
    const gwAuth = await srv.call("POST", "/internal/mail-gateway/v1/auth", {
      protocol: "imap",
      username: "alice@acme.test",
      credentialType: "app_password",
      secret: created.body.secret,
      clientIp: "127.0.0.1",
    }, { authorization: `Bearer ${gatewaySecret}` });
    assert.equal(gwAuth.status, 200);
    assert.equal(gwAuth.body.ok, true);
    assert.equal(gwAuth.body.userId, "alice");
    assert.equal(gwAuth.body.mailboxes[0]?.address, "alice@acme.test");

    // MCP exposes list and revoke, excludes create (paginate tools/list with nextCursor)
    const mcpClient = await srv.app("Mail Client", alice, "read write", "default");
    const toolNames: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const toolsRes = await srv.mcp("tools/list", cursor ? { cursor } : {}, mcpClient.headers);
      assert.equal(toolsRes.status, 200);
      const page = toolsRes.body.result as { tools: { name: string }[]; nextCursor?: string };
      toolNames.push(...page.tools.map((x) => x.name));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    assert.ok(toolNames.includes("mail_app_password_list"), "mail_app_password_list should be on MCP");
    assert.ok(toolNames.includes("mail_app_password_revoke"), "mail_app_password_revoke should be on MCP");
    assert.ok(!toolNames.includes("mail_app_password_create"), "mail_app_password_create must NOT be on MCP");

    // Removed organization member fails closed with not_a_member before revocation
    const secondCreated = await srv.capability("mail.app.password.create", { name: "Second Device" }, alice);
    assert.equal(secondCreated.status, 200);
    await srv.database.organization.removeMember("default", "alice");
    const gwRemovedMember = await srv.call("POST", "/internal/mail-gateway/v1/auth", {
      protocol: "imap",
      username: "alice@acme.test",
      credentialType: "app_password",
      secret: secondCreated.body.secret,
      clientIp: "127.0.0.1",
    }, { authorization: `Bearer ${gatewaySecret}` });
    assert.equal(gwRemovedMember.status, 200);
    assert.equal(gwRemovedMember.body.ok, false);
    assert.equal(gwRemovedMember.body.reason, "not_a_member");

    // Revoke idempotently -> gateway rejects afterward
    await srv.database.organization.putMember("default", "alice", "member", "active", "test", Date.now());
    const rev1 = await srv.capability("mail.app.password.revoke", { id: created.body.appPassword.id }, alice);
    assert.equal(rev1.status, 200);
    assert.equal(rev1.body.revoked, true);
    const rev2 = await srv.capability("mail.app.password.revoke", { id: created.body.appPassword.id }, alice);
    assert.equal(rev2.status, 200);
    assert.equal(rev2.body.revoked, false);

    const gwAfterRevoke = await srv.call("POST", "/internal/mail-gateway/v1/auth", {
      protocol: "imap",
      username: "alice@acme.test",
      credentialType: "app_password",
      secret: created.body.secret,
      clientIp: "127.0.0.1",
    }, { authorization: `Bearer ${gatewaySecret}` });
    assert.equal(gwAfterRevoke.status, 200);
    assert.equal(gwAfterRevoke.body.ok, false);
  });
}
