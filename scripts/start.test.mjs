import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  browserOpenCommand,
  extractSetupUrl,
  extractViteLocalUrl,
  findFreePort,
  formatBanner,
  formatHelp,
  freshDataDir,
  parseStartArgs,
  readEnvFile,
  resolveStartEnv,
  rewriteOriginUrl,
  stripAnsi,
} from "./start.mjs";
import { parseDevArgs, resolveDevEnv } from "./dev.mjs";

/* scripts/start.mjs and scripts/dev.mjs: one-command startup helpers and argument/env resolution. */

test("parseStartArgs parses defaults, flags, port forms, and ignores standalone --", () => {
  assert.deepEqual(parseStartArgs([]), {
    help: false,
    dev: false,
    fresh: false,
    local: false,
    accounts: false,
    open: false,
    build: false,
    port: undefined,
    devArgs: [],
  });

  assert.deepEqual(parseStartArgs(["--", "--fresh", "--local", "--open", "--build", "--port", "3099"]), {
    help: false,
    dev: false,
    fresh: true,
    local: true,
    accounts: false,
    open: true,
    build: true,
    port: 3099,
    devArgs: [],
  });

  assert.equal(parseStartArgs(["--port=4040"]).port, 4040);
  assert.equal(parseStartArgs(["-p", "4041"]).port, 4041);
  assert.equal(parseStartArgs(["-h"]).help, true);
  assert.equal(parseStartArgs(["--help"]).help, true);
  assert.equal(parseStartArgs(["--accounts"]).accounts, true);
});

test("parseStartArgs validates conflicting flags, invalid ports, and unknown options", () => {
  assert.throws(() => parseStartArgs(["--local", "--accounts"]), /Choose either --local or --accounts/);
  assert.throws(() => parseStartArgs(["--port"]), /--port must be a port number/);
  assert.throws(() => parseStartArgs(["--port", "0"]), /--port must be a port number/);
  assert.throws(() => parseStartArgs(["--port", "70000"]), /--port must be a port number/);
  assert.throws(() => parseStartArgs(["--port", "abc"]), /--port must be a port number/);
  assert.throws(() => parseStartArgs(["--port=30.5"]), /--port must be a port number/);
  assert.throws(() => parseStartArgs(["--nope"]), /Unknown option: --nope/);
});

test("parseStartArgs forwards dev and Vite flags when --dev is set", () => {
  const parsed = parseStartArgs(["--dev", "--accounts", "--fresh", "--open", "--port", "5174", "--host"]);
  assert.equal(parsed.dev, true);
  assert.equal(parsed.accounts, true);
  assert.equal(parsed.fresh, true);
  assert.equal(parsed.open, true);
  assert.equal(parsed.port, 5174);
  assert.deepEqual(parsed.devArgs, ["--accounts", "--fresh", "--open", "--port", "5174", "--host"]);

  // Order of --dev should not break Vite passthrough flags.
  const reordered = parseStartArgs(["--host", "--port=5175", "--dev", "--local"]);
  assert.equal(reordered.dev, true);
  assert.equal(reordered.local, true);
  assert.equal(reordered.port, 5175);
  assert.deepEqual(reordered.devArgs, ["--host", "--port=5175", "--local"]);
});

test("resolveStartEnv applies accounts + embedded worker + dist defaults when unset", () => {
  const root = "/repo/open-workspace";
  const { env, summary } = resolveStartEnv({
    args: parseStartArgs([]),
    env: {},
    envFile: {},
    port: 3012,
    root,
  });

  assert.equal(env.WORKSPACE_AUTH, "accounts");
  assert.equal(env.WORKSPACE_WORKER, "embedded");
  assert.equal(env.PORT, "3012");
  assert.equal(env.WORKSPACE_URL, "http://127.0.0.1:3012");
  assert.equal(env.WORKSPACE_DATA, ".data");
  assert.equal(env.WORKSPACE_WEB_ROOT, resolve(root, "dist"));
  assert.deepEqual(summary, {
    host: "127.0.0.1",
    port: 3012,
    url: "http://127.0.0.1:3012",
    auth: "accounts",
    database: "sqlite",
    data: ".data",
    webRoot: resolve(root, "dist"),
    portPinned: false,
  });
});

test("resolveStartEnv handles --local, --accounts, --fresh, and --port overrides cleanly", () => {
  const local = resolveStartEnv({
    args: parseStartArgs(["--local", "--port", "3099"]),
    env: {},
    envFile: { WORKSPACE_AUTH: "oidc" },
    root: "/repo",
  });
  assert.equal(local.env.WORKSPACE_AUTH, "local");
  assert.equal(local.env.PORT, "3099");
  assert.equal(local.env.WORKSPACE_URL, "http://127.0.0.1:3099");
  assert.equal(local.summary.auth, "local");
  assert.equal(local.summary.portPinned, true);

  const fresh = resolveStartEnv({
    args: parseStartArgs(["--fresh"]),
    env: {},
    envFile: { WORKSPACE_DATA: "/custom/data" },
    freshDir: ".data/fresh-20261208-060501",
    port: 3010,
    root: "/repo",
  });
  assert.equal(fresh.env.WORKSPACE_DATA, ".data/fresh-20261208-060501");
  assert.equal(fresh.summary.data, ".data/fresh-20261208-060501");

  const forcedAccounts = resolveStartEnv({
    args: parseStartArgs(["--accounts"]),
    env: {},
    envFile: { WORKSPACE_AUTH: "local" },
    port: 3010,
    root: "/repo",
  });
  assert.equal(forcedAccounts.env.WORKSPACE_AUTH, "accounts");
  assert.equal(forcedAccounts.summary.auth, "accounts");
});

test("resolveStartEnv preserves values already configured in process.env or .env.local", () => {
  const fromFile = resolveStartEnv({
    args: parseStartArgs([]),
    env: {},
    envFile: {
      WORKSPACE_AUTH: "oidc",
      WORKSPACE_WORKER: "off",
      PORT: "4100",
      WORKSPACE_URL: "https://workspace.example.com",
      WORKSPACE_DATA: "/var/lib/workspace",
      WORKSPACE_WEB_ROOT: "/srv/www",
      WORKSPACE_DATABASE: "postgres",
    },
    port: 3015,
    root: "/repo",
  });
  // Values from `.env.local` are NOT shadowed in childEnv so Node's `--env-file-if-exists` loads them.
  assert.equal("WORKSPACE_AUTH" in fromFile.env, false);
  assert.equal("WORKSPACE_WORKER" in fromFile.env, false);
  assert.equal("PORT" in fromFile.env, false);
  assert.equal("WORKSPACE_URL" in fromFile.env, false);
  assert.equal("WORKSPACE_DATA" in fromFile.env, false);
  assert.equal("WORKSPACE_WEB_ROOT" in fromFile.env, false);
  assert.equal(fromFile.summary.auth, "oidc");
  assert.equal(fromFile.summary.port, 4100);
  assert.equal(fromFile.summary.portPinned, true);
  assert.equal(fromFile.summary.url, "https://workspace.example.com");
  assert.equal(fromFile.summary.data, "/var/lib/workspace");
  assert.equal(fromFile.summary.database, "postgres");

  // Whitespace-only values count as unset, and WORKSPACE_ROLES prevents conflicting WORKSPACE_WORKER default.
  const withRoles = resolveStartEnv({
    args: parseStartArgs([]),
    env: { WORKSPACE_AUTH: "   ", WORKSPACE_ROLES: "api,collab", HOST: "0.0.0.0" },
    envFile: {},
    port: 3010,
    root: "/repo",
  });
  assert.equal(withRoles.env.WORKSPACE_AUTH, "accounts");
  assert.equal("WORKSPACE_WORKER" in withRoles.env, false);
  assert.equal(withRoles.env.WORKSPACE_URL, "http://127.0.0.1:3010");

  // IPv6 loopback host formats cleanly in default WORKSPACE_URL.
  const ipv6 = resolveStartEnv({
    args: parseStartArgs([]),
    env: { HOST: "::1" },
    envFile: {},
    port: 3010,
    root: "/repo",
  });
  assert.equal(ipv6.env.WORKSPACE_URL, "http://[::1]:3010");
});

test("rewriteOriginUrl replaces scheme/host/port while keeping path, query, and hash", () => {
  assert.equal(
    rewriteOriginUrl("http://127.0.0.1:3010/#/setup/tok_abc123", "http://localhost:5173/"),
    "http://localhost:5173/#/setup/tok_abc123",
  );
  assert.equal(
    rewriteOriginUrl("http://127.0.0.1:3010/workspace-api/installation-sign-in?step=1#tok", "https://dev.local:8443"),
    "https://dev.local:8443/workspace-api/installation-sign-in?step=1#tok",
  );
  assert.equal(rewriteOriginUrl("not-a-url", "http://localhost:5173"), "not-a-url");
  assert.equal(rewriteOriginUrl("http://127.0.0.1:3010/#/setup/tok", ""), "http://127.0.0.1:3010/#/setup/tok");
});

test("extractSetupUrl, extractViteLocalUrl, and stripAnsi parse server and Vite stdout lines", () => {
  assert.equal(stripAnsi("\x1b[32mhello\x1b[0m"), "hello");
  assert.equal(
    extractSetupUrl("Set up the workspace: http://127.0.0.1:3010/#/setup/abcDEF_123"),
    "http://127.0.0.1:3010/#/setup/abcDEF_123",
  );
  assert.equal(
    extractSetupUrl("\x1b[1mSet up the workspace: http://localhost:5173/#/setup/xyz\x1b[0m"),
    "http://localhost:5173/#/setup/xyz",
  );
  assert.equal(extractSetupUrl("Workspace server is running at http://127.0.0.1:3010"), undefined);

  assert.equal(
    extractViteLocalUrl("  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b[22m:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m"),
    "http://localhost:5173/",
  );
  assert.equal(extractViteLocalUrl("  ➜  Network: use --host to expose"), undefined);
});

test("formatBanner renders uncluttered summary with and without first-run setup link", () => {
  const firstRun = formatBanner({
    url: "http://127.0.0.1:3010",
    setupUrl: "http://127.0.0.1:3010/#/setup/tok123",
    auth: "accounts",
    database: "sqlite",
    data: ".data",
  });
  assert.equal(firstRun, [
    "============================================================",
    "  Open Workspace is ready",
    "  URL:        http://127.0.0.1:3010",
    "  Setup link: http://127.0.0.1:3010/#/setup/tok123",
    "  Mode:       accounts (multi-user) · SQLite (.data)",
    "  Stop:       Press Ctrl+C",
    "============================================================",
  ].join("\n"));

  const returningLocal = formatBanner({
    url: "http://127.0.0.1:3010",
    auth: "local",
    database: "sqlite",
    data: ".data",
  });
  assert.doesNotMatch(returningLocal, /Setup link:/);
  assert.match(returningLocal, /Mode:\s+local \(single-user\) · SQLite \(\.data\)/);

  const postgres = formatBanner({
    url: "https://ws.example.com",
    auth: "oidc",
    database: "postgres",
    data: "/data",
  });
  assert.match(postgres, /Mode:\s+oidc \(SSO\) · PostgreSQL/);
});

test("formatHelp, browserOpenCommand, and freshDataDir produce clean platform values", () => {
  const help = formatHelp();
  assert.match(help, /Usage: pnpm start/);
  assert.match(help, /--fresh/);
  assert.match(help, /--local/);
  assert.match(help, /--dev/);
  assert.ok(help.split("\n").length <= 12);

  assert.deepEqual(browserOpenCommand("http://127.0.0.1:3010", "darwin"), { command: "open", args: ["http://127.0.0.1:3010"] });
  assert.deepEqual(browserOpenCommand("http://127.0.0.1:3010", "linux"), { command: "xdg-open", args: ["http://127.0.0.1:3010"] });
  assert.deepEqual(browserOpenCommand("http://127.0.0.1:3010", "win32"), { command: "cmd", args: ["/c", "start", "", "http://127.0.0.1:3010"] });

  const fixed = new Date("2026-12-08T06:05:01.000Z");
  assert.equal(freshDataDir(".data", fixed), join(".data", "fresh-20261208-060501"));
});

test("readEnvFile parses dotenv files and returns empty object when missing", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "start-env-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(readEnvFile(join(dir, ".env.local")), {});
  const envPath = join(dir, ".env.local");
  writeFileSync(envPath, "# Comment\nWORKSPACE_AUTH=oidc\nPORT=3055\nEMPTY=\n");
  assert.deepEqual(readEnvFile(envPath), { WORKSPACE_AUTH: "oidc", PORT: "3055", EMPTY: "" });
});

test("findFreePort skips an occupied port and throws when range is exhausted", async (context) => {
  const blocker = createServer();
  await new Promise((resolveListen, rejectListen) => {
    blocker.once("error", rejectListen);
    blocker.listen(0, "127.0.0.1", resolveListen);
  });
  context.after(() => new Promise((done) => blocker.close(done)));

  const occupied = blocker.address().port;
  const chosen = await findFreePort(occupied, occupied + 10, "127.0.0.1");
  assert.ok(chosen > occupied && chosen <= occupied + 10);

  await assert.rejects(() => findFreePort(occupied, occupied, "127.0.0.1"), /No free port found/);
});

test("parseDevArgs and resolveDevEnv stay backwards compatible and support --accounts, --fresh, --open", () => {
  const plain = parseDevArgs(["--host", "--strictPort"]);
  assert.deepEqual(plain, {
    accounts: false,
    local: false,
    fresh: false,
    open: false,
    vitePort: 5173,
    viteArgs: ["--host", "--strictPort"],
  });
  const plainEnv = resolveDevEnv({ args: plain, env: { FOO: "bar" }, envFile: {} });
  assert.deepEqual(plainEnv, { env: { FOO: "bar" }, auth: "local" });

  const accountsArgs = parseDevArgs(["--accounts", "--fresh", "--open", "--port", "5174", "--host"]);
  assert.equal(accountsArgs.accounts, true);
  assert.equal(accountsArgs.fresh, true);
  assert.equal(accountsArgs.open, true);
  assert.equal(accountsArgs.vitePort, 5174);
  assert.deepEqual(accountsArgs.viteArgs, ["--port", "5174", "--host"]);

  const accountsEnv = resolveDevEnv({
    args: accountsArgs,
    env: {},
    envFile: {},
    freshDir: ".data/fresh-20261208-060501",
  });
  assert.equal(accountsEnv.auth, "accounts");
  assert.equal(accountsEnv.env.WORKSPACE_AUTH, "accounts");
  assert.equal(accountsEnv.env.WORKSPACE_WORKER, "embedded");
  assert.equal(accountsEnv.env.WORKSPACE_URL, "http://localhost:5174");
  assert.equal(accountsEnv.env.WORKSPACE_DATA, ".data/fresh-20261208-060501");

  // Existing WORKSPACE_URL and WORKSPACE_ROLES in `.env.local` are respected.
  const preserved = resolveDevEnv({
    args: parseDevArgs(["--accounts"]),
    env: {},
    envFile: { WORKSPACE_URL: "https://dev.example.com", WORKSPACE_ROLES: "api,collab" },
  });
  assert.equal(preserved.env.WORKSPACE_AUTH, "accounts");
  assert.equal("WORKSPACE_URL" in preserved.env, false);
  assert.equal("WORKSPACE_WORKER" in preserved.env, false);

  assert.throws(() => parseDevArgs(["--accounts", "--local"]), /Choose either --local or --accounts/);
});
