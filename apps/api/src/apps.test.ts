import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openWorkspaceDatabase } from "@open-workspace/database/open";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";

/*
 * Apps and programs signing in (K1): the workspace as an OAuth 2.1 authorization server, on a server with
 * accounts. A person's session answers the app's request on the page; the app then calls the API and MCP with
 * its token, as the person and no more than the grant lets it, until the grant is taken back.
 */

const PAGE = "http://127.0.0.1:4999";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

async function workspace(context: TestContext) {
  const data = mkdtempSync(join(tmpdir(), "workspace-apps-"));
  const config = readConfig({
    WORKSPACE_DATA: data, WORKSPACE_AUTH: "oidc", WORKSPACE_URL: PAGE, WORKSPACE_OIDC_ISSUER: "http://127.0.0.1:9", WORKSPACE_OIDC_CLIENT_ID: "workspace",
    WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", WORKSPACE_WORKER: "off",
  });
  const server = await compose(config);
  const database = await openWorkspaceDatabase("sqlite", { directory: data });
  context.after(async () => {
    await server.close();
    await database.close();
    rmSync(data, { recursive: true, force: true });
  });
  // People who signed in: a session each, kept as its hash, as signing in leaves it.
  async function person(id: string, role: "member" | "admin") {
    const now = Date.now();
    await database.accounts.putUser({ id, name: id, email: `${id}@example.com` }, now, true);
    await database.organization.putMember("default", id, role, "active", "test", now);
    const token = randomBytes(16).toString("hex");
    await database.accounts.putSession(hash(token), id, now, now + 60_000);
    return { cookie: `ow_session=${token}`, origin: PAGE };
  }
  type Headers = Record<string, string>;
  const call = async (method: "GET" | "POST", url: string, payload?: object | string, headers: Headers = {}) => {
    const response = await server.app.inject({ method, url, payload, headers: { host: "127.0.0.1:4999", ...headers } });
    return { status: response.statusCode, headers: response.headers, body: response.body.startsWith("{") || response.body.startsWith("[") ? JSON.parse(response.body) : response.body };
  };
  const form = (values: Record<string, string>) => new URLSearchParams(values).toString();
  const token = (values: Record<string, string>) => call("POST", "/workspace-api/oauth/token", form(values), { "content-type": "application/x-www-form-urlencoded" });
  return { call, token, person, database };
}

test("an app signs in for a person with PKCE, calls the API and MCP as them, and stops when its grant is taken back (K1, AT-13)", async (context) => {
  const { call, token, person } = await workspace(context);
  const ada = await person("ada", "member");

  const metadata = (await call("GET", "/.well-known/oauth-authorization-server")).body;
  assert.equal(metadata.issuer, PAGE);
  assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);
  assert.equal((await call("GET", "/.well-known/oauth-protected-resource/workspace-api/mcp")).body.resource, `${PAGE}/workspace-api/mcp`);

  // Without a token, MCP says where to get one.
  const turnedAway = await call("POST", "/workspace-api/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { accept: "application/json, text/event-stream" });
  assert.equal(turnedAway.status, 401);
  assert.match(String(turnedAway.headers["www-authenticate"]), /resource_metadata="http:\/\/127\.0\.0\.1:4999\/\.well-known\/oauth-protected-resource\/workspace-api\/mcp"/);

  // The app registers, and is refused an address it may not come back to.
  assert.equal((await call("POST", "/workspace-api/oauth/register", { client_name: "Bad", redirect_uris: ["http://evil.example/cb"] })).status, 400);
  const registered = await call("POST", "/workspace-api/oauth/register", { client_name: "Notes app", redirect_uris: ["http://127.0.0.1/callback"] });
  assert.equal(registered.status, 201);
  const client = registered.body.client_id as string;

  // The browser goes to the authorization endpoint, which hands the request to the page.
  const verifier = randomBytes(32).toString("base64url");
  const request = {
    response_type: "code", client_id: client, redirect_uri: "http://127.0.0.1:53682/callback", scope: "read write", state: "s-1",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
  };
  const sent = await call("GET", `/workspace-api/oauth/authorize?${new URLSearchParams(request)}`);
  assert.equal(sent.status, 302);
  assert.match(String(sent.headers.location), /^http:\/\/127\.0\.0\.1:4999\/#\/authorize\?/);
  // An address the app did not register is not redirected to.
  assert.equal((await call("GET", `/workspace-api/oauth/authorize?${new URLSearchParams({ ...request, redirect_uri: "http://evil.example/" })}`)).status, 400);

  // The page asks Ada, who approves.
  const asked = await call("POST", "/workspace-api/oauth/request", request, ada);
  assert.deepEqual(asked.body, { app: { id: client, name: "Notes app" }, workspace: { id: "default", name: "My organization" }, person: { name: "ada", email: "ada@example.com" }, scopes: ["read", "write"] });
  assert.equal((await call("POST", "/workspace-api/oauth/consent", { ...request, approve: true }, { cookie: ada.cookie, origin: "http://elsewhere.example" })).status, 403);
  const answered = await call("POST", "/workspace-api/oauth/consent", { ...request, approve: true }, ada);
  const back = new URL(answered.body.redirect);
  assert.equal(back.origin + back.pathname, "http://127.0.0.1:53682/callback");
  assert.equal(back.searchParams.get("state"), "s-1");
  assert.equal(back.searchParams.get("iss"), PAGE);
  const code = back.searchParams.get("code")!;

  // The code goes once, with the verifier that matches its challenge.
  assert.equal((await token({ grant_type: "authorization_code", client_id: client, code, redirect_uri: request.redirect_uri, code_verifier: "x".repeat(43) })).body.error, "invalid_grant");
  const tokens = (await token({ grant_type: "authorization_code", client_id: client, code, redirect_uri: request.redirect_uri, code_verifier: verifier })).body;
  assert.equal(tokens.token_type, "Bearer");
  assert.equal(tokens.scope, "read write");
  const bearer = (value: string) => ({ authorization: `Bearer ${value}` });

  // The app works as Ada: what it makes is hers, and the audit and the context name the app.
  const made = await call("POST", "/workspace-api/capabilities/drive.folder.create", { name: "From the app" }, bearer(tokens.access_token));
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const listed = await call("POST", "/workspace-api/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" }, { ...bearer(tokens.access_token), accept: "application/json, text/event-stream" });
  assert.equal(listed.status, 200);
  assert.ok(listed.body.result.tools.some((tool: { name: string }) => tool.name === "drive_file_list"));
  // An app cannot look at, or take back, which apps have access to the account.
  assert.equal((await call("POST", "/workspace-api/capabilities/identity.app.list", {}, bearer(tokens.access_token))).status, 403);

  // A refresh token is replaced each time; one used again ends the grant, and with it every token.
  const renewed = (await token({ grant_type: "refresh_token", client_id: client, refresh_token: tokens.refresh_token })).body;
  assert.ok(renewed.access_token);
  assert.equal((await call("GET", "/workspace-api/files", undefined, bearer(renewed.access_token))).status, 200);
  assert.equal((await token({ grant_type: "refresh_token", client_id: client, refresh_token: tokens.refresh_token })).body.error, "invalid_grant");
  assert.equal((await call("GET", "/workspace-api/files", undefined, bearer(renewed.access_token))).status, 401);

  // Asked again, Ada approves again; then she takes the access back from her account page, and the next call is refused.
  const again = new URL((await call("POST", "/workspace-api/oauth/consent", { ...request, approve: true }, ada)).body.redirect).searchParams.get("code")!;
  const second = (await token({ grant_type: "authorization_code", client_id: client, code: again, redirect_uri: request.redirect_uri, code_verifier: verifier })).body;
  assert.equal((await call("GET", "/workspace-api/files", undefined, bearer(second.access_token))).status, 200);
  const apps = (await call("POST", "/workspace-api/capabilities/identity.app.list", {}, ada)).body;
  assert.deepEqual(apps.map((entry: { name: string; scopes: string[] }) => [entry.name, entry.scopes]), [["Notes app", ["read", "write"]]]);
  assert.equal((await call("POST", "/workspace-api/capabilities/identity.app.revoke", { grant: apps[0].grant }, ada)).status, 200);
  assert.equal((await call("GET", "/workspace-api/files", undefined, bearer(second.access_token))).status, 401);
  assert.equal((await token({ grant_type: "refresh_token", client_id: client, refresh_token: second.refresh_token })).body.error, "invalid_grant");

  // Declining sends the app back with access_denied.
  const declined = new URL((await call("POST", "/workspace-api/oauth/consent", { ...request, approve: false }, ada)).body.redirect);
  assert.equal(declined.searchParams.get("error"), "access_denied");
});

test("a program without a browser signs in with a device code; administration needs the grant to say so; an organization blocks an app (K1, AT-50)", async (context) => {
  const { call, token, person } = await workspace(context);
  const grace = await person("grace", "admin");
  const client = (await call("POST", "/workspace-api/oauth/register", { client_name: "Workspace CLI", grant_types: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"] })).body.client_id as string;
  const deviceGrant = "urn:ietf:params:oauth:grant-type:device_code";

  async function signIn(scope: string) {
    const started = (await call("POST", "/workspace-api/oauth/device", new URLSearchParams({ client_id: client, scope }).toString(), { "content-type": "application/x-www-form-urlencoded" })).body;
    assert.match(started.user_code, /^[A-Z]{4}-[A-Z]{4}$/);
    assert.equal(started.verification_uri, `${PAGE}/#/device`);
    assert.equal((await token({ grant_type: deviceGrant, client_id: client, device_code: started.device_code })).body.error, "authorization_pending");
    // Asking again at once is too soon.
    assert.equal((await token({ grant_type: deviceGrant, client_id: client, device_code: started.device_code })).body.error, "slow_down");
    const asked = (await call("POST", "/workspace-api/oauth/request", { userCode: started.user_code.toLowerCase() }, grace)).body;
    assert.equal(asked.app.name, "Workspace CLI");
    assert.deepEqual((await call("POST", "/workspace-api/oauth/consent", { userCode: started.user_code, approve: true }, grace)).body, { done: true, approved: true });
    return (await token({ grant_type: deviceGrant, client_id: client, device_code: started.device_code })).body;
  }

  // Granted reading and writing only, Grace's administration does not come with the app.
  const plain = await signIn("read write");
  const bearer = (value: string) => ({ authorization: `Bearer ${value}` });
  assert.equal((await call("POST", "/workspace-api/capabilities/identity.client.list", {}, bearer(plain.access_token))).status, 403);
  assert.equal((await call("POST", "/workspace-api/capabilities/organization.member.list", {}, bearer(plain.access_token))).status, 200);

  // Granted it explicitly, it administers as she does, call by call.
  const admin = await signIn("read write administer");
  assert.equal(admin.scope, "read write administer");
  const apps = await call("POST", "/workspace-api/capabilities/identity.client.list", {}, bearer(admin.access_token));
  assert.equal(apps.status, 200, JSON.stringify(apps.body));
  assert.deepEqual(apps.body.map((entry: { name: string; people: number }) => [entry.name, entry.people]), [["Workspace CLI", 1]]);

  // The organization blocks the app: its tokens stop at once, and nobody can give it access again.
  assert.equal((await call("POST", "/workspace-api/capabilities/identity.client.policy", { id: client, policy: "blocked" }, grace)).status, 200);
  assert.equal((await call("GET", "/workspace-api/files", undefined, bearer(admin.access_token))).status, 401);
  const started = (await call("POST", "/workspace-api/oauth/device", { client_id: client }, {})).body;
  const refused = (await call("POST", "/workspace-api/oauth/request", { userCode: started.user_code }, grace)).body;
  assert.match(refused.refusal, /blocked this app/);
  assert.deepEqual((await call("POST", "/workspace-api/oauth/consent", { userCode: started.user_code, approve: true }, grace)).body, { done: true, approved: false });
  assert.equal((await token({ grant_type: deviceGrant, client_id: client, device_code: started.device_code })).body.error, "access_denied");
});
