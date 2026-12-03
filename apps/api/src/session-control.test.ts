import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { routes } from "@open-workspace/core/api";
import { sessionCapabilities, sessionEvents, type MemberSession } from "@open-workspace/core/session-control";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, bearer, PAGE, type Headers } from "./testing.ts";

/*
 * Session control (BP18), through HTTP and MCP, on SQLite and on PostgreSQL.
 *
 * ADT-01: an administrator shortens the web session; a session older than the new length ends at its next call, on a
 *         second device too, while a younger one and one working in another organization stay.
 * ADT-02: an app that holds administration signs in again after 16 hours, any other after the web session's length;
 *         an administrator asks it of every app, and a token minted before the change, and its refresh, are refused
 *         over HTTP and MCP; signing in again works with the same grant; a terminal its person trusts keeps its
 *         trust's limit unless it administers; a trusted app is exempt only where the organization says so; a
 *         service account is not affected.
 * ADT-03: an administrator signs a member out of one device, then of everything, the member's app included; others
 *         are refused; the audit and the event name who did it and to whom.
 */

type Engine = "sqlite" | "postgres";
const HOUR = 3_600_000;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const form = { "content-type": "application/x-www-form-urlencoded" };
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

async function on(context: TestContext, engine: Engine) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());
  const server = await accountsServer(context, pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {});
  const { database, call, capability, mcp } = server;
  /** A session of `user` that began `hoursAgo`, as signing in from `agent` leaves it, working in `workspace` when given. */
  async function session(user: string, hoursAgo: number, agent?: string, workspace?: string): Promise<Headers> {
    const token = randomBytes(16).toString("hex");
    const now = Date.now();
    await database.accounts.putSession(hash(token), user, now - hoursAgo * HOUR, now + 24 * HOUR, agent);
    if (workspace) await database.accounts.setSessionWorkspace(hash(token), workspace);
    return { cookie: `ow_session=${token}`, origin: PAGE };
  }
  const who = async (headers: Headers) => (await call("GET", routes.session, undefined, headers)).body.principal?.user.id as string | undefined;
  /** An MCP tool's answer as JSON, or its refusal. */
  const tool = async (name: string, input: object, headers: Headers) => {
    const answer = await mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, headers);
    const result = answer.body?.result;
    if (!result) return { status: answer.status, refused: true, body: answer.body };
    const text = (result.content as { text: string }[]).map((part) => part.text).join("");
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* A refusal may be plain text. */ }
    return { status: answer.status, refused: Boolean(result.isError), body: result.structuredContent ?? body };
  };
  /** Changes an organization setting against the version it stands at. */
  async function set(key: string, value: number | boolean | string, admin: Headers) {
    const listed = (await capability("admin.setting.list", { scope: "organization" }, admin)).body as { key: string; own?: { version: number } }[];
    const changed = await capability("admin.setting.change", { key, value, expectedVersion: listed.find((entry) => entry.key === key)?.own?.version ?? 0 }, admin);
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
  }
  /** Tokens of `grant` whose person signed in `hoursAgo`, as a refresh chain that old holds them. */
  async function aged(grantId: string, hoursAgo: number, trust?: string) {
    const access = randomBytes(24).toString("base64url");
    const refresh = randomBytes(24).toString("base64url");
    const now = Date.now();
    await database.apps.putToken(hash(access), grantId, "access", now, now + HOUR, undefined, trust, now - hoursAgo * HOUR);
    await database.apps.putToken(hash(refresh), grantId, "refresh", now, now + 24 * HOUR, undefined, trust, now - hoursAgo * HOUR);
    return { access, refresh, headers: bearer(access) };
  }
  const refreshed = (client: string, refresh: string) =>
    call("POST", "/workspace-api/oauth/token", new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: client }).toString(), form);
  return { ...server, session, who, tool, set, aged, refreshed };
}

for (const engine of ["sqlite", "postgres"] as const) {
  const where = engine === "sqlite" ? "SQLite" : "PostgreSQL";

  test(`ADT-01 on ${where}: a shorter web session ends the sessions older than it, on every device, and no others`, async (context) => {
    const { call, capability, person, organization, database, session, who, set } = await on(context, engine);
    const hedy = await person("hedy", "admin");
    await person("ada", "member");
    await organization("elsewhere", "Elsewhere Inc.");
    await database.organization.putMember("elsewhere", "ada", "member", "active", "test", Date.now());

    const laptop = await session("ada", 3, CHROME, "default");
    const phone = await session("ada", 3, PHONE, "default");
    const young = await session("ada", 0.5, CHROME, "default");
    const away = await session("ada", 3, CHROME, "elsewhere");
    for (const each of [laptop, phone, young, away]) assert.equal(await who(each), "ada");

    await set("identity.sessionMaxHours", 2, hedy);
    // Both devices signed in three hours ago are nobody now, on the page's own route, a file route and a capability.
    assert.equal(await who(laptop), undefined);
    assert.equal((await call("GET", routes.files, undefined, phone)).status, 401);
    assert.equal((await capability("drive.file.list", {}, phone)).status, 401);
    assert.equal(await who(phone), undefined);
    // The young one stays, and so does the one working where the longest was not shortened.
    assert.equal(await who(young), "ada");
    assert.equal(await who(away), "ada");
    // It cannot come over: once it works in the organization with the shorter longest, it has outlived it.
    assert.equal((await call("PUT", routes.sessionWorkspace, { workspace: "default" }, away)).status, 200);
    assert.equal(await who(away), undefined);
    // An ended session is gone for good: a longer longest afterwards does not bring it back.
    await set("identity.sessionMaxHours", 720, hedy);
    assert.equal(await who(laptop), undefined);
    // What is left of hers is the young session and the one the fixture signed her in with.
    assert.equal((await database.accounts.sessionsOf("ada", Date.now())).length, 2);

    // The bounds are an hour and 30 days, and only an administrator changes them.
    assert.equal((await capability("admin.setting.change", { key: "identity.sessionMaxHours", value: 0, expectedVersion: 2 }, hedy)).status, 400);
    assert.equal((await capability("admin.setting.change", { key: "identity.sessionMaxHours", value: 721, expectedVersion: 2 }, hedy)).status, 400);
    assert.equal((await capability("admin.setting.change", { key: "identity.sessionMaxHours", value: 1, expectedVersion: 2 }, young)).status, 403);
  });

  test(`ADT-02 on ${where}: connected apps sign in again as often as the organization asks, over HTTP and MCP`, async (context) => {
    const { call, capability, person, app, database, mcp, set, aged, refreshed, tool } = await on(context, engine);
    const hedy = await person("hedy", "admin");
    const ada = await person("ada", "member");
    const notes = await app("Notes", ada, "read write");
    const grant = (await database.apps.grantOf("default", "ada", notes.client))!;
    const reaches = async (headers: Headers) => [(await capability("drive.file.list", {}, headers)).status, (await mcp("tools/list", {}, headers)).status];

    // A sign-in carries its time through a refresh: refreshing never makes it younger.
    const first = (await database.apps.token(hash(notes.tokens.access_token)))!.signedInAt!;
    assert.ok(Date.now() - first < 60_000);
    const again = await refreshed(notes.client, notes.tokens.refresh_token);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal((await database.apps.token(hash(again.body.access_token)))!.signedInAt, first);
    assert.equal((await database.apps.token(hash(again.body.refresh_token)))!.signedInAt, first);

    // An app that does not administer follows the web session's length: 14 days by default, not 16 hours.
    const day = await aged(grant.id, 20);
    const weeks = await aged(grant.id, 15 * 24);
    assert.deepEqual(await reaches(day.headers), [200, 200]);
    assert.deepEqual(await reaches(weeks.headers), [401, 401]);
    assert.equal((await tool("drive.file.list", {}, weeks.headers)).status, 401);
    const stale = await refreshed(notes.client, weeks.refresh);
    assert.deepEqual([stale.status, stale.body.error], [400, "invalid_grant"]);
    assert.match(stale.body.error_description, /every 336 hours/);

    // An app that holds administration signs in again after 16 hours, as Google's cloud console and tools do.
    const console = await app("Console", hedy, "read write administer");
    const consoleGrant = (await database.apps.grantOf("default", "hedy", console.client))!;
    assert.ok(consoleGrant.scopes.includes("administer"));
    const working = await aged(consoleGrant.id, 10);
    const lapsed = await aged(consoleGrant.id, 20);
    assert.deepEqual(await reaches(working.headers), [200, 200]);
    assert.deepEqual(await reaches(lapsed.headers), [401, 401]);
    const refused = await refreshed(console.client, lapsed.refresh);
    assert.deepEqual([refused.status, refused.body.error], [400, "invalid_grant"]);
    assert.match(refused.body.error_description, /every 16 hours/);

    // A shorter web session reaches the app that follows it, minted before the change, and not the one that administers.
    await set("identity.sessionMaxHours", 12, hedy);
    assert.deepEqual(await reaches(day.headers), [401, 401]);
    assert.deepEqual(await reaches(working.headers), [200, 200]);
    await set("identity.sessionMaxHours", 336, hedy);
    assert.deepEqual(await reaches(day.headers), [200, 200]);

    // The administrator asks every connected app for it every 8 hours: the token minted before is refused from the next call.
    const ten = await aged(grant.id, 10);
    assert.deepEqual(await reaches(ten.headers), [200, 200]);
    await set("identity.appSessionMaxHours", 8, hedy);
    assert.deepEqual(await reaches(ten.headers), [200, 200], "the length alone holds for administration only");
    assert.deepEqual(await reaches(working.headers), [401, 401]);
    await set("identity.appSessionScope", "all", hedy);
    assert.deepEqual(await reaches(ten.headers), [401, 401]);
    assert.equal((await tool("drive.file.list", {}, ten.headers)).status, 401);
    const late = await refreshed(notes.client, ten.refresh);
    assert.deepEqual([late.status, late.body.error], [400, "invalid_grant"]);
    assert.match(late.body.error_description, /every 8 hours/);
    // The young sign-in goes on, and what Ada allowed the app stands: signing in again uses the same grant.
    assert.equal((await capability("drive.file.list", {}, bearer(again.body.access_token))).status, 200);
    const renewed = await app("Notes", ada, "read write", undefined, notes.client);
    assert.equal((await capability("drive.file.list", {}, renewed.headers)).status, 200);
    assert.equal((await database.apps.grantOf("default", "ada", notes.client))!.id, grant.id);

    // A terminal its person trusts keeps its trust's own limit while the trust holds, and no longer.
    const terminal = await app("Terminal", ada, "read write", undefined, undefined, { trust: "PT8H" });
    const trust = (await database.apps.token(hash(terminal.tokens.access_token)))!.trust!;
    const terminalGrant = (await database.apps.grantOf("default", "ada", terminal.client))!;
    const trusted = await aged(terminalGrant.id, 10, trust.id);
    const untrusted = await aged(terminalGrant.id, 10);
    assert.deepEqual(await reaches(trusted.headers), [200, 200]);
    assert.deepEqual(await reaches(untrusted.headers), [401, 401], "another token of the same grant does not carry the trust");
    assert.equal((await capability("identity.app.trust.end", { grant: terminalGrant.id }, ada)).status, 200);
    assert.deepEqual(await reaches(trusted.headers), [401, 401]);
    // A trusted terminal that holds administration is held to the 8 hours all the same.
    const root = await app("Root terminal", hedy, "read write administer", undefined, undefined, { trust: "PT8H" });
    const rootTrust = (await database.apps.token(hash(root.tokens.access_token)))!.trust!;
    const rootGrant = (await database.apps.grantOf("default", "hedy", root.client))!;
    assert.deepEqual(await reaches((await aged(rootGrant.id, 10, rootTrust.id)).headers), [401, 401]);
    assert.deepEqual(await reaches((await aged(rootGrant.id, 7, rootTrust.id)).headers), [200, 200]);

    // Trusted apps are exempt only where the organization says so, and only while it trusts them.
    assert.equal((await capability("identity.client.policy", { id: notes.client, policy: "trusted" }, hedy)).status, 200);
    assert.equal((await capability("drive.file.list", {}, ten.headers)).status, 401);
    await set("identity.appSessionTrustedExempt", true, hedy);
    assert.equal((await capability("drive.file.list", {}, ten.headers)).status, 200);
    assert.equal((await capability("identity.client.policy", { id: notes.client, policy: null }, hedy)).status, 200);
    assert.equal((await capability("drive.file.list", {}, ten.headers)).status, 401);

    // A person's token that does not say when it was signed in is nobody's: nothing is taken for young.
    const unnamed = randomBytes(24).toString("base64url");
    await database.apps.putToken(hash(unnamed), grant.id, "access", Date.now(), Date.now() + HOUR);
    assert.equal((await capability("drive.file.list", {}, bearer(unnamed))).status, 401);

    // A service account signs in with its own credential and is no person's session: the shortest setting leaves it be.
    await set("identity.appSessionMaxHours", 1, hedy);
    const made = await capability("identity.serviceaccount.create", { name: "Nightly export", purpose: "Exports the reports every night", responsible: "hedy" }, hedy);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const basic = Buffer.from(`${encodeURIComponent(made.body.account.id)}:${encodeURIComponent(made.body.credential.secret)}`).toString("base64");
    const signedIn = await call("POST", "/workspace-api/oauth/token", new URLSearchParams({ grant_type: "client_credentials" }).toString(), { ...form, authorization: `Basic ${basic}` });
    assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
    const service = (await database.apps.token(hash(signedIn.body.access_token)))!;
    assert.equal(service.signedInAt, undefined);
    assert.equal((await capability("drive.file.list", {}, bearer(signedIn.body.access_token))).status, 200);
  });

  test(`ADT-03 on ${where}: an administrator signs a member out of one device, then of everything, with the audit and the event`, async (context) => {
    const { capability, person, organization, app, database, mcp, session, who, tool, refreshed, confirm } = await on(context, engine);
    const hedy = await person("hedy", "admin");
    await person("ada", "member");
    const grace = await person("grace", "member");
    await organization("elsewhere", "Elsewhere Inc.");
    await database.accounts.putUser({ id: "mallory", name: "mallory", email: "mallory@example.com" }, Date.now(), true);
    await database.organization.putMember("elsewhere", "mallory", "admin", "active", "test", Date.now());
    const mallory = await session("mallory", 0, CHROME, "elsewhere");
    assert.equal(await who(mallory), "mallory");

    // Ada is signed in on a laptop and a phone, and connected an assistant.
    await database.accounts.removeSessionsOf("ada");
    const laptop = await session("ada", 2, CHROME, "default");
    const phone = await session("ada", 1, PHONE, "default");
    const assistant = await app("Assistant", laptop, "read write");
    assert.equal((await capability("drive.file.list", {}, assistant.headers)).status, 200);

    // Only an administrator of her organization sees where she is signed in. Nobody is told a token.
    assert.equal((await capability(sessionCapabilities.list.id, { user: "ada" }, grace)).status, 403);
    assert.equal((await capability(sessionCapabilities.list.id, { user: "ada" }, laptop)).status, 403);
    assert.equal((await capability(sessionCapabilities.list.id, { user: "ada" }, mallory)).status, 404);
    assert.equal((await capability(sessionCapabilities.end.id, { user: "ada", all: true }, mallory)).status, 404);
    assert.equal((await capability(sessionCapabilities.end.id, { user: "ada", all: true }, grace)).status, 403);
    assert.equal((await capability(sessionCapabilities.list.id, { user: "nobody" }, hedy)).status, 404);
    const listed = await capability(sessionCapabilities.list.id, { user: "ada" }, hedy);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    const sessions = listed.body.sessions as MemberSession[];
    assert.deepEqual(sessions.map((entry) => [entry.device, entry.here]), [["Safari on iOS", true], ["Chrome on macOS", true]]);
    assert.equal(listed.body.apps, 1);
    const kept = (await database.accounts.sessionsOf("ada", Date.now())).map((entry) => entry.id);
    for (const secret of [...kept, laptop.cookie.split("=")[1], phone.cookie.split("=")[1]]) assert.equal(JSON.stringify(listed.body).includes(secret), false);
    assert.ok(sessions.every((entry) => entry.endsAt > Date.now() && entry.signedInAt < Date.now()));

    // One of session and all, never both and never neither.
    assert.equal((await capability(sessionCapabilities.end.id, { user: "ada" }, hedy)).status, 400);
    assert.equal((await capability(sessionCapabilities.end.id, { user: "ada", session: sessions[0].id, all: true }, hedy)).status, 400);

    // The phone is signed out: it is asked to sign in, the laptop and the assistant go on.
    const one = await capability(sessionCapabilities.end.id, { user: "ada", session: sessions[0].id }, hedy);
    assert.deepEqual([one.status, one.body], [200, { sessions: 1, apps: 0 }]);
    assert.equal(await who(phone), undefined);
    assert.equal(await who(laptop), "ada");
    assert.equal((await capability("drive.file.list", {}, assistant.headers)).status, 200);
    // Ending it again ends nothing more, and a name that is no session's ends nothing.
    assert.deepEqual((await capability(sessionCapabilities.end.id, { user: "ada", session: sessions[0].id }, hedy)).body, { sessions: 0, apps: 0 });
    assert.deepEqual((await capability(sessionCapabilities.end.id, { user: "ada", session: kept[1] }, hedy)).body, { sessions: 0, apps: 0 }, "the id a session is kept under does not name it");
    assert.equal(await who(laptop), "ada");

    // Over MCP the tools are there only once the organization opens administration to apps.
    const console = await app("Console", hedy, "read write administer");
    const closed = await tool(sessionCapabilities.end.id, { user: "ada", all: true }, console.headers);
    assert.equal(closed.refused, true);
    assert.equal(await who(laptop), "ada");
    assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, hedy)).status, 200);
    const viaMcp = await tool(sessionCapabilities.list.id, { user: "ada" }, console.headers);
    assert.equal(viaMcp.refused, false, JSON.stringify(viaMcp.body));
    assert.deepEqual((viaMcp.body as { sessions: MemberSession[] }).sessions.map((entry) => entry.device), ["Chrome on macOS"]);
    // A member's app is never an administrator's: Ada's assistant cannot sign anyone out.
    assert.equal((await tool(sessionCapabilities.end.id, { user: "grace", all: true }, assistant.headers)).refused, true);
    assert.equal(await who(grace), "grace");

    // Everything: the laptop, and the assistant's access and refresh tokens. Her grant stands for when she signs it in again.
    // It cannot be undone, so the administrator's app asks her first (AGP-031): nothing ends until she says yes.
    const asked = await tool(sessionCapabilities.end.id, { user: "ada", all: true }, console.headers);
    assert.equal(asked.refused, true);
    assert.equal(await who(laptop), "ada");
    assert.equal(await confirm(asked.body, hedy), true, JSON.stringify(asked.body));
    const everything = await tool(sessionCapabilities.end.id, { user: "ada", all: true }, console.headers);
    assert.equal(everything.refused, false, JSON.stringify(everything.body));
    assert.deepEqual(everything.body, { sessions: 1, apps: 1 });
    assert.equal(await who(laptop), undefined);
    assert.equal((await capability("drive.file.list", {}, assistant.headers)).status, 401);
    assert.equal((await mcp("tools/list", {}, assistant.headers)).status, 401);
    assert.equal((await refreshed(assistant.client, assistant.tokens.refresh_token)).status, 400);
    assert.equal((await database.apps.grantOf("default", "ada", assistant.client))?.revokedAt, undefined);
    // Nobody else was touched, and she may sign in again at once.
    assert.equal(await who(grace), "grace");
    assert.equal(await who(hedy), "hedy");
    assert.equal(await who(await session("ada", 0, CHROME, "default")), "ada");

    // The audit names the administrator and the member for each sign-out and each look, and the refusals too.
    const records = (await capability("admin.audit.list", { capability: sessionCapabilities.end.id }, hedy)).body as
      { actor: { id: string }; outcome: string; channel: string; operation?: { ending?: string; resource?: { type: string; id: string } } }[];
    const done = records.filter((record) => record.outcome === "done");
    assert.equal(done.length, 4);
    assert.ok(done.every((record) => record.actor.id === "hedy" && record.operation?.resource?.type === "identity.account" && record.operation.resource.id === "ada"));
    assert.deepEqual([...new Set(done.map((record) => record.channel))].sort(), ["http", "mcp"]);
    // It says whether one session ended or everything of hers, wherever it worked.
    assert.deepEqual(done.map((record) => record.operation?.ending).sort(), ["everywhere", "session", "session", "session"]);
    assert.ok(records.some((record) => record.actor.id === "grace" && record.outcome === "forbidden"));
    const looks = (await capability("admin.audit.list", { capability: sessionCapabilities.list.id, resource: "ada" }, hedy)).body as { actor: { id: string } }[];
    assert.ok(looks.length >= 2 && looks.every((record) => record.actor.id === "hedy"));
    // And each is the declared event, which names the member and counts, never a session.
    const events = (await capability("admin.event.list", { type: sessionEvents.ended.type, limit: 100 }, hedy)).body as { subject: string; data: Record<string, unknown> }[];
    assert.deepEqual(events.map((event) => event.data).sort((a, b) => Number(a.sessions) - Number(b.sessions) || Number(a.apps) - Number(b.apps)), [
      { user: "ada", sessions: 0, apps: 0, all: false }, { user: "ada", sessions: 0, apps: 0, all: false },
      { user: "ada", sessions: 1, apps: 0, all: false }, { user: "ada", sessions: 1, apps: 1, all: true },
    ]);
    assert.ok(events.every((event) => event.subject === "ada"));
  });
}
