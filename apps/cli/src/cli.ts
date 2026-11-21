import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { routes } from "@open-workspace/core/api";

/*
 * The workspace from a terminal (W9). It has no implementation of its own: it signs in as an app does, with the
 * device flow of RFC 8628 against the workspace's authorization server, and calls the capabilities over the HTTP
 * API with the person's token, under the same checks as the page and every other program (ARC-04, ADM-06). There are
 * no personal access tokens to paste (decision 0023): `login` asks the person to confirm a code in their browser.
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
  /** What `call -` reads its input from. */
  stdin?(): Promise<string>;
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

interface Metadata {
  token_endpoint: string;
  registration_endpoint: string;
  device_authorization_endpoint: string;
  revocation_endpoint?: string;
}

export class CliError extends Error {}

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const SCOPES = new Set(["read", "write", "administer"]);

export const usage = `Open Workspace from a terminal.

  login [--server <address>] [--scope "read write"]   Sign in: confirm the code it shows in your browser.
                                                      Add administer to the scope to administer, if you may.
  logout                                              Take this terminal's access back.
  capabilities                                        What you may call here, and whether each can run now.
  call <capability> [<input as JSON> | -] [--key <idempotency key>]
                                                      Run one capability, such as drive.file.list.
  files                                               Your files.
  task <id> [--wait]                                  Where a task stands, or wait until it ends.

The server is WORKSPACE_SERVER, or http://127.0.0.1:3010 when it is not set.`;

const where = (terminal: Terminal) => join(terminal.configDirectory, "open-workspace", "cli.json");

async function load(terminal: Terminal): Promise<Stored | undefined> {
  const text = await readFile(where(terminal), "utf8").catch(() => undefined);
  return text ? JSON.parse(text) as Stored : undefined;
}

async function save(terminal: Terminal, stored: Stored) {
  const file = where(terminal);
  await mkdir(join(terminal.configDirectory, "open-workspace"), { recursive: true, mode: 0o700 });
  // The tokens are the person's: nobody else on the machine reads them.
  await writeFile(file, JSON.stringify(stored, null, 2), { mode: 0o600 });
  await chmod(file, 0o600);
}

const form = (values: Record<string, string>) => ({
  method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: new URLSearchParams(values).toString(),
});

async function json(response: Response) {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) as Record<string, unknown> : {};
  } catch {
    throw new CliError(`The server answered ${response.status} with something that is not JSON.`);
  }
}

async function metadataOf(terminal: Terminal, server: string): Promise<Metadata> {
  const response = await terminal.fetch(new URL(routes.oauthMetadata, server)).catch((error: unknown) => {
    throw new CliError(`${server} does not answer: ${error instanceof Error ? error.message : String(error)}`);
  });
  if (response.status === 404) throw new CliError(`${server} has no accounts to sign in to: a workspace of one's own needs no login.`);
  if (!response.ok) throw new CliError(`${server} did not say how to sign in (${response.status}).`);
  return await response.json() as Metadata;
}

function argument(args: string[], name: string) {
  const at = args.indexOf(name);
  if (at < 0) return undefined;
  const value = args[at + 1];
  if (value === undefined || value.startsWith("--")) throw new CliError(`${name} needs a value.`);
  args.splice(at, 2);
  return value;
}

async function login(terminal: Terminal, args: string[], defaultServer: string) {
  const server = new URL(argument(args, "--server") ?? defaultServer).origin;
  const scope = (argument(args, "--scope") ?? "read write").split(/\s+/).filter(Boolean);
  const unknown = scope.filter((entry) => !SCOPES.has(entry));
  if (unknown.length) throw new CliError(`${unknown.join(", ")} is not a scope: choose among read, write and administer.`);
  const metadata = await metadataOf(terminal, server);
  // Registered as an app of its own on each server, the way any MCP client or program registers (RFC 7591).
  const previous = await load(terminal);
  let clientId = previous?.server === server ? previous.clientId : undefined;
  if (!clientId) {
    const registered = await terminal.fetch(metadata.registration_endpoint, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Open Workspace CLI", grant_types: [DEVICE_GRANT, "refresh_token"], token_endpoint_auth_method: "none" }),
    });
    const body = await json(registered);
    if (!registered.ok) throw new CliError(`The server would not register this terminal: ${String(body.error_description ?? body.error ?? registered.status)}`);
    clientId = String(body.client_id);
  }
  const started = await terminal.fetch(metadata.device_authorization_endpoint, form({ client_id: clientId, scope: scope.join(" ") }));
  const device = await json(started);
  if (!started.ok) throw new CliError(`The server would not start signing in: ${String(device.error_description ?? device.error ?? started.status)}`);
  terminal.out(`To sign in, open ${String(device.verification_uri)} and enter the code ${String(device.user_code)}`);
  if (device.verification_uri_complete) terminal.out(`or open ${String(device.verification_uri_complete)}`);
  terminal.out("Waiting for you to confirm it…");

  let interval = Number(device.interval ?? 5) * 1000;
  const until = terminal.now() + Number(device.expires_in ?? 600) * 1000;
  while (terminal.now() < until) {
    await terminal.sleep(interval);
    const polled = await terminal.fetch(metadata.token_endpoint, form({ grant_type: DEVICE_GRANT, client_id: clientId, device_code: String(device.device_code) }));
    const answer = await json(polled);
    if (polled.ok) {
      const stored: Stored = {
        server, clientId, accessToken: String(answer.access_token), refreshToken: String(answer.refresh_token),
        expiresAt: terminal.now() + Number(answer.expires_in ?? 3600) * 1000, scope: String(answer.scope ?? scope.join(" ")),
      };
      const organization = await authorized(terminal, stored, routes.capability("organization.organization.get"), {}).catch(() => undefined);
      if (organization?.ok) stored.organization = String((organization.body as { name?: string }).name ?? "");
      await save(terminal, stored);
      terminal.out(`Signed in to ${server}${stored.organization ? `, in ${stored.organization}` : ""}, to ${stored.scope.split(" ").join(", ")}.`);
      return 0;
    }
    if (answer.error === "authorization_pending") continue;
    if (answer.error === "slow_down") {
      interval += 5000;
      continue;
    }
    if (answer.error === "access_denied") throw new CliError("Signing in was declined, or your organization does not let this app in.");
    if (answer.error === "expired_token") break;
    throw new CliError(`Signing in failed: ${String(answer.error_description ?? answer.error ?? polled.status)}`);
  }
  throw new CliError("The code ran out before it was confirmed. Run login again.");
}

/** Trades the refresh token for new tokens; the old refresh token is spent (OAuth 2.1, section 4.3.1). */
async function refresh(terminal: Terminal, stored: Stored) {
  const metadata = await metadataOf(terminal, stored.server);
  const renewed = await terminal.fetch(metadata.token_endpoint, form({ grant_type: "refresh_token", client_id: stored.clientId, refresh_token: stored.refreshToken }));
  const answer = await json(renewed);
  if (!renewed.ok) throw new CliError("This terminal's access was taken back or ran out. Run login again.");
  stored.accessToken = String(answer.access_token);
  stored.refreshToken = String(answer.refresh_token);
  stored.expiresAt = terminal.now() + Number(answer.expires_in ?? 3600) * 1000;
  await save(terminal, stored);
}

/** A call with the person's token, renewed once when it ran out. */
async function authorized(terminal: Terminal, stored: Stored, path: string, input?: unknown, headers: Record<string, string> = {}) {
  const send = () => terminal.fetch(new URL(path, stored.server), {
    method: input === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${stored.accessToken}`, Accept: "application/json", ...(input === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    ...(input === undefined ? {} : { body: JSON.stringify(input) }),
  });
  if (stored.expiresAt - 30_000 <= terminal.now()) await refresh(terminal, stored);
  let response = await send();
  if (response.status === 401) {
    await refresh(terminal, stored);
    response = await send();
  }
  return { ok: response.ok, status: response.status, body: await json(response) as unknown };
}

async function signedIn(terminal: Terminal) {
  const stored = await load(terminal);
  if (!stored) throw new CliError("Not signed in. Run login first.");
  return stored;
}

const print = (terminal: Terminal, value: unknown) => terminal.out(JSON.stringify(value, null, 2));

async function run(terminal: Terminal, stored: Stored, id: string, input: unknown, key?: string) {
  const answer = await authorized(terminal, stored, routes.capability(id), input, key ? { "Idempotency-Key": key } : {});
  if (!answer.ok) {
    const body = answer.body as { code?: string; message?: string };
    throw new CliError(`${id} was refused${body.code ? ` (${body.code})` : ""}: ${body.message ?? answer.status}`);
  }
  return answer.body;
}

export async function main(argv: string[], terminal: Terminal, env: Record<string, string | undefined> = {}): Promise<number> {
  const args = [...argv];
  const command = args.shift();
  const server = env.WORKSPACE_SERVER ?? "http://127.0.0.1:3010";
  try {
    switch (command) {
      case "login":
        return await login(terminal, args, server);
      case "logout": {
        const stored = await load(terminal);
        if (!stored) {
          terminal.out("Not signed in.");
          return 0;
        }
        // Revoking the refresh token ends the grant's tokens with it (RFC 7009).
        const metadata = await metadataOf(terminal, stored.server).catch(() => undefined);
        if (metadata?.revocation_endpoint) {
          await terminal.fetch(metadata.revocation_endpoint, form({ client_id: stored.clientId, token: stored.refreshToken, token_type_hint: "refresh_token" })).catch(() => undefined);
        }
        await rm(where(terminal), { force: true });
        terminal.out(`Signed out of ${stored.server}.`);
        return 0;
      }
      case "capabilities": {
        const stored = await signedIn(terminal);
        const answer = await authorized(terminal, stored, routes.capabilities);
        if (!answer.ok) throw new CliError(`The catalog was refused (${answer.status}).`);
        for (const entry of answer.body as { id: string; kind: string; channels: string[]; availability: { state: string; reason?: string } }[]) {
          if (!entry.channels.includes("http")) continue;
          terminal.out(`${entry.id.padEnd(36)} ${entry.kind.padEnd(8)} ${entry.availability.state === "ready" ? "ready" : `${entry.availability.state}: ${entry.availability.reason ?? ""}`}`);
        }
        return 0;
      }
      case "call": {
        const id = args.shift();
        if (!id) throw new CliError("Name the capability to call, such as drive.file.list.");
        const key = argument(args, "--key");
        const given = args.shift();
        let input: unknown = {};
        if (given !== undefined) {
          const text = given === "-" ? await terminal.stdin?.() ?? "" : given;
          try {
            input = JSON.parse(text);
          } catch {
            throw new CliError("The input is not JSON. Write it as an object, such as '{\"name\":\"Plans\"}'.");
          }
        }
        print(terminal, await run(terminal, await signedIn(terminal), id, input, key));
        return 0;
      }
      case "files": {
        const files = await run(terminal, await signedIn(terminal), "drive.file.list", {}) as { id: string; name: string; kind: string }[];
        for (const file of files) terminal.out(`${file.id}  ${file.kind.padEnd(8)} ${file.name}`);
        return 0;
      }
      case "task": {
        const id = args.shift();
        if (!id) throw new CliError("Name the task, by the id a call answered with.");
        const wait = args.includes("--wait");
        const stored = await signedIn(terminal);
        for (;;) {
          const task = await run(terminal, stored, "workspace.task.get", { id }) as { state: string };
          if (!wait || ["done", "failed", "cancelled"].includes(task.state)) {
            print(terminal, task);
            return task.state === "failed" ? 1 : 0;
          }
          await terminal.sleep(1000);
        }
      }
      case undefined:
      case "help":
      case "--help":
        terminal.out(usage);
        return 0;
      default:
        throw new CliError(`${command} is not a command.\n\n${usage}`);
    }
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    terminal.err(error.message);
    return 1;
  }
}
