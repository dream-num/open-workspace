import assert from "node:assert/strict";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { test, type TestContext } from "node:test";
import { signInServiceRoutes, signingKeyCapabilities as keyOps, ssoAppCapabilities as ops, type SigningKey, type SsoApp, type SsoAppIssue } from "@open-workspace/core/sign-in-service";
import type { ConsentRequestView } from "@open-workspace/core/service-account";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, bearer, PAGE, type Headers } from "./testing.ts";

/*
 * The workspace as a sign-in service for other tools (K8, decision 0059; ACC-009): the acceptance scenario ACT-06 of
 * docs/requirements-accounts.md, "another tool of the company signs Ada in with her workspace account: it receives
 * the details the administrator allowed and no others; a tool that was not registered is refused", over HTTP as a
 * tool speaks OpenID Connect, with its administration over HTTP and MCP, on SQLite and on PostgreSQL, and the
 * refusals around it.
 *
 * The tool is played by this file: it reads the discovery document, sends the browser to the authorization endpoint,
 * takes the page's answer as the browser would, exchanges the code and checks the ID token's signature with the
 * published keys, as a relying party must (OpenID Connect Core 1.0, 3.1.3.7). Every secret here is the server's,
 * in a database thrown away with it.
 */

type Workspace = Awaited<ReturnType<typeof accountsServer>>;
const engines = ["sqlite", "postgres"] as const;
const needsPostgres = (engine: (typeof engines)[number]) => engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires the PostgreSQL test service" : false;
const WIKI = "https://wiki.example.com";
const form = { "content-type": "application/x-www-form-urlencoded" };

async function workspace(context: TestContext, engine: (typeof engines)[number]) {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  if (postgres) context.after(() => postgres.stop());
  return accountsServer(context, postgres ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await postgres.database() } : {});
}

const basic = (id: string, secret: string): Headers => ({ authorization: `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}` });
const json = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;

/** A tool's side of signing in: what it sends, and how it checks what comes back. */
function tool(server: Workspace, client: string, secret?: string, redirect = `${WIKI}/callback`) {
  const { call } = server;
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(8).toString("hex");
  const nonce = randomBytes(8).toString("hex");
  return {
    state, nonce, verifier,
    /** The authorization request the tool sends the browser with. */
    authorize: (extra: Record<string, string> = {}) => call("GET", `/workspace-api/oauth/authorize?${new URLSearchParams({
      response_type: "code", client_id: client, redirect_uri: redirect, scope: "openid profile email groups", state, nonce,
      code_challenge: challenge, code_challenge_method: "S256", ...extra,
    })}`),
    /** The code exchanged at the token endpoint, with the secret by HTTP Basic. */
    exchange: (code: string, more: Record<string, string> = {}, who: Headers = secret ? basic(client, secret) : {}) => call("POST", "/workspace-api/oauth/token",
      new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier, ...(secret ? {} : { client_id: client }), ...more }).toString(),
      { ...form, ...who }),
  };
}

/** What the page hands back of the request the authorization endpoint sent it to. */
function pageRequest(location: string) {
  const address = new URL(location);
  assert.equal(address.origin, PAGE);
  assert.match(address.hash, /^#\/authorize\?/);
  return Object.fromEntries(new URLSearchParams(address.hash.slice("#/authorize?".length)));
}

/** The page asks, then the person allows, as Consent.tsx does: with the account and the organization it showed. */
async function allow({ call }: Workspace, request: Record<string, string>, who: Headers) {
  const asked = await call("POST", "/workspace-api/oauth/request", request, who);
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  const view = asked.body as ConsentRequestView;
  const answered = await call("POST", "/workspace-api/oauth/consent", { ...request, approve: true, account: view.person.id, workspace: view.workspace.id }, who);
  return { view, answered };
}
const codeIn = (redirect: string) => {
  const address = new URL(redirect);
  return { code: address.searchParams.get("code"), state: address.searchParams.get("state"), error: address.searchParams.get("error"), iss: address.searchParams.get("iss"), base: `${address.origin}${address.pathname}` };
};

/** Checks an ID token as a relying party does: the signature with the published key its header names, RS256 only. */
async function verified({ call }: Workspace, token: string) {
  const [head, body, signature] = token.split(".");
  const header = json(head);
  assert.equal(header.alg, "RS256");
  const keys = (await call("GET", signInServiceRoutes.jwks)).body as { keys: (Record<string, unknown> & { kid: string })[] };
  const key = keys.keys.find((entry) => entry.kid === header.kid);
  if (!key) return undefined;
  assert.equal(Object.keys(key).some((name) => ["d", "p", "q", "dp", "dq", "qi"].includes(name)), false, "only public halves are published");
  return verify("sha256", Buffer.from(`${head}.${body}`), createPublicKey({ key: key as never, format: "jwk" }), Buffer.from(signature, "base64url")) ? json(body) : undefined;
}

async function registered(server: Workspace, who: Headers, input: object) {
  const made = await server.capability(ops.create.id, input, who);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  return made.body as SsoAppIssue;
}

for (const engine of engines) {
  test(`${engine}: a tool the administrator registered signs Ada in and receives the details allowed and no others; a tool not registered is refused (ACT-06)`,
    { skip: needsPostgres(engine) }, async (context) => {
      const server = await workspace(context, engine);
      const { call, capability, person, organization, database } = server;
      const grace = await person("grace", "admin");
      const ada = await person("ada", "member");
      await database.organization.putGroup({ workspace: "default", id: "engineering", name: "Engineering", createdAt: 1 });
      await database.organization.addGroupMember("default", "engineering", "user", "ada");

      // The discovery document names every endpoint at the workspace's own address.
      const discovery = (await call("GET", signInServiceRoutes.discovery)).body as Record<string, unknown>;
      assert.equal(discovery.issuer, PAGE);
      assert.equal(discovery.jwks_uri, `${PAGE}${signInServiceRoutes.jwks}`);
      assert.equal(discovery.userinfo_endpoint, `${PAGE}${signInServiceRoutes.userinfo}`);
      assert.equal(discovery.end_session_endpoint, `${PAGE}${signInServiceRoutes.logout}`);
      assert.deepEqual(discovery.id_token_signing_alg_values_supported, ["RS256"]);

      // Grace registers the team wiki for her organization: name and picture, and the address; not the groups.
      const made = await registered(server, grace, { name: "Team wiki", uri: WIKI, redirectUris: [`${WIKI}/callback`], logoutUris: [`${WIKI}/signed-out`], claims: ["profile", "email"] });
      const wiki = made.app;
      assert.match(made.secret!, /^owc_/);
      assert.deepEqual([wiki.kind, wiki.claims, made.issuer, made.discovery], ["confidential", ["profile", "email"], PAGE, `${PAGE}${signInServiceRoutes.discovery}`]);
      const listed = (await capability(ops.list.id, {}, grace)).body as { apps: SsoApp[] };
      assert.equal(JSON.stringify(listed).includes(made.secret!), false, "the secret is in the answer that made it alone");
      assert.equal((await capability(ops.list.id, {}, ada)).status, 403, "only administrators see the organization's sign-in apps");

      // The wiki sends Ada's browser to sign in, asking for more than it was allowed.
      const rp = tool(server, wiki.id, made.secret);
      const sent = await rp.authorize();
      assert.equal(sent.status, 302);
      const request = pageRequest(String(sent.headers.location));
      assert.equal(request.nonce, rp.nonce);
      const { view, answered } = await allow(server, request, ada);
      assert.equal(view.signIn, true);
      assert.equal(view.granted, false);
      assert.deepEqual(view.scopes, ["openid", "profile", "email"], "the groups were not allowed, so they are not even asked for");
      assert.deepEqual([view.app.name, view.workspace.id, view.workspaces.length], ["Team wiki", "default", 1]);
      const back = codeIn(answered.body.redirect);
      assert.deepEqual([back.base, back.state, back.iss], [`${WIKI}/callback`, rp.state, PAGE]);

      // The code, with the wiki's secret and the verifier: an ID token and an access token for an hour, no refresh token.
      const tokens = await rp.exchange(back.code!);
      assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
      assert.equal(tokens.body.refresh_token, undefined);
      assert.deepEqual([tokens.body.token_type, tokens.body.expires_in, tokens.body.scope], ["Bearer", 3600, "openid profile email"]);
      const claims = await verified(server, tokens.body.id_token);
      assert.ok(claims, "the ID token is signed with a published key");
      const now = Math.floor(Date.now() / 1000);
      assert.deepEqual([claims.iss, claims.aud, claims.azp, claims.sub, claims.nonce], [PAGE, wiki.id, wiki.id, "ada", rp.nonce]);
      assert.equal(Number(claims.exp) - Number(claims.iat), 3600);
      assert.ok(Math.abs(Number(claims.iat) - now) < 60 && Number(claims.auth_time) <= Number(claims.iat));
      assert.deepEqual([claims.name, claims.email, claims.email_verified], ["ada", "ada@example.com", true]);
      assert.equal("groups" in claims, false, "a detail the administrator did not allow is not there");
      const digest = createHash("sha256").update(tokens.body.access_token).digest();
      assert.equal(claims.at_hash, digest.subarray(0, 16).toString("base64url"));

      // The user's details answer the same, and the token reaches nothing else of the workspace.
      const details = await call("GET", signInServiceRoutes.userinfo, undefined, bearer(tokens.body.access_token));
      assert.deepEqual(details.body, { sub: "ada", name: "ada", email: "ada@example.com", email_verified: true });
      assert.equal((await capability("drive.file.list", {}, bearer(tokens.body.access_token))).status, 401);
      assert.equal((await server.mcp("tools/list", {}, bearer(tokens.body.access_token))).status, 401);

      // The code is good once: used again, it was copied, and what it gave ends (OAuth 2.1, 4.1.3).
      assert.equal((await rp.exchange(back.code!)).body.error, "invalid_grant");
      assert.equal((await call("GET", signInServiceRoutes.userinfo, undefined, bearer(tokens.body.access_token))).status, 401);
      // A code is taken only with the wiki's own secret and the verifier.
      const again = codeIn((await allow(server, pageRequest(String((await rp.authorize()).headers.location)), ada)).answered.body.redirect);
      assert.deepEqual((await rp.exchange(again.code!, {}, basic(wiki.id, "owc_wrong"))).body.error, "invalid_client");
      assert.equal((await rp.exchange(again.code!, {}, {})).status, 401, "a confidential app without its secret is refused");
      assert.equal((await rp.exchange(again.code!, { code_verifier: randomBytes(32).toString("base64url") })).body.error, "invalid_grant");
      const fresh = await rp.exchange(again.code!);
      assert.equal(fresh.status, 200, JSON.stringify(fresh.body));

      // Ada allowed it once: the page answers for her next time, and the sign-in is in the organization's audit log.
      const second = await call("POST", "/workspace-api/oauth/request", pageRequest(String((await rp.authorize()).headers.location)), ada);
      assert.equal((second.body as ConsentRequestView).granted, true);
      const asked = await call("POST", "/workspace-api/oauth/request", pageRequest(String((await rp.authorize({ prompt: "consent" })).headers.location)), ada);
      assert.equal((asked.body as ConsentRequestView).granted, false, "prompt=consent asks again");
      const audit = (await capability("admin.audit.list", { actor: "ada", capability: "identity.ssoapp.signin" }, grace)).body as { outcome: string }[];
      assert.ok(audit.length >= 1 && audit.every((entry) => entry.outcome === "done"));

      // A tool nobody registered is refused before anything is shown, and sent nowhere.
      const stranger = await call("GET", `/workspace-api/oauth/authorize?${new URLSearchParams({
        response_type: "code", client_id: "not-registered", redirect_uri: `${WIKI}/callback`, scope: "openid", state: "s", code_challenge: "x".repeat(43), code_challenge_method: "S256",
      })}`);
      assert.equal(stranger.status, 400);
      assert.equal(stranger.headers.location, undefined);
      // An app that registered itself cannot ask to sign people in.
      const self = (await call("POST", "/workspace-api/oauth/register", { client_name: "Self-registered", redirect_uris: [`${WIKI}/callback`] })).body.client_id as string;
      const selfSent = await tool(server, self).authorize();
      assert.equal(codeIn(String(selfSent.headers.location)).error, "invalid_scope");
      // Only an address the wiki registered, compared exactly.
      for (const other of [`${WIKI}/callback/`, `${WIKI}/callback?next=1`, `${WIKI.replace("https", "http")}/callback`, "https://evil.example.com/callback"]) {
        const off = await tool(server, wiki.id, made.secret, other).authorize();
        assert.equal(off.status, 400, other);
        assert.equal(off.headers.location, undefined);
      }
      // Asking for no openid at all, or for an app's scopes, is not a sign-in.
      assert.equal(codeIn(String((await rp.authorize({ scope: "profile" })).headers.location)).error, "invalid_scope");
      assert.equal(codeIn(String((await rp.authorize({ scope: "openid read" })).headers.location)).error, "invalid_scope");
      // PKCE is required of every sign-in app.
      assert.equal(codeIn(String((await rp.authorize({ code_challenge_method: "plain" })).headers.location)).error, "invalid_request");

      // Someone who is not a member of Grace's organization is not signed in to its tool.
      await organization("elsewhere", "Elsewhere");
      const eve = await person("eve", "member", "elsewhere");
      const evesTry = await allow(server, pageRequest(String((await rp.authorize()).headers.location)), eve);
      assert.match(String(evesTry.view.refusal), /signs in members of/);
      assert.equal(codeIn(evesTry.answered.body.redirect).error, "access_denied");

      // Grace narrows what the wiki receives: the details endpoint follows at once.
      const narrowed = await capability(ops.update.id, { id: wiki.id, expectedVersion: wiki.version, claims: ["profile"] }, grace);
      assert.equal(narrowed.status, 200, JSON.stringify(narrowed.body));
      assert.deepEqual((await call("GET", signInServiceRoutes.userinfo, undefined, bearer(fresh.body.access_token))).body, { sub: "ada", name: "ada" });
      // And she lets another tool have the groups: Ada's are there.
      const board = await registered(server, grace, { name: "Planning board", redirectUris: ["http://127.0.0.1:7777/cb"], claims: ["groups"], kind: "public" });
      assert.equal(board.secret, undefined, "a public app keeps no secret");
      const boardTool = tool(server, board.app.id, undefined, "http://127.0.0.1:7777/cb");
      const boardBack = codeIn((await allow(server, pageRequest(String((await boardTool.authorize()).headers.location)), ada)).answered.body.redirect);
      const boardTokens = await boardTool.exchange(boardBack.code!);
      assert.equal(boardTokens.status, 200, JSON.stringify(boardTokens.body));
      const boardClaims = await verified(server, boardTokens.body.id_token);
      assert.deepEqual(boardClaims?.groups, ["engineering"]);
      assert.equal("email" in boardClaims!, false);
      assert.equal("name" in boardClaims!, false);
      // A loopback address is compared exactly too: no other port.
      assert.equal((await tool(server, board.app.id, undefined, "http://127.0.0.1:7778/cb").authorize()).status, 400);

      // Disabled, the wiki signs nobody in and its token is refused.
      const current = (await capability(ops.list.id, {}, grace)).body.apps.find((entry: SsoApp) => entry.id === wiki.id) as SsoApp;
      assert.equal((await capability(ops.update.id, { id: wiki.id, expectedVersion: current.version, state: "disabled" }, grace)).status, 200);
      assert.equal((await call("GET", signInServiceRoutes.userinfo, undefined, bearer(fresh.body.access_token))).status, 401);
      assert.equal((await rp.authorize()).status, 400);
    });

  test(`${engine}: prompt, max_age and signing out at a tool's request end the workspace's session only as the specification says`,
    { skip: needsPostgres(engine) }, async (context) => {
      const server = await workspace(context, engine);
      const { call, capability, person } = server;
      const grace = await person("grace", "admin");
      const ada = await person("ada", "member");
      const made = await registered(server, grace, { name: "Team wiki", redirectUris: [`${WIKI}/callback`], logoutUris: [`${WIKI}/signed-out`], claims: ["email"] });
      const rp = tool(server, made.app.id, made.secret);

      // prompt=none answers at once: nobody signed in, and not yet allowed.
      assert.equal(codeIn(String((await rp.authorize({ prompt: "none" })).headers.location)).error, "login_required");
      const silentBefore = await call("GET", `/workspace-api/oauth/authorize?${new URLSearchParams({
        response_type: "code", client_id: made.app.id, redirect_uri: `${WIKI}/callback`, scope: "openid email", state: "s", prompt: "none",
        code_challenge: "y".repeat(43), code_challenge_method: "S256",
      })}`, undefined, { cookie: ada.cookie });
      assert.equal(codeIn(String(silentBefore.headers.location)).error, "consent_required");
      const first = codeIn((await allow(server, pageRequest(String((await rp.authorize()).headers.location)), ada)).answered.body.redirect);
      const tokens = (await rp.exchange(first.code!)).body;
      // Allowed once, prompt=none gives a code without the page.
      const silent = await call("GET", `/workspace-api/oauth/authorize?${new URLSearchParams({
        response_type: "code", client_id: made.app.id, redirect_uri: `${WIKI}/callback`, scope: "openid email", state: "s2", nonce: "n2", prompt: "none",
        code_challenge: createHash("sha256").update(rp.verifier).digest("base64url"), code_challenge_method: "S256",
      })}`, undefined, { cookie: ada.cookie });
      const silentCode = codeIn(String(silent.headers.location));
      assert.ok(silentCode.code, JSON.stringify(silentCode));
      const silentToken = await verified(server, (await rp.exchange(silentCode.code!)).body.id_token);
      assert.deepEqual([silentToken?.sub, silentToken?.nonce], ["ada", "n2"]);
      // prompt=none with anything else is not a request.
      assert.equal(codeIn(String((await rp.authorize({ prompt: "none login" })).headers.location)).error, "invalid_request");

      // max_age=0 and prompt=login ask for a sign-in newer than Ada's session: the page signs her in again first.
      const stale = pageRequest(String((await rp.authorize({ max_age: "0" })).headers.location));
      const staleView = await allow(server, stale, ada);
      assert.equal(staleView.view.reauthenticate, true);
      assert.equal(staleView.answered.status, 401, "no code for a sign-in older than the tool allows");
      const login = pageRequest(String((await rp.authorize({ prompt: "login" })).headers.location));
      assert.ok(Number(login.auth_after) > 0, "the authorization endpoint stamps when it saw prompt=login");
      assert.equal((await allow(server, login, ada)).view.reauthenticate, true);
      // An app's own auth_after is not taken: the endpoint's alone is.
      const forged = pageRequest(String((await rp.authorize({ auth_after: "1" })).headers.location));
      assert.equal(forged.auth_after, undefined);

      // Signing out with a hint the workspace signed for Ada ends her session and returns to the registered address.
      const out = await call("GET", `${signInServiceRoutes.logout}?${new URLSearchParams({ id_token_hint: tokens.id_token, post_logout_redirect_uri: `${WIKI}/signed-out`, state: "bye" })}`,
        undefined, { cookie: ada.cookie });
      assert.equal(out.status, 302);
      assert.equal(out.headers.location, `${WIKI}/signed-out?state=bye`);
      assert.match(String(out.headers["set-cookie"]), /ow_session=;/);
      assert.equal((await call("GET", "/workspace-api/session", undefined, ada)).body.principal, null);

      // An address the wiki did not register for signing out is refused, and nobody is sent there.
      const ada2 = await person("ada", "member");
      const elsewhere = await call("GET", `${signInServiceRoutes.logout}?${new URLSearchParams({ client_id: made.app.id, post_logout_redirect_uri: "https://evil.example.com/" })}`, undefined, { cookie: ada2.cookie });
      assert.equal(elsewhere.status, 400);
      assert.equal(elsewhere.headers.location, undefined);
      // A hint the workspace did not sign is refused.
      const [head, body] = String(tokens.id_token).split(".");
      const forgedHint = `${head}.${body}.${randomBytes(256).toString("base64url")}`;
      assert.equal((await call("GET", `${signInServiceRoutes.logout}?${new URLSearchParams({ id_token_hint: forgedHint })}`, undefined, { cookie: ada2.cookie })).status, 400);
      // Without a hint the page asks Ada first: her session stands until she answers there.
      const ask = await call("GET", `${signInServiceRoutes.logout}?${new URLSearchParams({ client_id: made.app.id, post_logout_redirect_uri: `${WIKI}/signed-out`, state: "s3" })}`,
        undefined, { cookie: ada2.cookie });
      assert.equal(ask.status, 302);
      const confirm = new URL(String(ask.headers.location));
      assert.match(confirm.hash, /^#\/end-session\?/);
      assert.notEqual((await call("GET", "/workspace-api/session", undefined, ada2)).body.principal, null);
      // An answer from another site is not hers.
      const foreign = await call("POST", signInServiceRoutes.logout, { client_id: made.app.id, post_logout_redirect_uri: `${WIKI}/signed-out`, confirm: true },
        { cookie: ada2.cookie, origin: "https://evil.example.com" });
      assert.equal(foreign.status, 302);
      assert.notEqual((await call("GET", "/workspace-api/session", undefined, ada2)).body.principal, null);
      const answered = await call("POST", signInServiceRoutes.logout, { ...Object.fromEntries(new URLSearchParams(confirm.hash.slice("#/end-session?".length))), confirm: true }, ada2);
      assert.equal(answered.status, 200, JSON.stringify(answered.body));
      assert.equal(answered.body.redirect, `${WIKI}/signed-out?state=s3`);
      assert.equal((await call("GET", "/workspace-api/session", undefined, ada2)).body.principal, null);

      // Removed, the wiki's grants and tokens go with it.
      assert.deepEqual((await capability(ops.remove.id, { id: made.app.id }, grace)).body, { removed: true });
      assert.equal((await call("GET", signInServiceRoutes.userinfo, undefined, bearer(tokens.access_token))).status, 401);
    });

  test(`${engine}: administrators manage sign-in apps over MCP where administration is opened, and the deployment's administrators rotate the signing key`,
    { skip: needsPostgres(engine) }, async (context) => {
      const server = await workspace(context, engine);
      const { call, capability, person, app, mcp, database } = server;
      const grace = await person("grace", "admin");
      const ada = await person("ada", "member");
      await database.accounts.addAdministrator("grace@example.com", Date.now());
      await database.accounts.claimAdministrator("grace@example.com", "grace");

      // Over MCP, with the administration scope, once the organization opened administration to programs.
      const console = await app("Console", grace, "read write administer");
      const tools = async () => {
        const names: string[] = [];
        for (let cursor: string | undefined, pages = 0; pages < 50; pages += 1) {
          const listed = (await mcp("tools/list", cursor ? { cursor } : {}, console.headers)).body.result;
          names.push(...(listed.tools as { name: string }[]).map((entry) => entry.name));
          cursor = listed.nextCursor as string | undefined;
          if (!cursor) break;
        }
        return names;
      };
      assert.equal((await tools()).includes("identity_ssoapp_create"), false);
      assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, grace)).status, 200);
      assert.ok((await tools()).includes("identity_ssoapp_create"));
      assert.equal((await tools()).includes("identity_signingkey_rotate"), false, "the deployment's keys are never an app's to change");
      const viaMcp = await mcp("tools/call", { name: "identity_ssoapp_create", arguments: { name: "Help desk", redirectUris: [`${WIKI}/desk`] } }, console.headers);
      const text = (viaMcp.body.result.content as { text: string }[]).map((part) => part.text).join("");
      assert.equal(viaMcp.body.result.isError, undefined, text);
      const desk = JSON.parse(text) as SsoAppIssue;
      assert.match(desk.secret!, /^owc_/);
      const rotated = await capability(ops.rotate.id, { id: desk.app.id }, grace);
      assert.equal(rotated.status, 200);
      assert.notEqual(rotated.body.secret, desk.secret);
      // The old secret stopped at once.
      const deskTool = tool(server, desk.app.id, desk.secret, `${WIKI}/desk`);
      const code = codeIn((await allow(server, pageRequest(String((await deskTool.authorize()).headers.location)), ada)).answered.body.redirect).code!;
      assert.equal((await deskTool.exchange(code)).body.error, "invalid_client");
      const signedIn = await deskTool.exchange(code, {}, basic(desk.app.id, rotated.body.secret));
      assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
      const oldToken = signedIn.body.id_token as string;
      const oldKid = json(oldToken.split(".")[0]).kid;

      // Rotating: a new key signs, and the previous one stays published for what it signed.
      assert.equal((await capability(keyOps.rotate.id, {}, ada)).status, 403);
      const key = await capability(keyOps.rotate.id, {}, grace);
      assert.equal(key.status, 200, JSON.stringify(key.body));
      assert.notEqual((key.body as SigningKey).kid, oldKid);
      const listed = (await capability(keyOps.list.id, {}, grace)).body.keys as SigningKey[];
      assert.deepEqual(listed.filter((entry) => entry.current).map((entry) => entry.kid), [(key.body as SigningKey).kid]);
      assert.ok(listed.some((entry) => entry.kid === oldKid && entry.retiredAt !== undefined));
      assert.ok(await verified(server, oldToken), "a token the previous key signed still verifies");
      assert.equal(JSON.stringify(listed).includes("BEGIN"), false);

      // Withdrawn after a leak: the previous keys leave the published set at once.
      const withdrawn = await capability(keyOps.rotate.id, { withdraw: true }, grace);
      assert.equal(withdrawn.status, 200);
      assert.equal(await verified(server, oldToken), undefined);
      const jwks = (await call("GET", signInServiceRoutes.jwks)).body as { keys: { kid: string }[] };
      assert.deepEqual(jwks.keys.map((entry) => entry.kid), [(withdrawn.body as SigningKey).kid]);
      const hinted = await call("GET", `${signInServiceRoutes.logout}?${new URLSearchParams({ id_token_hint: oldToken })}`, undefined, { cookie: ada.cookie });
      assert.equal(hinted.status, 400, "a hint signed by a withdrawn key is not taken");
    });
}
