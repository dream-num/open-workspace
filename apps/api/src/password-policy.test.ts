import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { accountRoutes, passwordReport, type PasskeyCreation, type PasswordPolicy, type PasswordReportRow, type SignInOwed } from "@open-workspace/core/accounts";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { softwareAuthenticator } from "@open-workspace/identity-server/authenticator";
import { nameFirstAdministrator } from "./first-administrator.ts";
import { accountsServer, PAGE, type Headers } from "./testing.ts";

/*
 * The organization's password policy and its report (BP18; ADP-020, ADP-021), through HTTP and MCP, on SQLite and on
 * PostgreSQL.
 *
 * ADT-06: a password shorter than the organization's least length, or one used before where reuse is off, is refused
 *         when chosen; an expired one must be changed at sign-in, and so must one the policy no longer allows where
 *         it is enforced at the next sign-in. The report lists the account that does not comply.
 *
 * Every password and key is made by the test and thrown away with its database.
 */

type Engine = "sqlite" | "postgres";
const DAY = 86_400_000;
const page: Headers = { origin: PAGE };
/** A password of exactly `length` characters that no rule refuses but its length. */
const madePassword = (length: number) => `${randomBytes(48).toString("base64url")}`.slice(0, length);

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
  // The first administrator, Ada, signs in with a passkey and has no password.
  const printed = await nameFirstAdministrator(server.config, "ada@example.com");
  const device = softwareAuthenticator("ES256", true);
  const options = await call("POST", accountRoutes.passkeyCreation, { token: tokenIn(printed, "join"), name: "Ada Lovelace" }, page);
  const made = await call("POST", accountRoutes.create, { token: tokenIn(printed, "join"), name: "Ada Lovelace", credential: device.create(options.body as PasskeyCreation, PAGE), passkeyName: "Phone" }, page);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const ada = sessionOf(made);

  /** Makes an account from an invitation of Ada's with this password; answers the server's answer. */
  async function attempt(email: string, name: string, password: string) {
    const invited = await capability("organization.invitation.create", { email, role: "member", link: true }, ada);
    assert.equal(invited.status, 200, JSON.stringify(invited.body));
    return call("POST", accountRoutes.create, { token: tokenIn(invited.body.link as string, "join"), name, password }, page);
  }
  /** A member with this password, signed in where their account was made. */
  async function join(email: string, name: string, password: string) {
    const created = await attempt(email, name, password);
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const first = sessionOf(created);
    return { email, password, first, id: (await state(first)).principal!.user.id };
  }
  const signIn = (email: string, secret: string) => call("POST", accountRoutes.password, { email, password: secret }, page);
  const choose = (who: Headers, password: string, current?: string) => call("PUT", accountRoutes.setPassword, { password, ...(current === undefined ? {} : { current }) }, who);
  async function set(key: string, value: number | boolean | string) {
    const listed = (await capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; own?: { version: number } }[];
    const changed = await capability("admin.setting.change", { key, value, expectedVersion: listed.find((entry) => entry.key === key)?.own?.version ?? 0 }, ada);
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
  }
  /** Moves a password's choice back in time, as the days passing would. */
  async function age(userId: string, days: number) {
    const kept = await server.database.accounts.password(userId);
    assert.ok(kept);
    await server.database.accounts.putPassword(userId, kept.hash, kept.changedAt - days * DAY, kept.length);
  }
  const tool = async (name: string, input: object, headers: Headers) => {
    const answer = await server.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, headers);
    const result = answer.body?.result;
    if (!result) return { refused: true, body: answer.body as unknown };
    const text = (result.content as { text: string }[]).map((part) => part.text).join("");
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* A refusal may be plain text. */ }
    return { refused: Boolean(result.isError), body: result.structuredContent ?? body };
  };
  return { ...server, ada, sessionOf, tokenIn, state, reaches, attempt, join, signIn, choose, set, age, tool };
}

for (const engine of ["sqlite", "postgres"] as const) {
  const where = engine === "sqlite" ? "SQLite" : "PostgreSQL";
  test(`ADT-06 on ${where}: the policy refuses short and reused passwords, makes expired ones change, and the report names who does not comply`, async (context) => {
    const { capability, app, ada, sessionOf, state, reaches, attempt, join, signIn, choose, set, age, tool } = await on(context, engine);
    // Carol joins while Google's default of 8 characters holds; then the organization asks for 16.
    const carol = await join("carol@example.com", "Carol Shaw", madePassword(13));
    await set("identity.passwordMinLength", 16);
    const short = await attempt("bob@example.com", "Bob Kahn", madePassword(15));
    assert.deepEqual([short.status, (short.body as { reason?: string }).reason], [400, "short"]);
    const bob = await join("bob@example.com", "Bob Kahn", madePassword(16));

    // A password Bob had before is refused, the current one too, until the organization allows reuse.
    const second = madePassword(20);
    assert.equal((await choose(bob.first, second, bob.password)).status, 200);
    const reused = await choose(bob.first, bob.password, second);
    assert.deepEqual([reused.status, (reused.body as { reason?: string }).reason], [400, "reused"]);
    assert.equal((await choose(bob.first, second, second)).status, 400);
    assert.equal((await choose(bob.first, madePassword(15), second)).status, 400);
    await set("identity.passwordReuse", true);
    assert.equal((await choose(bob.first, bob.password, second)).status, 200);
    await set("identity.passwordReuse", false);

    // Expiry: an old password signs in, and the session reaches nothing until it is changed, with the current one.
    await set("identity.passwordExpiryDays", 30);
    assert.equal(await reaches(bob.first), true);
    await age(bob.id, 31);
    const signed = await signIn(bob.email, bob.password);
    assert.equal(signed.status, 200, JSON.stringify(signed.body));
    const expired = sessionOf(signed);
    assert.equal(await reaches(expired), false);
    const owed = (await state(expired)).owed!;
    assert.deepEqual([owed.requirement, owed.next, owed.because], ["password-change", "change", "expired"]);
    assert.equal((await choose(expired, madePassword(20))).status, 401, "the current password is asked for");
    assert.equal((await choose(expired, bob.password, bob.password)).status, 400, "the expired one is not chosen again");
    const third = madePassword(24);
    assert.equal((await choose(expired, third, bob.password)).status, 200);
    assert.equal(await reaches(expired), true);
    // A new password ends Bob's other sessions; a sign-in with it owes nothing.
    assert.equal(await reaches(bob.first), false);
    const bobs = sessionOf(await signIn(bob.email, third));
    assert.equal(await reaches(bobs), true);

    // Carol's 13 characters stand until the policy is enforced at the next sign-in.
    assert.equal(await reaches(sessionOf(await signIn(carol.email, carol.password))), true);
    await set("identity.passwordEnforceNextSignIn", true);
    const carols = sessionOf(await signIn(carol.email, carol.password));
    assert.equal(await reaches(carols), false);
    assert.equal((await state(carols)).owed!.because, "policy");

    // The report: Carol's password is too short, Bob's complies, Ada has none; members are not shown it.
    const report = await capability(passwordReport.id, {}, ada);
    assert.equal(report.status, 200, JSON.stringify(report.body));
    const { policy, accounts } = report.body as { policy: PasswordPolicy; accounts: PasswordReportRow[] };
    assert.deepEqual(policy, { minLength: 16, maxLength: 128, reuse: false, expiryDays: 30, enforceAtNextSignIn: true, strong: true, history: 24 });
    const row = (email: string) => accounts.find((entry) => entry.email === email)!;
    assert.deepEqual([row("carol@example.com").length, row("carol@example.com").expired], ["short", false]);
    assert.deepEqual([row("bob@example.com").length, row("bob@example.com").expired], ["compliant", false]);
    assert.deepEqual([row("ada@example.com").password, row("ada@example.com").passkeys], [false, 1]);
    assert.ok(!JSON.stringify(report.body).includes("$"), "no hash is in the report");
    assert.equal((await capability(passwordReport.id, {}, bobs)).status, 403);

    // Over MCP, where the organization opens administration to apps; a member's app never reads it.
    const console = await app("Console", ada, "read write administer");
    assert.equal((await tool(passwordReport.id, {}, console.headers)).refused, true, "administration is closed to apps by default");
    assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada)).status, 200);
    const viaMcp = await tool(passwordReport.id, {}, console.headers);
    assert.equal(viaMcp.refused, false, JSON.stringify(viaMcp.body));
    assert.equal((viaMcp.body as { accounts: PasswordReportRow[] }).accounts.find((entry) => entry.email === "carol@example.com")!.length, "short");
    const bobsApp = await app("Notes", bobs, "read write");
    assert.equal((await tool(passwordReport.id, {}, bobsApp.headers)).refused, true);

    // The audit names each reading, and the settings' changes are audited by the console as any other.
    const records = (await capability("admin.audit.list", { capability: passwordReport.id }, ada)).body as { outcome: string }[];
    assert.ok(records.filter((record) => record.outcome === "done").length >= 2, JSON.stringify(records));
    assert.ok(records.some((record) => record.outcome === "forbidden"));

    // Removing a password (when the account has a passkey) retires its hash into history so it cannot be chosen again.
    const firstPassword = madePassword(20);
    assert.equal((await choose(ada, firstPassword)).status, 200);
    assert.equal((await capability("identity.password.remove", {}, ada)).status, 200);
    const reusedAfterRemove = await choose(ada, firstPassword);
    assert.deepEqual([reusedAfterRemove.status, (reusedAfterRemove.body as { reason?: string }).reason], [400, "reused"]);
    assert.equal((await choose(ada, madePassword(20))).status, 200);
  });

  test(`password change on ${where}: authenticates and rate-limits before policy checks, and keeps a reset ticket until a password passes`, async (context) => {
    const { call, capability, ada, sessionOf, tokenIn, state, join, signIn, choose, set } = await on(context, engine);
    await set("identity.passwordMinLength", 16);

    // (a) Wrong or empty `current` with a reused password is refused as 401 (never 400 "reused"), and rate-limited.
    const dave = await join("dave@example.com", "Dave Clark", madePassword(20));
    const daveSecond = madePassword(20);
    assert.equal((await choose(dave.first, daveSecond, dave.password)).status, 200);
    const emptyCurrent = await choose(dave.first, dave.password);
    assert.deepEqual([emptyCurrent.status, (emptyCurrent.body as { reason?: string }).reason], [401, "wrong"]);
    const wrongCurrent = await choose(dave.first, dave.password, "not-his-current-password");
    assert.deepEqual([wrongCurrent.status, (wrongCurrent.body as { reason?: string }).reason], [401, "wrong"]);
    // Repeated wrong attempts hit the account's attempt limit (10 failures by default -> 11th returns 429).
    let limited = false;
    for (let attemptIndex = 0; attemptIndex < 10; attemptIndex++) {
      const response = await choose(dave.first, dave.password, "still-wrong-password");
      if (response.status === 429) {
        assert.equal((response.body as { reason?: string }).reason, "slow-down");
        limited = true;
        break;
      }
      assert.equal(response.status, 401);
    }
    assert.equal(limited, true, "repeated wrong current passwords must be rate-limited");

    // (b) A 2FA-owing session sending a bogus reset ticket with a reused password gets 401, never 400 "reused".
    const erin = await join("erin@example.com", "Erin Chen", madePassword(20));
    const erinSecond = madePassword(20);
    assert.equal((await choose(erin.first, erinSecond, erin.password)).status, 200);
    await set("identity.secondStep", "required");
    const erinOwing = sessionOf(await signIn(erin.email, erinSecond));
    assert.equal((await state(erinOwing)).owed?.requirement, "second-step");
    const bogusReset = await call("PUT", accountRoutes.setPassword, { reset: "bogus", password: erin.password }, erinOwing);
    assert.equal(bogusReset.status, 401, JSON.stringify(bogusReset.body));
    assert.notEqual((bogusReset.body as { reason?: string }).reason, "reused");

    // (c) A valid reset ticket is not burned when the proposed password fails policy (short or reused), and succeeds on retry.
    const link = await capability("identity.account.recoverylink", { userId: erin.id }, ada);
    assert.equal(link.status, 200, JSON.stringify(link.body));
    const linked = await call("POST", accountRoutes.linkSignIn, { token: tokenIn(link.body.link as string, "recover") }, page);
    assert.equal(linked.status, 200, JSON.stringify(linked.body));
    const resetTicket = (linked.body as { reset?: string }).reset!;
    assert.ok(resetTicket);
    const recovered = sessionOf(linked);

    const tooShort = await call("PUT", accountRoutes.setPassword, { reset: resetTicket, password: madePassword(10) }, recovered);
    assert.deepEqual([tooShort.status, (tooShort.body as { reason?: string }).reason], [400, "short"]);
    const reused = await call("PUT", accountRoutes.setPassword, { reset: resetTicket, password: erin.password }, recovered);
    assert.deepEqual([reused.status, (reused.body as { reason?: string }).reason], [400, "reused"]);
    const erinThird = madePassword(24);
    const accepted = await call("PUT", accountRoutes.setPassword, { reset: resetTicket, password: erinThird }, recovered);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    // Once accepted, the one-time reset ticket is consumed and cannot be used again.
    const replayed = await call("PUT", accountRoutes.setPassword, { reset: resetTicket, password: madePassword(24) }, recovered);
    assert.equal(replayed.status, 401, JSON.stringify(replayed.body));
  });
}
