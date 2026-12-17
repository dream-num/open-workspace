import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { CONTENT_KIND, routes, type Session as ApiSession } from "@open-workspace/core/api";
import { CAPABILITY_ID } from "@open-workspace/core/capability";
import { hintFor, type ErrorBody, type ErrorCode } from "@open-workspace/core/errors";
import { accountRoutes } from "@open-workspace/core/accounts";
import { setupCapabilities, setupRoutes, type SetupView } from "@open-workspace/core/setup";

function cliVersion(): string {
  for (const rel of ["../package.json", "../../../package.json"]) {
    try {
      const parsed = JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8")) as { version?: string };
      if (parsed.version && parsed.version !== "0.0.0") return parsed.version;
    } catch { /* try next manifest */ }
  }
  return "0.0.0";
}

const accountPassword = accountRoutes.setPassword;

/*
 * The workspace from a terminal (W9, X2). It has no implementation of its own: it signs in as an app does, with the
 * device flow of RFC 8628 against the workspace's authorization server, and calls the capabilities over the HTTP
 * API with the person's token, under the same checks as the page and every other program (ARC-04, ADM-06). There are
 * no personal access tokens to paste (decision 0023): `login` asks the person to confirm a code in their browser.
 *
 * Every HTTP capability offered to the CLI is a command of its own, made from the catalog the server answers with
 * (AGF-006): `drive folder create --name Plans` is `drive.folder.create` with `{ "name": "Plans" }`, its flags read
 * by the capability's input schema. A new module's capabilities are commands as soon as the server has them.
 *
 * A workspace of one's own has no accounts: without a sign-in the commands call the server as the local person, and
 * a server with accounts answers that one has to sign in first.
 *
 * Everything it reaches outside is handed in, so that the tests run it against a server of their own.
 */

export interface Terminal {
  fetch: typeof fetch;
  /** Where the sign-in is kept: `<config>/open-workspace/cli.json`, readable by its owner alone. */
  configDirectory: string;
  out(line: string): void;
  err(line: string): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** What `-` as an input reads from. */
  stdin?(): Promise<string>;
  /** Whether standard input is attached to an interactive terminal (never hang waiting for piped input). */
  stdinIsTTY?: boolean;
  /** Where a downloaded file goes when `--to` does not say. The process's own directory when absent. */
  cwd?: string;
  /** Whether a person is at the terminal, who can approve on the page while a command waits. Not when absent. */
  interactive?: boolean;
}

/** What `login` keeps between commands. */
export interface Stored {
  server: string;
  clientId: string;
  accessToken: string;
  refreshToken: string;
  /** When the access token runs out, in milliseconds since 1970. */
  expiresAt: number;
  scope: string;
  organization?: string;
}

/**
 * The session the set-up link started (FR1), kept as the terminal's sign-in until `login` or `logout`: the page's
 * cookie, sent with the page's origin, as the workspace's own page sends it.
 */
interface SetupSession { server: string; cookie: string }

/** Who the commands call as: a signed-in person, the set-up's administrator, or the local person of a workspace of one's own. */
type Session = { server: string; stored?: Stored; setup?: SetupSession };

interface Metadata {
  token_endpoint: string;
  registration_endpoint: string;
  device_authorization_endpoint: string;
  revocation_endpoint?: string;
}

type Schema = { [keyword: string]: unknown };

interface CatalogEntry {
  id: string;
  kind: string;
  oneTimeResult?: true;
  description: string;
  input: Schema;
  channels: string[];
  leftOut?: { cli?: string };
  execution?: "inline" | "task";
  effect?: string;
  availability: { state: string; reason?: string };
}

/**
 * The exit codes, for scripts: one per kind of refusal, so that a script can tell "not allowed" from "not there"
 * from "try again later" without reading the message.
 */
export const exitCodes = {
  ok: 0, failed: 1, usage: 2,
  unauthenticated: 3, forbidden: 4, not_found: 5, conflict: 6, precondition_failed: 7, invalid_input: 8,
  unsupported: 9, not_enabled: 10, not_configured: 11, unavailable: 12, rate_limited: 13, internal: 14,
  /** A task that `--wait` followed ended failed or cancelled. */
  taskFailed: 15,
  /** The person must approve the act first, and the command did not wait, or stopped waiting, for the decision. */
  awaitingApproval: 16,
  /** The person declined the act, or the request was taken back. */
  declined: 17,
  /** Nobody decided within the request's life. */
  lapsed: 18,
} as const satisfies Record<ErrorCode | "ok" | "failed" | "usage" | "taskFailed" | "awaitingApproval" | "declined" | "lapsed", number>;

export class CliError extends Error {
  readonly exitCode: number;
  /** What to do next, in the terms of the command line (AGF-019). */
  readonly hint?: string;
  /** The refusal as the server sent it, or as the command line makes one, for `--json`. */
  readonly body?: ErrorBody;
  constructor(message: string, exitCode: number = exitCodes.failed, more: { hint?: string; body?: ErrorBody } = {}) {
    super(message);
    this.exitCode = exitCode;
    if (more.hint) this.hint = more.hint;
    if (more.body) this.body = more.body;
  }
}

const usageError = (message: string) => new CliError(message, exitCodes.usage);

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const SCOPES = new Set(["read", "write", "administer"]);
const NOT_SIGNED_IN = "unauthenticated: Not signed in.";
const SIGN_IN = "Run ows login first; a workspace of one's own needs none.";

export const usage = `Open Workspace from a terminal (ows).

Usage:
  ows <command> [options]
  ows <module> <noun> <verb> [<value> …] [--<field> <value> …]

Workspace commands (HTTP API):
  <module> <noun> <verb> [<value> …] [--<field> <value> …]
                                  Run a capability as a command, such as: drive file list,
                                  drive folder create --name Plans, drive file read <id>.
                                  Values fill the required fields in order; flags fill any field.
      --data '<JSON>' | --input <file> | --input -   The whole input as JSON, merged under the flags.
      --key <key>                 An idempotency key: sending again answers the first time's result.
                                  A change gets one of its own when none is given.
      --table                     A table for people instead of JSON.
      --wait [<seconds>]          Wait for an approval it needs, at most the seconds given, and for work
                                  that runs as a task, until it ends; then print it.
      --no-wait                   Do not wait for an approval: say where to give it and how to go on.
      --help, -h                  What the capability or module does and what it takes.
  agent [<tool> [<json> | -]]     Discover tools and skills or read a bounded result page.
  capabilities [--json]           What you may call here, and whether each can run now.
  call <capability> [<input as JSON> | -] [--key <key>] [--wait [<seconds>] | --no-wait]
                                  Run one capability by its id, such as drive.file.list.
  files [--json]                  Your files.
  files upload <path> [--folder <id>] [--name <name>]
  files download <id> [--to <path>]
  sites push <folder> [--site <id>] [--base <version>] [--upload]
                                  Send a folder as a Site's draft, based on the version last sent from it.
  sites publish [<folder>] [--site <id>] [--version <n>]
                                  Publish the draft's latest version, or the one named, where you may publish.
  task <id> [--wait]              Where a task stands, or wait until it ends.
  request wait <id> [--wait <seconds>]
                                  Wait until a request is decided, then print it.
  events tail [--type <type>] [--interval <seconds>] [--once]
                                  The organization's events as they happen, one JSON line each (administrators).
  skills [list] | skills get <name> [--json]
                                  How to work with this server, for agents: core, sheets, documents.
                                  Written for the server's version; read core before the first change.
  login [--server <address>] [--scope "read write"] [--authorization-details <json>]
                                  Sign in: confirm the code it shows in your browser. Add administer to the scope
                                  to administer, if you may. A workspace of one's own needs no login.
  setup <link> --name <name> --email <address> --organization <name> --password-stdin
                                  Make the first administrator from the link the server printed, as the set-up
                                  page does; this terminal then works as them until login or logout. Also
                                  --ui-locale, --format-locale and --time-zone. setup alone lists what is left;
                                  setup --password-stdin chooses the password again if it was refused.
  logout                          Take this terminal's access back.
  status | whoami [--json]        Where this terminal is signed in, as whom, with what, and until when you
                                  trust it, if you chose to when you confirmed its sign-in.

Host operations (on the server's machine):
  backup [--to <directory>] [--key-file <file>] [--mail-dir <directory>]
                                  On the server's machine, with its settings: one consistent backup set while it runs.
  backup verify <directory> [--key-file <file>]
                                  Check a set's parts against their hashes, and with the key that each opens.
  restore <directory> [--key-file <file>] [--journal <file>] [--secret-key-file <file>] [--mail-dir <directory>] [--apart [--address <url>]]
                                  Into an empty data directory or database: held, with every session ended and the
                                  journal's later revocations applied again, until an administrator releases it.
  install [--data <dir>] [--port <port>] [--ip <private-ipv4> | --domain <fqdn>] [--platform linux|darwin|win32] [--dry-run] [--json]
                                  Prepare a single-machine installation: local CA or ACME TLS plan, OS service unit
                                  (systemd, launchd, Windows helper) and firewall rules.
  https init --ip <private-ipv4> [--extra-ip <ip>] [--hostname <name>] [--data <dir>]
                                  Initialize the local HTTPS certificate authority for a bare private IP.
  https renew [--data <dir>] | https export --out <file> | https trust --os macos|windows|linux|ios|android [--out <file>] | https enroll --out <file.svg>
                                  Renew certificates, export public root certificates, one-click OS trust scripts or phone QR codes.
  upgrade [--check | --rollback | status] [--data <dir>] [--backup-dir <dir>] [--key-file <file>] [--mail-dir <dir>] [--health-url <url>] [--dry-run] [--json]
                                  Run pre-upgrade checks, take a verified backup checkpoint before upgrading with automatic rollback on failure, or roll back to the pre-upgrade checkpoint.
  license set [--data <dir>] [--file <file>]
                                  Store the deployment Univer license pair securely (mode 0600) without printing secrets.
  firewall [rules|show] [--backend auto|ufw|firewalld|windows|pf] [--https-port 443] [--media-ports 44000-44099]
                                  Output host firewall rules for HTTPS (TCP) and Meet media (UDP range).

General:
  help [<command>] | --help | -h  Show this help, or help for one command.
  version | --version | -v        Show the CLI version.

A refusal is "code: message" on standard error with a hint of what to do next, or JSON with --json.
An act you must approve first (deleting, sending outside) gives the page that decides it. A person at the
terminal is waited for; otherwise, and with --json, the command ends at once: approve, then run the same
command again with the --key it printed, and it runs once.
The server is WORKSPACE_SERVER, or http://127.0.0.1:3010 when it is not set.
Exit codes: 0 done, 1 failed, 2 not understood, 3 not signed in, 4 not allowed, 5 not found, 6 conflict,
7 precondition failed, 8 invalid input, 9 unsupported, 10 not enabled, 11 not configured, 12 unavailable,
13 rate limited, 14 the server's own error, 15 a task that ended failed or cancelled, 16 waits for your
approval, 17 declined or taken back, 18 lapsed with nobody deciding.`;

const commandHelp: Record<string, string> = {
  login: `Usage: ows login [--server <address>] [--scope "read write"] [--authorization-details <json>]

Sign in to an Open Workspace server using the OAuth 2.1 device flow.
Confirm the printed code in your browser. Add "administer" to --scope to administer.
A single-user local workspace (WORKSPACE_AUTH=local) needs no login.

Options:
  --server <url>                  Workspace server URL (default: WORKSPACE_SERVER or http://127.0.0.1:3010)
  --scope "<scopes>"              Space-separated scopes from: read, write, administer (default: "read write")
  --authorization-details <json>  Optional fine-grained OAuth authorization_details JSON`,
  logout: `Usage: ows logout

Revoke this terminal's OAuth refresh token (or setup session) on the server and remove saved local credentials.`,
  status: `Usage: ows status [--json]
       ows whoami [--json]

Show where this terminal is signed in, as whom, with which scopes, and until when it is trusted.

Options:
  --json  Print machine-readable JSON`,
  whoami: `Usage: ows whoami [--json]
       ows status [--json]

Show where this terminal is signed in, as whom, with which scopes, and until when it is trusted.

Options:
  --json  Print machine-readable JSON`,
  setup: `Usage: ows setup
       ows setup <link> --name <name> --email <address> --organization <name> --password-stdin [--ui-locale <locale>] [--format-locale <locale>] [--time-zone <tz>] [--json]
       ows setup --password-stdin

Complete first-run administrator setup from the one-time link printed by the server, or list remaining setup steps.

Options:
  --name <name>           First administrator's display name
  --email <address>       First administrator's email address
  --organization <name>   Organization display name
  --password-stdin        Read the administrator password from standard input
  --ui-locale <locale>    Interface locale (for example en-US, zh-CN)
  --format-locale <loc>   Number/date format locale
  --time-zone <iana-tz>   Default IANA time zone (for example Asia/Tokyo)
  --json                  Print machine-readable JSON`,
  agent: `Usage: ows agent [<tool> [<input-json> | -]] [--json]

With no tool, print the agent interface. Read a selected schema before executing its API.
  ows agent find_workspace_tools '{"query":"file search"}'
  ows agent describe_workspace_tool '{"name":"drive_file_search"}'
  ows agent read_workspace_context '{"source":"skills"}'
Pass next as offset with the same source and filters. Changes use a caller-supplied idempotencyKey.`,
  capabilities: `Usage: ows capabilities [--json]

List every capability available over HTTP for your current sign-in and whether each is ready.

Options:
  --json  Print the full capability catalog as JSON`,
  call: `Usage: ows call <capability> [<input-json> | -] [--key <key>] [--wait [<seconds>] | --no-wait] [--json]

Call a workspace capability by its dotted id, such as drive.file.list or drive.folder.create.
Pass "-" as input to read JSON from standard input.

Options:
  --key <key>          Idempotency key for mutations
  --wait [<seconds>]   Wait for approval or async task completion
  --no-wait            Exit 16 immediately when approval is required
  --json               Format errors as JSON`,
  files: `Usage: ows files [--json]
       ows files upload <path> [--folder <id>] [--name <name>]
       ows files download <id> [--to <path>]

List Drive files, upload a local file, or download a file's bytes (or editor snapshot JSON).`,
  "files upload": `Usage: ows files upload <path> [--folder <id>] [--name <name>]

Upload a local file to Drive and print the created file metadata as JSON.

Options:
  --folder <id>   Destination folder id (default: My Drive root)
  --name <name>   Override the file name stored in Drive`,
  "files download": `Usage: ows files download <id> [--to <path>]

Download an uploaded file's bytes, or an editor document's snapshot JSON.

Options:
  --to <path>     Destination file path (default: file name in current directory)`,
  sites: `Usage: ows sites push <folder> [--site <id>] [--base <version>] [--upload]
       ows sites publish [<folder>] [--site <id>] [--version <n>] [--wait [<seconds>] | --no-wait]
       ows sites <noun> <verb> [options]

Push a local folder as a Site draft, publish a Site release, or run any sites.* server capability.`,
  "sites push": `Usage: ows sites push [<folder>] [--site <id>] [--base <version>] [--upload]

Upload a local directory (default ".") as the next draft version of a Site.
Saves .open-workspace-site.json in the folder to track the site id, base version, and uploaded media.

Options:
  --site <id>         Site project id (remembered in .open-workspace-site.json after first push)
  --base <version>    Expected current draft version for conflict detection
  --upload            Force sending via a Drive manifest upload even for small drafts`,
  "sites publish": `Usage: ows sites publish [<folder>] [--site <id>] [--version <n>] [--wait [<seconds>] | --no-wait]

Publish the latest draft version (or --version) of a Site as a live release.

Options:
  --site <id>         Site project id (or read from <folder>/.open-workspace-site.json)
  --version <n>       Draft version number to publish
  --wait [<seconds>]  Wait for approval if required
  --no-wait           Exit 16 immediately when approval is required`,
  task: `Usage: ows task <id> [--wait]

Inspect an asynchronous workspace task by id, or wait until it finishes.

Options:
  --wait  Poll every second until the task reaches done, failed, or cancelled`,
  request: `Usage: ows request wait <id> [--wait <seconds>]

Wait for an approval request to be decided and print its final state.
Use "ows workspace request get <id>" to inspect a request without waiting.`,
  events: `Usage: ows events tail [--type <type>] [--interval <seconds>] [--once]

Stream organization events as newline-delimited JSON (requires administrator permissions).

Options:
  --type <type>          Filter by event type (for example files.file.created)
  --interval <seconds>   Polling interval in seconds (default: 2)
  --once                 Print recent events once and exit`,
  skills: `Usage: ows skills [list] [--json]
       ows skills get <name> [--json]

List or read the server's versioned Markdown skills (such as core, sheets, documents).

Options:
  --json  Print machine-readable JSON`,
};

const where = (terminal: Terminal) => join(terminal.configDirectory, "open-workspace", "cli.json");
const setupWhere = (terminal: Terminal) => join(terminal.configDirectory, "open-workspace", "setup.json");

async function loadSetup(terminal: Terminal): Promise<SetupSession | undefined> {
  const text = await readFile(setupWhere(terminal), "utf8").catch(() => undefined);
  return text ? JSON.parse(text) as SetupSession : undefined;
}

async function load(terminal: Terminal): Promise<Stored | undefined> {
  const text = await readFile(where(terminal), "utf8").catch(() => undefined);
  return text ? JSON.parse(text) as Stored : undefined;
}

async function saveSession(file: string, session: Stored | SetupSession) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}`;
  try {
    // Windows ignores POSIX mode bits. Create a private file before writing any cookie or token to it.
    if (process.platform === "win32") {
      const powershell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      await promisify(execFile)(powershell, ["-NoProfile", "-NonInteractive", "-Command", `
        $ErrorActionPreference = 'Stop'
        $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl = [Security.AccessControl.FileSecurity]::new()
        $acl.SetAccessRuleProtection($true, $false)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'Allow'))
        [IO.FileStream]::new($env:OW_SESSION_FILE, 'CreateNew', 'Write', 'None', 4096, 'None', $acl).Dispose()
      `], { windowsHide: true, env: { ...process.env, OW_SESSION_FILE: temporary } });
    }
    await writeFile(temporary, JSON.stringify(session, null, 2), { mode: 0o600, flag: process.platform === "win32" ? "r+" : "wx" });
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}

const form = (values: Record<string, string>) => ({
  method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: new URLSearchParams(values).toString(),
});

async function json(response: Response) {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) as unknown : {};
  } catch {
    throw new CliError(`The server answered ${response.status} with something that is not JSON.`);
  }
}

async function metadataOf(terminal: Terminal, server: string): Promise<Metadata> {
  const response = await terminal.fetch(new URL(routes.oauthMetadata, server)).catch((error: unknown) => {
    const hint = "Check the address (--server or WORKSPACE_SERVER) and that the server is running, then run it again.";
    throw new CliError(`unavailable: ${server} does not answer: ${error instanceof Error ? error.message : String(error)}`, exitCodes.unavailable, {
      hint, body: { code: "unavailable", message: `${server} does not answer.`, hint, retryable: true },
    });
  });
  if (response.status === 404) throw new CliError(`${server} has no accounts to sign in to: a workspace of one's own needs no login.`, exitCodes.unsupported);
  if (!response.ok) throw new CliError(`${server} did not say how to sign in (${response.status}).`);
  return await response.json() as Metadata;
}

/** Takes `--name value` or `--name=value` out of the arguments. */
function argument(args: string[], name: string) {
  const prefix = `${name}=`;
  const at = args.findIndex((entry) => entry === name || entry.startsWith(prefix));
  if (at < 0) return undefined;
  if (args[at].startsWith(prefix)) {
    const value = args[at].slice(prefix.length);
    if (value === "") throw usageError(`${name} needs a value.`);
    args.splice(at, 1);
    return value;
  }
  const value = args[at + 1];
  if (value === undefined || (value.startsWith("--") && value !== "-")) throw usageError(`${name} needs a value.`);
  args.splice(at, 2);
  return value;
}

/** Takes every `--name` out of the arguments, and says whether it was there. */
function flag(args: string[], name: string) {
  let found = false;
  for (let at = args.indexOf(name); at >= 0; at = args.indexOf(name)) {
    args.splice(at, 1);
    found = true;
  }
  return found;
}

const wantsHelp = (args: string[]) => args.includes("--help") || args.includes("-h");

function nothingElse(args: string[], hint?: string) {
  if (args.length) throw usageError(`${args.join(" ")} is not understood here.${hint ? ` ${hint}` : " Run ows --help for usage."}`);
}

function parseServerOrigin(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("scheme");
    return parsed.origin;
  } catch {
    throw usageError(`"${raw}" is not a valid server address. Use an http:// or https:// URL such as http://127.0.0.1:3010.`);
  }
}

async function login(terminal: Terminal, args: string[], defaultServer: string) {
  const server = parseServerOrigin(argument(args, "--server") ?? defaultServer);
  const scope = (argument(args, "--scope") ?? "read write").split(/\s+/).filter(Boolean);
  const unknown = scope.filter((entry) => !SCOPES.has(entry));
  if (unknown.length) throw usageError(`${unknown.join(", ")} is not a scope: choose among read, write and administer.`);
  // Without items the terminal asks for its scopes alone, and may do all they cover for the person who approves;
  // with them, only the acts on the resources they name.
  const details = argument(args, "--authorization-details");
  nothingElse(args, "Run ows login --help for usage.");
  const metadata = await metadataOf(terminal, server);
  // Registered as an app of its own on each server, the way any MCP client or program registers (RFC 7591).
  const previous = await load(terminal);
  let clientId = previous?.server === server ? previous.clientId : undefined;
  if (!clientId) {
    const registered = await terminal.fetch(metadata.registration_endpoint, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Open Workspace CLI", grant_types: [DEVICE_GRANT, "refresh_token"], token_endpoint_auth_method: "none" }),
    });
    const body = await json(registered) as Record<string, unknown>;
    if (!registered.ok) throw new CliError(`The server would not register this terminal: ${String(body.error_description ?? body.error ?? registered.status)}`);
    clientId = String(body.client_id);
  }
  const started = await terminal.fetch(metadata.device_authorization_endpoint,
    form({ client_id: clientId, scope: scope.join(" "), ...(details ? { authorization_details: details } : {}) }));
  const device = await json(started) as Record<string, unknown>;
  if (!started.ok) throw new CliError(`The server would not start signing in: ${String(device.error_description ?? device.error ?? started.status)}`);
  terminal.out(`To sign in, open ${String(device.verification_uri)} and enter the code ${String(device.user_code)}`);
  if (device.verification_uri_complete) terminal.out(`or open ${String(device.verification_uri_complete)}`);
  terminal.out("Waiting for you to confirm it… There you may also trust this terminal for a while, so that what asks you first runs without asking.");

  let interval = Number(device.interval ?? 5) * 1000;
  const until = terminal.now() + Number(device.expires_in ?? 600) * 1000;
  while (terminal.now() < until) {
    await terminal.sleep(interval);
    const polled = await terminal.fetch(metadata.token_endpoint, form({ grant_type: DEVICE_GRANT, client_id: clientId, device_code: String(device.device_code) }));
    const answer = await json(polled) as Record<string, unknown>;
    if (polled.ok) {
      const stored: Stored = {
        server, clientId, accessToken: String(answer.access_token), refreshToken: String(answer.refresh_token),
        expiresAt: terminal.now() + Number(answer.expires_in ?? 3600) * 1000, scope: String(answer.scope ?? scope.join(" ")),
      };
      const organization = await call(terminal, { server, stored }, routes.capability("organization.organization.get"), {}).catch(() => undefined);
      if (organization?.ok) stored.organization = String((organization.body as { name?: string }).name ?? "");
      await saveSession(where(terminal), stored);
      terminal.out(`Signed in to ${server}${stored.organization ? `, in ${stored.organization}` : ""}, to ${stored.scope.split(" ").join(", ")}.`);
      const connection = await connectionOf(terminal, { server, stored });
      if (connection?.trustedUntil) terminal.out(trustLine(connection.trustedUntil));
      return exitCodes.ok;
    }
    if (answer.error === "authorization_pending") continue;
    if (answer.error === "slow_down") {
      interval += 5000;
      continue;
    }
    if (answer.error === "access_denied") throw new CliError("Signing in was declined, or your organization does not let this app in.", exitCodes.forbidden);
    if (answer.error === "expired_token") break;
    throw new CliError(`Signing in failed: ${String(answer.error_description ?? answer.error ?? polled.status)}`);
  }
  throw new CliError("The code ran out before it was confirmed. Run login again.", exitCodes.unauthenticated);
}

/** Trades the refresh token for new tokens; the old refresh token is spent (OAuth 2.1, section 4.3.1). */
async function refresh(terminal: Terminal, stored: Stored) {
  const metadata = await metadataOf(terminal, stored.server);
  const renewed = await terminal.fetch(metadata.token_endpoint, form({ grant_type: "refresh_token", client_id: stored.clientId, refresh_token: stored.refreshToken }));
  const answer = await json(renewed) as Record<string, unknown>;
  if (!renewed.ok) {
    const hint = "Run ows login to sign in again.";
    throw new CliError("unauthenticated: This terminal's access ran out or was taken back.", exitCodes.unauthenticated, {
      hint, body: { code: "unauthenticated", message: "This terminal's access ran out or was taken back.", hint, retryable: false },
    });
  }
  stored.accessToken = String(answer.access_token);
  stored.refreshToken = String(answer.refresh_token);
  stored.expiresAt = terminal.now() + Number(answer.expires_in ?? 3600) * 1000;
  await saveSession(where(terminal), stored);
}

/**
 * One request as the session: with the person's token, renewed once when it ran out, or as the local person. A
 * server that wants a sign-in from someone who has none says so as "not signed in".
 */
async function send(terminal: Terminal, session: Session, path: string, init: { method?: string; body?: RequestInit["body"]; headers?: Record<string, string> } = {}) {
  const { stored } = session;
  const attempt = () => terminal.fetch(new URL(path, session.server), {
    method: init.method ?? "GET", body: init.body,
    headers: {
      "X-Workspace-Client": "cli", ...(stored ? { Authorization: `Bearer ${stored.accessToken}` } : {}),
      ...(!stored && session.setup ? { Cookie: session.setup.cookie, Origin: new URL(session.setup.server).origin } : {}), ...init.headers,
    },
  }).catch((error: unknown) => {
    const hint = "Check the address (WORKSPACE_SERVER or login --server) and that the server runs, then run it again.";
    throw new CliError(`unavailable: ${session.server} does not answer: ${error instanceof Error ? error.message : String(error)}`, exitCodes.unavailable, {
      hint, body: { code: "unavailable", message: `${session.server} does not answer.`, hint, retryable: true },
    });
  });
  if (stored && stored.expiresAt - 30_000 <= terminal.now()) await refresh(terminal, stored);
  let response = await attempt();
  if (response.status === 401 && stored) {
    await refresh(terminal, stored);
    response = await attempt();
  }
  if (response.status === 401 && !stored) {
    throw new CliError(NOT_SIGNED_IN, exitCodes.unauthenticated, { hint: SIGN_IN, body: { code: "unauthenticated", message: "Not signed in.", hint: SIGN_IN, retryable: false } });
  }
  return response;
}

/** A JSON call: GET without input, POST with it. */
async function call(terminal: Terminal, session: Session, path: string, input?: unknown, headers: Record<string, string> = {}) {
  const response = await send(terminal, session, path, input === undefined
    ? { headers: { Accept: "application/json", ...headers } }
    : { method: "POST", body: JSON.stringify(input), headers: { Accept: "application/json", "Content-Type": "application/json", ...headers } });
  return { ok: response.ok, status: response.status, body: await json(response) };
}

/** The connection this terminal signed in with, as the server has it now (identity.connection.get), when it answers. */
interface Connection { app: string; name: string; grant: string; person: { id: string; name: string; email?: string }; workspace: { id: string; name?: string }; scopes: string[]; trustedUntil?: number }
async function connectionOf(terminal: Terminal, session: Session): Promise<Connection | undefined> {
  const answer = await call(terminal, session, routes.capability("identity.connection.get"), {}).catch(() => undefined);
  return answer?.ok ? answer.body as Connection : undefined;
}
const trustLine = (until: number) => `This terminal is trusted until ${new Date(until).toISOString()}: what would ask you first runs without asking, and what is forbidden stays forbidden. Stop trusting it in My agents.`;

/** `status` and `whoami`: where this terminal is signed in, as whom, with what, and until when it is trusted. */
async function status(terminal: Terminal, session: Session, json: boolean) {
  if (!session.stored) {
    if (session.setup) {
      const answer = await call(terminal, session, routes.session);
      const info = answer.ok ? answer.body as Partial<ApiSession> : undefined;
      const principal = info?.principal;
      if (principal?.user) {
        const workspace = principal.workspace;
        if (json) {
          terminal.out(JSON.stringify({
            server: session.server,
            signedIn: true,
            mode: "setup",
            person: { id: principal.user.id, name: principal.user.name, ...(principal.user.email ? { email: principal.user.email } : {}) },
            ...(workspace ? { workspace: { id: workspace.id, ...(workspace.name ? { name: workspace.name } : {}) } } : {}),
            ...(principal.scopes ? { scopes: principal.scopes } : {}),
          }, null, 2));
          return exitCodes.ok;
        }
        terminal.out(`Signed in to ${session.server} as ${principal.user.email ?? principal.user.name ?? "administrator"}${workspace?.name ? `, in ${workspace.name}` : ""}, via setup session.`);
        terminal.out("Run ows login to switch to a regular terminal sign-in, or ows logout to sign out.");
        return exitCodes.ok;
      }
      throw new CliError(`unauthenticated: The setup session at ${session.server} has expired.`, exitCodes.unauthenticated, {
        hint: "Run ows login to sign in.",
        body: { code: "unauthenticated", message: `The setup session at ${session.server} has expired.`, hint: "Run ows login to sign in.", retryable: false },
      });
    }
    if (json) terminal.out(JSON.stringify({ server: session.server, signedIn: false }));
    else terminal.out(`Not signed in to ${session.server}: commands act as the person of a workspace of one's own, or run ows login.`);
    return exitCodes.ok;
  }
  const connection = await run(terminal, session, "identity.connection.get", {}) as Connection;
  if (json) {
    terminal.out(JSON.stringify({ server: session.server, signedIn: true, ...connection }, null, 2));
    return exitCodes.ok;
  }
  terminal.out(`Signed in to ${session.server} as ${connection.person.email ?? connection.person.name}${connection.workspace.name ? `, in ${connection.workspace.name}` : ""}, through ${connection.name}.`);
  terminal.out(`Allowed to: ${connection.scopes.join(", ")}.`);
  terminal.out(connection.trustedUntil ? trustLine(connection.trustedUntil)
    : "Not trusted: acts that cannot be undone or that leave the workspace ask you first. Sign in again to trust this terminal for a while.");
  return exitCodes.ok;
}

async function sessionOf(terminal: Terminal, server: string): Promise<Session> {
  const stored = await load(terminal);
  if (stored) return { server: stored.server, stored };
  const setup = await loadSetup(terminal);
  return setup ? { server: setup.server, setup } : { server };
}

/**
 * `setup <link> --name … --email … --organization …`: opens the set-up link the server printed and makes the first
 * administrator, as the set-up page does (FR1, SET-004); the terminal then works as that administrator until `login`
 * or `logout`. `setup` alone prints the steps of the set-up with their states.
 */
async function setup(terminal: Terminal, args: string[], server: string, json: boolean) {
  const link = args[0] && !args[0].startsWith("--") ? args.shift()! : undefined;
  if (!link && flag(args, "--password-stdin")) {
    nothingElse(args, "Run ows setup --help for usage.");
    // Going on where a set-up stopped: the account is made, and its password is chosen on the session kept (SET-053).
    const kept = await loadSetup(terminal);
    if (!kept) throw usageError("No set-up is kept in this terminal. Give the link the server printed: setup <link> …");
    await choosePassword(terminal, { server: kept.server, setup: kept }, (await terminal.stdin?.() ?? "").replace(/\r?\n$/, ""));
    terminal.out(`The administrator's password is chosen. This terminal works as them at ${kept.server} until ows login or logout.`);
    return exitCodes.ok;
  }
  if (!link) {
    nothingElse(args, "Run ows setup --help for usage.");
    const view = await run(terminal, await sessionOf(terminal, server), setupCapabilities.get.id, {}) as SetupView;
    if (json) { terminal.out(JSON.stringify(view, null, 2)); return exitCodes.ok; }
    for (const step of view.steps) terminal.out(`${step.state.padEnd(10)} ${step.id.padEnd(24)} ${step.title}${step.waitingFor.length ? ` (waits for ${step.waitingFor.join(", ")})` : ""}`);
    terminal.out(view.left ? `${view.left} left. Each step's capabilities are named in admin setup get; "Later" is admin setup step defer --step <id>.` : "Nothing is left.");
    return exitCodes.ok;
  }
  const match = /^(https?:\/\/[^#]+?)\/?#\/setup\/([\w-]{20,100})$/.exec(link);
  if (!match) throw usageError("Give the link the server printed, such as http://127.0.0.1:3010/#/setup/<link>.");
  const origin = parseServerOrigin(match[1]);
  const name = argument(args, "--name"), email = argument(args, "--email"), organization = argument(args, "--organization");
  if (!name || !email || !organization) throw usageError("setup <link> needs --name, --email and --organization.");
  if (!flag(args, "--password-stdin")) throw usageError("Give the password on standard input with --password-stdin: it is never an argument, which other people on the machine could read.");
  const locales = Object.fromEntries((["uiLocale", "formatLocale", "timeZone"] as const).map((field) => [field, argument(args, `--${field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`)]).filter(([, value]) => value));
  nothingElse(args, "Run ows setup --help for usage.");
  const password = (await terminal.stdin?.() ?? "").replace(/\r?\n$/, "");
  const opened = await terminal.fetch(new URL(setupRoutes.begin, origin), {
    method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", Origin: origin, "X-Workspace-Client": "cli" }, body: JSON.stringify({ token: match[2] }),
  }).catch((error: unknown) => { throw new CliError(`unavailable: ${origin} does not answer: ${error instanceof Error ? error.message : String(error)}`, exitCodes.unavailable); });
  if (!opened.ok) {
    const body = await json_(opened);
    throw new CliError(`${opened.status === 404 ? "not_found" : "failed"}: ${(body as { message?: string }).message ?? "The link was not taken."}`, opened.status === 404 ? exitCodes.not_found : exitCodes.failed,
      { hint: "A link works once. Start the server again on its machine for a new one." });
  }
  const cookie = opened.headers.getSetCookie().map((value) => value.split(";")[0]).find((value) => /^(__Host-)?ow_session=./.test(value));
  if (!cookie) throw new CliError("failed: The server started no session for the set-up.", exitCodes.failed);
  const session: Session = { server: origin, setup: { server: origin, cookie } };
  // Kept at once, so that the set-up goes on from this terminal whatever refuses next: the link works only once.
  await saveSession(setupWhere(terminal), session.setup!);
  const made = await run(terminal, session, setupCapabilities.administrator.id, {
    name, email, organization, ...locales,
  });
  await choosePassword(terminal, session, password);
  if (json) terminal.out(JSON.stringify(made, null, 2));
  else terminal.out(`${email} administers ${(made as { organization: { name: string } }).organization.name} at ${origin}. This terminal works as them until ows login or logout; ows setup lists what is left.`);
  return exitCodes.ok;
}
const json_ = (response: Response) => response.json().catch(() => ({}));

/** The administrator's password, as the sign-in page chooses one: a route, so that it is no capability's input. */
async function choosePassword(terminal: Terminal, session: Session, password: string) {
  const chosen = await send(terminal, session, accountPassword, { method: "PUT", body: JSON.stringify({ password }), headers: { "Content-Type": "application/json", Accept: "application/json" } });
  if (chosen.ok) return;
  const body = await json_(chosen) as { message?: string };
  throw new CliError(`invalid_input: ${body.message ?? "The password was not taken."}`, exitCodes.invalid_input,
    { hint: "The account is made and kept in this terminal: choose another password with ows setup --password-stdin." });
}

/**
 * A refusal, with the exit code of its kind (X2), said as `code: message` with what to do next (AGF-019): the server's
 * hint with the capabilities it names as commands, or the command line's own where it knows better, as for a scope
 * the sign-in lacks.
 */
function refused(what: string, status: number, body: unknown) {
  const given = (body ?? {}) as Partial<ErrorBody>;
  const code = given.code && given.code in exitCodes ? given.code
    : status === 401 ? "unauthenticated" : status === 403 ? "forbidden" : status === 404 ? "not_found" : undefined;
  const exitCode = code ? exitCodes[code] : exitCodes.failed;
  const message = given.message ?? `${what} was refused with ${status}.`;
  const scopes = typeof given.detail === "object" && Array.isArray(given.detail.scopes) ? given.detail.scopes.map(String) : [];
  const hint = scopes.length ? `Run ows login --scope "${[...new Set(["read", "write", ...scopes])].join(" ")}" to sign in again with ${scopes.join(" and ")}.`
    : code === "unauthenticated" ? "Run ows login to sign in again."
    : given.hint ? hintFor(given.hint, "cli", given.hintCapabilities) : undefined;
  return new CliError(`${code ?? "failed"}: ${message}`, exitCode, { ...(hint ? { hint } : {}), body: { ...given, code: code ?? "internal", message, ...(hint ? { hint } : {}) } as ErrorBody });
}

async function run(terminal: Terminal, session: Session, id: string, input: unknown, key?: string, command = false) {
  const answer = await call(terminal, session, routes.capability(id), input, key ? { "Idempotency-Key": key } : {}).catch((error: unknown) => {
    // A change that got no answer may have been done: say so, and how to find out without doing it twice.
    if (!(error instanceof CliError) || error.exitCode !== exitCodes.unavailable || !command) throw error;
    const hint = key ? `Run the same command again with --key ${key}: if it took effect, the answer is its result and nothing is done twice.`
      : "Read back what it was to change before running it again.";
    throw new CliError(`unavailable: ${id} got no answer, so whether it took effect is unknown. ${error.message.replace(/^unavailable: /, "")}`, exitCodes.unavailable, {
      hint, body: { code: "unavailable", message: `${id} got no answer, so whether it took effect is unknown.`, hint, retryable: true },
    });
  });
  if (!answer.ok) throw refused(id, answer.status, answer.body);
  return answer.body;
}

/**
 * How a command treats an act its person must approve first (AGP-031, AGP-034): the command line is an app acting
 * for the person, so deleting or sending outside is refused with `approve_yourself` and a request until they decide
 * on the page. A person at the terminal is waited for; a script is not, and is told how to go on.
 */
interface Approval {
  wait: boolean;
  /** The longest wait in milliseconds; the request's own life when absent. */
  within?: number;
  json: boolean;
}

type RequestRef = { id: string; state: string; link: string; expiresAt?: number };
type RequestView = RequestRef & { reason?: string };

/** `--wait [<seconds>]` and `--no-wait`, taken out of the arguments. */
function waitOptions(args: string[]) {
  const no = flag(args, "--no-wait");
  const at = args.findIndex((word) => word === "--wait" || word.startsWith("--wait="));
  if (at < 0) return { given: false, no };
  const inline = args[at].startsWith("--wait=") ? args[at].slice("--wait=".length) : undefined;
  const following = inline === undefined && /^\d+(\.\d+)?$/.test(args[at + 1] ?? "") ? args[at + 1] : undefined;
  args.splice(at, following === undefined ? 1 : 2);
  const text = inline ?? following;
  const seconds = text === undefined ? undefined : Number(text);
  if (seconds !== undefined && !(seconds >= 0)) throw usageError("--wait takes a number of seconds.");
  if (no) throw usageError("--wait and --no-wait cannot both be given.");
  return { given: true, no, ...(seconds !== undefined ? { seconds } : {}) };
}

function approvalOf(terminal: Terminal, options: { given: boolean; no: boolean; seconds?: number }, json: boolean): Approval {
  // Nobody to approve while it waits: a script, an agent, or output read as JSON ends at once unless told to wait.
  const wait = !options.no && (options.given || (Boolean(terminal.interactive) && !json));
  return { wait, json, ...(options.seconds !== undefined ? { within: options.seconds * 1000 } : {}) };
}

/** The request a refusal says the caller must approve themselves, if it is one. */
function toApprove(error: unknown): RequestRef | undefined {
  if (!(error instanceof CliError) || error.exitCode !== exitCodes.forbidden) return undefined;
  const detail = error.body?.detail;
  if (!detail || typeof detail !== "object" || Array.isArray(detail) || detail.resolution !== "approve_yourself") return undefined;
  const request = detail.request as Partial<RequestRef> | undefined;
  return request && typeof request.id === "string" && typeof request.link === "string" ? request as RequestRef : undefined;
}

/** Follows a request until it is decided, it lapses, or the wait given runs out: 1, 2, 4, 8, then every 15 seconds. */
async function decision(terminal: Terminal, session: Session, id: string, until = Infinity) {
  let delay = 1000;
  for (;;) {
    const request = await run(terminal, session, "workspace.request.get", { id }) as RequestView;
    if (request.state !== "waiting") return request;
    const lapses = request.expiresAt ?? Infinity;
    if (terminal.now() >= lapses) return { ...request, state: "lapsed" };
    const end = Math.min(until, lapses);
    if (terminal.now() >= end) return request;
    await terminal.sleep(Math.min(delay, end - terminal.now()));
    delay = Math.min(delay * 2, 15_000);
  }
}

/** A request that ended without approval, as the command's outcome, with the exit code of how it ended. */
function unapproved(request: RequestView, link: string) {
  const body = (message: string): ErrorBody => ({ code: "forbidden", message, detail: { resolution: "approve_yourself", request: { id: request.id, state: request.state, link } }, retryable: false });
  if (request.state === "lapsed") {
    const message = `Request ${request.id} lapsed: nobody decided it within its life, so nothing was done.`;
    const hint = "Run the command again to ask again.";
    return new CliError(`lapsed: ${message}`, exitCodes.lapsed, { hint, body: { ...body(message), hint } });
  }
  const message = request.state === "declined" ? `Request ${request.id} was declined${request.reason ? `: ${request.reason}` : ""}, so nothing was done.`
    : `Request ${request.id} was taken back, so nothing was done.`;
  return new CliError(`declined: ${message}`, exitCodes.declined, { body: body(message) });
}

/**
 * Runs a change that may need its person's approval: on `approve_yourself` with a request, says where to approve it
 * and, when it may, waits for the decision and sends the same call again under the same key, which runs it once.
 */
async function perform(terminal: Terminal, session: Session, id: string, input: unknown, key: string | undefined, approval: Approval) {
  for (;;) {
    let request: RequestRef | undefined;
    try {
      return await run(terminal, session, id, input, key, true);
    } catch (error) {
      request = toApprove(error);
      if (!request) throw error;
      const refusal = error as CliError;
      const link = new URL(request.link, session.server).href;
      if (request.state !== "waiting") {
        if (request.state === "approved") throw error;
        throw unapproved(request, link);
      }
      const again = `run the same command again${key ? ` with --key ${key}` : ""}: it runs once`;
      const said = `You must approve this yourself before it runs: open ${link} (request ${request.id}).`;
      if (!approval.wait) {
        const hint = `Once you approved it, ${again}. ows request wait ${request.id} waits for the decision.`;
        throw new CliError(`${refusal.message}\n${said}`, exitCodes.awaitingApproval, {
          hint, body: { ...refusal.body!, detail: { resolution: "approve_yourself", request: { ...request, link }, ...(key ? { idempotencyKey: key } : {}) }, hint },
        });
      }
      if (!approval.json) {
        terminal.err(refusal.message);
        terminal.err(said);
        terminal.err(`Waiting for your decision. To stop, press Ctrl-C; to go on later, ${again}.`);
      }
      const decided = await decision(terminal, session, request.id, approval.within === undefined ? Infinity : terminal.now() + approval.within);
      if (decided.state === "waiting") {
        const hint = `Once you approved it, ${again}.`;
        const message = `Request ${request.id} still waits for your decision at ${link}.`;
        throw new CliError(`awaiting approval: ${message}`, exitCodes.awaitingApproval, {
          hint, body: { code: "forbidden", message, detail: { resolution: "approve_yourself", request: { ...request, link }, ...(key ? { idempotencyKey: key } : {}) }, hint, retryable: true },
        });
      }
      if (decided.state !== "approved") throw unapproved(decided, link);
      if (!approval.json) terminal.err(`Approved. Running it now.`);
      // Approved: the same call under the same key, which the server runs once.
    }
  }
}

async function catalogOf(terminal: Terminal, session: Session, selection?: { ids: string } | { prefix: string }) {
  const path = selection ? routes.capabilities + "?" + new URLSearchParams(selection) : routes.capabilities;
  // Node 24 can abort in Undici when a proxy closes while the large catalog is still inflating.
  const answer = await call(terminal, session, path, undefined, { "Accept-Encoding": "identity" });
  if (!answer.ok) throw refused("The catalog", answer.status, answer.body);
  // Keep HTTP entries for explicit invocations. The server's channel check returns unsupported (exit 9).
  return (answer.body as CatalogEntry[]).filter((entry) => entry.channels.includes("http"));
}

const offeredToCli = (entry: CatalogEntry) => entry.channels.includes("cli");

const print = (terminal: Terminal, value: unknown) => terminal.out(JSON.stringify(value, null, 2));

const scalar = (value: unknown) => value === null || ["string", "number", "boolean"].includes(typeof value);

/** A table for people: the plain fields of a list's entries as columns, or an object's plain fields as lines. */
function table(terminal: Terminal, value: unknown) {
  if (Array.isArray(value) && value.every((row) => row && typeof row === "object" && !Array.isArray(row))) {
    if (!value.length) return terminal.out("(none)");
    const columns = Object.keys(value[0] as object).filter((key) => scalar((value[0] as Record<string, unknown>)[key])).slice(0, 6);
    const cells = [columns, ...value.map((row) => columns.map((column) => String((row as Record<string, unknown>)[column] ?? "")))];
    const widths = columns.map((_, at) => Math.max(...cells.map((line) => line[at].length)));
    for (const line of cells) terminal.out(line.map((cell, at) => cell.padEnd(widths[at])).join("  ").trimEnd());
    return;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value).filter((key) => scalar((value as Record<string, unknown>)[key]));
    const width = Math.max(0, ...keys.map((key) => key.length));
    for (const key of keys) terminal.out(`${key.padEnd(width)}  ${String((value as Record<string, unknown>)[key])}`);
    return;
  }
  print(terminal, value);
}

const types = (schema: Schema | undefined) => {
  const type = schema?.type;
  return new Set(Array.isArray(type) ? type.map(String) : type ? [String(type)] : []);
};

/** One flag's text as the value the field's schema asks for. */
function convert(name: string, text: string, schema: Schema | undefined): unknown {
  const kinds = types(schema);
  if (kinds.has("null") && text === "null") return null;
  if (kinds.has("integer") || kinds.has("number")) {
    const number = Number(text);
    if (text.trim() === "" || Number.isNaN(number) || (kinds.has("integer") && !Number.isInteger(number) && !kinds.has("number"))) {
      throw usageError(`--${name} takes a number, not ${text}.`);
    }
    return number;
  }
  if (kinds.has("boolean")) {
    if (text === "true" || text === "false") return text === "true";
    throw usageError(`--${name} is true or false, not ${text}.`);
  }
  if (kinds.has("object") || (kinds.has("array") && text.trim().startsWith("["))) {
    try {
      return JSON.parse(text);
    } catch {
      throw usageError(`--${name} takes JSON.`);
    }
  }
  if (Array.isArray(schema?.enum) && schema.enum.length && schema.enum.every((entry) => typeof entry === "number")) return Number(text);
  return text;
}

const camel = (name: string) => name.replace(/-([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());
const kebab = (name: string) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

/** Reads a capability's input from the words and flags after its name, by its input schema. */
async function inputOf(terminal: Terminal, entry: CatalogEntry, args: string[]) {
  const schema = entry.input ?? {};
  const properties = (schema.properties ?? {}) as Record<string, Schema>;
  const known = Object.keys(properties);
  const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
  let input: Record<string, unknown> = {};

  const data = argument(args, "--data");
  const file = argument(args, "--input");
  if (data !== undefined || file !== undefined) {
    const text = data ?? (file === "-" ? await terminal.stdin?.() ?? "" : await readFile(file!, "utf8").catch(() => {
      throw usageError(`${file} cannot be read.`);
    }));
    let given: unknown;
    try {
      given = JSON.parse(text);
    } catch {
      throw usageError("The input is not JSON. Write it as an object, such as '{\"name\":\"Plans\"}'.");
    }
    if (!given || typeof given !== "object" || Array.isArray(given)) throw usageError("The input is a JSON object.");
    input = { ...given as Record<string, unknown> };
  }

  const words: string[] = [];
  for (let at = 0; at < args.length; at++) {
    const word = args[at];
    if (!word.startsWith("--")) {
      words.push(word);
      continue;
    }
    let [name, value] = word.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
    let negated = false;
    if (value === undefined && name.startsWith("no-") && !known.includes(name) && known.includes(camel(name.slice(3)))) {
      name = name.slice(3);
      negated = true;
    }
    const field = known.includes(name) ? name : camel(name);
    const property = properties[field];
    if (known.length && !property) {
      throw usageError(`${entry.id} has no field ${name}. It takes: ${known.map((key) => `--${kebab(key)}`).join(", ")}.`);
    }
    if (types(property).has("boolean") && value === undefined && (negated || args[at + 1] === undefined || args[at + 1].startsWith("--") || !["true", "false"].includes(args[at + 1]))) {
      input[field] = !negated;
      continue;
    }
    if (value === undefined) {
      value = args[at + 1];
      if (value === undefined) throw usageError(`--${name} needs a value.`);
      at++;
    }
    const converted = types(property).has("array") && !value.trim().startsWith("[")
      ? value.split(",").map((item) => convert(name, item, property?.items as Schema | undefined))
      : convert(name, value, property);
    // A field that takes a list collects a flag given more than once.
    input[field] = types(property).has("array") && Array.isArray(input[field]) && Array.isArray(converted) ? [...input[field] as unknown[], ...converted] : converted;
  }

  // Plain values fill the required fields that are still empty, in the order the schema lists them.
  const open = required.filter((field) => input[field] === undefined);
  if (words.length > open.length) throw usageError(`${entry.id} takes ${open.length ? `${open.length} plain value${open.length > 1 ? "s" : ""} (${open.join(", ")})` : "no plain values"}; name the others with flags.`);
  words.forEach((word, at) => { input[open[at]] = convert(open[at], word, properties[open[at]]); });
  return input;
}

// This search defines the last file id as its cursor. Other lists can use opaque cursors or an input named all.
function canPage(entry: CatalogEntry) {
  const fields = (entry.input?.properties ?? {}) as Record<string, Schema>;
  return entry.kind === "query" && entry.id === "drive.admin.file.search" && !fields.all
    && types(fields.after).has("string") && types(fields.limit).has("integer");
}

async function allFiles(terminal: Terminal, session: Session, id: string, input: Record<string, unknown>) {
  const files: unknown[] = [];
  const cursors = new Set([input.after]);
  let after = input.after;
  for (;;) {
    const page = await run(terminal, session, id, { ...input, after });
    if (!Array.isArray(page)) throw new CliError("Expected a list of files from " + id);
    files.push(...page);
    if (!page.length || (typeof input.limit === "number" && page.length < input.limit)) return files;
    after = page.at(-1)?.id;
    if (typeof after !== "string" || !after || cursors.has(after)) throw new CliError("The file search returned a missing or repeated cursor.");
    cursors.add(after);
  }
}

function describe(terminal: Terminal, entry: CatalogEntry) {
  const properties = (entry.input?.properties ?? {}) as Record<string, Schema>;
  const required = new Set(Array.isArray(entry.input?.required) ? entry.input.required.map(String) : []);
  terminal.out(`${entry.id.split(".").join(" ")}   (${entry.id}, a ${entry.kind}${entry.execution === "task" ? " that runs as a task" : ""})`);
  terminal.out("");
  terminal.out(entry.description);
  if (entry.availability.state !== "ready") terminal.out(`\nNot ready here: ${entry.availability.reason ?? entry.availability.state}`);
  if (canPage(entry)) terminal.out("  --all  Follow the last file id until the search ends. --limit sets each page size.");
  const names = Object.keys(properties);
  if (!names.length) return;
  terminal.out("");
  for (const name of names) {
    const property = properties[name];
    const kind = [...types(property)].join(" or ") || (Array.isArray(property.enum) ? property.enum.map(String).join(" | ") : "any");
    terminal.out(`  --${kebab(name)} <${kind}>${required.has(name) ? "  required" : ""}${property.description ? `  ${String(property.description)}` : ""}`);
  }
}

async function follow(terminal: Terminal, session: Session, id: string) {
  for (;;) {
    const task = await run(terminal, session, "workspace.task.get", { id }) as { state: string };
    if (["done", "failed", "cancelled"].includes(task.state)) return task;
    await terminal.sleep(1000);
  }
}

/** A capability called by its command: `drive folder create --name Plans`. */
async function generated(terminal: Terminal, session: Session, words: string[], args: string[], json: boolean) {
  // Later words may be positional data. Never put their values in a catalog URL.
  const prefix = words.slice(0, 2).join(".");
  const catalog = await catalogOf(terminal, session, { prefix });
  const ids = new Map(catalog.map((entry) => [entry.id, entry]));
  // The longest run of words that names a capability: ids have three parts or more.
  let entry: CatalogEntry | undefined;
  let used = 0;
  for (let length = words.length; length >= 2 && !entry; length--) {
    entry = ids.get(words.slice(0, length).join("."));
    if (entry) used = length;
  }
  if (!entry) {
    if (wantsHelp(args)) {
      const prefix = words.join(".");
      const matching = catalog.filter(offeredToCli).filter((candidate) => candidate.id.startsWith(`${prefix}.`));
      if (matching.length) {
        terminal.out(`Commands of ${words.join(" ")}:`);
        const width = Math.max(24, ...matching.map((candidate) => candidate.id.length));
        for (const candidate of matching) {
          const summary = candidate.description.split(/\r?\n/, 1)[0] ?? "";
          terminal.out(`  ${candidate.id.split(".").join(" ").padEnd(width)}  ${summary}`);
        }
        terminal.out("");
        terminal.out(`Run "ows <command> --help" for options.`);
        return exitCodes.ok;
      }
    }
    const near = catalog.filter(offeredToCli).filter((candidate) => candidate.id.startsWith(`${words[0]}.`)).map((candidate) => `  ${candidate.id.split(".").join(" ")}`);
    throw usageError(`${words.join(" ")} is not a command.${near.length ? `\n\nThe commands of ${words[0]}:\n${near.join("\n")}` : `\n\n${usage}`}`);
  }
  const rest = [...words.slice(used), ...args];
  if (flag(rest, "--help") || flag(rest, "-h")) {
    if (!offeredToCli(entry)) {
      throw refused(entry.id, 400, { code: "unsupported", message: entry.leftOut?.cli ?? `${entry.id} is not offered over cli.` });
    }
    describe(terminal, entry);
    return exitCodes.ok;
  }
  // A change always goes with a key, so that one whose answer was lost can be sent again without doing it twice.
  const command = entry.kind === "command";
  const key = argument(rest, "--key") ?? (command && !entry.oneTimeResult ? `cli-${randomUUID()}` : undefined);
  const asTable = flag(rest, "--table");
  const all = canPage(entry) && flag(rest, "--all");
  const waiting = waitOptions(rest);
  const input = await inputOf(terminal, entry, rest);
  let answer: unknown;
  if (command) answer = await perform(terminal, session, entry.id, input, key, approvalOf(terminal, waiting, json));
  else if (all) answer = await allFiles(terminal, session, entry.id, input);
  else answer = await run(terminal, session, entry.id, input, key);
  let code: number = exitCodes.ok;
  if (waiting.given && entry.execution === "task" && answer && typeof answer === "object" && "id" in answer && "state" in answer) {
    answer = await follow(terminal, session, String((answer as { id: string }).id));
    if ((answer as { state: string }).state !== "done") code = exitCodes.taskFailed;
  }
  if (asTable) table(terminal, answer);
  else print(terminal, answer);
  return code;
}

const mediaTypes: Record<string, string> = {
  ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".json": "application/json", ".html": "text/html",
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".svg": "image/svg+xml", ".webp": "image/webp",
  ".avif": "image/avif", ".ico": "image/x-icon", ".webm": "video/webm", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".mp4": "video/mp4", ".zip": "application/zip", ".eml": "message/rfc822",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

async function uploadBytes(terminal: Terminal, session: Session, name: string, mediaType: string, bytes: Buffer, folder?: string) {
  const made = await call(terminal, session, routes.files, { kind: "upload", name, parentId: folder ?? null, mediaType, size: bytes.byteLength });
  if (!made.ok) throw refused(`Uploading ${name}`, made.status, made.body);
  const id = (made.body as { id: string }).id;
  const stored = await send(terminal, session, routes.fileBytes(id), { method: "PUT", body: new Uint8Array(bytes), headers: { "Content-Type": "application/octet-stream", Accept: "application/json" } });
  const body = await json(stored);
  if (!stored.ok) throw refused(`Uploading ${name}`, stored.status, body);
  return { id, body };
}

async function files(terminal: Terminal, session: Session, args: string[], asJson: boolean) {
  const sub = args[0] && !args[0].startsWith("-") ? args.shift() : undefined;
  const asTable = !asJson;
  if (sub === undefined) {
    nothingElse(args, "Run ows files --help for usage.");
    const list = await run(terminal, session, "drive.file.list", {}) as { id: string; name: string; kind: string }[];
    if (asTable) for (const file of list) terminal.out(`${file.id}  ${file.kind.padEnd(8)} ${file.name}`);
    else print(terminal, list);
    return exitCodes.ok;
  }
  if (sub === "upload") {
    const folder = argument(args, "--folder");
    const named = argument(args, "--name");
    const path = args.find((entry) => !entry.startsWith("-"));
    if (path !== undefined) args.splice(args.indexOf(path), 1);
    nothingElse(args, "Run ows files upload --help for usage.");
    if (!path) throw usageError("Name the file to upload.");
    const bytes = await readFile(path).catch(() => {
      throw new CliError(`${path} cannot be read.`, exitCodes.not_found);
    });
    const name = named ?? basename(path);
    const mediaType = mediaTypes[extname(path).toLowerCase()] ?? "application/octet-stream";
    print(terminal, (await uploadBytes(terminal, session, name, mediaType, bytes, folder)).body);
    return exitCodes.ok;
  }
  if (sub === "download") {
    const to = argument(args, "--to");
    const id = args.find((entry) => !entry.startsWith("-"));
    if (id !== undefined) args.splice(args.indexOf(id), 1);
    nothingElse(args, "Run ows files download --help for usage.");
    if (!id) throw usageError("Name the file to download, by the id files gives.");
    const entry = await call(terminal, session, routes.file(id));
    if (!entry.ok) throw refused(`Downloading ${id}`, entry.status, entry.body);
    const { name } = entry.body as { name: string };
    const content = await send(terminal, session, routes.fileContent(id));
    if (!content.ok) throw refused(`Downloading ${name}`, content.status, await json(content));
    // An upload comes back as its bytes; an editor's file as its snapshot, the JSON the editor saves.
    const snapshot = content.headers.get(CONTENT_KIND) === "snapshot";
    const target = to ?? join(terminal.cwd ?? process.cwd(), snapshot && !name.endsWith(".json") ? `${name}.json` : name);
    await writeFile(target, new Uint8Array(await content.arrayBuffer()));
    terminal.out(`Saved ${name} to ${target}.`);
    return exitCodes.ok;
  }
  throw usageError(`files ${sub} is not a command: files, files upload or files download.`);
}

/** What `sites push` keeps in a folder it sent: the Site and the draft version it made, the base of the next push. */
const SITE_RECORD = ".open-workspace-site.json";
type MediaRecord = { sha256: string; id: string; revision?: number };
type SiteRecord = { site: string; version: number; server?: string; workspace?: string; media?: Record<string, MediaRecord> };
type SiteInput = { path: string; content: string; encoding?: "base64" } | { path: string; driveFile: string; sha256: string };
/** Files a Site's folder holds that are never sent: the record above, and what tools and editors leave there. */
const unsent = (path: string) => path.split(/[\\/]/).some((part) => part.startsWith(".") || part === "node_modules");
const textual = new Set([".html", ".htm", ".css", ".js", ".mjs", ".json", ".txt", ".md", ".svg", ".xml", ".csv", ".map"]);

/**
 * A Site from a terminal (docs/design/sites.md, section 2): `push` reads a folder and sends it as the draft, based on
 * the version it last made from this folder, so that a change made elsewhere since is a conflict and not lost; `publish`
 * publishes, where the organization lets programs publish. Both are sites.draft.update and sites.release.publish.
 */
async function sites(terminal: Terminal, session: Session, args: string[], json: boolean) {
  const sub = args.shift();
  const waiting = waitOptions(args);
  const named = argument(args, "--site");
  const base = sub === "push" ? argument(args, "--base") : undefined;
  const version = sub === "publish" ? argument(args, "--version") : undefined;
  const upload = sub === "push" ? flag(args, "--upload") : false;
  const folderArg = args.find((entry) => !entry.startsWith("-"));
  if (folderArg !== undefined) args.splice(args.indexOf(folderArg), 1);
  nothingElse(args, `Run ows sites ${sub} --help for usage.`);
  const folder = folderArg ?? (sub === "publish" ? undefined : ".");
  if (base !== undefined && (!/^\d+$/.test(base) || !Number.isSafeInteger(Number(base)))) throw usageError("--base takes a non-negative version number.");
  if (version !== undefined && (!/^\d+$/.test(version) || Number(version) < 1)) throw usageError("--version takes a positive version number.");
  const record = folder ? await readFile(join(folder, SITE_RECORD), "utf8").then((text) => JSON.parse(text) as SiteRecord, () => undefined) : undefined;
  const site = named ?? record?.site;
  if (!site) throw usageError(`Name the Site with --site <id>; sites project list gives the ids.${folder ? ` After a push, ${SITE_RECORD} in the folder remembers it.` : ""}`);
  if (sub === "publish") {
    // Publishing reaches beyond the workspace, so its person may be asked first.
    const answer = await perform(terminal, session, "sites.release.publish", { site, ...(version ? { version: Number(version) } : {}) }, `cli-${randomUUID()}`, approvalOf(terminal, waiting, json)) as { release: { number: number; version: number }; url: string };
    terminal.out(`Published version ${answer.release.version} of the draft as release ${answer.release.number}: ${answer.url}`);
    return exitCodes.ok;
  }
  const root = folder!;
  if (!(await stat(root).catch(() => undefined))?.isDirectory()) throw new CliError(`${root} is not a folder.`, exitCodes.not_found);
  const paths = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile()).map((entry) => relative(root, join(entry.parentPath, entry.name))).filter((path) => !unsent(path)).sort();
  if (!paths.length) throw usageError(`${root} has no files to send.`);
  const current = (await run(terminal, session, "sites.project.get", { site }) as { version: number }).version;
  const workspace = session.stored?.organization;
  const sameSite = record?.site === site && (!record.server || record.server === session.server && record.workspace === workspace);
  const baseVersion = base !== undefined ? Number(base) : sameSite ? record.version : current;
  if (current !== baseVersion) throw new CliError(`The draft changed since version ${baseVersion}: it is at version ${current} now.`, exitCodes.conflict);

  const files: SiteInput[] = [];
  const media: Record<string, MediaRecord> = Object.create(null);
  for (const localPath of paths) {
    const path = localPath.split(sep).join("/");
    const bytes = await readFile(join(root, localPath));
    const extension = extname(path).toLowerCase();
    const type = mediaTypes[extension] ?? "";
    if (/^(image|audio|video)\//.test(type)) {
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const previous = sameSite && record.server ? record.media?.[path] : undefined;
      let remote = previous?.sha256 === sha256 ? previous : undefined;
      if (remote) {
        const entry = await call(terminal, session, routes.file(remote.id));
        const file = entry.body as { savedAt?: number; createdAt?: number; trashedAt?: number };
        if (!entry.ok && entry.status !== 404 && entry.status !== 403) throw refused("Reading the previous Drive upload", entry.status, entry.body);
        if (!entry.ok || file.trashedAt || (file.savedAt ?? file.createdAt) !== remote.revision) remote = undefined;
      }
      if (!remote) {
        const uploaded = await uploadBytes(terminal, session, basename(path), type, bytes);
        const file = uploaded.body as { savedAt?: number; createdAt?: number };
        remote = { sha256, id: uploaded.id, revision: file.savedAt ?? file.createdAt };
      }
      media[path] = remote;
      files.push({ path, driveFile: remote.id, sha256 });
    } else {
      const text = textual.has(extension);
      files.push({ path, content: bytes.toString(text ? "utf8" : "base64"), ...(text ? {} : { encoding: "base64" as const }) });
    }
  }
  const input = { site, baseVersion, files };
  let result;
  if (!upload && Buffer.byteLength(JSON.stringify(input)) < 1024 * 1024) {
    const reply = await call(terminal, session, routes.capability("sites.draft.update"), input, { "Idempotency-Key": `cli-${randomUUID()}` });
    if (reply.ok) result = reply.body;
    else if (reply.status !== 413 && !(reply.status === 400 && String((reply.body as { message?: string })?.message).startsWith("Inline drafts accept up to "))) {
      throw refused("sites.draft.update", reply.status, reply.body);
    }
  }
  if (!result) {
    const bytes = Buffer.from(files.map((file) => JSON.stringify(file)).join("\n"));
    const manifest = await uploadBytes(terminal, session, `site-${site}-draft.ndjson`, "application/x-ndjson", bytes);
    try { result = await run(terminal, session, "sites.draft.update", { site, baseVersion, upload: manifest.id }, `cli-${randomUUID()}`, true); }
    finally {
      // The draft stores the submitted version. Its temporary transport file can be recovered from Drive's Trash.
      await run(terminal, session, "drive.file.trash", { id: manifest.id }).catch(() => terminal.err(`The temporary draft upload remains in Drive: ${manifest.id}`));
    }
  }
  const answer = result as { version: number; preview: string };
  const temporary = join(root, `${SITE_RECORD}.${randomUUID()}`);
  try {
    await writeFile(temporary, `${JSON.stringify({ site, version: answer.version, server: session.server, workspace, media }, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await rename(temporary, join(root, SITE_RECORD));
  } finally { await rm(temporary, { force: true }); }
  terminal.out(`Sent ${files.length} file${files.length === 1 ? "" : "s"} as version ${answer.version} of the draft. Preview: ${answer.preview}`);
  return exitCodes.ok;
}

/**
 * The skills the server gives agents, written for its version (AGF-018, AGT-13): `skills list`, and `skills get <name>`
 * printing the skill with its capabilities named as commands. They come from the server, so an agent never follows
 * guidance for another version.
 */
async function skills(terminal: Terminal, session: Session, args: string[], asJson: boolean) {
  const sub = args.shift();
  if (sub === "list" || sub === undefined) {
    nothingElse(args, "Run ows skills --help for usage.");
    const listed = await run(terminal, session, "workspace.skills.list", {}) as { name: string; description: string; version: string }[];
    if (asJson) print(terminal, listed);
    else {
      // One column for the names, as wide as the longest: the administrators' runbooks have long names.
      const width = Math.max(12, ...listed.map((skill) => skill.name.length));
      for (const skill of listed) terminal.out(`${skill.name.padEnd(width)} ${skill.description}`);
    }
    return exitCodes.ok;
  }
  if (sub === "get") {
    const name = args.find((entry) => !entry.startsWith("-"));
    if (name !== undefined) args.splice(args.indexOf(name), 1);
    nothingElse(args, "Run ows skills --help for usage.");
    if (!name) throw usageError("Name the skill, such as: skills get core. skills list names them.");
    const skill = await run(terminal, session, "workspace.skills.get", { name, format: "cli" }) as { name: string; version: string; text: string };
    if (asJson) print(terminal, skill);
    else terminal.out(skill.text.trimEnd());
    return exitCodes.ok;
  }
  throw usageError(`skills ${sub} is not a command: skills list or skills get <name>.`);
}

/** The organization's events as they happen: what the subscriptions of X1 will carry, read here from the outbox. */
async function events(terminal: Terminal, session: Session, args: string[]) {
  if (args.shift() !== "tail") throw usageError("events tail is the command.");
  const type = argument(args, "--type");
  const interval = Number(argument(args, "--interval") ?? 2) * 1000;
  if (!(interval > 0)) throw usageError("--interval is a number of seconds.");
  const once = flag(args, "--once");
  nothingElse(args, "Run ows events --help for usage.");
  type Event = { id: string };
  const list = async (limit: number) => run(terminal, session, "admin.event.list", { ...(type ? { type } : {}), limit }) as Promise<Event[]>;
  let latest = await list(20);
  for (const event of [...latest].reverse()) terminal.out(JSON.stringify(event));
  let seen = latest[0]?.id;
  while (!once) {
    await terminal.sleep(interval);
    latest = await list(100);
    // Newest first: what came since the last one shown.
    const until = seen === undefined ? latest.length : latest.findIndex((event) => event.id === seen);
    const fresh = latest.slice(0, until < 0 ? latest.length : until).reverse();
    for (const event of fresh) terminal.out(JSON.stringify(event));
    if (latest[0]) seen = latest[0].id;
  }
  return exitCodes.ok;
}

export async function main(argv: string[], terminal: Terminal, env: Record<string, string | undefined> = {}): Promise<number> {
  const args = [...argv];
  // Support `--json` in any position (including before the command) and deduplicate repeated `--json` flags.
  let leadingJson = false;
  while (args[0] === "--json") { args.shift(); leadingJson = true; }
  const command = args.shift();
  const jsonErrors = flag(args, "--json") || leadingJson;
  const server = env.WORKSPACE_SERVER ?? "http://127.0.0.1:3010";
  try {
    if (command === "help" && args.length > 0 && !["help", "--help", "-h"].includes(args[0]!)) {
      return await main([...args, "--help"], terminal, env);
    }
    if (command === "--version" || command === "-v" || (command === "version" && args.length === 0)) {
      const ver = cliVersion();
      if (jsonErrors) terminal.out(JSON.stringify({ name: "ows", version: ver }));
      else terminal.out(`ows ${ver}`);
      return exitCodes.ok;
    }
    // `sites push` and `sites publish`; the other sites commands are its capabilities, as every module's are.
    if (command === "sites" && (args[0] === "push" || args[0] === "publish")) {
      if (wantsHelp(args)) {
        terminal.out(commandHelp[`sites ${args[0]}`] ?? commandHelp.sites);
        return exitCodes.ok;
      }
      return await sites(terminal, await sessionOf(terminal, server), args, jsonErrors);
    }
    if (command === "sites" && args.length > 0 && wantsHelp(args) && args.every((entry) => entry === "--help" || entry === "-h")) {
      terminal.out(commandHelp.sites);
      return exitCodes.ok;
    }
    // Backing up and restoring, on the server's machine and over its data rather than its API (EN3, operations.ts).
    if (command === "backup" || command === "restore") return await (await import("./operations.ts")).operations(command, args, terminal, env);
    // Single-machine host lifecycle commands: install, upgrade pre-check, license set, firewall rules, local HTTPS (BP41, host.ts).
    if (command === "install" || command === "upgrade" || command === "license" || command === "firewall" || command === "https") {
      return await (await import("./host.ts")).hostCommand(command, args, terminal, env, jsonErrors);
    }
    switch (command) {
      case "login":
        if (wantsHelp(args)) { terminal.out(commandHelp.login); return exitCodes.ok; }
        await rm(setupWhere(terminal), { force: true });
        return await login(terminal, args, server);
      case "setup":
        if (wantsHelp(args)) { terminal.out(commandHelp.setup); return exitCodes.ok; }
        return await setup(terminal, args, server, jsonErrors);
      case "logout": {
        if (wantsHelp(args)) { terminal.out(commandHelp.logout); return exitCodes.ok; }
        nothingElse(args, "Run ows logout --help for usage.");
        const stored = await load(terminal);
        const kept = await loadSetup(terminal);
        if (kept) {
          await terminal.fetch(new URL(routes.signOut, kept.server), {
            method: "POST",
            headers: { Cookie: kept.cookie, Origin: new URL(kept.server).origin, "X-Workspace-Client": "cli" },
          }).catch(() => undefined);
        }
        await rm(setupWhere(terminal), { force: true });
        if (!stored) {
          terminal.out(kept ? `Signed out of ${kept.server}.` : "Not signed in.");
          return exitCodes.ok;
        }
        // Revoking the refresh token ends the grant's tokens with it (RFC 7009).
        const metadata = await metadataOf(terminal, stored.server).catch(() => undefined);
        if (metadata?.revocation_endpoint) {
          await terminal.fetch(metadata.revocation_endpoint, form({ client_id: stored.clientId, token: stored.refreshToken, token_type_hint: "refresh_token" })).catch(() => undefined);
        }
        await rm(where(terminal), { force: true });
        terminal.out(`Signed out of ${stored.server}.`);
        return exitCodes.ok;
      }
      case "status":
      case "whoami":
        if (wantsHelp(args)) { terminal.out(commandHelp[command]); return exitCodes.ok; }
        nothingElse(args, `Run ows ${command} --help for usage.`);
        return await status(terminal, await sessionOf(terminal, server), jsonErrors);
      case "agent": {
        if (wantsHelp(args)) { terminal.out(commandHelp.agent); return exitCodes.ok; }
        const tool = args.shift();
        const given = args.shift();
        nothingElse(args, "Run ows agent --help for usage.");
        let input: unknown = {};
        if (given !== undefined) {
          const text = given === "-" ? await terminal.stdin?.() ?? "" : given;
          try {
            input = JSON.parse(text);
          } catch {
            throw usageError("Provide a JSON object or - for standard input.");
          }
        }
        const session = await sessionOf(terminal, server);
        const answer = await call(terminal, session, routes.capabilities, tool ? { tool, arguments: input } : {});
        if (!answer.ok) throw refused(tool ?? "Agent tools", answer.status, answer.body);
        terminal.out(JSON.stringify(answer.body));
        return exitCodes.ok;
      }
      case "capabilities": {
        if (wantsHelp(args)) { terminal.out(commandHelp.capabilities); return exitCodes.ok; }
        nothingElse(args, "Run ows capabilities --help for usage.");
        const catalog = (await catalogOf(terminal, await sessionOf(terminal, server))).filter(offeredToCli);
        if (jsonErrors) {
          print(terminal, catalog);
          return exitCodes.ok;
        }
        for (const entry of catalog) {
          terminal.out(`${entry.id.padEnd(36)} ${entry.kind.padEnd(8)} ${entry.availability.state === "ready" ? "ready" : `${entry.availability.state}: ${entry.availability.reason ?? ""}`}`);
        }
        return exitCodes.ok;
      }
      case "call": {
        if (wantsHelp(args)) { terminal.out(commandHelp.call); return exitCodes.ok; }
        const named = argument(args, "--key");
        const waiting = waitOptions(args);
        const id = args.shift();
        if (!id || id.startsWith("--")) throw usageError("Name the capability to call, such as drive.file.list.");
        const given = args.shift();
        if (given !== undefined && given.startsWith("--")) throw usageError(`${given} is not understood here. Run ows call --help for usage.`);
        nothingElse(args, "Run ows call --help for usage.");
        let input: unknown = {};
        if (given !== undefined) {
          const text = given === "-" ? await terminal.stdin?.() ?? "" : given;
          try {
            input = JSON.parse(text);
          } catch {
            throw usageError("The input is not JSON. Write it as an object, such as '{\"name\":\"Plans\"}'.");
          }
        }
        const session = await sessionOf(terminal, server);
        // A change goes with a key of its own, as its command does, so that an approval it needs lets it run once.
        const entry = named || !CAPABILITY_ID.test(id) ? undefined : (await catalogOf(terminal, session, { ids: id })).find((candidate) => candidate.id === id);
        const change = Boolean(named) || entry?.kind === "command";
        const key = named ?? (entry?.kind === "command" && !entry.oneTimeResult ? `cli-${randomUUID()}` : undefined);
        print(terminal, change ? await perform(terminal, session, id, input, key, approvalOf(terminal, waiting, jsonErrors)) : await run(terminal, session, id, input, key));
        return exitCodes.ok;
      }
      case "files":
        if (wantsHelp(args)) {
          const sub = args[0] && !args[0].startsWith("-") ? args[0] : undefined;
          terminal.out(sub && commandHelp[`files ${sub}`] ? commandHelp[`files ${sub}`] : commandHelp.files);
          return exitCodes.ok;
        }
        return await files(terminal, await sessionOf(terminal, server), args, jsonErrors);
      case "events":
        if (wantsHelp(args)) { terminal.out(commandHelp.events); return exitCodes.ok; }
        return await events(terminal, await sessionOf(terminal, server), args);
      case "skills":
        if (wantsHelp(args)) { terminal.out(commandHelp.skills); return exitCodes.ok; }
        return await skills(terminal, await sessionOf(terminal, server), args, jsonErrors);
      case "task": {
        if (wantsHelp(args)) { terminal.out(commandHelp.task); return exitCodes.ok; }
        const waitTask = flag(args, "--wait");
        const id = args.find((entry) => !entry.startsWith("-"));
        if (id !== undefined) args.splice(args.indexOf(id), 1);
        nothingElse(args, "Run ows task --help for usage.");
        if (!id) throw usageError("Name the task, by the id a call answered with.");
        const session = await sessionOf(terminal, server);
        const task = waitTask ? await follow(terminal, session, id) : await run(terminal, session, "workspace.task.get", { id }) as { state: string };
        print(terminal, task);
        return ["failed", "cancelled"].includes((task as { state: string }).state) ? exitCodes.taskFailed : exitCodes.ok;
      }
      case "request": {
        if (wantsHelp(args)) { terminal.out(commandHelp.request); return exitCodes.ok; }
        if (args.shift() !== "wait") throw usageError("request wait <id> is the command; workspace request get <id> says where one stands.");
        const waiting = waitOptions(args);
        const id = args.find((entry) => !entry.startsWith("-"));
        if (id !== undefined) args.splice(args.indexOf(id), 1);
        nothingElse(args, "Run ows request --help for usage.");
        if (!id) throw usageError("Name the request, by the id the refusal gave.");
        const session = await sessionOf(terminal, server);
        const decided = await decision(terminal, session, id, waiting.seconds === undefined ? Infinity : terminal.now() + waiting.seconds * 1000);
        print(terminal, decided);
        if (decided.state === "approved") return exitCodes.ok;
        if (decided.state === "waiting") return exitCodes.awaitingApproval;
        return decided.state === "lapsed" ? exitCodes.lapsed : exitCodes.declined;
      }
      case undefined:
      case "help":
      case "--help":
      case "-h":
        terminal.out(usage);
        return exitCodes.ok;
      default: {
        if (command.startsWith("-")) throw usageError(`${command} is not a command.\n\n${usage}`);
        // The words up to the first flag name a capability: drive folder create --name Plans.
        const words = [command];
        while (args.length && !args[0].startsWith("--") && args[0] !== "-h") words.push(args.shift()!);
        return await generated(terminal, await sessionOf(terminal, server), words, args, jsonErrors);
      }
    }
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    if (jsonErrors) terminal.err(JSON.stringify(error.body ?? { code: error.exitCode === exitCodes.usage ? "invalid_input" : "internal", message: error.message, ...(error.hint ? { hint: error.hint } : {}) }));
    else terminal.err(error.hint ? `${error.message}\nhint: ${error.hint}` : error.message);
    return error.exitCode;
  }
}
