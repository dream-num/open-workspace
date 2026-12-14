import { createPrivateKey, randomUUID, X509Certificate } from "node:crypto";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import {
  CONTROL_PORT, UNREACHABLE_MS, clusterEvents, clusterRoles, clusterRoutes, holdsStores, parseJoinToken, type ClusterRole, type EnableCheck, type JoinAnswer, type JoinRequest,
} from "@open-workspace/core/cluster";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { openBlobStores } from "@open-workspace/connector-storage";
import { openWorkspaceDatabase, type DatabaseKind } from "@open-workspace/database/open";
import { createRedisBus } from "@open-workspace/server-core/bus/redis";
import { createNotices } from "@open-workspace/server-core/bus/notices";
import { createClusterService } from "@open-workspace/server-core/cluster";
import { callNode } from "@open-workspace/server-core/cluster/control";
import { balancerConfig, balancers, type Balancer } from "@open-workspace/server-core/cluster/balancers";
import { makeJoinRequest, openJoinAnswer, JoinAnswerRefused } from "@open-workspace/server-core/cluster/join";
import { nodeFilePath, readNodeFile, writeNodeFile } from "@open-workspace/server-core/cluster/node-file";
import { makeNodeKeys } from "@open-workspace/server-core/cluster/x509";
import { readConfig, storeLocations, type Config } from "@open-workspace/server-core/config";
import { sealer, secretKey } from "@open-workspace/server-core/config/secrets";
import { createEvents } from "@open-workspace/server-core/events";
import { createTasks } from "@open-workspace/server-core/tasks";
import { chatInstance, localChatBinding, localChatOrganizations } from "./local-chat.ts";
import { handOver } from "./cluster.ts";
import { checkTarget, enableCluster, targetEnvironment } from "./enable.ts";
import { holdUpgradeTurn, TURN_WAIT_MS, UPGRADE_LEASE, upgradeTurn, waitUntilBack } from "./upgrade.ts";
import { installed } from "./modules.ts";
import { version } from "./server.ts";

/*
 * The cluster from a terminal on its machines (N2; design, section 8):
 *
 *   ows cluster enable --database postgres://… --objects s3://… --bus redis://… [--check]
 *   ows init --url https://work.example.com --address 10.0.0.1:3011
 *   ows token create --roles worker --expires 1h
 *   ows join https://work.example.com --token owj_… --roles worker --address 10.0.0.2:3011
 *   ows status | leave | node remove <id> | token list | token revoke <id>
 *   ows lb nginx|haproxy [--listen 80] [--out FILE [--watch] [--reload COMMAND]]
 *   ows upgrade check
 *
 * `cluster enable` turns a one-machine installation, stopped, into the first machine of a cluster (enable.ts).
 * `init`, `token`, `status` and `node remove` run on a machine that holds the stores: they open the cluster's database
 * as the server does and act as the operator of that machine, audited like Admin. `join` needs only the cluster's
 * address and a token. The same actions are capabilities for Admin › Cluster and for programs (workspace.cluster.*).
 */

export interface Terminal {
  out(line: string): void;
  err(line: string): void;
  fetch: typeof fetch;
}
const standard: Terminal = { out: (line) => process.stdout.write(`${line}\n`), err: (line) => process.stderr.write(`${line}\n`), fetch };

export class Usage extends Error {}

const wantsHelp = (args: string[]) => args.includes("--help") || args.includes("-h");

const clusterHelp: Record<string, string> = {
  cluster: `Usage: ows cluster enable --database postgres://… --objects s3://… --bus redis://… [--url <url>] [--address <host:port>] [--name <name>] [--check]
       ows cluster status [--data <directory>]

Enable multi-machine clustering from a stopped single-machine installation, or inspect cluster status.`,
  "cluster enable": `Usage: ows cluster enable --database postgres://… --objects s3://… --bus redis://… [--url <url>] [--address <host:port>] [--name <name>] [--check]

Migrate a stopped single-machine installation onto shared PostgreSQL, S3-compatible object storage, and Redis/Valkey, and register this machine as the first cluster node.

Options:
  --database <url>       Target PostgreSQL connection URL
  --objects <url>        Target S3 URL (s3://[key:secret@]bucket[/prefix][?endpoint=…])
  --bus <url>            Target Redis/Valkey URL (redis://… or rediss://…)
  --url <url>            Public workspace URL
  --address <host:port>  Internal cluster control address for this machine
  --name <name>          Display name for this machine
  --check                Verify connectivity to target stores without changing data`,
  init: `Usage: ows init --url <url> [--address <host:port>] [--name <name>]

Initialize this machine as the first member of a cluster (requires shared PostgreSQL, S3 storage and Redis).`,
  token: `Usage: ows token create --roles <roles> [--expires 1h] [--uses 1] [--note <text>]
       ows token list
       ows token revoke <id>

Create, list, or revoke cluster join tokens (owj_…).`,
  "token create": `Usage: ows token create --roles <roles> [--expires 1h] [--uses 1] [--note <text>]

Create a cluster join token (shown once).

Options:
  --roles <roles>    Comma-separated roles from: api, collab, worker, gateway, media, recorder, speech, llm, chat, search
  --expires <dur>    Lifetime such as 30m, 1h, or 2d
  --uses <count>     Maximum number of machines that may join with this token (default: 1)
  --note <text>      Optional operator note`,
  "token list": `Usage: ows token list

List cluster join tokens and their remaining uses and expiration.`,
  "token revoke": `Usage: ows token revoke <id>

Revoke an unused cluster join token by id.`,
  join: `Usage: ows join <cluster-url> --token <owj_…> --roles <roles> [--name <name>] [--address <host:port>] [--data <directory>]

Join this machine to an existing Open Workspace cluster using a join token.`,
  leave: `Usage: ows leave

Drain and remove this machine from its cluster cleanly.`,
  node: `Usage: ows node remove <id>

Remove a machine from the cluster roster and release its held queue tasks.`,
  "node remove": `Usage: ows node remove <id>

Remove a machine from the cluster roster by node id.`,
  status: `Usage: ows status [--data <directory>]
       ows cluster status [--data <directory>]

Show the cluster id, version, stores, and every joined machine's roles, address, and reachability.`,
  lb: `Usage: ows lb nginx|haproxy [--listen 80] [--out <file> [--watch] [--reload <command>] [--every 5]]

Generate (or continuously update) an nginx or HAProxy load-balancer configuration from the live cluster roster.`,
  "upgrade check": `Usage: ows upgrade check

Check whether this cluster member may be upgraded now (every other member active and serving).`,
};

export async function runCluster(args: string[], env: NodeJS.ProcessEnv = process.env, terminal: Terminal = standard): Promise<number> {
  try {
    return await runClusterInner(args, env, terminal);
  } catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS_")) {
      throw new Usage(error.message);
    }
    throw error;
  }
}

const features = () => installed.filter((module) => !module.manifest.testing).map((module) => module.manifest.id);
const operator = (): ExecutionContext => ({
  workspace: "default", actor: { id: `operator@${hostname()}`, name: `The operator of ${hostname()}`, kind: "system" }, scopes: ["read", "write", "admin"],
  channel: "cli", requestId: randomUUID(),
});

/**
 * The cluster as the server keeps it, opened from this machine's settings. With `bus`, it hears the roster's changes
 * on the bus WORKSPACE_BUS names, as a command that follows the roster does.
 */
async function openCluster(config: Config, options: { bus?: boolean } = {}) {
  const database = await openWorkspaceDatabase(config.database as DatabaseKind, { directory: config.data, url: config.databaseUrl });
  const bus = options.bus && config.bus.kind === "redis"
    ? await createRedisBus({ urls: config.bus.urls, log: () => undefined }).catch(async (error: unknown) => { await database.close(); throw error; })
    : undefined;
  const notices = bus && createNotices(bus);
  const key = () => secretKey(config.secretKey, join(config.data, "secret.key"));
  const tasks = createTasks({ repository: database.work.tasks });
  const events = createEvents({ outbox: database.work.outbox, tasks });
  events.declare("workspace", clusterEvents);
  const cluster = createClusterService({
    repository: database.cluster, audit: database.work.audit, events, sealer: sealer(key), version, features: features(),
    stores: { database: config.database, objects: config.storage.kind, bus: config.bus.kind }, self: config.node?.node, handOver: handOver(config, key),
    release: (node, at) => database.work.tasks.releaseHeld(`${node}/`, at), ...(notices ? { notices } : {}),
  });
  return {
    cluster, database,
    async close() {
      notices?.close();
      try { await bus?.close(); } finally { await database.close(); }
    },
  };
}

/** `1h`, `30m`, `2d`, or minutes. */
function minutes(text: string | undefined) {
  if (text === undefined) return undefined;
  const found = /^(\d+)\s*([mhd]?)$/.exec(text.trim());
  if (!found) throw new Usage(`--expires takes a duration such as 30m, 1h or 2d, not ${text}.`);
  return Number(found[1]) * ({ "": 1, m: 1, h: 60, d: 1440 } as Record<string, number>)[found[2]];
}
function roles(text: string | undefined): ClusterRole[] {
  const named = (text ?? "").split(",").map((role) => role.trim()).filter(Boolean);
  const wrong = named.filter((role) => !clusterRoles.includes(role as ClusterRole));
  if (!named.length || wrong.length) throw new Usage(`--roles names one or more of ${clusterRoles.join(", ")}${wrong.length ? `, not ${wrong.join(", ")}` : ""}.`);
  return named as ClusterRole[];
}
const address = (text: string | undefined) => {
  const chosen = text ?? `${hostname()}:${CONTROL_PORT}`;
  if (!/^[^\s/]+:\d{1,5}$/.test(chosen)) throw new Usage(`--address is host:port, where the other machines reach this one, not ${chosen}.`);
  return chosen;
};

type JoinInput = { url: string; token: string; roles: ClusterRole[]; name: string; address: string; data: string; version: string; features: string[] };

/** Joins the cluster at `url` through the ordinary signed exchange and writes the resulting node file. */
export async function joinCluster(input: JoinInput, terminal: Pick<Terminal, "fetch"> = standard) {
  return await joinWith(input, async (request) => {
    const response = await terminal.fetch(new URL(clusterRoutes.join, input.url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) });
    const body = await response.json() as JoinAnswer & { message?: string; refusal?: string; code?: string };
    if (!response.ok) throw new WorkspaceError((body.code as never) ?? "internal", `The cluster refused this machine${body.refusal ? ` (${body.refusal})` : ""}: ${body.message ?? response.statusText}`);
    return body;
  });
}

async function joinWith(input: JoinInput, exchange: (request: JoinRequest) => Promise<JoinAnswer>) {
  const token = parseJoinToken(input.token);
  if (!token) throw new Usage("That is not a join token: it starts with owj_. Make one in Admin › Cluster, or with ows token create.");
  const made = makeJoinRequest(token, { name: input.name, roles: input.roles, address: input.address, version: input.version, features: input.features });
  const body = await exchange(made.request);
  const given = openJoinAnswer(body, token, made.request.claims, made.exchangeKey);
  writeNodeFile(input.data, {
    cluster: body.cluster, node: body.node, name: input.name, roles: input.roles, address: input.address, certificate: body.certificate,
    privateKey: made.privateKey, authority: body.authority, control: given.control, url: input.url, environment: given.environment, joinedAt: new Date().toISOString(),
  });
  return { node: body.node, cluster: body.cluster, given };
}

const localRoles = ["recorder", "media", "speech", "llm"] as const;
type LocalRole = typeof localRoles[number] | "chat";

function localInstance(data: string, role: LocalRole, organization?: string) {
  if (role === "chat") return chatInstance(data, organization ?? "");
  return { name: "local-" + role, directory: join(data, "services", role) };
}

/** Each optional service beside a one-machine workspace joins under its own one-use token. */
export async function enrollLocalService(config: Config, role: LocalRole, port: number, organization?: string) {
  if (config.node) throw new Usage("For a cluster, join the " + role + " machine with ows join.");
  if (port === config.port) throw new Usage("Choose a " + role + " port different from the workspace API port.");
  const opened = await openCluster(config);
  const holder = randomUUID();
  const lock = "install:local-services";
  const store = opened.database.cluster;
  try {
    const at = await store.now();
    const lease = await store.takeLease(lock, holder, at, at + UNREACHABLE_MS);
    if (lease.holder !== holder) throw new Usage("Another operator is installing a local service. Retry when it finishes.");
    if (role === "chat" && organization === undefined) {
      const organizations = await opened.database.organization.organizations();
      if (organizations.length !== 1) throw new Usage("Select the Chat homeserver's organization with --organization ID.");
      organization = organizations[0].id;
    }
    const { name, directory } = localInstance(config.data, role, organization);
    const note = role === "chat" ? "Local chat for " + organization : "Local " + role;
    const address = `127.0.0.1:${port}`;
    const instances: Array<{ role: LocalRole; directory: string }> = localRoles.map(other => ({ role: other, directory: join(config.data, "services", other) }));
    for (const org of await localChatOrganizations(config.data)) {
      instances.push({ role: "chat", directory: chatInstance(config.data, org).directory });
    }
    for (const other of instances) {
      if (other.directory !== directory && readNodeFile(other.directory)?.address === address) {
        throw new Usage("The local " + other.role + " already uses this port.");
      }
    }
    const binding = role === "chat" ? await localChatBinding(config, opened.database, organization!, port) : undefined;
    const configure = await binding?.prepare();
    const member = readNodeFile(directory);
    if (member && member.address !== address) throw new Usage("This " + role + " service is already enrolled at " + member.address + ".");
    const pending = join(directory, "joining");
    if (member) {
      const certificate = new X509Certificate(member.certificate);
      if (!certificate.checkPrivateKey(createPrivateKey(member.privateKey))) throw new Usage("The local " + role + " certificate and key do not match.");
      const prior = await store.node(member.node);
      if (prior?.certificate === member.certificate && prior.name === name && prior.roles.length === 1 && prior.roles[0] === role) {
        if (prior.state === "draining") throw new Usage("The local " + role + " is draining. Let it finish before enrolling it again.");
        if (prior.state === "active" && prior.expiresAt > at) {
          await configure?.(operator().actor.id);
          rmSync(pending, { force: true });
          return;
        }
        if (prior.state === "active") await opened.cluster.remove(operator(), prior.id);
      }
    }
    // Recover only the role admitted with this installation's interrupted one-use token.
    if (existsSync(pending)) {
      const previous = readFileSync(pending, "utf8");
      const token = await store.token(previous);
      if (token?.note !== note || token.roles.length !== 1 || token.roles[0] !== role) {
        throw new Usage("The pending enrollment does not belong to the local " + role + ".");
      }
      const orphan = (await store.nodes()).find(node => node.token === previous && node.name === name && node.state === "active");
      if (orphan) await opened.cluster.remove(operator(), orphan.id);
      await opened.cluster.revokeToken(operator(), previous);
    }
    const { token, view } = await opened.cluster.createToken(operator(), { roles: [role], uses: 1, note });
    writeFileSync(pending + ".tmp", view.id, { mode: 0o600 });
    renameSync(pending + ".tmp", pending);
    const joined = await joinWith({ url: `http://127.0.0.1:${config.port}`, token, name, address, roles: [role],
      version, features: features(), data: directory }, request => opened.cluster.join(request, "127.0.0.1"));
    try {
      await configure?.(operator().actor.id);
    } catch (error) {
      // The administrator may have connected another homeserver while this node was joining.
      await opened.cluster.remove(operator(), joined.node);
      throw error;
    }
    rmSync(pending, { force: true });
  } finally {
    try { await store.releaseLease(lock, holder); } finally { await opened.close(); }
  }
}

/** The host vouches for its supervised local process only while its enrolled identity is still admitted. */
export async function localServiceMembership(config: Config, role: LocalRole, organization?: string) {
  const { name, directory } = localInstance(config.data, role, organization);
  const file = readNodeFile(directory);
  if (!file || config.node || config.worker === "only" || !config.roles.includes("api")) return undefined;
  if (file.address === `127.0.0.1:${config.port}`) throw new Usage("The workspace API now uses the enrolled " + role + " port.");
  const certificate = new X509Certificate(file.certificate);
  if (!certificate.checkPrivateKey(createPrivateKey(file.privateKey))) throw new Usage("The local " + role + " certificate and key do not match.");
  const opened = await openCluster(config);
  const admitted = () => opened.cluster.authenticate(certificate.serialNumber);
  const allowed = (node: Awaited<ReturnType<typeof admitted>>) => node?.id === file.node && node.certificate === file.certificate &&
    node.name === name && node.address === file.address && node.roles.length === 1 && node.roles[0] === role && node.state === "active";
  let chat: Awaited<ReturnType<typeof localChatBinding>> | undefined;
  try {
    if (role === "chat") chat = await localChatBinding(config, opened.database, organization!, Number(file.address.split(":")[1]));
    if (!allowed(await admitted()) || (chat && !await chat.matches())) {
      await opened.close();
      return undefined;
    }
  } catch (error) {
    await opened.close();
    throw error;
  }
  return {
    file, chat,
    async heartbeat() {
      if (!allowed(await admitted()) || (chat && !await chat.matches())) return false;
      await opened.cluster.heartbeat(file.node);
      return true;
    },
    close: opened.close,
  };
}

async function runClusterInner(args: string[], env: NodeJS.ProcessEnv = process.env, terminal: Terminal = standard): Promise<number> {
  const [command, ...rest] = args;
  const config = () => readConfig(env);
  if (command === "join") {
    if (wantsHelp(rest)) { terminal.out(clusterHelp.join); return 0; }
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
      token: { type: "string" }, roles: { type: "string" }, name: { type: "string" }, address: { type: "string" }, data: { type: "string" },
    } });
    const [url] = positionals;
    if (!url || !values.token) throw new Usage("ows join <address of the cluster> --token owj_… --roles worker [--name NAME] [--address HOST:PORT]");
    const data = resolve(values.data ?? env.WORKSPACE_DATA ?? ".data");
    if (readNodeFile(data)) throw new Usage(`This machine is in a cluster already (${nodeFilePath(data)}). Leave it first with ows leave.`);
    const name = values.name ?? hostname();
    const joined = await joinCluster({ url, token: values.token, roles: roles(values.roles), name, address: address(values.address), data, version, features: features() }, terminal);
    terminal.out(`Joined cluster ${joined.cluster} as ${name} (${joined.node}).`);
    terminal.out(holdsStores(roles(values.roles))
      ? "Start it with ows start, or at boot with ows service install."
      : "Its configuration is in the node file; start the service of its role with it.");
    return 0;
  }
  if (command === "leave") {
    if (wantsHelp(rest)) { terminal.out(clusterHelp.leave); return 0; }
    const settings = config();
    const node = settings.node;
    if (!node) throw new Usage("This machine is not in a cluster.");
    if (holdsStores(node.roles)) {
      const opened = await openCluster(settings);
      try {
        await opened.cluster.drain(node.node);
        await opened.cluster.leave(node.node);
      } finally { await opened.close(); }
    } else {
      let left = false;
      for (const control of node.control) {
        const answer = await callNode(node, control, "/cluster/leave", {}).catch(() => undefined);
        if (answer?.status === 200) { left = true; break; }
      }
      if (!left) throw new WorkspaceError("unavailable", "No machine of the cluster answered. Try again, or have an administrator remove this machine in Admin › Cluster.");
    }
    renameSync(nodeFilePath(settings.data), `${nodeFilePath(settings.data)}.left`);
    terminal.out(`${node.name} left the cluster.`);
    return 0;
  }

  if (command === "cluster" && (rest.length === 0 || (rest[0] !== "enable" && rest[0] !== "status" && wantsHelp(rest)))) {
    if (wantsHelp(rest)) { terminal.out(clusterHelp.cluster); return 0; }
    throw new Usage(clusterHelp.cluster);
  }
  if (command === "cluster" && rest[0] === "enable") {
    if (wantsHelp(rest.slice(1))) { terminal.out(clusterHelp["cluster enable"]); return 0; }
    const { values } = parseArgs({ args: rest.slice(1), options: {
      database: { type: "string" }, objects: { type: "string" }, bus: { type: "string" }, url: { type: "string" }, address: { type: "string" }, name: { type: "string" }, check: { type: "boolean" },
    } });
    const settings = config();
    const target = { database: values.database, objects: values.objects, bus: values.bus, url: values.url, address: values.address, name: values.name };
    const say = (checks: EnableCheck[]) => { for (const check of checks) (check.ok ? terminal.out : terminal.err)(`${check.ok ? "ok  " : "no  "} ${check.store.padEnd(9)} ${check.detail}`); };
    if (values.check) {
      const checks = await checkTarget(settings, targetEnvironment(settings, target));
      say(checks);
      return checks.every((check) => check.ok) ? 0 : 3;
    }
    // A server that runs on this data would lose what it writes after the copy: it is stopped first.
    const live = await terminal.fetch(new URL("/workspace-api/health/live", `http://${settings.host === "0.0.0.0" ? "127.0.0.1" : settings.host}:${settings.port}`), { signal: AbortSignal.timeout(2_000) })
      .then((answer) => answer.ok, () => false);
    if (live) {
      throw new Usage(`The workspace server runs on this machine (port ${settings.port}): stop it first, then enable again. Or ask the running server with workspace.cluster.enable in Admin, and it moves as it next starts.`);
    }
    const report = await enableCluster(settings, target, { version, features: features(), actor: operator().actor, channel: "cli", log: terminal.err });
    say(report.checks);
    terminal.out(report.next);
    return 0;
  }

  const local = async <T>(work: (cluster: Awaited<ReturnType<typeof openCluster>>["cluster"], settings: Config) => Promise<T>) => {
    const settings = config();
    const opened = await openCluster(settings, { bus: command === "init" });
    try { return await work(opened.cluster, settings); } finally { await opened.close(); }
  };
  if (command === "init") {
    if (wantsHelp(rest)) { terminal.out(clusterHelp.init); return 0; }
    const { values } = parseArgs({ args: rest, options: { url: { type: "string" }, address: { type: "string" }, name: { type: "string" } } });
    return await local(async (cluster, settings) => {
      if (settings.node) throw new Usage(`This machine is in cluster ${settings.node.cluster} already.`);
      if (!cluster.shared) {
        throw new Usage("A cluster requires PostgreSQL, S3-compatible storage and a shared Redis bus. Set WORKSPACE_DATABASE=postgres, WORKSPACE_STORAGE=s3 and WORKSPACE_BUS first. One machine needs no init.");
      }
      // Do not issue the first membership if the selected bucket is unreachable.
      const { stores } = openBlobStores(settings.storage, settings.data);
      try { await stores.ping(); } finally { await stores.close(); }
      const url = values.url ?? settings.url;
      if (!url) throw new Usage("ows init --url <the address people open the workspace at> [--address HOST:PORT]");
      const keys = makeNodeKeys();
      const name = values.name ?? hostname();
      const first = await cluster.registerFirst({ name, roles: ["api", "collab", "worker"], address: address(values.address), publicKey: keys.publicKey }, operator().actor, first => writeNodeFile(settings.data, {
        cluster: first.cluster.id, node: first.node.id, name, roles: first.node.roles, address: first.node.address, certificate: first.node.certificate,
        privateKey: keys.privateKey, authority: first.authority, control: [], url, environment: {}, locations: storeLocations(settings), joinedAt: new Date().toISOString(),
      }));
      terminal.out(`Cluster ${first.cluster.id}, version ${first.cluster.version}; this machine is ${name} (${first.node.id}).`);
      terminal.out(`Its authority's fingerprint is ${first.cluster.fingerprint}. Make tokens for the next machines in ${new URL("/#/admin/p/console.cluster", url)} or with ows token create.`);
      return 0;
    });
  }
  if (command === "token" && (rest.length === 0 || (!["create", "list", "revoke"].includes(rest[0]!) && wantsHelp(rest)))) {
    if (wantsHelp(rest)) { terminal.out(clusterHelp.token); return 0; }
    throw new Usage(clusterHelp.token);
  }
  if (command === "token" && rest[0] === "create") {
    if (wantsHelp(rest.slice(1))) { terminal.out(clusterHelp["token create"]); return 0; }
    const { values } = parseArgs({ args: rest.slice(1), options: { roles: { type: "string" }, expires: { type: "string" }, uses: { type: "string" }, note: { type: "string" } } });
    return await local(async (cluster) => {
      const made = await cluster.createToken(operator(), { roles: roles(values.roles), expiresInMinutes: minutes(values.expires), uses: values.uses ? Number(values.uses) : undefined, note: values.note });
      terminal.out(made.token);
      terminal.err(`For ${made.view.roles.join(", ")}, until ${made.view.expiresAt}, ${made.view.usesLeft} use${made.view.usesLeft === 1 ? "" : "s"}. It is shown this once.`);
      return 0;
    });
  }
  if (command === "token" && (rest[0] === "list" || rest[0] === "revoke")) {
    if (wantsHelp(rest.slice(1))) { terminal.out(clusterHelp[`token ${rest[0]}`]); return 0; }
    return await local(async (cluster) => {
      if (rest[0] === "revoke") {
        if (!rest[1] || rest[1].startsWith("-")) throw new Usage("ows token revoke <id>");
        const revoked = await cluster.revokeToken(operator(), rest[1]);
        terminal.out(`Token ${revoked.id} is revoked.`);
        return 0;
      }
      for (const token of await cluster.listTokens()) terminal.out(`${token.id}  ${token.state.padEnd(7)}  ${token.roles.join(",").padEnd(16)}  until ${token.expiresAt}  ${token.usesLeft} left`);
      return 0;
    });
  }
  if (command === "node" && (rest.length === 0 || (rest[0] !== "remove" && wantsHelp(rest)))) {
    if (wantsHelp(rest)) { terminal.out(clusterHelp.node); return 0; }
    throw new Usage(clusterHelp.node);
  }
  if (command === "node" && rest[0] === "remove") {
    if (wantsHelp(rest.slice(1))) { terminal.out(clusterHelp["node remove"]); return 0; }
    if (!rest[1] || rest[1].startsWith("-")) throw new Usage("ows node remove <id>");
    return await local(async (cluster) => {
      const removed = await cluster.remove(operator(), rest[1]);
      terminal.out(`${removed.name} (${removed.id}) is removed: the others refuse it, and what it held went back to the queues.`);
      return 0;
    });
  }
  if (command === "status" || (command === "cluster" && rest[0] === "status")) {
    const statusArgs = command === "cluster" ? rest.slice(1) : rest;
    if (wantsHelp(statusArgs)) { terminal.out(clusterHelp.status); return 0; }
    return await local(async (cluster, settings) => {
      const view = await cluster.view();
      terminal.out(`Cluster ${view.id}, version ${view.version}, ${view.features.length} features; stores ${view.stores.database} and ${view.stores.objects}${view.stores.shared ? "" : " (one machine)"}.`);
      if (settings.node) terminal.out(`This machine: ${settings.node.name} (${settings.node.node}).`);
      for (const node of view.nodes) {
        terminal.out(`${node.id}  ${node.name.padEnd(16)}  ${node.roles.join(",").padEnd(18)}  ${node.address.padEnd(21)}  ${node.state === "active" && !node.reachable ? "unreachable" : node.state}  ${node.heartbeatAt ?? ""}`);
      }
      if (!view.nodes.length) terminal.out("No machine has joined yet.");
      return 0;
    });
  }
  if (command === "upgrade" && rest[0] === "check") {
    if (wantsHelp(rest.slice(1))) { terminal.out(clusterHelp["upgrade check"]); return 0; }
    const settings = config();
    if (!settings.node) throw new Usage("This machine is not in a cluster: ows upgrade upgrades it alone.");
    const opened = await openCluster(settings);
    try {
      const turn = await upgradeTurn(opened.database.cluster, settings.node.node);
      for (const away of turn.away) terminal.err(away.reason);
      // Another machine's upgrade under way holds the turn: this one's waits for it, or takes it over once it lapses.
      const lease = await opened.database.cluster.lease(UPGRADE_LEASE);
      if (lease && lease.holder !== settings.node.node && lease.expiresAt > await opened.database.cluster.now()) {
        const holder = (await opened.database.cluster.node(lease.holder))?.name ?? lease.holder;
        terminal.err(`${holder} holds the upgrade's turn: an upgrade of this machine waits until ${holder} is back, or until the turn lapses.`);
      }
      terminal.out(turn.ok ? `${settings.node.name} may be upgraded now: every other machine is serving.` : `${settings.node.name} waits: ${turn.away.length} other machine${turn.away.length === 1 ? " is" : "s are"} away.`);
      return turn.ok ? 0 : 3;
    } finally { await opened.close(); }
  }
  if (command === "lb") {
    if (wantsHelp(rest)) { terminal.out(clusterHelp.lb); return 0; }
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
      listen: { type: "string" }, out: { type: "string" }, watch: { type: "boolean" }, reload: { type: "string" }, every: { type: "string" },
    } });
    const kind = positionals[0] as Balancer;
    if (!balancers.includes(kind)) throw new Usage(`ows lb ${balancers.join("|")} [--listen 80] [--out FILE [--watch] [--reload COMMAND]]`);
    if (values.watch && !values.out) throw new Usage("--watch keeps a file current: name it with --out.");
    const settings = config();
    const opened = await openCluster(settings, { bus: values.watch });
    try {
      // The routes alone decide the file, so that a file printed again with nothing changed is not written again.
      let written = values.out ? (() => { try { return readFileSync(values.out!, "utf8").split("\n").slice(2).join("\n"); } catch { return undefined; } })() : undefined;
      const once = async () => {
        const text = balancerConfig(kind, await opened.cluster.routes(), { ...(values.listen ? { listen: values.listen } : {}) });
        if (!values.out) { terminal.out(text.trimEnd()); return false; }
        const body = text.split("\n").slice(2).join("\n");
        if (body === written) return false;
        writeFileSync(values.out, text);
        written = body;
        terminal.err(`Wrote ${values.out}.`);
        if (values.reload) await run(values.reload);
        return true;
      };
      await once();
      if (!values.watch) return 0;
      const every = Math.max(1, Number(values.every ?? 5)) * 1000;
      // Every few seconds, and at once when the bus says the roster changed (N3).
      let since = (await opened.cluster.changes(undefined, 0)).since;
      for (;;) {
        since = (await opened.cluster.changes(since, every)).since;
        await once().catch((error: unknown) => terminal.err(`The roster could not be read: ${error instanceof Error ? error.message : String(error)}`));
      }
    } finally { await opened.close(); }
  }
  throw new Usage(`Unknown command ${[command, ...rest.slice(0, 1)].filter(Boolean).join(" ")}. The cluster's are cluster enable, cluster status, init, token create|list|revoke, join, leave, node remove, status, lb and upgrade check.`);
}

/** Runs the operator's command that reloads their load balancer, as their shell would. */
function run(command: string) {
  return new Promise<void>((resolve, reject) => {
    spawn(command, { shell: true, stdio: "inherit" }).once("error", reject).once("exit", (code) => code === 0 ? resolve() : reject(new Error(`${command} ended with ${code}.`)));
  });
}

/** The commands as the installed `ows` runs them; answers the exit code. */
export async function main(args: string[]) {
  try {
    return await runCluster(args);
  } catch (error) {
    // The database's address may hold a password, so only the reason is printed.
    standard.err(error instanceof Error ? error.message : String(error));
    return error instanceof Usage ? 2 : error instanceof JoinAnswerRefused || error instanceof WorkspaceError ? 4 : 1;
  }
}

/**
 * `ows upgrade` on a machine of a cluster (N7): it waits its turn, so that only one machine is away at a
 * time, has `install` put the new release in place and restart the service, whose process drains first (N5), then
 * waits until the machine is back in the roster with that release and serving. `install` answers the release it put
 * in place. `force` upgrades without waiting for the others, for a machine that must be upgraded now.
 *
 * The turn is a lease (`holdUpgradeTurn`), taken once the others were found serving and held, renewed, until the machine
 * is back: of two machines whose upgrades start together, one waits for the other's, `turnWaitMs` at most, and takes the
 * turn over if the other's upgrade stopped half way and let it lapse. Holding it, it looks at the others again.
 */
export async function upgradeMember(install: () => Promise<string>, options: {
  env?: NodeJS.ProcessEnv; terminal?: Terminal; force?: boolean; timeoutMs?: number; everyMs?: number;
  /** The upgrade's turn: how long it holds unrenewed, how often it is renewed, how long to wait for another's. */
  leaseMs?: number; renewMs?: number; turnWaitMs?: number;
} = {}) {
  const terminal = options.terminal ?? standard;
  const settings = readConfig(options.env ?? process.env);
  const node = settings.node;
  if (!node || !holdsStores(node.roles)) return { release: await install(), member: false };
  const opened = await openCluster(settings);
  try {
    const repository = opened.database.cluster;
    const check = async () => {
      const turn = await upgradeTurn(repository, node.node);
      if (turn.ok || options.force) return;
      for (const away of turn.away) terminal.err(away.reason);
      throw new WorkspaceError("precondition_failed", `${node.name} is not upgraded now: machines of a cluster are upgraded one at a time, and ${turn.away.map((away) => away.name).join(", ")} ${turn.away.length === 1 ? "is" : "are"} away. Run it again once ${turn.away.length === 1 ? "it is" : "they are"} back, or with --force.`);
    };
    await check();
    const turn = await holdUpgradeTurn(repository, node.node, {
      leaseMs: options.leaseMs, renewMs: options.renewMs, everyMs: options.everyMs,
      // Forced, it does not wait for another's upgrade either; it takes the turn only if it is free.
      waitMs: options.force ? 0 : options.turnWaitMs ?? TURN_WAIT_MS,
      waiting: (holder) => terminal.out(`${holder.name} is being upgraded: ${node.name} waits for its turn.`),
      lost: (holder) => terminal.err(`${node.name} could not renew the upgrade's turn in time, and ${holder.name} took it over.`),
    }).catch((error: unknown) => {
      if (!options.force) throw error;
      terminal.err(error instanceof Error ? error.message : String(error));
      return undefined;
    });
    try {
      // While it waited, another machine went away and came back: whose turn it is is asked again, holding it.
      await check();
      const since = await repository.now();
      terminal.out(`Upgrading ${node.name}: it drains, restarts with the new release and rejoins.`);
      const release = await install();
      const back = await waitUntilBack(repository, node.node, release, { since, ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}), ...(options.everyMs ? { everyMs: options.everyMs } : {}) });
      terminal.out(`${node.name} is back in the cluster with ${release}${back.ready ? `, serving from ${back.ready} process${back.ready === 1 ? "" : "es"}` : ""}. Upgrade the next machine.`);
      return { release, member: true };
    } finally { await turn?.release().catch(() => {}); }
  } finally { await opened.close(); }
}

/** The commands the cluster adds to `ows`. */
export const clusterCommands = ["cluster", "init", "token", "join", "leave", "node", "status", "lb"];

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
