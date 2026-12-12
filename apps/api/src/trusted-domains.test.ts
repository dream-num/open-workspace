import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { accountRoutes, type PasskeyCreation } from "@open-workspace/core/accounts";
import { trustedDomainCapabilities, trustedDomainEvents, trustedDomainSettingKeys, type TrustedDomainsView } from "@open-workspace/core/trusted-domains";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { softwareAuthenticator } from "@open-workspace/identity-server/authenticator";
import { MEMBERSHIPS, type Memberships } from "@open-workspace/server-core/memberships";
import { nameFirstAdministrator } from "./first-administrator.ts";
import { installed } from "./modules.ts";
import { accountsServer, PAGE, type Headers } from "./testing.ts";

/*
 * Trusted partner domains (BP18; ADP-040), through HTTP and MCP, on SQLite and on PostgreSQL.
 *
 * ADT-08: with sharing limited to trusted domains, a file is shared with an address of a listed domain and refused for
 *         another; the same holds for a guest's invitation and outside messaging (Chat and Mail).
 */

type Engine = "sqlite" | "postgres";
const page: Headers = { origin: PAGE };
const madePassword = () => `${randomBytes(24).toString("base64url")}A1!`;
const MATRIX_KEY = "trusted-domains-matrix-key";
const MAIL_SECRET = "trusted-domains-mail-secret";
const ADA_MAILBOX = "alice@openworkspace.test";
const support = (file: string) => fileURLToPath(new URL(`../../../tests/support/${file}`, import.meta.url));

async function startMatrix(context: TestContext) {
  const child = spawn(process.execPath, [support("matrix-homeserver.mjs")], {
    env: { ...process.env, PORT: "0", MATRIX_JWT_KEY: MATRIX_KEY, MATRIX_JWT_ISSUER: "open-workspace", MATRIX_JWT_AUDIENCE: "open-workspace-chat", MATRIX_SERVER_NAME: "chat.test" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

async function startNativeMail(context: TestContext) {
  const child = spawn(process.execPath, [support("native-mail-server.mjs")], {
    env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: MAIL_SECRET },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

async function on(context: TestContext, engine: Engine) {
  const [matrixUrl, mailUrl, pg] = await Promise.all([
    startMatrix(context),
    startNativeMail(context),
    engine === "postgres" ? startTestPostgres() : Promise.resolve(undefined),
  ]);
  if (pg) context.after(() => pg.stop());
  let memberships!: Memberships;
  const modules = installed.map((module) => module.manifest.id !== "authorization" ? module : {
    ...module,
    async start(...args: Parameters<typeof module.start>) {
      memberships = args[1].find(MEMBERSHIPS)!;
      return module.start(...args);
    },
  });
  const server = await accountsServer(context, {
    WORKSPACE_AUTH: "accounts", WORKSPACE_OIDC_ISSUER: "", WORKSPACE_OIDC_CLIENT_ID: "",
    WORKSPACE_CHAT_MATRIX_URL: matrixUrl, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
    ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }, modules);
  const { call, capability } = server;
  const sessionOf = (response: { headers: Record<string, unknown> }): Headers => {
    const cookies = [response.headers["set-cookie"]].flat().filter((value): value is string => typeof value === "string");
    const session = cookies.map((value) => value.split(";")[0]).find((value) => value.startsWith("ow_session=") && value.length > "ow_session=".length);
    assert.ok(session, "a session was started");
    return { cookie: session, origin: PAGE };
  };
  const tokenIn = (text: string) => /#\/join\/([\w-]+)/.exec(text)![1];

  const printed = await nameFirstAdministrator(server.config, "ada@example.com");
  const device = softwareAuthenticator("ES256", true);
  const options = await call("POST", accountRoutes.passkeyCreation, { token: tokenIn(printed), name: "Ada Lovelace" }, page);
  const made = await call("POST", accountRoutes.create, { token: tokenIn(printed), name: "Ada Lovelace", credential: device.create(options.body as PasskeyCreation, PAGE), passkeyName: "Key" }, page);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const ada = sessionOf(made);

  async function join(email: string, name: string, role: "member" | "guest") {
    const invited = await capability("organization.invitation.create", { email, role, link: true }, ada);
    assert.equal(invited.status, 200, JSON.stringify(invited.body));
    const created = await call("POST", accountRoutes.create, { token: tokenIn(invited.body.link as string), name, password: madePassword() }, page);
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const headers = sessionOf(created);
    const id = ((await call("GET", "/workspace-api/session", undefined, headers)).body as { principal: { user: { id: string } } }).principal.user.id;
    return { id, email, headers };
  }

  // Open administration over MCP and connect an app for Ada.
  const listed = (await capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; own?: { version: number } }[];
  const mcpVersion = listed.find((entry) => entry.key === "workspace.mcpAdministration")?.own?.version ?? 0;
  assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: mcpVersion }, ada)).status, 200);
  const connected = await server.app("Admin CLI", ada, "read write administer");

  const tool = async (name: string, input: object, headers: Headers) => {
    const answer = await server.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, headers);
    const result = answer.body?.result;
    if (!result) return { refused: true, body: answer.body as unknown };
    const text = (result.content as { text: string }[]).map((part) => part.text).join("");
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* plain text refusal */ }
    return { refused: Boolean(result.isError), body: result.structuredContent ?? body };
  };

  const adaId = ((await call("GET", "/workspace-api/session", undefined, ada)).body as { principal: { user: { id: string } } }).principal.user.id;
  // Wire the native mail stand-in so outgoing mail checks run end-to-end as well.
  assert.equal((await capability("admin.setting.change", { key: "mail.native.mode", value: "test", expectedVersion: 0 }, ada)).status, 200);
  assert.equal((await capability("admin.setting.change", { key: "mail.native.url", value: mailUrl, expectedVersion: 0 }, ada)).status, 200);
  assert.equal((await capability("admin.setting.change", { key: "mail.native.secret", value: MAIL_SECRET, expectedVersion: 0 }, ada)).status, 200);
  assert.equal((await capability("mail.admin.binding.set", { user: adaId, address: ADA_MAILBOX, bound: true }, ada)).status, 200);

  return { server, ada, connected, join, tool, capability, call, sessionOf, tokenIn, memberships };
}

for (const engine of ["sqlite", "postgres"] as const) {
  const where = engine === "sqlite" ? "SQLite" : "PostgreSQL";
  test(`ADT-08 on ${where}: trusted domains govern file sharing, shared drives, guest invitations, Chat and Mail over HTTP and MCP`, async (context) => {
    const { server, ada, connected, join, tool, capability, call, memberships } = await on(context, engine);

    // Join an internal member and two guests (one from a partner domain, one from an untrusted domain) before restricting.
    const bob = await join("bob@example.com", "Bob Kahn", "member");
    const grace = await join("grace@partner.example", "Grace Hopper", "guest");
    const mallory = await join("mallory@untrusted.example", "Mallory", "guest");

    // Pre-create a pending guest invitation for an untrusted domain BEFORE turning on enforcement, to verify admit()
    // does not auto-redeem it once trustedDomainsOnly is enabled (with default org invitation-only).
    assert.equal((await capability("organization.organization.update", { joinPolicy: "invitation" }, ada)).status, 200);
    const preInvited = await capability("organization.invitation.create", { email: "preexisting@untrusted.example", role: "guest" }, ada);
    assert.equal(preInvited.status, 200, JSON.stringify(preInvited.body));
    const preInviteId = preInvited.body.id as string;

    // Non-admin member cannot manage trusted domains.
    assert.equal((await capability(trustedDomainCapabilities.list.id, {}, bob.headers)).status, 403);
    assert.equal((await capability(trustedDomainCapabilities.add.id, { domain: "partner.example" }, bob.headers)).status, 403);

    // Add partner.example via HTTP, verify listing over both HTTP and MCP, and confirm event publication.
    const added = await capability(trustedDomainCapabilities.add.id, { domain: "Partner.Example", note: "Design partner" }, ada);
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.equal(added.body.domain, "partner.example");
    assert.equal(added.body.note, "Design partner");

    const listedHttp = await capability(trustedDomainCapabilities.list.id, {}, ada);
    assert.equal(listedHttp.status, 200);
    assert.equal((listedHttp.body as TrustedDomainsView).only, false);
    assert.equal((listedHttp.body as TrustedDomainsView).domains.length, 1);

    const listedMcp = await tool(trustedDomainCapabilities.list.id, {}, connected.headers);
    assert.equal(listedMcp.refused, false, JSON.stringify(listedMcp.body));
    assert.equal((listedMcp.body as TrustedDomainsView).domains[0].domain, "partner.example");

    const events = (await capability("admin.event.list", { type: trustedDomainEvents.changed.type }, ada)).body as { type: string; data: { domain: string; action: string } }[];
    assert.ok(events.some((event) => event.type === trustedDomainEvents.changed.type && event.data.domain === "partner.example" && event.data.action === "added"));

    // Turn on trusted-domain enforcement.
    assert.equal((await capability("admin.setting.change", { key: trustedDomainSettingKeys.only, value: true, expectedVersion: 0 }, ada)).status, 200);

    // 1. File sharing: internal member and trusted guest succeed; untrusted guest is refused with the reason.
    const doc = await capability("drive.folder.create", { name: "Partner Folder" }, ada);
    assert.equal(doc.status, 200, JSON.stringify(doc.body));
    const fileId = doc.body.id as string;

    assert.equal((await capability("drive.access.grant", { id: fileId, subject: { kind: "user", id: bob.id }, role: "viewer" }, ada)).status, 200);
    assert.equal((await capability("drive.access.grant", { id: fileId, subject: { kind: "user", id: grace.id }, role: "viewer" }, ada)).status, 200);

    const refusedShare = await capability("drive.access.grant", { id: fileId, subject: { kind: "user", id: mallory.id }, role: "viewer" }, ada);
    assert.equal(refusedShare.status, 403);
    assert.match(refusedShare.body.message as string, /untrusted\.example is not on the trusted domains list/);

    // Shared drive guest addition also enforces trusted partner domains.
    const drive = await capability("drive.drive.create", { name: "External Shared Drive" }, ada);
    assert.equal(drive.status, 200, JSON.stringify(drive.body));
    assert.equal((await capability("drive.drive.update", { id: drive.body.id, settings: { allowGuests: true }, expectedVersion: drive.body.settingsVersion }, ada)).status, 200);
    assert.equal((await capability("drive.drive.member.add", { id: drive.body.id, userId: grace.id, role: "viewer" }, ada)).status, 200);
    const refusedDriveGuest = await capability("drive.drive.member.add", { id: drive.body.id, userId: mallory.id, role: "viewer" }, ada);
    assert.equal(refusedDriveGuest.status, 403);
    assert.match(refusedDriveGuest.body.message as string, /untrusted\.example is not on the trusted domains list/);

    // 2. Guest invitations: listed domain succeeds, unlisted domain is refused; organization's own verified domain succeeds.
    const okInvite = await capability("organization.invitation.create", { email: "new@partner.example", role: "guest", link: true }, ada);
    assert.equal(okInvite.status, 200, JSON.stringify(okInvite.body));

    const refusedInvite = await capability("organization.invitation.create", { email: "stranger@untrusted.example", role: "guest", link: true }, ada);
    assert.equal(refusedInvite.status, 403);
    assert.match(refusedInvite.body.message as string, /guest invitations.*untrusted\.example/);

    // A pre-existing guest invitation from an untrusted domain is NOT auto-admitted by memberships.admit(), while the
    // user is still admitted cleanly to an unrelated organization.
    const secondOrg = await capability("organization.organization.create", { name: "Unrelated Org" }, ada);
    assert.equal(secondOrg.status, 200, JSON.stringify(secondOrg.body));
    assert.equal((await call("PUT", "/workspace-api/session/workspace", { workspace: secondOrg.body.id }, ada)).status, 200);
    const secondInvite = await capability("organization.invitation.create", { email: "preexisting@untrusted.example", role: "member" }, ada);
    assert.equal(secondInvite.status, 200, JSON.stringify(secondInvite.body));
    assert.equal((await call("PUT", "/workspace-api/session/workspace", { workspace: "default" }, ada)).status, 200);

    const preUser = { id: "preexisting-guest", name: "Preexisting Guest", email: "preexisting@untrusted.example" };
    const now = Date.now();
    await server.database.accounts.putUser(preUser, now, true);
    await memberships.admit({ user: preUser, emailVerified: true, administrator: false }, now);

    const preWorkspaces = await memberships.of(preUser.id);
    assert.deepEqual(preWorkspaces.map((entry) => entry.id), [secondOrg.body.id], "must not auto-join default org via disallowed guest invite");
    const preInvites = await memberships.invitations({ user: preUser, emailVerified: true }, now);
    assert.ok(preInvites.some((entry) => entry.id === preInviteId && entry.workspace === "default"), "disallowed guest invitation remains unredeemed");

    // Accepting the remaining disallowed guest invitation directly is also refused with the reason.
    await assert.rejects(
      () => memberships.answer({ user: preUser, emailVerified: true }, preInviteId, true, now),
      /untrusted\.example is not on the trusted domains list/,
    );

    // Verify organization's own domain (deployment admin Ada verifies it directly).
    assert.equal((await capability("organization.domain.add", { domain: "company.example" }, ada)).status, 200);
    assert.equal((await capability("organization.domain.verify", { domain: "company.example" }, ada)).status, 200);
    assert.equal((await capability("organization.invitation.create", { email: "contractor@company.example", role: "guest", link: true }, ada)).status, 200);

    // 3. Outside messaging (Chat and Mail): trusted domain succeeds; untrusted domain is refused with clear reason.
    const okDm = await capability("chat.conversation.create", { kind: "direct", people: [grace.id] }, ada);
    assert.equal(okDm.status, 200, JSON.stringify(okDm.body));

    const refusedDm = await capability("chat.conversation.create", { kind: "direct", people: [mallory.id] }, ada);
    assert.equal(refusedDm.status, 403);
    assert.match(refusedDm.body.message as string, /messaging outside.*untrusted\.example/);

    const okMail = await capability("mail.message.send", { mailbox: ADA_MAILBOX, to: ["grace@partner.example"], subject: "Partner update", text: "Hello partner." }, ada);
    assert.equal(okMail.status, 200, JSON.stringify(okMail.body));

    const refusedMail = await capability("mail.message.send", { mailbox: ADA_MAILBOX, to: ["mallory@untrusted.example"], subject: "Blocked", text: "Should not go." }, ada);
    assert.equal(refusedMail.status, 403);
    assert.match(refusedMail.body.message as string, /messaging outside.*untrusted\.example/);

    // 4. Remove partner.example via MCP (confirming the destructive act first), then verify partner.example is now refused.
    const firstRemove = await tool(trustedDomainCapabilities.remove.id, { domain: "partner.example" }, connected.headers);
    if (firstRemove.refused) {
      assert.equal(await server.confirm(firstRemove.body, ada), true, JSON.stringify(firstRemove.body));
      const confirmedRemove = await tool(trustedDomainCapabilities.remove.id, { domain: "partner.example" }, connected.headers);
      assert.equal(confirmedRemove.refused, false, JSON.stringify(confirmedRemove.body));
      assert.deepEqual(confirmedRemove.body, { removed: "partner.example" });
    } else {
      assert.deepEqual(firstRemove.body, { removed: "partner.example" });
    }

    const doc2 = await capability("drive.folder.create", { name: "After Removal" }, ada);
    assert.equal(doc2.status, 200);
    const refusedAfterRemove = await capability("drive.access.grant", { id: doc2.body.id, subject: { kind: "user", id: grace.id }, role: "viewer" }, ada);
    assert.equal(refusedAfterRemove.status, 403);
    assert.match(refusedAfterRemove.body.message as string, /partner\.example is not on the trusted domains list/);

    const refusedInviteAfterRemove = await capability("organization.invitation.create", { email: "another@partner.example", role: "guest", link: true }, ada);
    assert.equal(refusedInviteAfterRemove.status, 403);
    assert.match(refusedInviteAfterRemove.body.message as string, /partner\.example is not on the trusted domains list/);

    const refusedMailAfterRemove = await capability("mail.message.send", { mailbox: ADA_MAILBOX, to: ["grace@partner.example"], subject: "After removal", text: "Should be blocked." }, ada);
    assert.equal(refusedMailAfterRemove.status, 403);
    assert.match(refusedMailAfterRemove.body.message as string, /partner\.example is not on the trusted domains list/);
  });
}
