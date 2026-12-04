import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { accountRoutes, type PasskeyCreation } from "@open-workspace/core/accounts";
import { signInServiceRoutes, ssoAppCapabilities, type SsoAppIssue } from "@open-workspace/core/sign-in-service";
import { ENCRYPTED_CONNECTION_REQUIRED, transportCapabilities, transportSettingKeys, type TransportPosture } from "@open-workspace/core/transport";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { softwareAuthenticator } from "@open-workspace/identity-server/authenticator";
import { nameFirstAdministrator } from "./first-administrator.ts";
import { accountsServer, PAGE, type Headers } from "./testing.ts";

/*
 * Encrypted connections policy (BP18; ADP-030), through HTTP and MCP, on SQLite and on PostgreSQL.
 *
 * ADT-07: with encrypted connections required, a call that arrived without TLS is refused with the reason, and one a
 *         trusted proxy forwarded as HTTPS is taken; a forwarded header from an untrusted peer is not believed.
 */

type Engine = "sqlite" | "postgres";
const page: Headers = { origin: PAGE };
const TRUSTED_PROXY = "10.0.0.1";
const UNTRUSTED_PEER = "203.0.113.5";
const madePassword = () => `${randomBytes(24).toString("base64url")}A1!`;

async function on(context: TestContext, engine: Engine) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());
  const server = await accountsServer(context, {
    WORKSPACE_AUTH: "accounts", WORKSPACE_OIDC_ISSUER: "", WORKSPACE_OIDC_CLIENT_ID: "",
    WORKSPACE_TRUSTED_PROXIES: TRUSTED_PROXY,
    ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  });
  const host = new URL(server.config.url!).host;
  const inject = async (method: "GET" | "POST" | "PUT", url: string, payload: object | string | undefined, headers: Headers = {}, remoteAddress = "127.0.0.1") => {
    const response = await server.server.app.inject({
      method, url, payload, remoteAddress, headers: { host, ...headers },
    });
    return {
      status: response.statusCode,
      headers: response.headers,
      body: response.body.startsWith("{") || response.body.startsWith("[") ? JSON.parse(response.body) : response.body,
    };
  };
  const cap = (id: string, input: object, headers: Headers, remoteAddress = "127.0.0.1") =>
    inject("POST", `/workspace-api/capabilities/${id}`, input, headers, remoteAddress);
  const mcpCall = (name: string, args: object, headers: Headers, remoteAddress = "127.0.0.1") =>
    inject("POST", "/workspace-api/mcp?toolsets=all", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: name.replaceAll(".", "_"), arguments: args } },
      { ...headers, accept: "application/json, text/event-stream" }, remoteAddress);

  const sessionOf = (response: { headers: Record<string, unknown> }): Headers => {
    const cookies = [response.headers["set-cookie"]].flat().filter((value): value is string => typeof value === "string");
    const session = cookies.map((value) => value.split(";")[0]).find((value) => value.startsWith("ow_session=") && value.length > "ow_session=".length);
    assert.ok(session, "a session was started");
    return { cookie: session, origin: PAGE };
  };
  const tokenIn = (text: string) => /#\/join\/([\w-]+)/.exec(text)![1];

  const printed = await nameFirstAdministrator(server.config, "ada@example.com");
  const device = softwareAuthenticator("ES256", true);
  const options = await server.call("POST", accountRoutes.passkeyCreation, { token: tokenIn(printed), name: "Ada Lovelace" }, page);
  const made = await server.call("POST", accountRoutes.create, { token: tokenIn(printed), name: "Ada Lovelace", credential: device.create(options.body as PasskeyCreation, PAGE), passkeyName: "Key" }, page);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const ada = sessionOf(made);

  // Member Bob with a password.
  const bobPassword = madePassword();
  const invited = await server.capability("organization.invitation.create", { email: "bob@example.com", role: "member", link: true }, ada);
  assert.equal(invited.status, 200, JSON.stringify(invited.body));
  const createdBob = await server.call("POST", accountRoutes.create, { token: tokenIn(invited.body.link as string), name: "Bob Kahn", password: bobPassword }, page);
  assert.equal(createdBob.status, 200, JSON.stringify(createdBob.body));
  const bob = sessionOf(createdBob);
  const bobId = ((await server.call("GET", "/workspace-api/session", undefined, bob)).body as { principal: { user: { id: string } } }).principal.user.id;

  // Open administration over MCP and connect an app for Ada.
  const listed = (await server.capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; own?: { version: number } }[];
  const mcpVersion = listed.find((entry) => entry.key === "workspace.mcpAdministration")?.own?.version ?? 0;
  assert.equal((await server.capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: mcpVersion }, ada)).status, 200);
  const connected = await server.app("Admin CLI", ada, "read write administer");

  return { server, ada, bob, bobId, bobPassword, connected, inject, cap, mcpCall, sessionOf };
}

for (const engine of ["sqlite", "postgres"] as const) {
  const where = engine === "sqlite" ? "SQLite" : "PostgreSQL";
  test(`ADT-07 on ${where}: unencrypted calls and untrusted forwarded headers are refused, while trusted proxy HTTPS passes on HTTP and MCP`, async (context) => {
    const { server, ada, bob, bobId, bobPassword, connected, inject, cap, mcpCall, sessionOf } = await on(context, engine);

    // Before turning it on: plain HTTP works and posture reports not encrypted + configured trusted proxy.
    const before = await cap(transportCapabilities.get.id, {}, ada);
    assert.equal(before.status, 200, JSON.stringify(before.body));
    assert.deepEqual(before.body as TransportPosture, {
      required: false,
      currentRequest: { encrypted: false, via: "none" },
      trustedProxies: [TRUSTED_PROXY],
    });
    // Non-admin member cannot read transport posture.
    assert.equal((await cap(transportCapabilities.get.id, {}, bob)).status, 403);

    // Enable encrypted connections for the organization via trusted proxy HTTPS.
    const httpsHeaders = (base: Headers): Headers => ({ ...base, "x-forwarded-proto": "https" });
    const changed = await cap("admin.setting.change", { key: transportSettingKeys.requireEncrypted, value: true, expectedVersion: 0 }, httpsHeaders(ada), TRUSTED_PROXY);
    assert.equal(changed.status, 200, JSON.stringify(changed.body));

    // Plain HTTP API calls are refused with the reason (session, files route, HTTP capability, MCP).
    const plainSession = await inject("GET", "/workspace-api/session", undefined, ada);
    assert.equal(plainSession.status, 403);
    assert.equal(plainSession.body.message, ENCRYPTED_CONNECTION_REQUIRED);
    assert.equal(plainSession.headers["strict-transport-security"], undefined);

    const plainFiles = await inject("GET", "/workspace-api/files", undefined, ada);
    assert.equal(plainFiles.status, 403);
    assert.equal(plainFiles.body.message, ENCRYPTED_CONNECTION_REQUIRED);

    const plainCap = await cap("drive.file.list", {}, ada);
    assert.equal(plainCap.status, 403);
    assert.equal(plainCap.body.message, ENCRYPTED_CONNECTION_REQUIRED);

    const plainMcp = await mcpCall(transportCapabilities.get.id, {}, connected.headers);
    assert.equal(plainMcp.status, 403);
    assert.equal(plainMcp.body.error.message, ENCRYPTED_CONNECTION_REQUIRED);

    // Untrusted peer sending X-Forwarded-Proto: https is NOT believed (HTTP and MCP).
    const spoofedHttp = await cap("drive.file.list", {}, httpsHeaders(ada), UNTRUSTED_PEER);
    assert.equal(spoofedHttp.status, 403);
    assert.equal(spoofedHttp.body.message, ENCRYPTED_CONNECTION_REQUIRED);

    const spoofedMcp = await mcpCall(transportCapabilities.get.id, {}, httpsHeaders(connected.headers), UNTRUSTED_PEER);
    assert.equal(spoofedMcp.status, 403);
    assert.equal(spoofedMcp.body.error.message, ENCRYPTED_CONNECTION_REQUIRED);

    // Trusted proxy forwarding http (or spoofed "https, http") is refused.
    assert.equal((await cap("drive.file.list", {}, { ...ada, "x-forwarded-proto": "http" }, TRUSTED_PROXY)).status, 403);
    assert.equal((await cap("drive.file.list", {}, { ...ada, "x-forwarded-proto": "https, http" }, TRUSTED_PROXY)).status, 403);

    // Trusted proxy forwarding https is accepted on HTTP and MCP, and emits HSTS.
    const okCap = await cap(transportCapabilities.get.id, {}, httpsHeaders(ada), TRUSTED_PROXY);
    assert.equal(okCap.status, 200, JSON.stringify(okCap.body));
    assert.deepEqual(okCap.body as TransportPosture, {
      required: true,
      currentRequest: { encrypted: true, via: "trusted_proxy" },
      trustedProxies: [TRUSTED_PROXY],
    });
    assert.equal(okCap.headers["strict-transport-security"], "max-age=31536000; includeSubDomains");

    const okMcp = await mcpCall(transportCapabilities.get.id, {}, httpsHeaders(connected.headers), TRUSTED_PROXY);
    assert.equal(okMcp.status, 200, JSON.stringify(okMcp.body));
    assert.equal(okMcp.body.result.isError, undefined);
    assert.equal(okMcp.headers["strict-transport-security"], "max-age=31536000; includeSubDomains");
    const mcpPosture = JSON.parse(okMcp.body.result.content[0].text) as TransportPosture;
    assert.deepEqual(mcpPosture, {
      required: true,
      currentRequest: { encrypted: true, via: "trusted_proxy" },
      trustedProxies: [TRUSTED_PROXY],
    });

    // Sign-in over plain HTTP or untrusted peer is refused with reason; over trusted proxy HTTPS succeeds.
    const plainSignIn = await inject("POST", accountRoutes.password, { email: "bob@example.com", password: bobPassword }, page);
    assert.equal(plainSignIn.status, 403);
    assert.equal(plainSignIn.body.message, ENCRYPTED_CONNECTION_REQUIRED);

    const spoofedSignIn = await inject("POST", accountRoutes.password, { email: "bob@example.com", password: bobPassword }, httpsHeaders(page), UNTRUSTED_PEER);
    assert.equal(spoofedSignIn.status, 403);
    assert.equal(spoofedSignIn.body.message, ENCRYPTED_CONNECTION_REQUIRED);

    const okSignIn = await inject("POST", accountRoutes.password, { email: "bob@example.com", password: bobPassword }, httpsHeaders(page), TRUSTED_PROXY);
    assert.equal(okSignIn.status, 200, JSON.stringify(okSignIn.body));

    // OAuth token refresh over plain HTTP is refused; over trusted proxy HTTPS succeeds.
    const refreshBody = new URLSearchParams({ grant_type: "refresh_token", client_id: connected.client, refresh_token: connected.tokens.refresh_token }).toString();
    const plainRefresh = await inject("POST", "/workspace-api/oauth/token", refreshBody, { "content-type": "application/x-www-form-urlencoded" });
    assert.equal(plainRefresh.status, 403);
    assert.equal(plainRefresh.body.error, "access_denied");
    assert.equal(plainRefresh.body.error_description, ENCRYPTED_CONNECTION_REQUIRED);

    const okRefresh = await inject("POST", "/workspace-api/oauth/token", refreshBody, { "content-type": "application/x-www-form-urlencoded", "x-forwarded-proto": "https" }, TRUSTED_PROXY);
    assert.equal(okRefresh.status, 200, JSON.stringify(okRefresh.body));

    // Account security mutation routes (password change, second-step enrollment, recovery link sign-in) refuse plain HTTP.
    const bobHttps = sessionOf(okSignIn);
    const plainSetPassword = await inject("PUT", accountRoutes.setPassword, { current: bobPassword, password: madePassword() }, bobHttps);
    assert.equal(plainSetPassword.status, 403);
    assert.equal(plainSetPassword.body.message, ENCRYPTED_CONNECTION_REQUIRED);

    const plainSecondStep = await inject("POST", accountRoutes.secondStep, {}, bobHttps);
    assert.equal(plainSecondStep.status, 403);
    assert.equal(plainSecondStep.body.message, ENCRYPTED_CONNECTION_REQUIRED);

    const recoveryIssued = await cap("identity.account.recoverylink", { userId: bobId }, httpsHeaders(ada), TRUSTED_PROXY);
    assert.equal(recoveryIssued.status, 200, JSON.stringify(recoveryIssued.body));
    const recoveryToken = /#\/recover\/([\w-]+)/.exec(recoveryIssued.body.link as string)![1];
    const plainLinkSignIn = await inject("POST", accountRoutes.linkSignIn, { token: recoveryToken }, page);
    assert.equal(plainLinkSignIn.status, 403);
    assert.equal(plainLinkSignIn.body.message, ENCRYPTED_CONNECTION_REQUIRED);
    // The plain-HTTP refusal did not consume the one-time recovery link: it still works over trusted-proxy HTTPS.
    const okLinkSignIn = await inject("POST", accountRoutes.linkSignIn, { token: recoveryToken }, httpsHeaders(page), TRUSTED_PROXY);
    assert.equal(okLinkSignIn.status, 200, JSON.stringify(okLinkSignIn.body));

    // OIDC sign-in app: prompt=none and /oauth/userinfo refuse plain HTTP and succeed over trusted-proxy HTTPS.
    const wikiUrl = "https://wiki.partner.example";
    const ssoMade = await cap(ssoAppCapabilities.create.id, {
      name: "Partner Wiki", uri: wikiUrl, redirectUris: [`${wikiUrl}/callback`], logoutUris: [`${wikiUrl}/logout`], claims: ["profile", "email"],
    }, httpsHeaders(ada), TRUSTED_PROXY);
    assert.equal(ssoMade.status, 200, JSON.stringify(ssoMade.body));
    const sso = ssoMade.body as SsoAppIssue;
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authParams = {
      response_type: "code", client_id: sso.app.id, redirect_uri: `${wikiUrl}/callback`,
      scope: "openid profile email", state: "st1", code_challenge: challenge, code_challenge_method: "S256",
    };
    const asked = await inject("POST", "/workspace-api/oauth/request", authParams, httpsHeaders(ada), TRUSTED_PROXY);
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    const consented = await inject("POST", "/workspace-api/oauth/consent", {
      ...authParams, approve: true, account: asked.body.person.id, workspace: asked.body.workspace.id,
    }, httpsHeaders(ada), TRUSTED_PROXY);
    assert.equal(consented.status, 200, JSON.stringify(consented.body));
    const authCode = new URL(consented.body.redirect as string).searchParams.get("code")!;
    const ssoTokenBody = new URLSearchParams({
      grant_type: "authorization_code", client_id: sso.app.id, client_secret: sso.secret!,
      code: authCode, redirect_uri: `${wikiUrl}/callback`, code_verifier: verifier,
    }).toString();
    const ssoToken = await inject("POST", "/workspace-api/oauth/token", ssoTokenBody, { "content-type": "application/x-www-form-urlencoded", "x-forwarded-proto": "https" }, TRUSTED_PROXY);
    assert.equal(ssoToken.status, 200, JSON.stringify(ssoToken.body));

    const plainUserinfo = await inject("GET", signInServiceRoutes.userinfo, undefined, { authorization: `Bearer ${ssoToken.body.access_token}` });
    assert.equal(plainUserinfo.status, 403);
    assert.equal(plainUserinfo.body.error, "access_denied");
    assert.equal(plainUserinfo.body.error_description, ENCRYPTED_CONNECTION_REQUIRED);

    const okUserinfo = await inject("GET", signInServiceRoutes.userinfo, undefined, { authorization: `Bearer ${ssoToken.body.access_token}`, "x-forwarded-proto": "https" }, TRUSTED_PROXY);
    assert.equal(okUserinfo.status, 200, JSON.stringify(okUserinfo.body));
    assert.equal(okUserinfo.body.email, "ada@example.com");

    const silentQuery = new URLSearchParams({ ...authParams, prompt: "none", state: "silent-1" }).toString();
    const plainSilent = await inject("GET", `/workspace-api/oauth/authorize?${silentQuery}`, undefined, ada);
    assert.equal(plainSilent.status, 302);
    const plainSilentLocation = new URL(plainSilent.headers.location as string);
    assert.equal(plainSilentLocation.searchParams.get("error"), "access_denied");
    assert.equal(plainSilentLocation.searchParams.get("error_description"), ENCRYPTED_CONNECTION_REQUIRED);

    const okSilent = await inject("GET", `/workspace-api/oauth/authorize?${silentQuery}`, undefined, httpsHeaders(ada), TRUSTED_PROXY);
    assert.equal(okSilent.status, 302);
    assert.ok(new URL(okSilent.headers.location as string).searchParams.get("code"));

    // GET /workspace-api/session refuses plain HTTP even when the session owes a second step.
    assert.equal((await cap("admin.setting.change", { key: "identity.secondStep", value: "required", expectedVersion: 0 }, httpsHeaders(ada), TRUSTED_PROXY)).status, 200);
    const bobRecovered = sessionOf(okLinkSignIn);
    const plainOwingSession = await inject("GET", "/workspace-api/session", undefined, bobRecovered);
    assert.equal(plainOwingSession.status, 403);
    assert.equal(plainOwingSession.body.message, ENCRYPTED_CONNECTION_REQUIRED);
    const okOwingSession = await inject("GET", "/workspace-api/session", undefined, httpsHeaders(bobRecovered), TRUSTED_PROXY);
    assert.equal(okOwingSession.status, 200, JSON.stringify(okOwingSession.body));
    assert.equal(okOwingSession.body.principal, null);
    assert.ok(okOwingSession.body.owed);
    assert.equal((await cap("admin.setting.change", { key: "identity.secondStep", expectedVersion: 1 }, httpsHeaders(ada), TRUSTED_PROXY)).status, 200);

    // A second organization without the policy still works over plain HTTP.
    const second = await cap("organization.organization.create", { name: "Plain Org" }, httpsHeaders(ada), TRUSTED_PROXY);
    assert.equal(second.status, 200, JSON.stringify(second.body));
    const switched = await inject("PUT", "/workspace-api/session/workspace", { workspace: second.body.id }, ada);
    assert.equal(switched.status, 200, JSON.stringify(switched.body));
    assert.equal((await cap("drive.file.list", {}, ada)).status, 200);
    // Switching back to the TLS-required organization over plain HTTP is refused.
    const back = await inject("PUT", "/workspace-api/session/workspace", { workspace: "default" }, ada);
    assert.equal(back.status, 403);
    assert.equal(back.body.message, ENCRYPTED_CONNECTION_REQUIRED);
    void server;
  });
}
