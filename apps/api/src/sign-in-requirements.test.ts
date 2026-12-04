import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { routes } from "@open-workspace/core/api";
import { ssoAppCapabilities } from "@open-workspace/core/sign-in-service";
import { accountRoutes, memberPasskeys, secondStepReset, type PasskeyCreation, type PasskeyRequest, type SignInOwed } from "@open-workspace/core/accounts";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { softwareAuthenticator, type SoftwareAuthenticator } from "@open-workspace/identity-server/authenticator";
import { codeAt, stepAt } from "@open-workspace/identity-server/totp";
import { nameFirstAdministrator } from "./first-administrator.ts";
import { accountsServer, PAGE, type Headers } from "./testing.ts";

/*
 * What an organization requires of how its members sign in (BP18), through HTTP and MCP, on SQLite and on PostgreSQL.
 *
 * ADT-04: with the second step required, a member with a password and none cannot reach the workspace until they
 *         enroll; a member of a group the organization does not ask it of can; a new member inside the enrollment
 *         period can; an old session, a session that switches organization and a password-only session of an account
 *         with a second step are held to it; a locked-out member gets back in with a recovery code or an
 *         administrator's reset.
 * ADT-05: with security keys required for a group, its member signs in with a key that cannot be synced and is
 *         refused with a synced passkey or a code.
 *
 * Every password, code and key is made by the test or the server under test and thrown away with its database.
 */

type Engine = "sqlite" | "postgres";
const page: Headers = { origin: PAGE };
const madePassword = () => `${randomBytes(9).toString("base64url")} lantern orchard`;

async function on(context: TestContext, engine: Engine) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());
  const server = await accountsServer(context, {
    WORKSPACE_AUTH: "accounts", WORKSPACE_OIDC_ISSUER: "", WORKSPACE_OIDC_CLIENT_ID: "",
    ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  });
  const { call, capability } = server;
  const sessionOf = (response: { headers: Record<string, unknown> }): Headers => {
    const cookies = [response.headers["set-cookie"]].flat().filter((value): value is string => typeof value === "string");
    const session = cookies.map((value) => value.split(";")[0]).find((value) => value.startsWith("ow_session=") && value.length > "ow_session=".length);
    assert.ok(session, "a session was started");
    return { cookie: session, origin: PAGE };
  };
  const tokenIn = (text: string, kind: "join" | "recover") => new RegExp(`#/${kind}/([\\w-]+)`).exec(text)![1];
  const state = async (who: Headers) => (await call("GET", "/workspace-api/session", undefined, who)).body as { principal: { user: { id: string } } | null; owed?: SignInOwed };
  /** Whether the session reaches the workspace: its own answer, a route and a capability agree. */
  async function reaches(who: Headers) {
    const [session, files, tool] = [await state(who), await call("GET", "/workspace-api/files", undefined, who), await capability("drive.file.list", {}, who)];
    const answers = [Boolean(session.principal), files.status === 200, tool.status === 200];
    assert.ok(answers.every((answer) => answer === answers[0]), `the ways in disagree: ${JSON.stringify(answers)}`);
    return answers[0];
  }
  // The first administrator, Ada, signs in with a passkey: it verifies her, so no requirement keeps her out.
  const adaDevice = softwareAuthenticator("ES256", true);
  const printed = await nameFirstAdministrator(server.config, "ada@example.com");
  const options = await call("POST", accountRoutes.passkeyCreation, { token: tokenIn(printed, "join"), name: "Ada Lovelace" }, page);
  const made = await call("POST", accountRoutes.create, { token: tokenIn(printed, "join"), name: "Ada Lovelace", credential: adaDevice.create(options.body as PasskeyCreation, PAGE), passkeyName: "Phone" }, page);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const ada = sessionOf(made);

  /** A member with a password, invited by Ada. */
  async function member(email: string, name: string) {
    const invited = await capability("organization.invitation.create", { email, role: "member", link: true }, ada);
    assert.equal(invited.status, 200, JSON.stringify(invited.body));
    const password = madePassword();
    const created = await call("POST", accountRoutes.create, { token: tokenIn(invited.body.link as string, "join"), name, password }, page);
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const first = sessionOf(created);
    return { email, password, first, id: (await state(first)).principal!.user.id };
  }
  const password = (email: string, secret: string) => call("POST", accountRoutes.password, { email, password: secret }, page);
  /** Sets up the second step from a session, and answers its key and recovery codes. */
  async function enroll(who: Headers) {
    const started = await call("POST", accountRoutes.secondStep, {}, who);
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const secret = started.body.secret as string;
    const confirmed = await call("PUT", accountRoutes.secondStep, { code: codeAt(secret, stepAt(Date.now())) }, who);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    return { secret, codes: confirmed.body.recoveryCodes as string[] };
  }
  async function addPasskey(who: Headers, device: SoftwareAuthenticator, securityKey = false) {
    const asked = await call("POST", accountRoutes.passkeyCreation, securityKey ? { securityKey: true } : {}, who);
    if (asked.status !== 200) return asked;
    if (securityKey) assert.equal((asked.body as PasskeyCreation).authenticatorSelection.authenticatorAttachment, "cross-platform");
    return call("POST", accountRoutes.passkeys, { name: "Key", credential: device.create(asked.body as PasskeyCreation, PAGE) }, who);
  }
  async function withPasskey(device: SoftwareAuthenticator) {
    const asked = await call("POST", accountRoutes.passkeyOptions, {}, page);
    return call("POST", accountRoutes.passkey, { credential: device.get(asked.body as PasskeyRequest, PAGE) }, page);
  }
  /** Changes a setting of the organization, or of one of its groups, against the version it stands at. */
  async function set(key: string, value: string | number | boolean, groupId?: string) {
    const place = groupId ? { groupId } : {};
    const listed = (await capability("admin.setting.list", groupId ? { scope: "group", groupId } : { scope: "organization" }, ada)).body as { key: string; own?: { version: number } }[];
    const changed = await capability("admin.setting.change", { key, value, expectedVersion: listed.find((entry) => entry.key === key)?.own?.version ?? 0, ...place }, ada);
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
  }
  async function group(name: string, ...members: string[]) {
    const saved = await capability("organization.group.save", { name }, ada);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    for (const userId of members) {
      const added = await capability("organization.group.add", { id: saved.body.id, kind: "user", member: userId }, ada);
      assert.equal(added.status, 200, JSON.stringify(added.body));
    }
    return saved.body.id as string;
  }
  /** An MCP tool's answer as JSON, or its refusal. */
  const tool = async (name: string, input: object, headers: Headers) => {
    const answer = await server.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, headers);
    const result = answer.body?.result;
    if (!result) return { refused: true, body: answer.body as unknown };
    const text = (result.content as { text: string }[]).map((part) => part.text).join("");
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* A refusal may be plain text. */ }
    return { refused: Boolean(result.isError), body: result.structuredContent ?? body };
  };
  return { ...server, tool, ada, adaDevice, sessionOf, tokenIn, state, reaches, member, password, enroll, addPasskey, withPasskey, set, group };
}

for (const engine of ["sqlite", "postgres"] as const) {
  const where = engine === "sqlite" ? "SQLite" : "PostgreSQL";

  test(`ADT-04 on ${where}: a required second step keeps a member out until they enroll, by organization and by group, with recovery`, async (context) => {
    const { call, capability, database, app, confirm, tool, ada, sessionOf, tokenIn, state, reaches, member, password, enroll, addPasskey, set, group } = await on(context, engine);
    const bob = await member("bob@example.com", "Bob Kahn");
    const carol = await member("carol@example.com", "Carol Shaw");
    const dan = await member("dan@example.com", "Dan Bricklin");
    for (const each of [bob, carol, dan]) assert.equal(await reaches(each.first), true);

    // Only the group Finance is asked first: Bob, who is in it, owes the second step from his next call.
    const finance = await group("Finance", bob.id);
    await set("identity.secondStep", "required", finance);
    assert.equal(await reaches(bob.first), false, "an old session after the policy change");
    assert.equal(await reaches(carol.first), true);
    const owed = (await state(bob.first)).owed!;
    assert.deepEqual([owed.requirement, owed.name, owed.email, owed.next], ["second-step", "Bob Kahn", "bob@example.com", "enroll"]);
    // A new sign-in with the password alone is no better, on a second device either.
    const again = await password(bob.email, bob.password);
    assert.deepEqual([again.status, again.body.step], [200, "done"]);
    const second = sessionOf(again);
    assert.equal(await reaches(second), false);
    // What an owing session cannot do: approve an app, change its password, join by a link, or read its own ways in.
    const registered = (await call("POST", "/workspace-api/oauth/register", { client_name: "Notes", grant_types: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"] })).body.client_id as string;
    const device = (await call("POST", "/workspace-api/oauth/device", new URLSearchParams({ client_id: registered, scope: "read write" }).toString(), { "content-type": "application/x-www-form-urlencoded" })).body;
    assert.equal((await call("POST", "/workspace-api/oauth/request", { userCode: device.user_code }, second)).status, 401);
    assert.equal((await call("PUT", accountRoutes.setPassword, { password: madePassword(), current: bob.password }, second)).status, 401);
    assert.equal((await call("PUT", accountRoutes.setPassword, { password: madePassword(), reset: "not-a-ticket" }, second)).status, 401);
    assert.equal((await capability("identity.account.get", {}, second)).status, 401);
    assert.equal((await call("PUT", "/workspace-api/session/workspace", { workspace: "default" }, second)).status, 401);

    // He enrolls from that session: it counts from then on. His other session, which gave no code, gives one.
    const bobs = await enroll(second);
    assert.equal(await reaches(second), true);
    assert.equal(await reaches(bob.first), false);
    assert.equal((await state(bob.first)).owed!.next, "present");
    assert.equal((await call("POST", accountRoutes.passkeyCreation, {}, bob.first)).status, 403, "a password alone adds no way in beside the second step");
    assert.equal((await call("POST", accountRoutes.presentSecondStep, { code: "000000" === codeAt(bobs.secret, stepAt(Date.now()) + 1) ? "111111" : "000000" }, bob.first)).status, 401);
    assert.equal((await call("POST", accountRoutes.presentSecondStep, { code: codeAt(bobs.secret, stepAt(Date.now()) + 1) }, bob.first)).status, 200);
    assert.equal(await reaches(bob.first), true);
    // From now on his password asks for the code before any session is started.
    assert.equal((await password(bob.email, bob.password)).body.step, "code");

    // The whole organization, with an enrollment period for those whose account is new: Carol and Dan joined just now.
    await set("identity.secondStepEnrollmentDays", 7);
    await set("identity.secondStep", "required");
    assert.equal(await reaches(carol.first), true, "inside the enrollment period");
    await set("identity.secondStepEnrollmentDays", 0);
    assert.equal(await reaches(carol.first), false);
    assert.equal(await reaches(dan.first), false);
    // A date still to come gives notice: nobody is held to it before.
    await set("identity.secondStepFrom", "2999-01-01");
    assert.equal(await reaches(carol.first), true);
    await set("identity.secondStepFrom", "2020-01-01");
    assert.equal(await reaches(carol.first), false);
    // A passkey satisfies it: Carol adds one from her owing session, which has nothing stronger to protect.
    const carolsPhone = softwareAuthenticator("ES256", true);
    assert.equal((await addPasskey(carol.first, carolsPhone)).status, 200);
    assert.equal(await reaches(carol.first), true);
    // Her password alone, afterwards, must not add another: she signs in again with the passkey.
    const weak = sessionOf(await password(carol.email, carol.password));
    assert.equal((await state(weak)).owed!.next, "sign-in");
    const refused = await addPasskey(weak, softwareAuthenticator());
    assert.deepEqual([refused.status, refused.body.reason], [403, "sign-in-again"]);
    assert.equal((await call("POST", accountRoutes.secondStep, {}, weak)).status, 403);
    // Ada, who signs in with a passkey, was never asked.
    assert.equal(await reaches(ada), true);

    // Recovery. Bob lost his authenticator: a recovery code is his second step, once.
    const ticket = (await password(bob.email, bob.password)).body.ticket as string;
    const recovered = await call("POST", accountRoutes.code, { ticket, code: bobs.codes[0] }, page);
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.equal(await reaches(sessionOf(recovered)), true);
    // Without codes, an administrator takes his second step off: his sessions end, and he enrolls again at sign-in.
    assert.equal((await capability(secondStepReset.id, { userId: bob.id }, carol.first)).status, 403);
    assert.equal((await capability(secondStepReset.id, { userId: bob.id }, bob.first)).status, 403);
    const reset = await capability(secondStepReset.id, { userId: bob.id }, ada);
    assert.deepEqual([reset.status, reset.body], [200, { reset: true }]);
    assert.equal((await state(second)).principal, null);
    assert.equal((await state(second)).owed, undefined, "his sessions ended");
    const fresh = sessionOf(await password(bob.email, bob.password));
    assert.equal((await state(fresh)).owed!.next, "enroll");
    await enroll(fresh);
    assert.equal(await reaches(fresh), true);
    // An administrator's recovery link, for a forgotten password: the session chooses a password with its ticket and
    // owes the second step all the same.
    const link = await capability("identity.account.recoverylink", { userId: dan.id }, ada);
    assert.equal(link.status, 200, JSON.stringify(link.body));
    const linked = await call("POST", accountRoutes.linkSignIn, { token: tokenIn(link.body.link as string, "recover") }, page);
    assert.equal(linked.status, 200, JSON.stringify(linked.body));
    const dans = sessionOf(linked);
    assert.equal(await reaches(dans), false);
    const chosen = madePassword();
    assert.equal((await call("PUT", accountRoutes.setPassword, { password: chosen, reset: linked.body.reset }, dans)).status, 200);
    assert.equal(await reaches(dans), false);
    await enroll(dans);
    assert.equal(await reaches(dans), true);

    // Over MCP, where the organization opens administration to apps: Ada's console asks her first, as it cannot be undone.
    const console = await app("Console", ada, "read write administer");
    assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada)).status, 200);
    const asked = await tool(secondStepReset.id, { userId: dan.id }, console.headers);
    assert.equal(asked.refused, true);
    assert.equal(await reaches(dans), true);
    assert.equal(await confirm(asked.body, ada), true, JSON.stringify(asked.body));
    const viaMcp = await tool(secondStepReset.id, { userId: dan.id }, console.headers);
    assert.deepEqual([viaMcp.refused, viaMcp.body], [false, { reset: true }]);
    assert.equal(await reaches(dans), false);
    // A member's own app is never an administrator's.
    const bobsApp = await app("Notes", fresh, "read write");
    assert.equal((await tool(secondStepReset.id, { userId: carol.id }, bobsApp.headers)).refused, true);

    // The audit names who took whose second step off, and it is a declared event.
    const records = (await capability("admin.audit.list", { capability: secondStepReset.id }, ada)).body as { actor: { id: string }; outcome: string; operation?: { resource?: { id: string } } }[];
    assert.deepEqual(records.filter((record) => record.outcome === "done").map((record) => record.operation?.resource?.id).sort(), [bob.id, dan.id].sort());
    assert.ok(records.some((record) => record.outcome === "forbidden"));
    const events = (await capability("admin.event.list", { type: "identity.account.secondstep.reset" }, ada)).body as { subject: string }[];
    assert.deepEqual(events.map((event) => event.subject).sort(), [bob.id, dan.id].sort());
    // A session begun before sessions said how they signed in satisfies nothing.
    const old = randomBytes(16).toString("hex");
    const { createHash } = await import("node:crypto");
    await database.accounts.putSession(createHash("sha256").update(old).digest("hex"), dan.id, Date.now(), Date.now() + 60_000);
    assert.equal(await reaches({ cookie: `ow_session=${old}`, origin: PAGE }), false);
  });

  test(`ADT-04 on ${where}: a session that works in another organization approves no app for one whose requirement it did not meet`, async (context) => {
    const { call, capability, database, organization, ada, reaches, member, set } = await on(context, engine);
    const bob = await member("bob@example.com", "Bob Kahn");
    await organization("elsewhere", "Elsewhere Inc.");
    await database.organization.putMember("elsewhere", bob.id, "member", "active", "test", Date.now());
    const formed = (values: Record<string, string>) => [new URLSearchParams(values).toString(), { "content-type": "application/x-www-form-urlencoded" }] as const;
    const page = (location: string) => Object.fromEntries(new URLSearchParams(new URL(location).hash.slice("#/authorize?".length)));
    const ask = (request: Record<string, string>, who: Headers) => call("POST", "/workspace-api/oauth/request", { ...request, workspace: "default" }, who);
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authorize = (client: string, redirect: string, scope: string, extra: Record<string, string> = {}, who: Headers = {}) => call("GET", `/workspace-api/oauth/authorize?${new URLSearchParams({
      response_type: "code", client_id: client, redirect_uri: redirect, scope, state: "s", nonce: "n", code_challenge: challenge, code_challenge_method: "S256", ...extra })}`, undefined, who);
    const notes = "http://127.0.0.1:7777/cb";
    const browserApp = (await call("POST", "/workspace-api/oauth/register", { client_name: "Notes", redirect_uris: [notes], grant_types: ["authorization_code", "refresh_token"] })).body.client_id as string;
    const program = (await call("POST", "/workspace-api/oauth/register", { client_name: "Terminal", grant_types: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"] })).body.client_id as string;
    const wiki = "https://wiki.example.com/callback";
    const made = await capability(ssoAppCapabilities.create.id, { name: "Wiki", redirectUris: [wiki], kind: "public" }, ada);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const tool = made.body.app.id as string;

    // Bob's password session moves to Elsewhere, and allows the wiki for the organization while nothing is required.
    assert.equal((await call("PUT", routes.sessionWorkspace, { workspace: "elsewhere" }, bob.first)).status, 200);
    const asked = await ask(page(String((await authorize(tool, wiki, "openid profile")).headers.location)), bob.first);
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    const allowed = await call("POST", "/workspace-api/oauth/consent", { ...page(String((await authorize(tool, wiki, "openid profile")).headers.location)), approve: true, account: bob.id, workspace: "default" }, bob.first);
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));

    // The organization requires the second step. Elsewhere does not, so the session still works there.
    await set("identity.secondStep", "required");
    assert.equal(await reaches(bob.first), true);

    // It approves no device code, no app in a browser and no sign-in app for the organization, and signs in to none silently.
    const device = (await call("POST", "/workspace-api/oauth/device", ...formed({ client_id: program, scope: "read write" }))).body;
    const deviceAsk = await ask({ userCode: device.user_code }, bob.first);
    assert.deepEqual([deviceAsk.status, deviceAsk.body.code], [401, "login_required"], JSON.stringify(deviceAsk.body));
    assert.match(deviceAsk.body.message as string, /requires 2-Step Verification/);
    assert.equal((await call("POST", "/workspace-api/oauth/consent", { userCode: device.user_code, approve: true, account: bob.id, workspace: "default" }, bob.first)).status, 401);
    const browserAsk = await ask(page(String((await authorize(browserApp, notes, "read write")).headers.location)), bob.first);
    assert.deepEqual([browserAsk.status, browserAsk.body.code], [401, "login_required"]);
    const toolAsk = await ask(page(String((await authorize(tool, wiki, "openid profile")).headers.location)), bob.first);
    assert.deepEqual([toolAsk.status, toolAsk.body.code], [401, "login_required"]);
    const quiet = new URL(String((await authorize(tool, wiki, "openid profile", { prompt: "none" }, bob.first)).headers.location));
    assert.deepEqual([quiet.searchParams.get("error"), quiet.searchParams.get("code")], ["login_required", null]);
    // The device code was never approved: its program gets no token.
    const polled = await call("POST", "/workspace-api/oauth/token", ...formed({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: device.device_code, client_id: program }));
    assert.notEqual(polled.status, 200);

    // An app for Elsewhere, which requires nothing, is still approved from the same session.
    const elsewhereAsk = await call("POST", "/workspace-api/oauth/request", { userCode: device.user_code, workspace: "elsewhere" }, bob.first);
    assert.equal(elsewhereAsk.status, 200, JSON.stringify(elsewhereAsk.body));
  });

  test(`ADT-04 on ${where}: an app stops at its refresh once its person owes the step, and an administrator's reset signs them out, apps included`, async (context) => {
    const { capability, token, app, ada, sessionOf, state, reaches, member, password, enroll, set } = await on(context, engine);
    const erin = await member("erin@example.com", "Erin Brockovich");
    // Approved while nothing was required: the app works, and refreshes.
    const notes = await app("Notes", erin.first, "read write");
    assert.equal((await capability("drive.file.list", {}, notes.headers)).status, 200);
    let refresh = notes.tokens.refresh_token as string;
    const renewed = await token({ grant_type: "refresh_token", refresh_token: refresh, client_id: notes.client });
    assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
    refresh = renewed.body.refresh_token as string;

    // Once the organization requires the step and her account has none, the app stops at its next refresh.
    await set("identity.secondStep", "required");
    const stopped = await token({ grant_type: "refresh_token", refresh_token: refresh, client_id: notes.client });
    assert.deepEqual([stopped.status, stopped.body.error], [400, "invalid_grant"]);
    assert.match(stopped.body.error_description as string, /requires 2-Step Verification/);
    // She sets it up; an app she signs in again refreshes.
    await enroll(erin.first);
    assert.equal(await reaches(erin.first), true);
    const terminal = await app("Terminal", erin.first, "read write");
    const fresh = await token({ grant_type: "refresh_token", refresh_token: terminal.tokens.refresh_token as string, client_id: terminal.client });
    assert.equal(fresh.status, 200, JSON.stringify(fresh.body));

    // An administrator takes her second step off: it is a sign-out, her apps' tokens included, and is told as one.
    const reset = await capability(secondStepReset.id, { userId: erin.id }, ada);
    assert.deepEqual([reset.status, reset.body], [200, { reset: true }]);
    assert.equal(await reaches(erin.first), false);
    assert.equal((await capability("drive.file.list", {}, { authorization: `Bearer ${fresh.body.access_token as string}` })).status, 401);
    const ended = (await capability("admin.event.list", { type: "identity.session.ended" }, ada)).body as { subject: string; data?: { all: boolean; apps: number } }[];
    assert.ok(ended.some((event) => event.subject === erin.id), JSON.stringify(ended));

    // Taking off a second step she no longer has changes nothing and signs nobody out.
    const back = sessionOf(await password(erin.email, erin.password));
    assert.equal((await state(back)).owed?.next, "enroll");
    const nothing = await capability(secondStepReset.id, { userId: erin.id }, ada);
    assert.deepEqual([nothing.status, nothing.body], [200, { reset: false }]);
    // Her new session, which owes the step again, is still there to set it up.
    assert.equal((await state(back)).owed?.next, "enroll", "her new session stands");
    const events = (await capability("admin.event.list", { type: "identity.session.ended" }, ada)).body as { subject: string }[];
    assert.equal(events.filter((event) => event.subject === erin.id).length, ended.filter((event) => event.subject === erin.id).length);
  });

  test(`ADT-04 on ${where}: a group the organization exempts is not asked the second step, as in Google Workspace`, async (context) => {
    const { reaches, member, set, group, state } = await on(context, engine);
    const gina = await member("gina@example.com", "Gina Contractor");
    const hal = await member("hal@example.com", "Hal Employee");
    const contractors = await group("Contractors", gina.id);
    await set("identity.secondStep", "required");
    assert.equal(await reaches(gina.first), false);
    // The group's own setting overrides the organization's: its members are not asked.
    await set("identity.secondStepApplies", false, contractors);
    assert.equal(await reaches(gina.first), true);
    assert.equal(await reaches(hal.first), false);
    assert.equal((await state(hal.first)).owed!.requirement, "second-step");
    // A security key the organization requires is not exempted by it.
    await set("identity.securityKey", "required");
    assert.equal((await state(gina.first)).owed!.requirement, "security-key");
  });

  test(`ADT-05 on ${where}: a group that must use security keys signs in with one that cannot be synced, and with nothing less`, async (context) => {
    const { call, capability, mcp, app, ada, adaDevice, sessionOf, state, reaches, member, password, enroll, addPasskey, withPasskey, set, group } = await on(context, engine);
    const erin = await member("erin@example.com", "Erin Brockovich");
    const frank = await member("frank@example.com", "Frank Abagnale");
    const erins = await enroll(erin.first);
    const administrators = await group("Payments", erin.id);
    await set("identity.securityKey", "required", administrators);

    // Her password and code are not enough any more, and neither is a passkey her phone syncs.
    assert.equal(await reaches(erin.first), false);
    assert.equal(await reaches(frank.first), true);
    const ticket = (await password(erin.email, erin.password)).body.ticket as string;
    const coded = sessionOf(await call("POST", accountRoutes.code, { ticket, code: codeAt(erins.secret, stepAt(Date.now()) + 1) }, page));
    assert.deepEqual([(await state(coded)).owed!.requirement, (await state(coded)).owed!.next], ["security-key", "enroll"]);
    const phone = softwareAuthenticator("ES256", true);
    assert.equal((await addPasskey(coded, phone, true)).status, 200);
    assert.equal(await reaches(coded), false, "a synced passkey is not a security key");
    const synced = await withPasskey(phone);
    assert.equal(synced.status, 200, JSON.stringify(synced.body));
    assert.equal(await reaches(sessionOf(synced)), false);
    // A password-only session of hers gives its code first: it adds nothing beside the second step she has.
    const weak = sessionOf(await call("POST", accountRoutes.code, { ticket: (await password(erin.email, erin.password)).body.ticket, code: erins.codes[0] }, page));
    assert.equal((await state(weak)).owed!.requirement, "security-key");

    // She adds a key that says it cannot be backed up, from the session that gave her code: that session counts.
    const key = softwareAuthenticator("EdDSA");
    assert.equal((await addPasskey(coded, key, true)).status, 200);
    assert.equal(await reaches(coded), true);
    // From now on she signs in with the key; the other sessions sign in again with it, and add nothing meanwhile.
    const keyed = await withPasskey(key);
    assert.equal(await reaches(sessionOf(keyed)), true);
    assert.equal((await state(weak)).owed!.next, "sign-in");
    assert.equal((await addPasskey(weak, softwareAuthenticator(), true)).status, 403);
    assert.equal(await reaches(sessionOf(await withPasskey(phone))), false);

    // An app she connects with a session that counts works; an owing session approves none.
    const notes = await app("Notes", sessionOf(keyed), "read write");
    assert.equal((await capability("drive.file.list", {}, notes.headers)).status, 200);
    assert.equal((await mcp("tools/list", {}, notes.headers)).status, 200);
    await assert.rejects(app("Other", weak, "read write"));

    // She loses the key. Her password and code ask her to sign in with it, which she cannot: an administrator removes it.
    const viaCode = async (code: string) => sessionOf(await call("POST", accountRoutes.code, { ticket: (await password(erin.email, erin.password)).body.ticket, code }, page));
    assert.equal((await state(await viaCode(erins.codes[1]))).owed!.next, "sign-in");
    const listed = await capability(memberPasskeys.list.id, { userId: erin.id }, ada);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    const keys = listed.body.passkeys as { id: string; securityKey: boolean }[];
    assert.deepEqual(keys.map((entry) => entry.securityKey).sort(), [false, true]);
    assert.ok(!JSON.stringify(listed.body).includes("publicKey"), "no key is answered");
    assert.equal((await capability(memberPasskeys.list.id, { userId: erin.id }, frank.first)).status, 403);
    const lostKey = keys.find((entry) => entry.securityKey)!.id;
    assert.equal((await capability(memberPasskeys.remove.id, { userId: erin.id, id: lostKey }, frank.first)).status, 403);
    const removed = await capability(memberPasskeys.remove.id, { userId: erin.id, id: lostKey }, ada);
    assert.deepEqual([removed.status, removed.body], [200, { removed: true }]);
    // It signs in no more, and whatever was signed in signs in again, her app included.
    assert.equal(await reaches(sessionOf(keyed)), false);
    assert.notEqual((await withPasskey(key)).status, 200);
    assert.equal((await capability("drive.file.list", {}, notes.headers)).status, 401);
    const told = (await capability("admin.event.list", { type: "identity.account.passkey.removed" }, ada)).body as { subject: string }[];
    assert.deepEqual(told.map((entry) => entry.subject), [erin.id]);
    const audited = (await capability("admin.audit.list", { capability: memberPasskeys.remove.id }, ada)).body as { outcome: string }[];
    assert.deepEqual(audited.map((entry) => entry.outcome).sort(), ["done", "forbidden"]);
    // Removing it again removes nothing.
    assert.deepEqual((await capability(memberPasskeys.remove.id, { userId: erin.id, id: lostKey }, ada)).body, { removed: false });
    // Her password and code now lead to adding another key.
    const again = await viaCode(erins.codes[2]);
    assert.equal((await state(again)).owed!.next, "enroll");
    const replacement = softwareAuthenticator("EdDSA");
    assert.equal((await addPasskey(again, replacement, true)).status, 200);
    assert.equal(await reaches(again), true);
    const rekeyed = await withPasskey(replacement);

    // Ada administers with a synced passkey and is not in the group: she is not asked. In the group, she would be.
    assert.equal(await reaches(ada), true);
    await set("identity.securityKey", "required");
    assert.equal(await reaches(ada), false);
    assert.equal((await state(ada)).owed!.next, "enroll");
    assert.equal(await reaches(sessionOf(await withPasskey(adaDevice))), false);
    assert.equal(await reaches(sessionOf(rekeyed)), true);
  });
}
