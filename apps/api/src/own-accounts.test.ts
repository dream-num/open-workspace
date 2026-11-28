import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { accountRoutes, type PasskeyCreation, type PasskeyRequest } from "@open-workspace/core/accounts";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { softwareAuthenticator, type SoftwareAuthenticator } from "@open-workspace/identity-server/authenticator";
import { codeAt, stepAt } from "@open-workspace/identity-server/totp";
import { nameFirstAdministrator } from "./first-administrator.ts";
import { recoverAccount, Refused } from "./recover-account.ts";
import { accountsServer, kindGrant, PAGE, type Headers } from "./testing.ts";

/*
 * Accounts of the workspace's own (K7, decision 0059): the acceptance scenarios ACT-01 to ACT-05 of
 * docs/requirements-accounts.md, over HTTP and, where they are capabilities, over MCP, on SQLite and on PostgreSQL.
 *
 * Every password, code, link and key here is made by the test or by the server under test, in a database that is
 * thrown away with it; none is written down. The passkeys are a software authenticator's (identity-server's
 * authenticator.ts), since a browser refuses a passkey at the IP address the server runs at here.
 */

type Workspace = Awaited<ReturnType<typeof accountsServer>>;
const engines = ["sqlite", "postgres"] as const;
const needsPostgres = (engine: (typeof engines)[number]) => engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires the PostgreSQL test service" : false;
const page: Headers = { origin: PAGE };
/** A password nobody has used before, as a person would choose one: a few words. */
const madePassword = () => `${randomBytes(9).toString("base64url")} lantern orchard`;

async function workspace(context: TestContext, engine: (typeof engines)[number], variables: Record<string, string> = {}) {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  if (postgres) context.after(() => postgres.stop());
  return accountsServer(context, {
    WORKSPACE_AUTH: "accounts", WORKSPACE_OIDC_ISSUER: "", WORKSPACE_OIDC_CLIENT_ID: "", ...variables,
    ...(postgres ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await postgres.database() } : {}),
  });
}

/** The session cookie a response started, as the browser would send it back. */
function sessionOf(response: { headers: Record<string, unknown> }): Headers {
  const cookies = [response.headers["set-cookie"]].flat().filter((value): value is string => typeof value === "string");
  const session = cookies.map((value) => value.split(";")[0]).find((value) => value.startsWith("ow_session=") && value.length > "ow_session=".length);
  assert.ok(session, "a session was started");
  return { cookie: session, origin: PAGE };
}
const tokenIn = (text: string, kind: "join" | "recover") => {
  const found = new RegExp(`#/${kind}/([\\w-]+)`).exec(text)?.[1];
  assert.ok(found, `a ${kind} link`);
  return found;
};

/** The steps of the page, as the page takes them. */
function steps(server: Workspace) {
  const { call } = server;
  return {
    link: (token: string) => call("POST", accountRoutes.link, { token }, page),
    async createWithPasskey(token: string, name: string, device: SoftwareAuthenticator) {
      const options = await call("POST", accountRoutes.passkeyCreation, { token, name }, page);
      assert.equal(options.status, 200, JSON.stringify(options.body));
      return call("POST", accountRoutes.create, { token, name, credential: device.create(options.body as PasskeyCreation, PAGE), passkeyName: "Phone" }, page);
    },
    createWithPassword: (token: string, name: string, password: string) => call("POST", accountRoutes.create, { token, name, password }, page),
    async passkey(device: SoftwareAuthenticator) {
      const options = await call("POST", accountRoutes.passkeyOptions, {}, page);
      assert.equal(options.status, 200);
      return call("POST", accountRoutes.passkey, { credential: device.get(options.body as PasskeyRequest, PAGE) }, page);
    },
    password: (email: string, password: string) => call("POST", accountRoutes.password, { email, password }, page),
    code: (ticket: string, code: string) => call("POST", accountRoutes.code, { ticket, code }, page),
    async addPasskey(who: Headers, device: SoftwareAuthenticator, name: string) {
      const options = await call("POST", accountRoutes.passkeyCreation, {}, who);
      assert.equal(options.status, 200, JSON.stringify(options.body));
      return call("POST", accountRoutes.passkeys, { name, credential: device.create(options.body as PasskeyCreation, PAGE) }, who);
    },
    whoIs: async (who: Headers) => (await call("GET", "/workspace-api/session", undefined, who)).body,
    signOut: (who: Headers) => call("POST", "/workspace-api/sign-out", undefined, who),
  };
}

/** Makes the first administrator's account with a passkey, from the link the server's machine prints (ACT-01). */
async function firstAdministrator(server: Workspace, device = softwareAuthenticator()) {
  const printed = await nameFirstAdministrator(server.config, "ada@example.com");
  const made = await steps(server).createWithPasskey(tokenIn(printed, "join"), "Ada Lovelace", device);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  return { ada: sessionOf(made), device, id: (await steps(server).whoIs(sessionOf(made))).principal.user.id as string };
}

/** Ada invites someone by a link (ACT-03): the link is in the answer and nowhere else. */
async function invite(server: Workspace, ada: Headers, email: string, role = "member") {
  const answer = await server.capability("organization.invitation.create", { email, role, link: true }, ada);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return tokenIn(answer.body.link as string, "join");
}

interface Tool { content?: { text?: string }[]; isError?: boolean }
async function toolNames({ mcp }: Workspace, who: Headers) {
  const names: string[] = [];
  for (let cursor: string | undefined, pages = 0; pages < 50; pages += 1) {
    const listed = await mcp("tools/list", cursor ? { cursor } : {}, who);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    names.push(...(listed.body.result.tools as { name: string }[]).map((entry) => entry.name));
    cursor = listed.body.result.nextCursor as string | undefined;
    if (!cursor) break;
  }
  return names;
}

for (const engine of engines) {
  test(`${engine}: the first administrator makes their account with a passkey, signs out and in, and adds and names a second (ACT-01)`,
    { skip: needsPostgres(engine), timeout: 120_000 }, async (context) => {
      const server = await workspace(context, engine);
      const step = steps(server);
      // Nobody is signed in: the page is told of the workspace's own accounts, which have no address to go to.
      assert.deepEqual((await step.whoIs({})).methods, [{ id: "account", kind: "password", name: "Open Workspace account" }]);

      const printed = await nameFirstAdministrator(server.config, "ada@example.com");
      const token = tokenIn(printed, "join");
      assert.deepEqual((await step.link(token)).body, { kind: "setup", email: "ada@example.com", accountExists: false });
      const device = softwareAuthenticator();
      const made = await step.createWithPasskey(token, "Ada Lovelace", device);
      assert.equal(made.status, 200, JSON.stringify(made.body));
      const ada = sessionOf(made);
      const session = await step.whoIs(ada);
      assert.equal(session.principal.user.email, "ada@example.com");
      assert.ok(session.principal.scopes.includes("admin"), "she administers the deployment");
      assert.equal(session.principal.workspace.role, "owner", "and owns its first organization");
      const id = session.principal.user.id as string;

      // No password exists, in the answer or in the store.
      const ways = (await server.capability("identity.account.get", {}, ada)).body;
      assert.equal(ways.password, null);
      assert.deepEqual(ways.passkeys.map((entry: { name: string }) => entry.name), ["Phone"]);
      assert.equal(await server.database.accounts.password(id), undefined);
      // The link made her account once.
      assert.equal((await step.link(token)).status, 404);
      assert.equal((await step.createWithPassword(token, "Someone", madePassword())).status, 403);

      // She signs out, and her passkey signs her in again; a passkey needs no second step.
      await step.signOut(ada);
      assert.equal((await step.whoIs(ada)).principal, null);
      const back = await step.passkey(device);
      assert.equal(back.status, 200, JSON.stringify(back.body));
      assert.deepEqual(back.body, { step: "done" });
      const again = sessionOf(back);
      assert.equal((await step.whoIs(again)).principal.user.id, id);
      // A passkey that is not hers, or an answer to a challenge given to nobody, signs nobody in.
      assert.equal((await step.passkey(softwareAuthenticator())).status, 401);
      assert.equal((await server.call("POST", accountRoutes.passkey, { credential: device.get({ challenge: "made-up", rpId: "127.0.0.1", timeout: 1, userVerification: "required", allowCredentials: [] }, PAGE) }, page)).status, 401);

      // A second passkey can be added and named, and renamed; removing the last way in is refused.
      const key = softwareAuthenticator("EdDSA");
      const added = await step.addPasskey(again, key, "Security key");
      assert.equal(added.status, 200, JSON.stringify(added.body));
      assert.deepEqual(added.body.passkeys.map((entry: { name: string }) => entry.name), ["Phone", "Security key"]);
      const keyId = added.body.passkeys[1].id as string;
      const renamed = await server.capability("identity.passkey.rename", { id: keyId, name: "Ada's key" }, again);
      assert.deepEqual(renamed.body.passkeys.map((entry: { name: string }) => entry.name), ["Phone", "Ada's key"]);
      assert.equal((await step.passkey(key)).status, 200, "the second passkey signs in too");
      assert.equal((await server.capability("identity.passkey.remove", { id: keyId }, again)).status, 200);
      const last = (await server.capability("identity.account.get", {}, again)).body.passkeys[0].id as string;
      assert.equal((await server.capability("identity.passkey.remove", { id: last }, again)).status, 409, "the last way in stays");

      // A person's ways in are the person's on the page: no app or agent reaches them, over MCP or over HTTP.
      const assistant = await server.app("Assistant", again, "read write administer");
      const tools = await toolNames(server, assistant.headers);
      assert.ok(tools.includes("drive_file_list"));
      for (const name of ["identity_account_get", "identity_passkey_rename", "identity_passkey_remove", "identity_password_remove", "identity_secondstep_disable", "identity_account_recoverylink"]) {
        assert.ok(!tools.includes(name), name);
      }
      const called = await server.mcp("tools/call", { name: "identity_passkey_remove", arguments: { id: last } }, assistant.headers);
      assert.equal((called.body.result as Tool | undefined)?.isError ?? Boolean(called.body.error), true);
      assert.equal((await server.capability("identity.account.get", {}, assistant.headers)).status, 403);
      assert.equal((await server.capability("identity.account.get", {}, again)).body.passkeys.length, 1);
      // The account was announced to its organization, without any secret.
      const created = await server.database.work.audit.list({ workspace: "default", limit: 50 });
      assert.ok(!JSON.stringify(created).includes(token));
    });

  test(`${engine}: Bob chooses a password and the second step; wrong passwords slow down, and an unknown address gets the same answer (ACT-02)`,
    { skip: needsPostgres(engine), timeout: 180_000 }, async (context) => {
      const server = await workspace(context, engine);
      const step = steps(server);
      const { ada } = await firstAdministrator(server);
      const token = await invite(server, ada, "bob@example.com");
      assert.deepEqual((await step.link(token)).body, { kind: "invitation", email: "bob@example.com", workspaceName: "My organization", invitedByName: "Ada Lovelace", role: "member", accountExists: false });

      // A common password, his own name, or a short one is refused with the reason; the link stays good.
      for (const [password, reason] of [["password1234", "common"], ["Bob Example 1", "personal"], ["too short", "short"]]) {
        const refused = await step.createWithPassword(token, "Bob Example", password);
        assert.equal(refused.status, 400);
        assert.equal(refused.body.reason, reason, password);
      }
      const password = madePassword();
      const made = await step.createWithPassword(token, "Bob Example", password);
      assert.equal(made.status, 200, JSON.stringify(made.body));
      const bob = sessionOf(made);
      const bobId = (await step.whoIs(bob)).principal.user.id as string;
      assert.match((await server.database.accounts.password(bobId))!.hash, /^scrypt:1:/);

      // He adds the second step: the key is shown once, confirmed with a code, and ten recovery codes come back once.
      const started = await server.call("POST", accountRoutes.secondStep, {}, bob);
      assert.equal(started.status, 200, JSON.stringify(started.body));
      const secret = started.body.secret as string;
      assert.match(started.body.uri, /^otpauth:\/\/totp\//);
      assert.equal((await server.call("PUT", accountRoutes.secondStep, { code: "000000" === codeAt(secret, stepAt(Date.now())) ? "111111" : "000000" }, bob)).status, 400);
      const confirmed = await server.call("PUT", accountRoutes.secondStep, { code: codeAt(secret, stepAt(Date.now())) }, bob);
      assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
      const recoveryCodes = confirmed.body.recoveryCodes as string[];
      assert.equal(recoveryCodes.length, 10);
      assert.equal((await server.capability("identity.account.get", {}, bob)).body.secondStep.recoveryCodesLeft, 10);
      // The key is kept sealed, never in the account's own row.
      assert.ok(!JSON.stringify(await server.database.accounts.secondStep(bobId)).includes(secret));

      // The code is asked after the password.
      await step.signOut(bob);
      const first = await step.password("bob@example.com", password);
      assert.equal(first.status, 200);
      assert.equal(first.body.step, "code");
      assert.equal(first.headers["set-cookie"], undefined, "no session before the code");
      assert.equal((await step.code(first.body.ticket, "123456")).status, 401);
      const coded = await step.code(first.body.ticket, codeAt(secret, stepAt(Date.now()) + 1));
      assert.equal(coded.status, 200, JSON.stringify(coded.body));
      assert.equal((await step.whoIs(sessionOf(coded))).principal.user.id, bobId);
      assert.equal((await step.code(first.body.ticket, codeAt(secret, stepAt(Date.now()) + 1))).status, 401, "a ticket and a code are taken once");
      // A recovery code works once in place of the app's code.
      const second = await step.password("bob@example.com", password);
      assert.equal((await step.code(second.body.ticket, recoveryCodes[0])).status, 200);
      const third = await step.password("bob@example.com", password);
      assert.equal((await step.code(third.body.ticket, recoveryCodes[0])).status, 401);

      // A wrong password ten times: each answered alike, then the attempts are refused for a while.
      const wrong = madePassword();
      const answers = [];
      for (let attempt = 0; attempt < 10; attempt += 1) answers.push(await step.password("bob@example.com", wrong));
      assert.deepEqual(new Set(answers.map((answer) => answer.status)), new Set([401]));
      const slowed = await step.password("bob@example.com", password);
      assert.equal(slowed.status, 429, "even the right password waits");
      assert.ok(Number(slowed.headers["retry-after"]) >= 59);
      assert.equal(slowed.body.reason, "slow-down");
      // An address nobody has: the same answers, and the same slowing down.
      const unknown = [];
      for (let attempt = 0; attempt < 10; attempt += 1) unknown.push(await step.password("nobody@example.com", wrong));
      assert.deepEqual(unknown.map((answer) => [answer.status, answer.body]), answers.map((answer) => [answer.status, answer.body]));
      const nobody = await step.password("nobody@example.com", wrong);
      assert.deepEqual([nobody.status, nobody.body], [slowed.status, slowed.body]);
    });

  test(`${engine}: Ada invites Bob by a link; it makes his account once, and nobody uninvited registers (ACT-03)`,
    { skip: needsPostgres(engine), timeout: 120_000 }, async (context) => {
      const server = await workspace(context, engine);
      const step = steps(server);
      const { ada } = await firstAdministrator(server);
      // An invitation link is administration: on the page, not to an app over MCP.
      const assistant = await server.app("Assistant", ada, "read write administer");
      assert.ok(!(await toolNames(server, assistant.headers)).includes("organization_invitation_create"));
      const token = await invite(server, ada, "bob@example.com");
      const listed = (await server.capability("organization.invitation.list", {}, ada)).body as { email: string; link?: string }[];
      assert.deepEqual(listed.map((entry) => entry.email), ["bob@example.com"]);
      assert.ok(!JSON.stringify(listed).includes(token), "the link is shown once, in the answer that made it");

      // Bob opens it twice, at the same time: one account is made, the other opening is refused.
      const [one, two] = await Promise.all([
        step.createWithPassword(token, "Bob Example", madePassword()),
        step.createWithPasskey(token, "Bob Example", softwareAuthenticator()).catch(() => ({ status: 0, body: {}, headers: {} })),
      ]);
      assert.deepEqual([one.status, two.status].filter((status) => status === 200).length, 1, `${one.status} ${two.status}`);
      const account = await server.database.accounts.ownAccount("bob@example.com");
      assert.ok(account);
      assert.equal((await step.link(token)).status, 404);
      assert.equal((await step.createWithPassword(token, "Bob Again", madePassword())).status, 403);
      const members = (await server.capability("organization.member.list", {}, ada)).body as { userId: string; role: string }[];
      assert.equal(members.filter((member) => member.userId === account.userId).length, 1);

      // Someone uninvited at the address accounts are made at: no link, a made-up one, an old one. No registration.
      for (const body of [{ name: "Mallory", password: madePassword() }, { token: randomBytes(32).toString("base64url"), name: "Mallory", password: madePassword() }]) {
        const refused = await server.call("POST", accountRoutes.create, body, page);
        assert.equal(refused.status, 403);
        assert.match(refused.body.message, /invitation/);
      }
      assert.equal((await server.call("POST", accountRoutes.passkeyCreation, { token: randomBytes(32).toString("base64url") }, page)).status, 404);
      assert.equal(await server.database.accounts.ownAccount("mallory@example.com"), undefined);
      // A page elsewhere cannot make one either.
      assert.equal((await server.call("POST", accountRoutes.create, { name: "Mallory", password: madePassword() }, { origin: "https://elsewhere.example" })).status, 403);

      // Renewing an invitation ends its earlier link.
      const first = await invite(server, ada, "carol@example.com");
      await invite(server, ada, "carol@example.com");
      assert.equal((await step.link(first)).status, 404);
    });

  test(`${engine}: without mail, an administrator's link lets Bob in once and is audited; the last owner recovers on the server's machine (ACT-04)`,
    { skip: needsPostgres(engine), timeout: 120_000 }, async (context) => {
      const server = await workspace(context, engine);
      const step = steps(server);
      const { ada, id: adaId } = await firstAdministrator(server);
      const made = await step.createWithPasskey(await invite(server, ada, "bob@example.com"), "Bob Example", softwareAuthenticator());
      const bobId = (await step.whoIs(sessionOf(made))).principal.user.id as string;
      const bobBefore = sessionOf(made);

      // Bob loses his passkey. The workspace sends no mail: asking for a link answers alike for every address and says so.
      const asked = await server.call("POST", accountRoutes.recover, { email: "bob@example.com" }, page);
      assert.equal(asked.status, 202);
      assert.deepEqual(asked.body, { mail: false });
      assert.deepEqual((await server.call("POST", accountRoutes.recover, { email: "nobody@example.com" }, page)).body, asked.body);

      // An administrator issues a link: on the page, not by an app, and never for herself.
      const assistant = await server.app("Assistant", ada, "read write administer");
      assert.ok(!(await toolNames(server, assistant.headers)).includes("identity_account_recoverylink"));
      assert.equal((await server.capability("identity.account.recoverylink", { userId: bobId }, assistant.headers)).status, 403);
      assert.equal((await server.capability("identity.account.recoverylink", { userId: adaId }, ada)).status, 403);
      const issued = await server.capability("identity.account.recoverylink", { userId: bobId }, ada);
      assert.equal(issued.status, 200, JSON.stringify(issued.body));
      const token = tokenIn(issued.body.link as string, "recover");
      assert.deepEqual((await step.link(token)).body, { kind: "recovery", name: "Bob Example" });
      // A member cannot issue one.
      const grace = await server.person("grace", "member");
      assert.equal((await server.capability("identity.account.recoverylink", { userId: bobId }, grace)).status, 403);

      // The link lets Bob in once, ends his other sessions, and lets him choose a password without an old one.
      const used = await server.call("POST", accountRoutes.linkSignIn, { token }, page);
      assert.equal(used.status, 200, JSON.stringify(used.body));
      const bob = sessionOf(used);
      assert.equal((await step.whoIs(bob)).principal.user.id, bobId);
      assert.equal((await step.whoIs(bobBefore)).principal, null, "his other sessions ended");
      assert.equal((await server.call("POST", accountRoutes.linkSignIn, { token }, page)).status, 404, "the link works once");
      const chosen = await server.call("PUT", accountRoutes.setPassword, { password: madePassword(), reset: used.body.reset }, bob);
      assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
      assert.ok(chosen.body.password);
      const device = softwareAuthenticator();
      assert.equal((await step.addPasskey(bob, device, "New phone")).status, 200);

      // Issuing it and using it are in the audit, by ids and without the link.
      const audit = await server.database.work.audit.list({ workspace: "default", limit: 100 });
      const issuedRecord = audit.find((entry) => entry.capability === "identity.account.recoverylink" && entry.outcome === "done");
      assert.equal(issuedRecord?.actor.id, adaId);
      // A refused attempt is recorded too: the member who tried.
      assert.ok(audit.some((entry) => entry.capability === "identity.account.recoverylink" && entry.outcome === "forbidden" && entry.actor.id === "grace"));
      const usedRecord = audit.find((entry) => entry.capability === "identity.account.recover");
      assert.equal(usedRecord?.actor.id, bobId);
      assert.equal(usedRecord?.operation?.onBehalfOf, adaId);
      assert.ok(!JSON.stringify(audit).includes(token));

      // Later the last owner loses hers. The command on the server's machine prints a link, and does nothing a second
      // time while that link is unused; it is not for someone who is not an owner.
      await assert.rejects(recoverAccount(server.config, "bob@example.com"), Refused);
      await assert.rejects(recoverAccount(server.config, "nobody@example.com"), Refused);
      const printed = await recoverAccount(server.config, "ada@example.com");
      await assert.rejects(recoverAccount(server.config, "ada@example.com"), /still unused/);
      const machine = tokenIn(printed, "recover");
      const back = await server.call("POST", accountRoutes.linkSignIn, { token: machine }, page);
      assert.equal(back.status, 200, JSON.stringify(back.body));
      assert.equal((await step.whoIs(sessionOf(back))).principal.user.id, adaId);
      assert.equal((await step.whoIs(ada)).principal, null);
      assert.equal((await server.call("POST", accountRoutes.linkSignIn, { token: machine }, page)).status, 404);
      const records = await server.database.work.audit.list({ workspace: "default", actor: adaId, capability: "identity.account.recover", limit: 5 });
      assert.equal(records.length, 1);
    });
}

/** A free port on this machine for the stand-in provider. */
async function freePort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as { port: number };
  probe.close();
  return port;
}

/** The company's provider: the stand-in the browser tests use, for this test alone. */
async function provider(context: TestContext) {
  const port = await freePort();
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/oidc-provider.mjs", import.meta.url))], {
    env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(() => { child.kill(); });
  await once(child.stdout!, "data");
  return `http://127.0.0.1:${port}`;
}

/** Signs someone in through the provider, as the browser goes there and back. Answers the session it ends in, or the redirect. */
async function throughProvider(server: Workspace, person: string) {
  const started = await server.call("GET", "/workspace-api/sign-in/oidc?return=%23%2Ffiles");
  assert.equal(started.status, 302);
  const attempt = [started.headers["set-cookie"]].flat().map((value) => String(value).split(";")[0]).find((value) => value.startsWith("ow_sign_in="))!;
  const chooser = await fetch(String(started.headers.location)).then((response) => response.text());
  const link = new RegExp(`<a href="([^"]+)">${person}</a>`).exec(chooser)?.[1]?.replaceAll("&amp;", "&");
  assert.ok(link, person);
  const back = new URL(link);
  const finished = await server.call("GET", `${back.pathname}${back.search}`, undefined, { cookie: attempt });
  assert.equal(finished.status, 302);
  return finished;
}

for (const engine of engines) {
  test(`${engine}: the organization binds accounts to its provider at the next sign-in and turns its own sign-in off (ACT-05)`,
    { skip: needsPostgres(engine), timeout: 180_000 }, async (context) => {
      const issuer = await provider(context);
      const server = await workspace(context, engine, { WORKSPACE_OIDC_ISSUER: issuer, WORKSPACE_OIDC_CLIENT_ID: "workspace", WORKSPACE_OIDC_CLIENT_SECRET: "only-for-tests", WORKSPACE_OIDC_NAME: "Test directory" });
      const step = steps(server);
      assert.deepEqual((await step.whoIs({})).methods.map((method: { id: string }) => method.id), ["account", "oidc"], "both ways run side by side");
      const { ada, device } = await firstAdministrator(server);
      // Grace has an account of the workspace's own, with a password, a file and an assistant connected.
      const password = madePassword();
      const made = await step.createWithPassword(await invite(server, ada, "grace@example.com"), "Grace Hopper", password);
      const grace = sessionOf(made);
      const graceId = (await step.whoIs(grace)).principal.user.id as string;
      const folder = (await server.capability("drive.folder.create", { name: "Grace's plans" }, grace)).body.id as string;
      const assistant = await server.app("Grace's assistant", grace, "read write");
      const membershipsBefore = (await step.whoIs(grace)).workspaces;

      // Without the rule, nothing is bound: Katherine's account and the provider's Katherine stay two (ID-04).
      const katherine = await step.createWithPassword(await invite(server, ada, "katherine@example.com"), "Katherine Johnson", madePassword());
      const katherineId = (await step.whoIs(sessionOf(katherine))).principal.user.id as string;
      const unbound = await throughProvider(server, "Katherine Johnson");
      assert.notEqual((await step.whoIs(sessionOf(unbound))).principal.user.id, katherineId);

      // The organization confirms the rule: bind by the address the provider verified.
      const rule = await server.capability("admin.setting.change", { key: "identity.providerBinding", value: "address", expectedVersion: 0 }, ada);
      assert.equal(rule.status, 200, JSON.stringify(rule.body));

      // At her next sign-in through the provider Grace's account is bound: the same account, her file, her memberships, her assistant.
      const signedIn = await throughProvider(server, "Grace Hopper");
      const bound = sessionOf(signedIn);
      const session = await step.whoIs(bound);
      assert.equal(session.principal.user.id, graceId);
      assert.deepEqual(session.workspaces, membershipsBefore);
      assert.deepEqual((await server.capability("drive.file.list", {}, bound)).body.map((entry: { id: string }) => entry.id), [folder]);
      assert.equal((await server.capability("drive.file.list", {}, assistant.headers)).status, 200);
      assert.equal((await server.capability("identity.account.get", {}, bound)).body.boundTo, "Test directory");

      // Until the organization turns its own sign-in off, her password still works; after, it is refused with the reason.
      assert.equal((await step.password("grace@example.com", password)).status, 200);
      const off = await server.capability("admin.setting.change", { key: "identity.ownSignIn", value: false, expectedVersion: 0 }, ada);
      assert.equal(off.status, 200, JSON.stringify(off.body));
      const refused = await step.password("grace@example.com", password);
      assert.equal(refused.status, 403);
      assert.equal(refused.body.reason, "provider");
      assert.equal(refused.body.provider, "Test directory");
      assert.match(refused.body.message, /Test directory/);
      // A wrong password still says nothing more than wrong.
      assert.equal((await step.password("grace@example.com", madePassword())).status, 401);
      // The provider still signs her in, and Ada, whose account is not bound, still uses her passkey.
      assert.equal((await step.whoIs(sessionOf(await throughProvider(server, "Grace Hopper")))).principal.user.id, graceId);
      assert.equal((await step.passkey(device)).status, 200);
    });
}

for (const engine of engines) test(`${engine}: partner invitation destinations follow verified sign-in, answers and one-use links (SET-022)`,
  { skip: needsPostgres(engine), timeout: 120_000 }, async t => {
    const issuer = await provider(t);
    const server = await workspace(t, engine, { WORKSPACE_OIDC_ISSUER: issuer, WORKSPACE_OIDC_CLIENT_ID: "workspace", WORKSPACE_OIDC_CLIENT_SECRET: "only-for-tests" });
    const { ada } = await firstAdministrator(server);
    const { call, capability, database } = server;
    const step = steps(server);
    const ok = async (id: string, input: object, who = ada) => {
      const response = await capability(id, input, who);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body;
    };
    const doc = { type: "drive.file", id: (await ok("office.document.create", { kind: "doc", name: "Partner brief" })).id };
    const privateDoc = { type: "drive.file", id: (await ok("office.document.create", { kind: "smartdoc", name: "Private notes" })).id };
    const folder = { type: "drive.file", id: (await ok("drive.folder.create", { name: "Plans" })).id };
    await ok("drive.access.grant", { id: doc.id, subject: { kind: "members" }, role: "viewer" });
    await server.organization("home", "Another organization");
    const bob = await server.person("bob", "member", "home");
    const leo = await server.person("leo", "member", "home");
    const pat = await server.person("pat", "member", "home");
    const inviteTo = (email: string, destination?: typeof doc) => ok("organization.invitation.create", { email, destination, link: true });
    const answer = (id: string, who: Headers, method: "POST" | "DELETE" = "POST") => call(method, `/workspace-api/invitations/${id}`, undefined, who);
    const without = (body: unknown, id: string) => assert.equal(JSON.stringify(body).includes(id), false);
    const bobInvite = await inviteTo("bob@example.com", doc);
    without(bobInvite, doc.id);
    without(await ok("organization.invitation.list", {}), doc.id);
    without(await step.whoIs(bob), doc.id);
    without((await step.link(tokenIn(bobInvite.link, "join"))).body, doc.id);
    assert.equal((await answer(bobInvite.id, leo)).status, 404);
    assert.equal(await database.organization.arrival("default", "bob"), undefined);
    const accepted = await answer(bobInvite.id, bob);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.deepEqual(accepted.body.destination, doc);
    assert.equal(accepted.body.workspace.id, "default");
    assert.equal(await database.organization.invitation(bobInvite.id), undefined);
    assert.deepEqual(await database.organization.arrival("default", "bob"), doc);
    assert.equal(await database.organization.arrival("home", "bob"), undefined);

    const ordinary = await inviteTo("bob@example.com");
    without((await answer(ordinary.id, bob)).body, doc.id);
    assert.deepEqual(await database.organization.arrival("default", "bob"), doc, "an existing membership keeps its original arrival");

    const expiredLink = await inviteTo("leo@example.com", doc);
    const leoInvite = await inviteTo("leo@example.com", privateDoc);
    assert.equal((await step.link(tokenIn(expiredLink.link, "join"))).status, 404);
    const noAccess = await answer(leoInvite.id, leo);
    assert.equal(noAccess.status, 200);
    assert.equal(noAccess.body.workspace.id, "default");
    without(noAccess.body, privateDoc.id);
    assert.deepEqual(await database.organization.arrival("default", "leo"), privateDoc);
    assert.equal((await capability("office.doc.read", { id: privateDoc.id }, leo)).status, 404);
    const no = await inviteTo("pat@example.com", doc);
    assert.deepEqual((await answer(no.id, pat, "DELETE")).body, { workspace: null });
    assert.equal(await database.organization.arrival("default", "pat"), undefined);

    for (const destination of [folder, { type: "drive.file", id: "missing" }]) {
      const refused = await capability("organization.invitation.create", { email: "pat@example.com", destination }, ada);
      assert.equal(refused.status, 404, JSON.stringify(refused.body));
    }
    const withdrawn = await server.person("kim", "member", "home");
    const onceShared = { type: "drive.file", id: (await ok("office.document.create", { kind: "doc", name: "Partner agenda" })).id };
    await ok("drive.access.grant", { id: onceShared.id, subject: { kind: "members" }, role: "viewer" });
    const pending = await inviteTo("kim@example.com", onceShared);
    await ok("drive.access.revoke", { id: onceShared.id, subject: { kind: "members" } });
    const revoked = await answer(pending.id, withdrawn);
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.workspace.id, "default");
    without(revoked.body, onceShared.id);
    assert.equal((await capability("office.doc.read", { id: onceShared.id }, withdrawn)).status, 404);
    assert.equal((await capability("office.doc.read", { id: onceShared.id, range: { start: 0, end: 1, revision: 1 } }, withdrawn)).status, 404);

    const newcomer = await inviteTo("newcomer@example.test", doc);
    const start = await step.createWithPassword(tokenIn(newcomer.link, "join"), "New Member", madePassword());
    assert.equal(start.status, 200, JSON.stringify(start.body));
    assert.equal(start.body.joinedWorkspace, "default");
    const newSession = sessionOf(start);
    assert.deepEqual(await ok("organization.invitation.arrival", {}, newSession), { workspace: "default", destination: doc });
    const readArrival = async () => {
      const call = await server.mcp("tools/call", { name: "organization_invitation_arrival", arguments: {} }, newSession);
      return JSON.parse(call.body.result.content[0].text);
    };
    assert.deepEqual(await readArrival(), { workspace: "default", destination: doc });
    assert.deepEqual(await ok("organization.invitation.enter", { destination: onceShared }, newSession), { workspace: "default" });
    const beforeEntry = await ok("admin.event.list", { type: "organization.invitation.entered", limit: 100 });
    assert.equal(beforeEntry.filter((event: { type: string }) => event.type === "organization.invitation.entered").length, 0);
    assert.deepEqual(await ok("organization.invitation.enter", { destination: doc }, newSession), { workspace: "default", destination: doc });
    const entered = await server.mcp("tools/call", { name: "organization_invitation_enter", arguments: { destination: doc } }, newSession);
    assert.deepEqual(JSON.parse(entered.body.result.content[0].text), { workspace: "default", destination: doc });
    const arrivals = (await ok("admin.event.list", { type: "organization.invitation.entered", limit: 100 })) as { type: string; subject: string; data: object }[];
    const marked = arrivals.filter(e => e.type === "organization.invitation.entered");
    assert.equal(marked.length, 1);
    assert.deepEqual(marked[0].data, { member: marked[0].subject });
    await ok("drive.access.revoke", { id: doc.id, subject: { kind: "members" } });
    assert.deepEqual(await readArrival(), { workspace: "default" });
    await ok("drive.access.grant", { id: doc.id, subject: { kind: "members" }, role: "viewer" });
    const linked = await inviteTo("pat@example.com", privateDoc);
    const token = tokenIn(linked.link, "join");
    without((await step.link(token)).body, privateDoc.id);
    assert.equal((await call("POST", accountRoutes.join, { token }, pat)).status, 200);
    assert.equal((await call("POST", accountRoutes.join, { token }, pat)).status, 404);
    assert.deepEqual(await database.organization.arrival("default", "pat"), privateDoc);
    assert.equal((await capability("office.doc.read", { id: privateDoc.id }, pat)).status, 404);

    await ok("admin.setting.change", { key: "workspace.mcpAdministration", expectedVersion: 0, value: true });
    const narrow = await server.app("Partner invitations", ada, { scope: "read write administer", items: [
      { ...kindGrant("organization.invitation", "send_invitation"), audience: ["unrelated@example.com"] },
    ] });
    const restricted = await server.mcp("tools/call", { name: "organization_invitation_create",
      arguments: { email: "unrelated@example.com", destination: doc } }, narrow.headers);
    assert.equal(restricted.body.result.structuredContent.code, "forbidden");
    assert.equal((await database.organization.invitationsFor("unrelated@example.com", Date.now())).length, 0);
    const assistant = await server.app("Invitations assistant", ada, "read write administer");
    const delegated = async (email: string, destination: typeof doc) => {
      const attempt = () => server.mcp("tools/call", { name: "organization_invitation_create", arguments: { email, destination } }, assistant.headers);
      let result = (await attempt()).body.result;
      if (result.structuredContent?.detail?.request?.id) {
        await ok("workspace.request.decide", { id: result.structuredContent.detail.request.id, decision: "approve" });
        result = (await attempt()).body.result;
      }
      return result;
    };
    const bobs = { type: "drive.file", id: (await ok("office.document.create", { kind: "doc", name: "Bob’s private notes" }, bob)).id };
    const denied = await delegated("unrelated@example.com", bobs);
    assert.equal(denied.structuredContent?.code, "not_found", JSON.stringify(denied));
    const tool = await delegated("grace@example.com", doc);
    assert.equal(tool.isError ?? false, false, JSON.stringify(tool));
    without(tool, doc.id);
    const grace = await step.whoIs(sessionOf(await throughProvider(server, "Grace Hopper")));
    assert.deepEqual(await database.organization.arrival("default", grace.principal.user.id), doc);
    assert.deepEqual(await database.organization.invitations("default"), []);
  });

for (const engine of engines) test(`${engine}: the first signed-in deployment administrator can create another organization (#577)`,
  { skip: needsPostgres(engine), timeout: 120_000 }, async context => {
    const server = await workspace(context, engine);
    const step = steps(server);
    const printed = await nameFirstAdministrator(server.config, "ada@example.com");
    const password = madePassword();
    const made = await step.createWithPassword(tokenIn(printed, "join"), "Ada Lovelace", password);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    await step.signOut(sessionOf(made));
    const who = sessionOf(await step.password("ada@example.com", password));
    const session = await step.whoIs(who);
    assert.equal(session.principal.user.id, "local-user");
    assert.ok(session.principal.scopes.includes("admin"));
    const create = (actor: Headers) => server.capability("organization.organization.create", { name: "Studio" }, actor);
    const result = await create(who);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal((await server.database.organization.member(result.body.id, session.principal.user.id))?.role, "owner");
    assert.equal((await step.whoIs(who)).workspaces.length, 2);
    const member = await server.person("bob", "owner");
    assert.equal((await create(member)).status, 403, "an organization's owner cannot administer the deployment");
    const assistant = await server.app("Ordinary app", who, "read write");
    assert.equal((await create(assistant.headers)).status, 403, "the caller's deployment authority is not inherited by an ordinary app");
  });

test("an accountless workspace still has exactly one organization (#577)", async context => {
  const server = await workspace(context, "sqlite", { WORKSPACE_AUTH: "local" });
  const session = await steps(server).whoIs(page);
  assert.deepEqual(session.methods.map((method: { kind: string }) => method.kind), ["local"]);
  assert.equal(session.principal.user.id, "local-user");
  const response = await server.capability("organization.organization.create", { name: "Studio" }, page);
  assert.equal(response.body.code, "unsupported", JSON.stringify(response.body));
  assert.equal((await server.database.organization.organizations()).length, 1);
});
