import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  browserOpenCommand,
  detectPrivateIpv4,
  ensureLocalServiceSecrets,
  extractSetupUrl,
  extractViteLocalUrl,
  findFreePort,
  formatBanner,
  formatHelp,
  formatServicesSummary,
  freshDataDir,
  isPrivateIpv4,
  isRootTrustedLocally,
  localTrustCommand,
  parseStartArgs,
  readEnvFile,
  resolveStartEnv,
  resolveStartFeatures,
  rewriteOriginUrl,
  shouldStartCompanions,
  stripAnsi,
  trustFormatForPlatform,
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
    https: false,
    trust: false,
    ip: undefined,
    open: false,
    build: false,
    port: undefined,
    only: undefined,
    without: undefined,
    minimal: false,
    noMedia: false,
    noCovers: false,
    devArgs: [],
  });

  assert.deepEqual(parseStartArgs(["--", "--fresh", "--local", "--open", "--build", "--port", "3099", "--minimal"]), {
    help: false,
    dev: false,
    fresh: true,
    local: true,
    accounts: false,
    https: false,
    trust: false,
    ip: undefined,
    open: true,
    build: true,
    port: 3099,
    only: undefined,
    without: undefined,
    minimal: true,
    noMedia: false,
    noCovers: false,
    devArgs: [],
  });

  assert.deepEqual(parseStartArgs(["--only", "office,chat"]).only, ["office", "chat"]);
  assert.deepEqual(parseStartArgs(["--only=mail,drive"]).only, ["mail", "drive"]);
  assert.deepEqual(parseStartArgs(["--without", "meet,mail"]).without, ["meet", "mail"]);
  assert.deepEqual(parseStartArgs(["--without=chat"]).without, ["chat"]);
  assert.equal(parseStartArgs(["--no-media"]).noMedia, true);
  assert.equal(parseStartArgs(["--no-covers"]).noCovers, true);

  assert.equal(parseStartArgs(["--port=4040"]).port, 4040);
  assert.equal(parseStartArgs(["-p", "4041"]).port, 4041);
  assert.equal(parseStartArgs(["-h"]).help, true);
  assert.equal(parseStartArgs(["--help"]).help, true);
  assert.equal(parseStartArgs(["--accounts"]).accounts, true);
  assert.equal(parseStartArgs(["--https"]).https, true);
  assert.equal(parseStartArgs(["--lan"]).https, true);
  assert.deepEqual(
    { https: parseStartArgs(["--ip", "192.168.1.42"]).https, ip: parseStartArgs(["--ip", "192.168.1.42"]).ip },
    { https: true, ip: "192.168.1.42" },
  );
  assert.equal(parseStartArgs(["--ip=10.0.5.12"]).ip, "10.0.5.12");
  assert.deepEqual(
    { https: parseStartArgs(["--trust"]).https, trust: parseStartArgs(["--trust"]).trust },
    { https: true, trust: true },
  );
});

test("parseStartArgs validates conflicting flags, invalid ports, invalid LAN IPs, and unknown options", () => {
  assert.throws(() => parseStartArgs(["--local", "--accounts"]), /Choose either --local or --accounts/);
  assert.throws(() => parseStartArgs(["--only", "office", "--without", "chat"]), /Choose either --only or --without/);
  assert.throws(() => parseStartArgs(["--only"]), /--only requires a comma-separated list/);
  assert.throws(() => parseStartArgs(["--without="]), /--without requires a comma-separated list/);
  assert.throws(() => parseStartArgs(["--https", "--local"]), /LAN HTTPS requires multi-user accounts mode/);
  assert.throws(() => parseStartArgs(["--https", "--dev"]), /--https is supported with `pnpm start`, not --dev/);
  assert.throws(() => parseStartArgs(["--ip", "127.0.0.1"]), /private IPv4/);
  assert.throws(() => parseStartArgs(["--ip", "8.8.8.8"]), /private IPv4/);
  assert.throws(() => parseStartArgs(["--ip"]), /private IPv4/);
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
  assert.match(help, /--https/);
  assert.match(help, /--ip/);
  assert.match(help, /--trust/);
  assert.match(help, /--fresh/);
  assert.match(help, /--local/);
  assert.match(help, /--only/);
  assert.match(help, /--without/);
  assert.match(help, /--minimal/);
  assert.match(help, /--no-media/);
  assert.match(help, /--dev/);
  assert.ok(help.split("\n").length <= 22);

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
    help: false,
    accounts: false,
    local: false,
    fresh: false,
    open: false,
    noCovers: false,
    vitePort: 5173,
    viteArgs: ["--host", "--strictPort"],
  });
  assert.equal(parseDevArgs(["--help"]).help, true);
  assert.equal(parseDevArgs(["-h"]).help, true);
  assert.equal(parseDevArgs(["--no-covers"]).noCovers, true);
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

test("isPrivateIpv4 and detectPrivateIpv4 prefer physical LAN interfaces over virtual tunnels", () => {
  assert.equal(isPrivateIpv4("10.0.0.1"), true);
  assert.equal(isPrivateIpv4("172.16.4.8"), true);
  assert.equal(isPrivateIpv4("172.31.255.254"), true);
  assert.equal(isPrivateIpv4("192.168.1.50"), true);
  assert.equal(isPrivateIpv4("172.32.0.1"), false);
  assert.equal(isPrivateIpv4("127.0.0.1"), false);
  assert.equal(isPrivateIpv4("8.8.8.8"), false);

  assert.equal(detectPrivateIpv4({
    lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    utun3: [{ address: "10.99.0.2", family: "IPv4", internal: false }],
    docker0: [{ address: "172.17.0.1", family: "IPv4", internal: false }],
    en0: [
      { address: "fe80::1", family: "IPv6", internal: false },
      { address: "192.168.31.20", family: "IPv4", internal: false },
    ],
  }), "192.168.31.20");

  // Falls back to virtual private IPv4 when no physical LAN interface exists.
  assert.equal(detectPrivateIpv4({
    utun0: [{ address: "10.8.0.5", family: "IPv4", internal: false }],
  }), "10.8.0.5");

  assert.equal(detectPrivateIpv4({
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    eth0: [{ address: "203.0.113.10", family: "IPv4", internal: false }],
  }), undefined);
});

test("resolveStartEnv and formatBanner support LAN HTTPS with loopback backend and trust status", () => {
  const { env, summary } = resolveStartEnv({
    args: parseStartArgs(["--https", "--port", "3443"]),
    env: { HOST: "0.0.0.0" },
    envFile: { WORKSPACE_AUTH: "local" },
    root: "/repo",
    lanIp: "192.168.50.10",
  });
  assert.equal(env.HOST, "127.0.0.1");
  assert.equal(env.WORKSPACE_AUTH, "accounts");
  assert.equal(env.WORKSPACE_URL, "https://192.168.50.10:3443");
  assert.equal(summary.https, true);
  assert.equal(summary.lanIp, "192.168.50.10");
  assert.equal(summary.url, "https://192.168.50.10:3443");

  const untrustedBanner = formatBanner({
    ...summary,
    setupUrl: "https://192.168.50.10:3443/#/setup/tok123",
    fingerprint: "AA:BB:CC",
    trusted: false,
  });
  assert.match(untrustedBanner, /HTTPS CA:\s+SHA-256 AA:BB:CC \(not yet trusted on this device\)/);
  assert.match(untrustedBanner, /Trust tip:\s+Run `pnpm start --https --trust`/);

  const trustedBanner = formatBanner({
    ...summary,
    fingerprint: "AA:BB:CC",
    trusted: true,
  });
  assert.match(trustedBanner, /HTTPS CA:\s+SHA-256 AA:BB:CC \(trusted on this device\)/);
  assert.doesNotMatch(trustedBanner, /Trust tip:/);
});

test("trustFormatForPlatform, localTrustCommand, and isRootTrustedLocally handle macOS, Windows, and Linux", () => {
  assert.equal(trustFormatForPlatform("darwin"), "command");
  assert.equal(trustFormatForPlatform("win32"), "ps1");
  assert.equal(trustFormatForPlatform("linux"), "sh");

  assert.deepEqual(localTrustCommand("darwin", "/tmp/trust.command"), { command: "bash", args: ["/tmp/trust.command"] });
  assert.deepEqual(localTrustCommand("linux", "/tmp/trust.sh"), { command: "sh", args: ["/tmp/trust.sh"] });
  assert.deepEqual(localTrustCommand("win32", "C:\\temp\\trust.ps1", { elevated: true }), {
    command: "powershell.exe",
    args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "C:\\temp\\trust.ps1"],
  });
  const winUac = localTrustCommand("win32", "C:\\Users\\O'Neil\\trust.ps1", { elevated: false });
  assert.equal(winUac.command, "powershell.exe");
  assert.match(winUac.args.at(-1), /Start-Process powershell\.exe -Verb RunAs -Wait/);
  assert.match(winUac.args.at(-1), /O''Neil/);

  // macOS trust check requires presence in System.keychain AND explicit trust settings.
  assert.equal(isRootTrustedLocally({
    sha1: "AABBCC",
    fingerprint: "11:22",
    platform: "darwin",
    run: (_cmd, args) => ({ status: 0, stdout: args[0] === "find-certificate" ? "SHA-1 hash: AABBCC" : "Cert 1: AABBCC" }),
  }), true);
  assert.equal(isRootTrustedLocally({
    sha1: "AABBCC",
    fingerprint: "11:22",
    platform: "darwin",
    run: (_cmd, args) => ({ status: 0, stdout: args[0] === "find-certificate" ? "SHA-1 hash: AABBCC" : "" }),
  }), false);

  // Windows trust check delegates to `certutil.exe -verifystore Root <sha1>`.
  assert.equal(isRootTrustedLocally({
    sha1: "AABBCC",
    fingerprint: "11:22",
    platform: "win32",
    run: (cmd, args) => ({ status: cmd === "certutil.exe" && args[0] === "-verifystore" && args[2] === "AABBCC" ? 0 : 1 }),
  }), true);
});

test("scripts/lan-https-setup.ts initializes local CA idempotently and emits verified scripts for macOS, Windows, and Linux", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "start-lan-https-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const helper = fileURLToPath(new URL("./lan-https-setup.ts", import.meta.url));
  const callHelper = (args) => spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", helper, ...args],
    { encoding: "utf8" },
  );

  const first = callHelper(["init", "--data", dir, "--ip", "192.168.77.20"]);
  assert.equal(first.status, 0, first.stderr);
  const parsed = JSON.parse(first.stdout);
  assert.equal(parsed.ip, "192.168.77.20");
  assert.equal(parsed.created, true);
  assert.match(parsed.fingerprint, /^[0-9A-F]{2}(?::[0-9A-F]{2}){31}$/);
  assert.match(parsed.sha1, /^[0-9A-F]{40}$/);

  // Second call reuses the enrolled authority without regenerating it.
  const second = callHelper(["init", "--data", dir, "--ip", "192.168.77.20"]);
  assert.equal(second.status, 0, second.stderr);
  const parsed2 = JSON.parse(second.stdout);
  assert.equal(parsed2.created, false);
  assert.equal(parsed2.fingerprint, parsed.fingerprint);

  // Explicit conflicting `--ip` is refused cleanly.
  const conflict = callHelper(["init", "--data", dir, "--ip", "10.0.0.5", "--explicit"]);
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /already enrolled for LAN HTTPS at 192\.168\.77\.20/);

  // Trust scripts for all 3 desktop OSes emit expected commands and SHA-256 checks.
  const macScript = callHelper(["script", "--data", dir, "--ip", "192.168.77.20", "--format", "command"]);
  assert.equal(macScript.status, 0, macScript.stderr);
  assert.match(macScript.stdout, /security add-trusted-cert -d -r trustRoot/);

  const winScript = callHelper(["script", "--data", dir, "--ip", "192.168.77.20", "--format", "ps1"]);
  assert.equal(winScript.status, 0, winScript.stderr);
  assert.match(winScript.stdout, /certutil\.exe -addstore -f Root/);

  const linuxScript = callHelper(["script", "--data", dir, "--ip", "192.168.77.20", "--format", "sh"]);
  assert.equal(linuxScript.status, 0, linuxScript.stderr);
  assert.match(linuxScript.stdout, /update-ca-certificates/);

  // Linux trust detection verifies the installed PEM against the enrolled SHA-256 fingerprint.
  const rootBytes = readFileSync(parsed.rootPemPath);
  const expectedShort = parsed.fingerprint.replaceAll(":", "").toLowerCase().slice(0, 12);
  assert.equal(isRootTrustedLocally({
    sha1: parsed.sha1,
    fingerprint: parsed.fingerprint,
    platform: "linux",
    exists: (p) => p.endsWith(`open-workspace-${expectedShort}.crt`),
    readFile: () => rootBytes,
  }), true);
});

test("shouldStartCompanions, ensureLocalServiceSecrets, resolveStartFeatures, and formatServicesSummary work cleanly", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "start-companions-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));

  // Default: both Meet companions enabled unless skipped or externally configured.
  assert.deepEqual(shouldStartCompanions({ args: parseStartArgs([]), env: {}, envFile: {} }), { media: true, callVoice: true });
  assert.deepEqual(shouldStartCompanions({ args: parseStartArgs(["--minimal"]), env: {}, envFile: {} }), { media: false, callVoice: false });
  assert.deepEqual(shouldStartCompanions({ args: parseStartArgs(["--no-media"]), env: {}, envFile: {} }), { media: false, callVoice: false });
  assert.deepEqual(shouldStartCompanions({ args: parseStartArgs([]), env: { WORKSPACE_LOCAL_COMPANIONS: "off" }, envFile: {} }), { media: false, callVoice: false });
  assert.deepEqual(shouldStartCompanions({ args: parseStartArgs([]), env: { WORKSPACE_ROLES: "worker" }, envFile: {} }), { media: false, callVoice: false });
  assert.deepEqual(shouldStartCompanions({ args: parseStartArgs([]), env: {}, envFile: { WORKSPACE_RTC_MEDIA_URL: "http://127.0.0.1:9000" } }), { media: false, callVoice: true });
  assert.deepEqual(shouldStartCompanions({ args: parseStartArgs([]), env: {}, envFile: {}, selectedFeatures: new Set(["identity", "drive", "chat"]) }), { media: false, callVoice: false });

  // Local secrets persist deterministically across restarts and meet 32-byte minimum.
  const firstSecrets = ensureLocalServiceSecrets(dir);
  assert.ok(Buffer.byteLength(firstSecrets.mediaSecret) >= 32);
  assert.ok(Buffer.byteLength(firstSecrets.grantKey) >= 32);
  assert.ok(Buffer.byteLength(firstSecrets.callVoiceSecret) >= 32);
  assert.deepEqual(ensureLocalServiceSecrets(dir), firstSecrets);

  // resolveStartEnv injects companion env without overriding explicit user values.
  const withCompanions = resolveStartEnv({
    args: parseStartArgs([]),
    env: {},
    envFile: { WORKSPACE_RTC_GRANT_KEY: "user-grant-key" },
    port: 3010,
    root: "/repo",
    modules: ["files", "chat"],
    companionEnv: {
      WORKSPACE_RTC_MEDIA_URL: "http://127.0.0.1:3030",
      WORKSPACE_RTC_MEDIA_SECRET: firstSecrets.mediaSecret,
      WORKSPACE_RTC_GRANT_KEY: firstSecrets.grantKey,
    },
  });
  assert.equal(withCompanions.env.WORKSPACE_MODULES, "files,chat");
  assert.equal(withCompanions.env.WORKSPACE_RTC_MEDIA_URL, "http://127.0.0.1:3030");
  assert.equal("WORKSPACE_RTC_GRANT_KEY" in withCompanions.env, false, "explicit .env.local grant key is never overwritten");

  // Feature resolution validates unknown names and computes core + dependencies cleanly.
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const onlyChat = resolveStartFeatures(repoRoot, { only: ["chat"] });
  assert.equal(onlyChat.has("chat"), true);
  assert.equal(onlyChat.has("drive"), true);
  assert.equal(onlyChat.has("meet"), false);
  const withoutMeet = resolveStartFeatures(repoRoot, { without: ["meet"] });
  assert.equal(withoutMeet.has("chat"), true);
  assert.equal(withoutMeet.has("meet"), false);
  assert.throws(() => resolveStartFeatures(repoRoot, { only: ["nonexistent"] }), /Unknown feature: nonexistent/);

  // Banner services summary formats cleanly.
  assert.equal(formatServicesSummary({ chatIncluded: true, meetIncluded: true, mediaReady: true, callVoiceReady: true }), "Chat (built-in) · Meet media & voice (ready)");
  assert.equal(formatServicesSummary({ chatIncluded: true, meetIncluded: true, mediaReady: true, callVoiceReady: true, coversStatus: "ready" }), "Chat (built-in) · Meet media & voice (ready) · Covers (ready)");
  assert.equal(formatServicesSummary({ chatIncluded: true, matrixConfigured: true, meetIncluded: true, minimal: true }), "Chat (Matrix) · Meet media (skipped)");
  const bannerWithServices = formatBanner({
    url: "http://127.0.0.1:3010",
    auth: "accounts",
    database: "sqlite",
    data: ".data",
    services: "Chat (built-in) · Meet media & voice (ready)",
  });
  assert.match(bannerWithServices, /Services:\s+Chat \(built-in\) · Meet media & voice \(ready\)/);
});
