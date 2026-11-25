import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CONTROL_PORT, clusterCapabilities, clusterEvents, type EnableCheck, type EnableReport } from "@open-workspace/core/cluster";
import type { Actor, ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { openBlobStores, localBlobStores, s3BlobStores } from "@open-workspace/connector-storage";
import { openWorkspaceDatabase } from "@open-workspace/database/open";
import { openPostgres } from "@open-workspace/database/postgres/database";
import { moveToPostgres } from "@open-workspace/database/tools/move";
import { createRedisBus } from "@open-workspace/server-core/bus/redis";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { createClusterService } from "@open-workspace/server-core/cluster";
import { writeNodeFile } from "@open-workspace/server-core/cluster/node-file";
import { makeNodeKeys } from "@open-workspace/server-core/cluster/x509";
import { busOf, readConfig, type Config } from "@open-workspace/server-core/config";
import { sealer, secretKey, type Sealer } from "@open-workspace/server-core/config/secrets";
import { createEvents, type Events } from "@open-workspace/server-core/events";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import { createTasks } from "@open-workspace/server-core/tasks";
import { handOver } from "./cluster.ts";

/*
 * `cluster enable` (N2, with N0 and N1; docs/design/cluster.md, section 2): a one-machine installation becomes the
 * first machine of a cluster. What it keeps on the machine moves to the stores a cluster shares: the data from SQLite
 * into an empty PostgreSQL (platform/database/src/tools/move.ts, `pnpm db:move`), the files from the data directory
 * into an S3-compatible object store, and its settings into the node file, which the server reads beneath its
 * environment (config.ts); the machine is then the roster's first, with the cluster's id, authority and secret key it
 * had alone, so the next machines join it with tokens.
 *
 * Nothing is moved while the server runs on the data, since what it wrote after the copy would be lost:
 * - on the command line, `open-workspace cluster enable` checks that the server is stopped and moves at once;
 * - as the capability `workspace.cluster.enable`, the running server checks the stores and keeps the request, sealed
 *   with its secret key, and moves as it next starts, before it opens anything (main.ts).
 * A move that fails leaves the machine as it was: the files copied stay where they were copied, which a second run
 * finds and keeps; the data is copied in one transaction; the node file is written last.
 */

export interface EnableTarget {
  database?: string;
  objects?: string;
  bus?: string;
  url?: string;
  address?: string;
  name?: string;
}

/** The areas of bytes a one-machine installation keeps in its data directory, and the Univer Server SDK's files. */
const AREAS = ["blobs", "brand", "recording"] as const;
const SDK_AREAS = ["files"] as const;

/** The request a running server keeps for its next start, sealed with its secret key. */
export const pendingPath = (data: string) => join(data, "cluster", "enable.json");
const failedPath = (data: string) => join(data, "cluster", "enable.failed.json");

/**
 * `s3://[key:secret@]bucket[/prefix][?endpoint=…&region=…&path-style=true]` as the variables the server reads. The
 * key pair may instead come from the environment or the machine's role, as AWS's tools find one.
 */
export function objectsEnvironment(text: string): Record<string, string> {
  const url = URL.parse(text.trim());
  if (!url || url.protocol !== "s3:" || !url.hostname) {
    throw new WorkspaceError("invalid_input", "Name the object store as s3://bucket[/prefix], with ?endpoint=https://… for a store of your own, and the key pair as s3://key:secret@bucket where the environment does not give one.");
  }
  const given: Record<string, string> = { WORKSPACE_STORAGE: "s3", WORKSPACE_S3_BUCKET: decodeURIComponent(url.hostname) };
  const prefix = decodeURIComponent(url.pathname).replace(/^\/+|\/+$/g, "");
  if (prefix) given.WORKSPACE_S3_PREFIX = prefix;
  if (url.username || url.password) {
    if (!url.username || !url.password) throw new WorkspaceError("invalid_input", "The object store's key pair is s3://key:secret@bucket: give both, or neither.");
    given.WORKSPACE_S3_ACCESS_KEY_ID = decodeURIComponent(url.username);
    given.WORKSPACE_S3_SECRET_ACCESS_KEY = decodeURIComponent(url.password);
  }
  const endpoint = url.searchParams.get("endpoint");
  if (endpoint) given.WORKSPACE_S3_ENDPOINT = endpoint;
  const region = url.searchParams.get("region");
  if (region) given.WORKSPACE_S3_REGION = region;
  const pathStyle = url.searchParams.get("path-style") ?? url.searchParams.get("pathStyle");
  if (pathStyle) given.WORKSPACE_S3_FORCE_PATH_STYLE = pathStyle;
  return given;
}

/**
 * The settings of the shared stores, as the variables the server reads, from what was named and what this machine
 * has already: a machine on PostgreSQL keeps its database, one whose files are in an object store keeps it.
 */
export function targetEnvironment(config: Config, target: EnableTarget): Record<string, string> {
  if (config.node) throw new WorkspaceError("conflict", `This machine is in cluster ${config.node.cluster} already: make tokens for the next machines in Admin › Cluster.`);
  const given: Record<string, string> = {};
  if (target.database?.trim()) {
    const url = URL.parse(target.database.trim());
    if (!url || !["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname) {
      throw new WorkspaceError("invalid_input", "Name the database as postgres://user:password@host:5432/name.");
    }
    if (config.database === "postgres" && config.databaseUrl !== target.database.trim()) {
      throw new WorkspaceError("invalid_input", "This installation is on PostgreSQL already, and keeps its database: leave the database out. To move it to another PostgreSQL, use PostgreSQL's own tools first.");
    }
    if (config.database !== "postgres") Object.assign(given, { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: target.database.trim() });
  } else if (config.database !== "postgres") {
    throw new WorkspaceError("invalid_input", "A cluster keeps its data in PostgreSQL: name the empty database to move into, postgres://user:password@host:5432/name.");
  }
  if (target.objects?.trim()) {
    if (config.storage.kind === "s3") throw new WorkspaceError("invalid_input", "This installation keeps its files in an object store already, and keeps it: leave the object store out.");
    Object.assign(given, objectsEnvironment(target.objects));
  } else if (config.storage.kind !== "s3") {
    throw new WorkspaceError("invalid_input", "A cluster keeps its files in an S3-compatible object store: name it, s3://bucket[/prefix].");
  }
  if (target.bus?.trim()) {
    let bus;
    try { bus = busOf(target.bus); } catch (error) { throw new WorkspaceError("invalid_input", error instanceof Error ? error.message : String(error)); }
    if (bus.kind !== "redis") throw new WorkspaceError("invalid_input", "A cluster's machines share a bus: name Valkey, redis://host:6379.");
    if (config.bus.kind !== "redis") given.WORKSPACE_BUS = target.bus.trim();
  } else if (config.bus.kind !== "redis") {
    throw new WorkspaceError("invalid_input", "A cluster's machines share a bus (decision 0017): name Valkey, or another server of the Redis protocol, redis://host:6379.");
  }
  return given;
}

/** This machine's settings as they will be read once it is the cluster's first: the stores' beneath its environment. */
const targetConfig = (config: Config, environment: Record<string, string>) =>
  readConfig({ ...environment, ...config.variables, WORKSPACE_DATA: config.data });

const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The Univer Server SDK's collaborative documents kept in the data directory, which no tool moves yet. */
function documentsHere(data: string) {
  const file = join(data, "collaboration.sqlite");
  if (!existsSync(file)) return 0;
  const sdk = new DatabaseSync(file, { readOnly: true });
  try {
    if (!sdk.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'collaboration_units'").get()) return 0;
    return Number((sdk.prepare("SELECT COUNT(*) AS units FROM collaboration_units").get() as { units: number }).units);
  } finally {
    sdk.close();
  }
}

/** The cluster this installation is, as its SQLite database keeps it: what a database moved before is recognized by. */
function clusterHere(data: string) {
  const file = join(data, "workspace.sqlite");
  if (!existsSync(file)) return undefined;
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cluster'").get()) return undefined;
    return (database.prepare("SELECT id FROM cluster LIMIT 1").get() as { id: string } | undefined)?.id;
  } finally {
    database.close();
  }
}

/** What the PostgreSQL database holds: nothing, this installation moved before, or another workspace. */
async function databaseHolds(url: string, ours: string | undefined): Promise<"empty" | "ours" | "other"> {
  const target = await openPostgres(url, [], { max: 1 });
  try {
    const exists = async (table: string) => (await target.pool.query<{ found: string | null }>("SELECT to_regclass($1) AS found", [`public.${table}`])).rows[0].found !== null;
    if (await exists("cluster")) {
      const id = (await target.pool.query<{ id: string }>("SELECT id FROM cluster LIMIT 1")).rows[0]?.id;
      if (id) return id === ours ? "ours" : "other";
    }
    if (await exists("workspaces") && (await target.pool.query("SELECT 1 FROM workspaces WHERE id <> 'default' LIMIT 1")).rows.length) return "other";
    return "empty";
  } finally {
    await target.close();
  }
}

/** Whether every store a cluster needs answers, and nothing stands in the way of the move. Changes nothing. */
export async function checkTarget(config: Config, environment: Record<string, string>): Promise<EnableCheck[]> {
  const checks: EnableCheck[] = [];
  // The environment wins over the node file: a store it names itself would hide the cluster's on the next start.
  const hidden = Object.keys(environment).filter((name) => config.variables[name] !== undefined && config.variables[name] !== environment[name]);
  checks.push(hidden.length
    ? { store: "settings", ok: false, detail: `This machine's environment sets ${hidden.join(", ")} itself, which would win over the cluster's stores on the next start. Remove ${hidden.length === 1 ? "it" : "them"} from the service's environment first.` }
    : { store: "settings", ok: true, detail: "Nothing in this machine's environment hides the cluster's stores." });
  let target: Config | undefined;
  try {
    target = targetConfig(config, environment);
  } catch (error) {
    checks.push({ store: "settings", ok: false, detail: reason(error) });
  }

  if (target?.databaseUrl) {
    try {
      if (config.database === "postgres") checks.push({ store: "database", ok: true, detail: "This installation is on PostgreSQL already; its data stays where it is." });
      else {
        const holds = await databaseHolds(target.databaseUrl, clusterHere(config.data));
        checks.push(holds === "other"
          ? { store: "database", ok: false, detail: "The PostgreSQL database holds another workspace's data. Move into an empty database." }
          : { store: "database", ok: true, detail: holds === "ours" ? "PostgreSQL answers and holds this installation's data from an earlier move, which is used as it is." : "PostgreSQL answers and is empty." });
      }
    } catch (error) {
      checks.push({ store: "database", ok: false, detail: `PostgreSQL did not answer: ${reason(error)}` });
    }
  }
  if (target?.storage.kind === "s3") {
    const opened = openBlobStores(target.storage, config.data);
    try {
      await opened.stores.ping();
      checks.push({ store: "objects", ok: true, detail: config.storage.kind === "s3" ? "This installation's files are in the object store already." : `The object store answers: ${opened.stores.where}.` });
    } catch (error) {
      checks.push({ store: "objects", ok: false, detail: `The object store did not answer: ${reason(error)}` });
    } finally {
      await opened.stores.close();
    }
  }
  if (target?.bus.kind === "redis") {
    try {
      const bus = await createRedisBus({ urls: target.bus.urls, log: () => undefined });
      try {
        bus.ready();
        checks.push({ store: "bus", ok: true, detail: "The bus answers." });
      } finally {
        await bus.close();
      }
    } catch (error) {
      checks.push({ store: "bus", ok: false, detail: `The bus did not answer: ${reason(error)}` });
    }
  }
  if (config.database !== "postgres") {
    const units = documentsHere(config.data);
    checks.push(units
      ? { store: "documents", ok: false, detail: `The Univer Server SDK keeps ${units} collaborative document${units === 1 ? "" : "s"} on this machine, which cannot be moved yet: nothing would be moved.` }
      : { store: "documents", ok: true, detail: "Nothing kept on this machine stands in the way of the move." });
  }
  return checks;
}

const refusal = (checks: EnableCheck[]) => new WorkspaceError("precondition_failed",
  `This installation cannot become a cluster's first machine yet: ${checks.filter((check) => !check.ok).map((check) => check.detail).join(" ")}`, { detail: { checks } });

/** Copies every committed object of an area that is not there yet, and reads each back: a run that stopped goes on. */
async function copyArea(source: BlobStorage, target: BlobStorage) {
  const count = { files: 0, bytes: 0 };
  for await (const { key, size } of source.list()) {
    const there = await target.stat(key);
    if (!there) {
      const pending = await target.begin(key);
      try {
        await pending.write(await source.read(key), { final: true });
        await pending.commit({ size });
      } catch (error) {
        await pending.abort().catch(() => undefined);
        throw error;
      }
    } else if (there.size !== size) {
      throw new Error(`The object store holds ${key} with other bytes than this machine. Move into an empty bucket or prefix.`);
    }
    count.files += 1;
    count.bytes += size;
  }
  return count;
}

export interface EnableOptions {
  version: string;
  features: string[];
  /** Who asked: the operator of the machine on the command line, the administrator for a move made at start. */
  actor: Actor;
  channel: "cli" | "http";
  log?(line: string): void;
}

/** The move itself, with the server stopped. Answers what was moved and who this machine is now. */
export async function enableCluster(config: Config, target: EnableTarget, options: EnableOptions): Promise<EnableReport> {
  const log = options.log ?? (() => undefined);
  const environment = targetEnvironment(config, target);
  const url = target.url?.trim() || config.url;
  if (!url) throw new WorkspaceError("invalid_input", "Name the address people open the workspace at, which the next machines join through: --url https://work.example.com, or WORKSPACE_URL.");
  const address = target.address?.trim() || `${hostname()}:${CONTROL_PORT}`;
  if (!/^[^\s/]+:\d{1,5}$/.test(address)) throw new WorkspaceError("invalid_input", `The address is host:port, where the other machines reach this one, not ${address}.`);
  const name = target.name?.trim() || hostname();
  const checks = await checkTarget(config, environment);
  if (checks.some((check) => !check.ok)) throw refusal(checks);
  const settings = targetConfig(config, environment);
  const moved = { rows: 0, files: 0, bytes: 0 };

  // The files first: copying them again finds what is there, so a move that stops is begun again safely.
  if (config.storage.kind === "local" && settings.storage.kind === "s3") {
    const source = localBlobStores(config.data);
    const opened = openBlobStores(settings.storage, config.data);
    const sdk = s3BlobStores({ ...opened.objects!, prefix: [opened.objects!.prefix, "univer"].filter(Boolean).join("/") });
    try {
      for (const [area, into] of [...AREAS.map((area) => [area, opened.stores] as const), ...SDK_AREAS.map((area) => [area, sdk] as const)]) {
        const copied = await copyArea(source.area(area), into.area(area));
        moved.files += copied.files;
        moved.bytes += copied.bytes;
        if (copied.files) log(`Files of ${area}: ${copied.files} (${copied.bytes} bytes) in the object store.`);
      }
    } finally {
      await opened.stores.close();
      await sdk.close();
      await source.close();
    }
  }
  // The data, in one transaction, unless an earlier run moved it already.
  if (config.database !== "postgres" && settings.databaseUrl) {
    if (await databaseHolds(settings.databaseUrl, clusterHere(config.data)) === "empty") {
      const report = await moveToPostgres({ directory: config.data, url: settings.databaseUrl });
      moved.rows = report.tables.reduce((sum, table) => sum + table.rows, 0);
      log(`Data: ${moved.rows} rows in ${report.tables.length} tables in PostgreSQL.`);
    } else log("Data: in PostgreSQL from an earlier run.");
  }

  // This machine, the roster's first, on the stores it moved to; its settings in the node file, last.
  const database = await openWorkspaceDatabase("postgres", { directory: config.data, url: settings.databaseUrl! });
  try {
    const key = () => secretKey(settings.secretKey, join(config.data, "secret.key"));
    const tasks = createTasks({ repository: database.work.tasks });
    const events = createEvents({ outbox: database.work.outbox, tasks });
    events.declare("workspace", clusterEvents);
    const cluster = createClusterService({
      repository: database.cluster, audit: database.work.audit, events, sealer: sealer(key), version: options.version, features: options.features,
      stores: { database: "postgres", objects: "s3" }, handOver: handOver(settings, key),
    });
    const keys = makeNodeKeys();
    const first = await cluster.registerFirst({ name, roles: ["api", "collab", "worker"], address, publicKey: keys.publicKey }, options.actor);
    const context: ExecutionContext = { workspace: "default", actor: options.actor, scopes: ["read", "write", "admin"], channel: options.channel, requestId: randomUUID() };
    await database.work.audit.add({
      id: randomUUID(), workspace: "default", at: await database.cluster.now(), actor: options.actor, channel: options.channel, capability: clusterCapabilities.enable.id,
      outcome: "done", requestId: context.requestId, operation: { service: "workspace", cluster: { node: first.node.id, name } },
    });
    await events.publish(context, "workspace.cluster.enabled", { id: first.cluster.id, node: first.node.id, name }, { subject: first.cluster.id });
    writeNodeFile(config.data, {
      cluster: first.cluster.id, node: first.node.id, name, roles: first.node.roles, address, certificate: first.node.certificate, privateKey: keys.privateKey,
      authority: first.authority, control: [], url, environment, joinedAt: new Date().toISOString(),
    });
    return {
      state: "enabled", checks, cluster: first.cluster.id, node: first.node.id, moved,
      next: `This machine is ${name}, the first of cluster ${first.cluster.id}. Start it with open-workspace start; make tokens for the next machines in ${new URL("/#/admin/p/console.cluster", url)} or with open-workspace token create.`,
    };
  } finally {
    await database.close();
  }
}

/** Keeps a request for the next start, sealed with the server's secret key, since it names the stores' secrets. */
export function schedule(config: Config, keys: Sealer, target: EnableTarget, actor: Actor) {
  const path = pendingPath(config.data);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  rmSync(failedPath(config.data), { force: true });
  writeFileSync(path, `${JSON.stringify({ sealed: keys.seal(JSON.stringify(target)), actor: { id: actor.id, name: actor.name, kind: actor.kind }, at: new Date().toISOString() })}\n`, { mode: 0o600 });
}

/**
 * As the server starts, before it opens anything: the move a running server was asked for. Answers whether it moved,
 * so that the settings are read again. A move that fails leaves the machine as it was, says why in the log, and keeps
 * the reason, without the request's secrets, beside the node file.
 */
export async function enablePending(config: Config, options: Omit<EnableOptions, "actor" | "channel">): Promise<boolean> {
  const path = pendingPath(config.data);
  if (!existsSync(path)) return false;
  const kept = JSON.parse(readFileSync(path, "utf8")) as { sealed: string; actor: Actor };
  try {
    const target = JSON.parse(sealer(() => secretKey(config.secretKey, join(config.data, "secret.key"))).open(kept.sealed)) as EnableTarget;
    const report = await enableCluster(config, target, { ...options, actor: kept.actor, channel: "http" });
    rmSync(path, { force: true });
    options.log?.(report.next);
    return true;
  } catch (error) {
    renameSync(path, failedPath(config.data));
    writeFileSync(failedPath(config.data), `${JSON.stringify({ at: new Date().toISOString(), reason: reason(error) })}\n`, { mode: 0o600 });
    options.log?.(`This machine did not become a cluster's first machine, and runs alone as before: ${reason(error)}`);
    return false;
  }
}

/** `workspace.cluster.enable` on the running server: checks, and keeps the request for the next start. */
export function enableCapability(config: Config, keys: Sealer, events: () => Events | undefined): Capability {
  async function run(input: EnableTarget & { check?: boolean }, context: ExecutionContext): Promise<EnableReport> {
    if (!context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the deployment's administrators make this installation a cluster.");
    const environment = targetEnvironment(config, input);
    const checks = await checkTarget(config, environment);
    if (input.check) {
      return { state: "checked", checks, next: checks.every((check) => check.ok) ? "Every store answers: ask again without check, then restart the server." : "Put right what the checks say, then check again." };
    }
    if (checks.some((check) => !check.ok)) throw refusal(checks);
    schedule(config, keys, input, context.actor);
    const stores = ["database", "objects", "bus"].filter((store) => checks.some((check) => check.store === store));
    await events()?.publish(context, "workspace.cluster.enable.scheduled", { stores });
    return {
      state: "scheduled", checks,
      next: "Restart the workspace server, for example with the service manager: as it starts, it moves its data, files and settings to these stores and becomes the cluster's first machine. Nothing moves while it runs.",
    };
  }
  return { definition: clusterCapabilities.enable, run: run as Capability["run"] };
}
