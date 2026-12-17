import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { exitCodes, main, type Stored, type Terminal } from "./cli.ts";

/*
 * The command line against a server of the test's own that speaks the workspace's OAuth and HTTP API as
 * modules/identity/server/apps.ts and protocols/http do: the device flow and its answers while the person has not
 * confirmed yet, a refresh token spent on use, and capabilities that want a bearer token. tests/cli.spec.ts runs the
 * real command against the real server.
 */

const SERVER = "http://workspace.test";

const catalog = [
  { id: "drive.file.list", kind: "query", description: "Lists the caller's files.", input: { type: "object" }, channels: ["http", "cli", "mcp"], availability: { state: "ready" } },
  { id: "drive.admin.file.search", kind: "query", description: "Searches files.", channels: ["http", "cli"], availability: { state: "ready" },
    input: { type: "object", properties: { query: { type: "string" }, after: { type: "string" }, limit: { type: "integer" } } } },
  { id: "chat.message.send", kind: "command", description: "Sends a message.", input: { type: "object" }, channels: ["http", "cli"], availability: { state: "not_enabled", reason: "Your organization has turned chat off." } },
  {
    id: "drive.folder.create", kind: "command", description: "Makes a folder.", channels: ["http", "cli", "mcp"], availability: { state: "ready" },
    input: { type: "object", required: ["name"], properties: { name: { type: "string", description: "What to call it." }, folder: { type: "string" }, project: { type: "boolean" } } },
  },
  {
    id: "drive.file.update", kind: "command", description: "Renames, moves or stars a file.", channels: ["http", "cli"], availability: { state: "ready" },
    input: { type: "object", required: ["id"], properties: { id: { type: "string" }, name: { type: "string" }, folder: { type: ["string", "null"] }, starred: { type: "boolean" }, maxCount: { type: "integer" }, tags: { type: "array", items: { type: "string" } } } },
  },
  { id: "office.document.export", kind: "command", description: "Exports a document.", execution: "task", channels: ["http", "cli"], availability: { state: "ready" }, input: { type: "object", required: ["id"], properties: { id: { type: "string" } } } },
  { id: "admin.setting.list", kind: "query", description: "Settings.", input: { type: "object" }, channels: ["http", "cli"], availability: { state: "ready" } },
  { id: "admin.event.list", kind: "query", description: "Events.", input: { type: "object", properties: { type: { type: "string" }, limit: { type: "integer" } } }, channels: ["http", "cli"], availability: { state: "ready" } },
  { id: "workspace.request.decide", kind: "command", description: "Only in the browser.", input: { type: "object" }, channels: ["http"], leftOut: { cli: "Decide in the browser." }, availability: { state: "ready" } },
  { id: "drive.admin.access.grant", kind: "command", description: "Not for this channel.", input: { type: "object" }, channels: ["mcp"], availability: { state: "ready" } },
  { id: "admin.event.purge", kind: "command", description: "Purges events.", input: { type: "object" }, channels: ["http", "cli"], availability: { state: "ready" } },
  {
    id: "office.sheet.reshape", kind: "command", description: "Changes a sheet's shape.", channels: ["http", "cli"], availability: { state: "ready" },
    input: { type: "object", required: ["id", "change"], properties: { id: { type: "string" }, sheet: { type: "string" }, change: { type: "string" }, at: { type: ["string", "integer"] } } },
  },
];

const grantDetails = JSON.stringify([{ type: "open_workspace_grant", actions: ["read"], resource: { kind: "drive.file", id: "f1" } }]);

function fakeServer() {
  const calls: string[] = [];
  let polls = 0;
  let access = "access-1";
  let refresh = "refresh-1";
  let revoked = false;
  let tasks = 0;
  let away = false;
  let trusted: number | undefined;
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const form = new URLSearchParams(typeof init.body === "string" ? init.body : "");
    calls.push(`${init.method ?? "GET"} ${url.pathname}${form.get("grant_type") ? ` ${form.get("grant_type")}` : ""}`);
    const headers = new Headers(init.headers);
    const bearer = headers.get("authorization");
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
        assert.equal(form.get("authorization_details"), grantDetails);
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
        if (url.pathname === "/workspace-api/capabilities/identity.connection.get") {
          return answer(200, { app: "cli-1", name: "Open Workspace CLI", grant: "g-1", person: { id: "grace", name: "Grace", email: "grace@example.com" },
            workspace: { id: "default", name: "Acme" }, scopes: ["read", "write"], ...(trusted ? { trustedUntil: trusted } : {}) });
        }
        if (url.pathname === "/workspace-api/capabilities/workspace.request.decide") {
          assert.equal(new Headers(init.headers).get("X-Workspace-Client"), "cli");
          return answer(400, { code: "unsupported", message: "workspace.request.decide is not offered over cli." });
        }
        if (url.pathname === "/workspace-api/capabilities/drive.admin.file.search") {
          const { query, after, limit } = JSON.parse(String(init.body));
          assert.equal(limit, 1);
          if (query === "loop") return answer(200, [{ id: "f1" }]);
          assert.equal(query, "Budget");
          return answer(200, after === "f2" ? [] : [{ id: after === "f1" ? "f2" : "f1" }]);
        }
        if (url.pathname === "/workspace-api/capabilities/drive.file.list") return answer(200, [{ id: "f1", kind: "sheet", name: "Budget" }]);
        if (url.pathname === "/workspace-api/capabilities/drive.folder.create") {
          assert.equal(new Headers(init.headers).get("idempotency-key"), "k-1");
          return answer(200, { id: "f2", name: JSON.parse(String(init.body)).name });
        }
        if (url.pathname === "/workspace-api/capabilities/drive.file.update") return answer(200, JSON.parse(String(init.body)));
        if (url.pathname === "/workspace-api/capabilities/office.document.export") return answer(202, { id: "t1", kind: "office.document.export", state: "queued" });
        if (url.pathname === "/workspace-api/capabilities/workspace.task.get") {
          tasks++;
          return answer(200, { id: "t1", kind: "office.document.export", state: tasks < 2 ? "running" : "done", result: { file: "f9" } });
        }
        if (url.pathname === "/workspace-api/capabilities/admin.setting.list") return answer(403, { code: "forbidden", message: "Only the organization's administrators see its settings." });
        if (url.pathname === "/workspace-api/capabilities/admin.event.purge") {
          return answer(403, { code: "forbidden", message: "admin.event.purge needs permission to administer.", detail: { scopes: ["administer"] }, hint: "Sign in again asking for the scope administer.", retryable: false });
        }
        if (url.pathname === "/workspace-api/capabilities/office.sheet.reshape") {
          return answer(400, { code: "invalid_input", message: 'There is no sheet named "Costs". The sheets are: Sheet1.', detail: { fields: ["sheet"], allowed: { sheet: ["Sheet1"] } }, hintCapabilities: ["office.sheet.read"], hint: "Read the workbook with `office.sheet.read` first.", retryable: false });
        }
        if (url.pathname === "/workspace-api/capabilities/workspace.skills.list") return answer(200, [
          { name: "core", description: "How to work here.", version: "4.5.6", uri: "skill://open-workspace/core/SKILL.md" },
          { name: "admin-agent-permissions", description: "Requests, confirmations and worktrees.", version: "4.5.6", uri: "skill://open-workspace/admin-agent-permissions/SKILL.md" },
        ]);
        if (url.pathname === "/workspace-api/capabilities/workspace.skills.get") {
          const { name } = JSON.parse(String(init.body)) as { name: string };
          if (name !== "core") return answer(404, { code: "not_found", message: `There is no skill ${name}.`, hintCapabilities: ["workspace.skills.list"], hint: "List the skills with `workspace.skills.list`.", retryable: false });
          return answer(200, { name, description: "How to work here.", version: "4.5.6", uri: "skill://open-workspace/core/SKILL.md", text: "---\nname: core\n---\n\nThis is Open Workspace 4.5.6. Find before you write: `ows drive file list`.\n" });
        }
        if (url.pathname === "/workspace-api/capabilities") {
          assert.equal(headers.get("accept-encoding"), "identity");
          return answer(200, catalog);
        }
        return answer(404, { code: "not_found", message: "No such capability." });
    }
  }) as typeof globalThis.fetch;
  const reached = (async (input: string | URL | Request, init: RequestInit = {}) => {
    // The catalog still comes; the call itself gets no answer, as when a connection drops while it runs.
    if (away && String(input).includes("/workspace-api/capabilities/")) throw new TypeError("fetch failed");
    return fetch(input, init);
  }) as typeof globalThis.fetch;
  return {
    fetch: reached, calls, expire: () => { access = "gone"; }, isRevoked: () => revoked,
    /** The grant is taken back elsewhere: its refresh token stops working. */
    revoke: () => { revoked = true; },
    /** The server stops answering, or answers again. */
    unreachable: (gone: boolean) => { away = gone; },
    /** The person trusts the terminal until then, or no longer. */
    trust: (until: number | undefined) => { trusted = until; },
  };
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

test("status says where the terminal is signed in, as whom, and until when its person trusts it (K1)", async (context) => {
  const server = fakeServer();
  const { used, out } = terminal(context, server.fetch);
  const run = (...argv: string[]) => main(argv, used, { WORKSPACE_SERVER: SERVER });
  assert.equal(await run("status"), 0);
  assert.match(out.at(-1)!, /^Not signed in to http:\/\/workspace\.test/);
  // Trusted when its person confirmed the sign-in: login says so, and so do status and whoami.
  server.trust(Date.UTC(2026, 10, 27, 18));
  assert.equal(await run("login", "--authorization-details", grantDetails), 0);
  assert.equal(out.at(-1), "This terminal is trusted until 2026-11-27T18:00:00.000Z: what would ask you first runs without asking, and what is forbidden stays forbidden. Stop trusting it in My agents.");
  assert.equal(await run("whoami"), 0);
  assert.deepEqual(out.slice(-3), ["Signed in to http://workspace.test as grace@example.com, in Acme, through Open Workspace CLI.", "Allowed to: read, write.", out.at(-1)!]);
  assert.match(out.at(-1)!, /^This terminal is trusted until 2026-11-27T18:00:00\.000Z/);
  assert.equal(await run("status", "--json"), 0);
  assert.deepEqual(JSON.parse(out.at(-1)!), { server: SERVER, signedIn: true, app: "cli-1", name: "Open Workspace CLI", grant: "g-1",
    person: { id: "grace", name: "Grace", email: "grace@example.com" }, workspace: { id: "default", name: "Acme" }, scopes: ["read", "write"], trustedUntil: Date.UTC(2026, 10, 27, 18) });
  // Stopped in My agents: status says it asks first again.
  server.trust(undefined);
  assert.equal(await run("status"), 0);
  assert.match(out.at(-1)!, /^Not trusted: acts that cannot be undone or that leave the workspace ask you first\./);
});

test("login signs in with a device code, keeps the tokens for its owner alone, and the commands call the API with them (W9)", async (context) => {
  const server = fakeServer();
  const { used, out, err, slept, file } = terminal(context, server.fetch);
  const run = (...argv: string[]) => main(argv, used, { WORKSPACE_SERVER: SERVER });

  assert.equal(await run("files"), exitCodes.unauthenticated);
  assert.match(err.pop()!, /Not signed in/);

  assert.equal(await run("login", "--authorization-details", grantDetails), 0);
  assert.ok(out.some((line) => line.includes("BCDF-GHJK") && line.includes(`${SERVER}/#/device`)));
  assert.match(out.at(-1)!, /^Signed in to http:\/\/workspace\.test, in Acme, to read, write\.$/);
  // It waited as the server asked: the interval, and five seconds more once told to slow down.
  assert.deepEqual(slept, [1000, 1000, 6000]);
  if (process.platform === "win32") {
    const powershell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const privateFile = execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", `
      $acl = [IO.File]::GetAccessControl($env:OW_SESSION_FILE)
      $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
      $acl.AreAccessRulesProtected -and $rules.Count -eq 1 -and
        $rules[0].IdentityReference -eq [Security.Principal.WindowsIdentity]::GetCurrent().User -and
        $rules[0].AccessControlType -eq 'Allow' -and $rules[0].FileSystemRights -eq 'FullControl'
    `], { windowsHide: true, encoding: "utf8", env: { ...process.env, OW_SESSION_FILE: file } });
    assert.equal(privateFile.trim(), "True");
  } else assert.equal(statSync(file).mode & 0o777, 0o600);

  assert.equal(await run("files"), 0);
  assert.equal(out.at(-1), "f1  sheet    Budget");
  assert.equal(await run("call", "drive.folder.create", '{"name":"Plans"}', "--key", "k-1"), 0);
  assert.deepEqual(JSON.parse(out.at(-1)!), { id: "f2", name: "Plans" });
  assert.equal(await run("capabilities"), 0);
  assert.ok(out.some((line) => /^chat\.message\.send\s+command\s+not_enabled: Your organization has turned chat off\.$/.test(line)));
  assert.ok(!out.some((line) => line.startsWith("drive.admin.access.grant")), "what is not served over HTTP is not listed");

  assert.ok(!out.some((line) => line.startsWith("workspace.request.decide")), "browser-only actions are not CLI commands");
  assert.equal(await run("workspace", "request", "decide", "--help"), exitCodes.unsupported);
  assert.match(err.pop()!, /unsupported: Decide in the browser/);
  assert.equal(await run("workspace", "request", "decide", "--json"), exitCodes.unsupported);
  assert.equal(JSON.parse(err.pop()!).code, "unsupported");
  assert.equal(await run("workspace", "request", "unknown"), exitCodes.usage);
  assert.doesNotMatch(err.pop()!, /workspace request decide/);

  // A refusal says why; input that is not JSON is caught before anything is sent.
  assert.equal(await run("call", "admin.setting.list", '{"scope":"organization"}'), exitCodes.forbidden);
  assert.equal(err.pop(), "forbidden: Only the organization's administrators see its settings.");
  assert.equal(await run("call", "drive.file.list", "{oops"), exitCodes.usage);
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
  assert.equal(await run("files"), exitCodes.unauthenticated);
  assert.match(err.pop()!, /Not signed in/);
});

test("a declined sign-in, an unknown scope and an unknown command end with the reason", async (context) => {
  const server = fakeServer();
  const declining = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/oauth/token")) return new Response(JSON.stringify({ error: "access_denied" }), { status: 400 });
    return server.fetch(input, init);
  }) as typeof globalThis.fetch;
  const { used, err } = terminal(context, declining);
  assert.equal(await main(["login", "--server", SERVER, "--authorization-details", grantDetails], used), exitCodes.forbidden);
  assert.match(err.pop()!, /declined/);
  assert.equal(await main(["login", "--server", SERVER, "--scope", "read everything"], used), exitCodes.usage);
  assert.match(err.pop()!, /everything is not a scope/);
  // The commands come from the server's catalog, which a server with accounts shows only after signing in.
  assert.equal(await main(["frobnicate"], used, { WORKSPACE_SERVER: SERVER }), exitCodes.unauthenticated);
  assert.match(err.pop()!, /Not signed in/);
  assert.equal(await main(["--frobnicate"], used), exitCodes.usage);
});

async function signedIn(context: TestContext) {
  const server = fakeServer();
  const used = terminal(context, server.fetch);
  const run = (...argv: string[]) => main(argv, used.used, { WORKSPACE_SERVER: SERVER });
  assert.equal(await run("login", "--authorization-details", grantDetails), 0);
  return { server, run, ...used };
}

test("admin file search follows its cursor with the same filters and stops on a repeated id", async (context) => {
  const { run, out, err } = await signedIn(context);
  const search = ["drive", "admin", "file", "search", "--all", "--limit", "1", "--query"];
  assert.equal(await run(...search, "Budget"), 0);
  assert.deepEqual(JSON.parse(out.pop()!), [{ id: "f1" }, { id: "f2" }]);
  assert.equal(await run(...search, "Budget", "--after", "f1", "--table"), 0);
  assert.equal(out.pop(), "f2");
  assert.equal(await run(...search, "loop"), exitCodes.failed);
  assert.match(err.pop()!, /repeated cursor/);
});

test("every HTTP capability offered to the CLI is a command, its flags read by its input schema (X2, AGF-006)", async (context) => {
  const { run, out, err, server } = await signedIn(context);
  const last = () => JSON.parse(out.splice(0).join("\n")) as Record<string, unknown>;
  out.length = 0;

  // A plain value fills the required field; --key is the idempotency key.
  assert.equal(await run("drive", "folder", "create", "Plans", "--key", "k-1"), 0);
  assert.deepEqual(last(), { id: "f2", name: "Plans" });

  // Each flag becomes the type its field asks for: null, a boolean alone, a number, a list given twice.
  assert.equal(await run("drive", "file", "update", "f1", "--name", "Budget 2027", "--starred", "--folder", "null", "--max-count", "3", "--tags", "a,b", "--tags", "c"), 0);
  assert.deepEqual(last(), { id: "f1", name: "Budget 2027", starred: true, folder: null, maxCount: 3, tags: ["a", "b", "c"] });
  assert.equal(await run("drive", "file", "update", "--id=f1", "--no-starred", "--data", '{"name":"From JSON"}'), 0);
  assert.deepEqual(last(), { name: "From JSON", id: "f1", starred: false });

  // What it does not understand it says, with what it takes, before anything is sent.
  const sent = server.calls.length;
  assert.equal(await run("drive", "file", "update", "f1", "--colour", "red"), exitCodes.usage);
  assert.match(err.pop()!, /drive\.file\.update has no field colour\. It takes: --id, --name, --folder, --starred, --max-count, --tags\./);
  assert.equal(await run("drive", "file", "update", "f1", "f2"), exitCodes.usage);
  assert.match(err.pop()!, /drive\.file\.update takes 1 plain value \(id\); name the others with flags\./);
  assert.equal(await run("drive", "file", "update", "f1", "--max-count", "many"), exitCodes.usage);
  assert.match(err.pop()!, /--max-count takes a number/);
  assert.equal(server.calls.filter((entry) => entry.includes("drive.file.update")).length, server.calls.slice(0, sent).filter((entry) => entry.includes("drive.file.update")).length);

  // Help comes from the description and the schema.
  assert.equal(await run("drive", "folder", "create", "--help"), 0);
  assert.match(out.join("\n"), /^drive folder create {3}\(drive\.folder\.create, a command\)/);
  assert.match(out.join("\n"), /--name <string> {2}required {2}What to call it\./);
  out.length = 0;

  // A table for people.
  assert.equal(await run("drive", "file", "list", "--table"), 0);
  assert.deepEqual(out.splice(0), ["id  kind   name", "f1  sheet  Budget"]);

  // An unknown command lists the commands of its module.
  assert.equal(await run("drive", "admin", "access", "grant"), exitCodes.usage);
  assert.match(err.pop()!, /^drive admin access grant is not a command\.\n\nThe commands of drive:\n {2}drive file list/);

  // Work that runs as a task is followed to its end with --wait.
  assert.equal(await run("office", "document", "export", "d1", "--wait"), 0);
  assert.deepEqual(last(), { id: "t1", kind: "office.document.export", state: "done", result: { file: "f9" } });

  // Refusals end with the exit code of their kind.
  assert.equal(await run("call", "drive.missing.thing"), exitCodes.not_found);
  assert.match(err.pop()!, /^not_found: /);
  assert.equal(await run("admin", "setting", "list"), exitCodes.forbidden);
  assert.equal(await run("frobnicate", "now"), exitCodes.usage);
  assert.match(err.pop()!, /^frobnicate now is not a command/);
});

/** A workspace of one's own: no accounts, and every request is the local person's. */
function localServer() {
  const headers: (string | null)[] = [];
  const stored = new Map<string, Uint8Array>();
  const events = [
    { id: "e3", type: "files.file.created", time: "2026-11-21T10:03:00Z" },
    { id: "e2", type: "files.file.saved", time: "2026-11-21T10:02:00Z" },
    { id: "e1", type: "files.file.created", time: "2026-11-21T10:01:00Z" },
  ];
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    headers.push(new Headers(init.headers).get("authorization"));
    if (url.pathname === "/.well-known/oauth-authorization-server") return new Response("", { status: 404 });
    if (url.pathname === "/workspace-api/capabilities/drive.file.list") return answer(200, [{ id: "local-1", kind: "doc", name: "Notes" }]);
    if (url.pathname === "/workspace-api/capabilities/admin.event.list") {
      const { limit, type } = JSON.parse(String(init.body)) as { limit: number; type?: string };
      return answer(200, events.filter((event) => !type || event.type === type).slice(0, limit));
    }
    if (url.pathname === "/workspace-api/files" && init.method === "POST") {
      const body = JSON.parse(String(init.body)) as { kind: string; name: string; parentId: string | null; mediaType: string; size: number };
      assert.deepEqual(body, { kind: "upload", name: "report.csv", parentId: "folder-1", mediaType: "text/csv", size: 8 });
      return answer(201, { id: "u1", ...body });
    }
    if (url.pathname === "/workspace-api/files/u1/bytes" && init.method === "PUT") {
      stored.set("u1", new Uint8Array(init.body as Uint8Array));
      return answer(200, { id: "u1", name: "report.csv", kind: "upload", size: stored.get("u1")!.byteLength });
    }
    if (url.pathname === "/workspace-api/files/u1") return answer(200, { id: "u1", name: "report.csv", kind: "upload" });
    if (url.pathname === "/workspace-api/files/u1/content") return new Response(stored.get("u1"), { status: 200, headers: { "X-Content-Kind": "bytes" } });
    return answer(404, { code: "not_found", message: "No such thing." });
  }) as typeof globalThis.fetch;
  return { fetch, headers, events };
}

test("without a sign-in the commands work as the local person of a workspace of one's own, and files go up and come down", async (context) => {
  const server = localServer();
  const { used, out } = terminal(context, server.fetch);
  const run = (...argv: string[]) => main(argv, used, { WORKSPACE_SERVER: SERVER });
  assert.equal(await run("files"), 0);
  assert.equal(out.pop(), "local-1  doc      Notes");
  assert.ok(server.headers.every((header) => header === null), "no token is sent without a sign-in");
  assert.equal(await run("login"), exitCodes.unsupported);

  const folder = mkdtempSync(join(tmpdir(), "workspace-cli-files-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const source = join(folder, "report.csv");
  writeFileSync(source, "a,b\n1,2\n");
  assert.equal(await run("files", "upload", source, "--folder", "folder-1"), 0);
  assert.equal((JSON.parse(out.splice(0).join("\n")) as { size: number }).size, 8);
  const target = join(folder, "copy.csv");
  assert.equal(await run("files", "download", "u1", "--to", target), 0);
  assert.equal(readFileSync(target, "utf8"), "a,b\n1,2\n");
  assert.equal(await run("files", "upload", join(folder, "missing.csv")), exitCodes.not_found);
});

test("events tail prints the organization's events oldest first, then each new one once (AGF-006)", async (context) => {
  const server = localServer();
  let sleeps = 0;
  const { used, out, err } = terminal(context, server.fetch);
  used.sleep = async () => {
    sleeps++;
    if (sleeps === 1) server.events.unshift({ id: "e5", type: "files.file.saved", time: "2026-11-21T10:05:00Z" }, { id: "e4", type: "files.file.created", time: "2026-11-21T10:04:00Z" });
    if (sleeps === 3) throw new Error("stop");
  };
  const run = (...argv: string[]) => main(argv, used, { WORKSPACE_SERVER: SERVER });
  assert.equal(await run("events", "tail", "--once", "--type", "files.file.created"), 0);
  assert.deepEqual(out.splice(0).map((line) => (JSON.parse(line) as { id: string }).id), ["e1", "e3"]);
  await assert.rejects(run("events", "tail", "--interval", "1"), /stop/);
  assert.deepEqual(out.splice(0).map((line) => (JSON.parse(line) as { id: string }).id), ["e1", "e2", "e3", "e4", "e5"]);
  assert.equal(await run("events", "follow"), exitCodes.usage);
  assert.match(err.pop()!, /events tail/);
});

test("sites push sends a folder as the draft based on the version it last made, and sites publish publishes (SAT-14)", async (context) => {
  // A server of a workspace of one's own that keeps one Site's draft version, as sites.draft.update does.
  let version = 4;
  const sent: { baseVersion: number; files: { path: string; content?: string; driveFile?: string }[] }[] = [];
  const uploads = new Map<string, Buffer>();
  const trashed: string[] = [];
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const { pathname } = new URL(String(input));
    const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
    if (pathname === "/workspace-api/files") {
      const id = `upload-${uploads.size + 1}`;
      uploads.set(id, Buffer.alloc(0));
      return answer(201, { id });
    }
    if (pathname.endsWith("/upload-1")) return answer(200, { id: "upload-1", savedAt: 3 });
    if (pathname.endsWith("/bytes")) {
      uploads.set(pathname.split("/").at(-2)!, Buffer.from(init.body as Uint8Array));
      return answer(200, { savedAt: 3 });
    }
    if (pathname.endsWith("/drive.file.trash")) { trashed.push(body.id); return answer(200, {}); }
    if (pathname === "/workspace-api/capabilities/sites.project.get") return answer(200, { id: body.site, version });
    if (pathname === "/workspace-api/capabilities/sites.draft.update") {
      if (body.upload) body.files = uploads.get(body.upload)!.toString("utf8").split("\n").map((line) => JSON.parse(line));
      sent.push(body);
      if (body.baseVersion !== version) return answer(409, { code: "conflict", message: `The draft changed since version ${body.baseVersion}: it is at version ${version} now.` });
      version++;
      return answer(200, { site: body.site, version, files: body.files.length, preview: `${SERVER}/#/sites/preview/${body.site}/${version}` });
    }
    if (pathname === "/workspace-api/capabilities/sites.release.publish") return answer(200, { release: { number: 1, version: body.version ?? version }, address: "plans", url: `${SERVER}/s/plans` });
    return answer(404, { code: "not_found", message: "No such capability." });
  }) as typeof globalThis.fetch;
  const { used, out, err } = terminal(context, fetch);
  const run = (...argv: string[]) => main(argv, used, { WORKSPACE_SERVER: SERVER });
  const folder = mkdtempSync(join(tmpdir(), "workspace-cli-site-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, "index.html"), "<h1>Plans</h1>");
  writeFileSync(join(folder, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(folder, ".env"), "never sent");

  assert.equal(await run("sites", "push", folder), exitCodes.usage, "the first push names the Site");
  assert.match(err.pop()!, /--site/);
  assert.equal(await run("sites", "push", folder, "--site", "s1"), 0);
  assert.match(out.pop()!, /^Sent 2 files as version 5 of the draft\. Preview: .*\/#\/sites\/preview\/s1\/5$/);
  assert.deepEqual(sent[0].files, [{ path: "index.html", content: "<h1>Plans</h1>" }, { path: "logo.png", driveFile: "upload-1", sha256: "0f4636c78f65d3639ece5a064b5ae753e3408614a14fb18ab4d7540d2c248543" }]);
  assert.deepEqual(uploads.get("upload-1"), readFileSync(join(folder, "logo.png")));
  assert.equal(sent[0].baseVersion, 4);
  const record = JSON.parse(readFileSync(join(folder, ".open-workspace-site.json"), "utf8"));
  assert.deepEqual([record.site, record.version, record.media["logo.png"].id], ["s1", 5, "upload-1"]);

  // Someone else changed the draft since: the next push from the folder is a conflict, and nothing is lost.
  version = 7;
  assert.equal(await run("sites", "push", folder), exitCodes.conflict);
  assert.match(err.pop()!, /it is at version 7 now/);
  assert.equal(await run("sites", "push", folder, "--base", "7", "--upload"), 0);
  assert.deepEqual(sent[1].files, sent[0].files);
  assert.deepEqual(trashed, ["upload-2"]);
  assert.equal(uploads.size, 2, "unchanged media is reused and a stale push creates no uploads");
  assert.equal(await run("sites", "publish", folder), 0);
  assert.equal(out.pop(), `Published version 8 of the draft as release 1: ${SERVER}/s/plans`);
});

test("skills come from the server, written for its version, with capabilities named as commands (AGT-13)", async (context) => {
  const { run, out, err } = await signedIn(context);
  out.length = 0;
  assert.equal(await run("skills", "list"), 0);
  // The names take one column as wide as the longest, so that every description starts in the same place.
  assert.deepEqual(out.splice(0), ["core                    How to work here.", "admin-agent-permissions Requests, confirmations and worktrees."]);
  assert.equal(await run("skills", "get", "core"), 0);
  const text = out.splice(0).join("\n");
  assert.match(text, /This is Open Workspace 4\.5\.6\./);
  assert.match(text, /`ows drive file list`/);
  assert.equal(await run("skills", "get", "core", "--json"), 0);
  assert.deepEqual(JSON.parse(out.splice(0).join("\n")).version, "4.5.6");
  assert.equal(await run("skills", "get", "nope"), exitCodes.not_found);
  assert.equal(err.pop(), "not_found: There is no skill nope.\nhint: List the skills with `ows workspace skills list`.");
  assert.equal(await run("skills", "get"), exitCodes.usage);
});

test("a refusal is code and message with a hint in the command line's terms, or JSON with --json (AGF-019, AGT-14)", async (context) => {
  const { run, err } = await signedIn(context);
  assert.equal(await run("office", "sheet", "reshape", "f1", "insert_rows", "--sheet", "Costs"), exitCodes.invalid_input);
  assert.equal(err.pop(), 'invalid_input: There is no sheet named "Costs". The sheets are: Sheet1.\nhint: Read the workbook with `ows office sheet read` first.');
  assert.equal(await run("office", "sheet", "reshape", "f1", "insert_rows", "--sheet", "Costs", "--json"), exitCodes.invalid_input);
  assert.deepEqual(JSON.parse(err.pop()!), {
    code: "invalid_input", message: 'There is no sheet named "Costs". The sheets are: Sheet1.', detail: { fields: ["sheet"], allowed: { sheet: ["Sheet1"] } },
    hintCapabilities: ["office.sheet.read"], hint: "Read the workbook with `ows office sheet read` first.", retryable: false,
  });
  // A scope the sign-in lacks is put right by signing in again with it.
  assert.equal(await run("admin", "event", "purge"), exitCodes.forbidden);
  assert.equal(err.pop(), 'forbidden: admin.event.purge needs permission to administer.\nhint: Run ows login --scope "read write administer" to sign in again with administer.');
});

test("an access that ran out and cannot be renewed exits 3 and says to log in (AGT-15)", async (context) => {
  const { run, err, server } = await signedIn(context);
  // An access token that ran out is renewed with the refresh token, and the command goes on.
  server.expire();
  assert.equal(await run("drive", "file", "list"), 0);
  // Once the grant is taken back, the refresh fails too: the command says to log in, with the exit code for it.
  server.expire();
  server.revoke();
  assert.equal(await run("drive", "file", "list"), exitCodes.unauthenticated);
  assert.equal(err.pop(), "unauthenticated: This terminal's access ran out or was taken back.\nhint: Run ows login to sign in again.");
});

test("a change that got no answer says its result is unknown and names the key to run it again with (AGF-019)", async (context) => {
  const { run, err, server } = await signedIn(context);
  server.unreachable(true);
  assert.equal(await run("drive", "folder", "create", "Plans", "--key", "k-1"), exitCodes.unavailable);
  const [said, hint] = err.pop()!.split("\n");
  assert.match(said, /^unavailable: drive\.folder\.create got no answer, so whether it took effect is unknown\./);
  assert.equal(hint, "hint: Run the same command again with --key k-1: if it took effect, the answer is its result and nothing is done twice.");
  server.unreachable(false);
});

/**
 * A server that asks its person first before a to-do is deleted, as the workspace does for an app acting for a person
 * (AGP-031, AGP-034): each idempotency key is one operation with its own request, which runs once when approved.
 */
function askingServer() {
  const requests = new Map<string, { id: string; state: string; key: string; expiresAt: number; polls: number; reason?: string }>();
  const results = new Map<string, unknown>();
  const keys: (string | null)[] = [];
  let deleted = 0;
  /** What the person does after the request was read this many times. */
  let decide: { after: number; state: string; reason?: string } | undefined;
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.pathname === "/workspace-api/capabilities") {
      return answer(200, [{ id: "todos.item.delete", kind: "command", description: "Deletes a to-do.", channels: ["http", "cli"], availability: { state: "ready" }, input: { type: "object", required: ["id"], properties: { id: { type: "string" } } } }]);
    }
    if (url.pathname === "/workspace-api/capabilities/todos.item.delete") {
      const key = new Headers(init.headers).get("idempotency-key");
      keys.push(key);
      if (results.has(key!)) return answer(200, results.get(key!));
      const asked = [...requests.values()].find((request) => request.key === key);
      if (asked?.state === "approved") {
        deleted++;
        results.set(key!, { id: JSON.parse(String(init.body)).id, deleted: true });
        return answer(200, results.get(key!));
      }
      const request = asked ?? { id: `r${requests.size + 1}`, state: "waiting", key: key!, expiresAt: 1_000_000 + 60_000, polls: 0 };
      requests.set(request.id, request);
      return answer(403, {
        code: "forbidden", message: `Deleting cannot be undone, so the app asks first. Request ${request.id} waits for a decision.`,
        detail: { resolution: "approve_yourself", request: { id: request.id, state: request.state, link: `/#/requests/${request.id}`, ...(request.state === "waiting" ? { expiresAt: request.expiresAt } : {}) } },
        hint: "Have it decided at the request's link, then make the same call again with the same input: it runs once.", retryable: true,
      });
    }
    if (url.pathname === "/workspace-api/capabilities/workspace.request.get") {
      const request = requests.get(JSON.parse(String(init.body)).id);
      if (!request) return answer(404, { code: "not_found", message: "There is no such request of yours, or to decide." });
      request.polls++;
      if (decide && request.state === "waiting" && request.polls > decide.after) Object.assign(request, { state: decide.state, ...(decide.reason ? { reason: decide.reason } : {}) });
      const { key: _key, polls: _polls, ...shown } = request;
      return answer(200, { ...shown, link: `/#/requests/${request.id}` });
    }
    return answer(404, { code: "not_found", message: "No such capability." });
  }) as typeof globalThis.fetch;
  return {
    fetch, keys, requests, deleted: () => deleted,
    decides: (after: number, state: string, reason?: string) => { decide = { after, state, ...(reason ? { reason } : {}) }; },
    approve: (id: string) => { requests.get(id)!.state = "approved"; },
  };
}

function asking(context: TestContext, interactive: boolean) {
  const server = askingServer();
  const used = terminal(context, server.fetch);
  used.used.interactive = interactive;
  return { server, run: (...argv: string[]) => main(argv, used.used, { WORKSPACE_SERVER: SERVER }), ...used };
}

test("at a terminal, an act its person must approve waits for the decision and then runs once under the same key (AGP-031, AGP-034)", async (context) => {
  const { run, out, err, slept, server } = asking(context, true);
  server.decides(2, "approved");
  assert.equal(await run("todos", "item", "delete", "t1"), 0);
  assert.deepEqual(JSON.parse(out.join("\n")), { id: "t1", deleted: true });
  // Where to approve it, in plain words, with the page that decides it on this server.
  assert.match(err[0], /^forbidden: Deleting cannot be undone, so the app asks first\. Request r1 waits for a decision\.$/);
  assert.equal(err[1], `You must approve this yourself before it runs: open ${SERVER}/#/requests/r1 (request r1).`);
  assert.match(err[2], /^Waiting for your decision\. To stop, press Ctrl-C; to go on later, run the same command again with --key cli-[0-9a-f-]{36}: it runs once\.$/);
  // Polled with a growing pause, then the same call again under the same key, which the server ran once.
  assert.deepEqual(slept, [1000, 2000]);
  assert.equal(server.keys.length, 2);
  assert.match(server.keys[0]!, /^cli-/);
  assert.equal(server.keys[1], server.keys[0]);
  assert.equal(server.deleted(), 1);
  // `call` sends a key of its own for a change, and waits the same way.
  server.decides(0, "approved");
  assert.equal(await run("call", "todos.item.delete", '{"id":"t2"}'), 0);
  assert.equal(server.keys.at(-1), server.keys.at(-2));
  assert.notEqual(server.keys.at(-1), server.keys[0]);
  assert.equal(server.deleted(), 2);
});

test("without a person at the terminal, or with --no-wait, it ends at once and says how to go on; the key printed runs it once approved", async (context) => {
  const { run, out, err, server } = asking(context, false);
  assert.equal(await run("todos", "item", "delete", "t1"), exitCodes.awaitingApproval);
  const [said, where, hint] = err.pop()!.split("\n");
  assert.equal(said, "forbidden: Deleting cannot be undone, so the app asks first. Request r1 waits for a decision.");
  assert.equal(where, `You must approve this yourself before it runs: open ${SERVER}/#/requests/r1 (request r1).`);
  const key = /--key (cli-[0-9a-f-]{36})/.exec(hint)?.[1];
  assert.ok(key, hint);
  assert.equal(hint, `hint: Once you approved it, run the same command again with --key ${key}: it runs once. ows request wait r1 waits for the decision.`);
  assert.equal(server.deleted(), 0);
  // Waiting for the decision apart, then the same command with the key printed.
  server.decides(1, "approved");
  assert.equal(await run("request", "wait", "r1"), 0);
  assert.equal((JSON.parse(out.splice(0).join("\n")) as { state: string }).state, "approved");
  assert.equal(await run("todos", "item", "delete", "t1", "--key", key), 0);
  assert.equal(await run("todos", "item", "delete", "t1", "--key", key), 0);
  assert.equal(server.deleted(), 1);
  // Another key is another operation, asked about on its own; --wait waits for it even here.
  server.decides(0, "approved");
  assert.equal(await run("todos", "item", "delete", "t1", "--wait"), 0);
  assert.equal(server.requests.size, 2);
  assert.equal(server.deleted(), 2);
  // At a terminal --no-wait does not wait either.
  const there = asking(context, true);
  assert.equal(await there.run("todos", "item", "delete", "t1", "--no-wait"), exitCodes.awaitingApproval);
  assert.deepEqual(there.slept, []);
});

test("with --json the request comes as JSON with its link and the key; declined, lapsed and a wait that ran out each exit with their own code", async (context) => {
  const { run, err, server } = asking(context, true);
  assert.equal(await run("todos", "item", "delete", "t1", "--json"), exitCodes.awaitingApproval);
  const body = JSON.parse(err.pop()!) as { code: string; detail: { resolution: string; request: { id: string; state: string; link: string; expiresAt: number }; idempotencyKey: string }; hint: string };
  assert.equal(body.code, "forbidden");
  assert.deepEqual(body.detail.request, { id: "r1", state: "waiting", link: `${SERVER}/#/requests/r1`, expiresAt: 1_060_000 });
  assert.equal(body.detail.resolution, "approve_yourself");
  assert.match(body.detail.idempotencyKey, /^cli-/);
  assert.equal(server.keys[0], body.detail.idempotencyKey);

  server.decides(0, "declined", "Not this one");
  assert.equal(await run("todos", "item", "delete", "t2"), exitCodes.declined);
  assert.equal(err.pop(), "declined: Request r2 was declined: Not this one, so nothing was done.");

  // Nobody decides: --wait gives up after the seconds given, the request's life ends it otherwise.
  server.decides(Infinity, "approved");
  const waited = asking(context, true);
  assert.equal(await waited.run("todos", "item", "delete", "t3", "--wait", "3"), exitCodes.awaitingApproval);
  assert.match(waited.err.pop()!, /^awaiting approval: Request r1 still waits for your decision at http:\/\/workspace\.test\/#\/requests\/r1\.\nhint: Once you approved it, run the same command again with --key cli-/);
  assert.deepEqual(waited.slept, [1000, 2000]);
  const lapsing = asking(context, true);
  lapsing.server.decides(Infinity, "approved");
  assert.equal(await lapsing.run("todos", "item", "delete", "t4"), exitCodes.lapsed);
  assert.equal(lapsing.err.pop(), "lapsed: Request r1 lapsed: nobody decided it within its life, so nothing was done.\nhint: Run the command again to ask again.");
  assert.equal(lapsing.server.deleted(), 0);
});

test("help, -h, version, --flag=value, capabilities --json, module prefix help, and unknown flag validation work consistently", async (context) => {
  const { run, out, err, server } = await signedIn(context);
  out.length = 0;
  err.length = 0;

  // Top-level help (-h, --help, help) and version (--version, -v, version).
  for (const args of [["--help"], ["-h"], ["help"]]) {
    assert.equal(await run(...args), exitCodes.ok);
    assert.match(out.splice(0).join("\n"), /Open Workspace from a terminal \(ows\)/);
  }
  for (const args of [["--version"], ["-v"], ["version"]]) {
    assert.equal(await run(...args), exitCodes.ok);
    assert.match(out.splice(0).join("\n"), /^ows \d+\.\d+\.\d+/);
  }
  assert.equal(await run("--version", "--json"), exitCodes.ok);
  assert.equal(JSON.parse(out.splice(0).join("\n")).name, "ows");

  // Subcommand help never executes side effects (for example logout --help keeps credentials intact).
  const callsBefore = server.calls.length;
  for (const args of [
    ["login", "--help"], ["login", "-h"], ["help", "login"],
    ["logout", "--help"], ["status", "--help"], ["whoami", "-h"],
    ["capabilities", "--help"], ["call", "--help"], ["files", "--help"],
    ["files", "upload", "--help"], ["files", "download", "--help"],
    ["sites", "--help"], ["sites", "push", "--help"], ["sites", "publish", "--help"],
    ["task", "--help"], ["request", "--help"], ["events", "--help"],
    ["skills", "--help"], ["setup", "--help"],
  ]) {
    assert.equal(await run(...args), exitCodes.ok, args.join(" "));
    assert.match(out.splice(0).join("\n"), /^Usage: ows /m, args.join(" "));
  }
  assert.equal(server.calls.length, callsBefore, "built-in subcommand --help never hits the server or logs out");
  assert.equal(server.isRevoked(), false, "logout --help did not revoke the session");

  // Dynamic capability -h never creates a resource named -h; module prefix --help lists commands cleanly.
  assert.equal(await run("drive", "folder", "create", "-h"), exitCodes.ok);
  assert.match(out.splice(0).join("\n"), /^drive folder create {3}\(drive\.folder\.create, a command\)/);
  assert.equal(server.calls.some((entry) => entry.includes("drive.folder.create")), false);
  assert.equal(await run("drive", "--help"), exitCodes.ok);
  const driveHelp = out.splice(0).join("\n");
  assert.match(driveHelp, /^Commands of drive:/m);
  assert.match(driveHelp, /drive file list/);
  assert.match(driveHelp, /drive folder create/);

  // capabilities --json and leading --json output valid JSON.
  assert.equal(await run("capabilities", "--json"), exitCodes.ok);
  const caps = JSON.parse(out.splice(0).join("\n")) as { id: string }[];
  assert.ok(caps.some((entry) => entry.id === "drive.file.list"));
  assert.equal(await run("--json", "status"), exitCodes.ok);
  assert.equal(JSON.parse(out.splice(0).join("\n")).signedIn, true);

  // --flag=value works on built-in commands (`call --key=k-1`).
  assert.equal(await run("call", "--key=k-1", "drive.folder.create", '{"name":"EqualsKey"}'), exitCodes.ok);
  assert.deepEqual(JSON.parse(out.splice(0).join("\n")), { id: "f2", name: "EqualsKey" });

  // Unknown flags and invalid server URLs fail cleanly with exitCodes.usage.
  assert.equal(await run("login", "--server=not-a-url"), exitCodes.usage);
  assert.match(err.pop()!, /not a valid server address/);
  assert.equal(await run("login", "--unknown-flag"), exitCodes.usage);
  assert.match(err.pop()!, /--unknown-flag is not understood/);
  assert.equal(await run("status", "--bogus"), exitCodes.usage);
  assert.match(err.pop()!, /--bogus is not understood/);
});

test("status and whoami reflect an active setup session and logout signs out on the server", async (context) => {
  let signedOut = false;
  const setupServer = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const { pathname } = new URL(String(input));
    const headers = new Headers(init.headers);
    if (pathname === "/workspace-api/setup/begin") {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json", "Set-Cookie": "ow_session=setup-cookie-1; Path=/; HttpOnly" } });
    }
    if (pathname === "/workspace-api/capabilities/identity.setup.administrator") {
      return new Response(JSON.stringify({ organization: { id: "org-1", name: "Acme" } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (pathname === "/workspace-api/account/password") {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (pathname === "/workspace-api/session") {
      assert.equal(headers.get("cookie"), "ow_session=setup-cookie-1");
      return new Response(JSON.stringify({
        principal: { user: { id: "u1", name: "Ada", email: "ada@example.com" }, kind: "person", scopes: ["read", "write", "admin"], workspace: { id: "org-1", name: "Acme", role: "owner" } },
        methods: [],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (pathname === "/workspace-api/sign-out") {
      signedOut = true;
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ code: "not_found", message: "missing" }), { status: 404, headers: { "Content-Type": "application/json" } });
  }) as typeof globalThis.fetch;

  const { used, out } = terminal(context, setupServer);
  used.stdin = async () => "correct horse battery staple\n";
  const run = (...argv: string[]) => main(argv, used, { WORKSPACE_SERVER: SERVER });
  assert.equal(await run("setup", `${SERVER}/#/setup/abcdefghij1234567890abcd`, "--name=Ada", "--email=ada@example.com", "--organization=Acme", "--password-stdin"), exitCodes.ok);
  out.length = 0;

  assert.equal(await run("status"), exitCodes.ok);
  assert.match(out.splice(0).join("\n"), /Signed in to http:\/\/workspace\.test as ada@example\.com, in Acme, via setup session\./);
  assert.equal(await run("whoami", "--json"), exitCodes.ok);
  assert.deepEqual(JSON.parse(out.splice(0).join("\n")), {
    server: SERVER, signedIn: true, mode: "setup",
    person: { id: "u1", name: "Ada", email: "ada@example.com" },
    workspace: { id: "org-1", name: "Acme" },
    scopes: ["read", "write", "admin"],
  });
  assert.equal(await run("logout"), exitCodes.ok);
  assert.equal(signedOut, true);
  assert.equal(out.pop(), `Signed out of ${SERVER}.`);
});

test("agent calls keep JSON on the CLI channel and never fetch the full catalog", async (context) => {
  const calls: unknown[] = [];
  const { used, out } = terminal(context, async (url, init) => {
    assert.equal(String(url), SERVER + "/workspace-api/capabilities");
    assert.equal(init?.method, "POST");
    assert.equal((init?.headers as Record<string, string>)["X-Workspace-Client"], "cli");
    calls.push(JSON.parse(String(init?.body)));
    return Response.json({ items: ["row"], next: 1 });
  });
  const run = (...args: string[]) => main(["agent", ...args], used, { WORKSPACE_SERVER: SERVER });
  assert.equal(await run(), 0);
  used.stdin = async () => '{"source":"skills","limit":1}';
  assert.equal(await run("read_workspace_context", "-"), 0);
  assert.deepEqual(calls, [{}, { tool: "read_workspace_context", arguments: { source: "skills", limit: 1 } }]);
  assert.deepEqual(JSON.parse(out.at(-1)!), { items: ["row"], next: 1 });
  assert.equal(await run("read_workspace_context", "{"), exitCodes.usage);
  assert.equal(calls.length, 2);
});
