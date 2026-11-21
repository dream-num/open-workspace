import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { main, type Stored, type Terminal } from "./cli.ts";

/*
 * The command line against a server of the test's own that speaks the workspace's OAuth and HTTP API as
 * modules/identity/server/apps.ts and protocols/http do: the device flow and its answers while the person has not
 * confirmed yet, a refresh token spent on use, and capabilities that want a bearer token. tests/cli.spec.ts runs the
 * real command against the real server.
 */

const SERVER = "http://workspace.test";

function fakeServer() {
  const calls: string[] = [];
  let polls = 0;
  let access = "access-1";
  let refresh = "refresh-1";
  let revoked = false;
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const form = new URLSearchParams(typeof init.body === "string" ? init.body : "");
    calls.push(`${init.method ?? "GET"} ${url.pathname}${form.get("grant_type") ? ` ${form.get("grant_type")}` : ""}`);
    const bearer = new Headers(init.headers).get("authorization");
    switch (url.pathname) {
      case "/.well-known/oauth-authorization-server":
        return answer(200, {
          token_endpoint: `${SERVER}/workspace-api/oauth/token`, registration_endpoint: `${SERVER}/workspace-api/oauth/register`,
          device_authorization_endpoint: `${SERVER}/workspace-api/oauth/device`, revocation_endpoint: `${SERVER}/workspace-api/oauth/revoke`,
        });
      case "/workspace-api/oauth/register":
        assert.deepEqual(JSON.parse(String(init.body)).grant_types, ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"]);
        return answer(201, { client_id: "cli-1" });
      case "/workspace-api/oauth/device":
        assert.equal(form.get("scope"), "read write");
        return answer(200, { device_code: "dev-1", user_code: "BCDF-GHJK", verification_uri: `${SERVER}/#/device`, verification_uri_complete: `${SERVER}/#/device?code=BCDF-GHJK`, interval: 1, expires_in: 600 });
      case "/workspace-api/oauth/token":
        if (form.get("grant_type") === "refresh_token") {
          if (form.get("refresh_token") !== refresh || revoked) return answer(400, { error: "invalid_grant" });
          access = `access-${calls.length}`;
          refresh = `refresh-${calls.length}`;
          return answer(200, { access_token: access, refresh_token: refresh, expires_in: 3600, scope: "read write" });
        }
        polls++;
        if (polls === 1) return answer(400, { error: "authorization_pending" });
        if (polls === 2) return answer(400, { error: "slow_down" });
        return answer(200, { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600, scope: "read write" });
      case "/workspace-api/oauth/revoke":
        if (form.get("token") === refresh) revoked = true;
        return answer(200, {});
      default:
        if (bearer !== `Bearer ${access}` || revoked) return answer(401, { message: "Sign in to use the workspace." });
        if (url.pathname === "/workspace-api/capabilities/organization.organization.get") return answer(200, { id: "default", name: "Acme" });
        if (url.pathname === "/workspace-api/capabilities/drive.file.list") return answer(200, [{ id: "f1", kind: "sheet", name: "Budget" }]);
        if (url.pathname === "/workspace-api/capabilities/drive.folder.create") {
          assert.equal(new Headers(init.headers).get("idempotency-key"), "k-1");
          return answer(200, { id: "f2", name: JSON.parse(String(init.body)).name });
        }
        if (url.pathname === "/workspace-api/capabilities/admin.setting.list") return answer(403, { code: "forbidden", message: "Only the organization's administrators see its settings." });
        if (url.pathname === "/workspace-api/capabilities") return answer(200, [{ id: "drive.file.list", kind: "query", channels: ["http", "mcp"], availability: { state: "ready" } }, { id: "chat.message.send", kind: "command", channels: ["http"], availability: { state: "not_enabled", reason: "Your organization has turned chat off." } }]);
        return answer(404, { code: "not_found", message: "No such capability." });
    }
  }) as typeof globalThis.fetch;
  return { fetch, calls, expire: () => { access = "gone"; }, isRevoked: () => revoked };
}

function terminal(context: TestContext, fetch: typeof globalThis.fetch) {
  const configDirectory = mkdtempSync(join(tmpdir(), "workspace-cli-"));
  context.after(() => rmSync(configDirectory, { recursive: true, force: true }));
  const out: string[] = [];
  const err: string[] = [];
  const slept: number[] = [];
  let clock = 1_000_000;
  const used: Terminal = {
    fetch, configDirectory, out: (line) => out.push(line), err: (line) => err.push(line), now: () => clock,
    sleep: async (ms) => { slept.push(ms); clock += ms; },
  };
  return { used, out, err, slept, file: join(configDirectory, "open-workspace", "cli.json") };
}

test("login signs in with a device code, keeps the tokens for its owner alone, and the commands call the API with them (W9)", async (context) => {
  const server = fakeServer();
  const { used, out, err, slept, file } = terminal(context, server.fetch);
  const run = (...argv: string[]) => main(argv, used, { WORKSPACE_SERVER: SERVER });

  assert.equal(await run("files"), 1);
  assert.match(err.pop()!, /Not signed in/);

  assert.equal(await run("login"), 0);
  assert.ok(out.some((line) => line.includes("BCDF-GHJK") && line.includes(`${SERVER}/#/device`)));
  assert.match(out.at(-1)!, /^Signed in to http:\/\/workspace\.test, in Acme, to read, write\.$/);
  // It waited as the server asked: the interval, and five seconds more once told to slow down.
  assert.deepEqual(slept, [1000, 1000, 6000]);
  assert.equal(statSync(file).mode & 0o777, 0o600);

  assert.equal(await run("files"), 0);
  assert.equal(out.at(-1), "f1  sheet    Budget");
  assert.equal(await run("call", "drive.folder.create", '{"name":"Plans"}', "--key", "k-1"), 0);
  assert.deepEqual(JSON.parse(out.at(-1)!), { id: "f2", name: "Plans" });
  assert.equal(await run("capabilities"), 0);
  assert.match(out.at(-1)!, /^chat\.message\.send\s+command\s+not_enabled: Your organization has turned chat off\.$/);

  // A refusal says why; input that is not JSON is caught before anything is sent.
  assert.equal(await run("call", "admin.setting.list", '{"scope":"organization"}'), 1);
  assert.equal(err.pop(), "admin.setting.list was refused (forbidden): Only the organization's administrators see its settings.");
  assert.equal(await run("call", "drive.file.list", "{oops"), 1);
  assert.match(err.pop()!, /not JSON/);

  // An access token that ran out is renewed with the refresh token, once, and the new ones are kept.
  server.expire();
  assert.equal(await run("files"), 0);
  assert.ok(server.calls.includes("POST /workspace-api/oauth/token refresh_token"));
  const kept = JSON.parse(readFileSync(file, "utf8")) as Stored;
  assert.notEqual(kept.refreshToken, "refresh-1");

  // Logging out takes the access back on the server, and forgets it here.
  assert.equal(await run("logout"), 0);
  assert.equal(server.isRevoked(), true);
  assert.equal(await run("files"), 1);
  assert.match(err.pop()!, /Not signed in/);
});

test("a declined sign-in, an unknown scope and an unknown command end with the reason", async (context) => {
  const server = fakeServer();
  const declining = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/oauth/token")) return new Response(JSON.stringify({ error: "access_denied" }), { status: 400 });
    return server.fetch(input, init);
  }) as typeof globalThis.fetch;
  const { used, err } = terminal(context, declining);
  assert.equal(await main(["login", "--server", SERVER], used), 1);
  assert.match(err.pop()!, /declined/);
  assert.equal(await main(["login", "--server", SERVER, "--scope", "read everything"], used), 1);
  assert.match(err.pop()!, /everything is not a scope/);
  assert.equal(await main(["frobnicate"], used), 1);
  assert.match(err.pop()!, /^frobnicate is not a command/);
});
