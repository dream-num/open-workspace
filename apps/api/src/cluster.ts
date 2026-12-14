import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { clusterRoutes, holdsStores, storeRoles, type ClusterRole, type NodeLoad, type NodeState } from "@open-workspace/core/cluster";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Config } from "@open-workspace/server-core/config";
import { startMember, type SearchHandler } from "@open-workspace/server-core/cluster/control";
import { JoinRefused, type Cluster } from "@open-workspace/server-core/cluster";

/*
 * The cluster in the workspace server (N2): the way in machines join by, what a joining machine that holds the stores
 * is given, and this machine's membership when it is one of a cluster's.
 */

/** The variables that say where this machine itself keeps things, which another machine sets for itself. */
const ownToThisMachine = new Set(["WORKSPACE_DATA", "WORKSPACE_WEB_ROOT", "WORKSPACE_RENDER_PAGE", "WORKSPACE_CONFIG_FILE", "WORKSPACE_WORKER", "WORKSPACE_WORKER_INTERVAL",
  // What one process runs, and the files of a gateway's certificate, are each machine's own (N5).
  "WORKSPACE_ROLES", "WORKSPACE_GATEWAY_TLS_CERT", "WORKSPACE_GATEWAY_TLS_KEY",
  // Where a process answers Prometheus is its machine's own address (N7).
  "WORKSPACE_METRICS"]);

/**
 * What a machine that holds the stores is given (design, section 8): the database, the object store, the secret key,
 * how people sign in, the deployment's own Univer license, and the rest of the deployment's settings, less what says
 * where this machine keeps its own files.
 */
export function handOver(config: Config, key: () => Buffer) {
  return (_roles: ClusterRole[]): Record<string, string> => {
    const given: Record<string, string> = {};
    for (const [name, value] of Object.entries(config.variables)) if (!ownToThisMachine.has(name)) given[name] = value;
    given.WORKSPACE_DATABASE = config.database;
    if (config.databaseUrl) given.WORKSPACE_DATABASE_URL = config.databaseUrl;
    given.WORKSPACE_STORAGE = config.storage.kind;
    if (config.storage.kind === "s3") {
      const s3 = config.storage.s3;
      Object.assign(given, {
        WORKSPACE_S3_BUCKET: s3.bucket, WORKSPACE_S3_REGION: s3.region, WORKSPACE_S3_FORCE_PATH_STYLE: String(s3.pathStyle),
        ...(s3.endpoint ? { WORKSPACE_S3_ENDPOINT: s3.endpoint } : {}), ...(s3.prefix ? { WORKSPACE_S3_PREFIX: s3.prefix } : {}),
        ...(s3.accessKeyId ? { WORKSPACE_S3_ACCESS_KEY_ID: s3.accessKeyId, WORKSPACE_S3_SECRET_ACCESS_KEY: s3.secretAccessKey! } : {}),
      });
    }
    given.WORKSPACE_SECRET_KEY = key().toString("base64");
    if (!config.serverLicense.development) Object.assign(given, { UNIVER_LICENSE: config.serverLicense.license, UNIVER_LICENSE_KEY: config.serverLicense.licenseKey });
    return given;
  };
}

const statusOf: Record<string, number> = { forbidden: 403, conflict: 409, precondition_failed: 412, invalid_input: 400, not_found: 404 };

/**
 * Where a machine presents its token. Who is calling is the token, proven without sending it, so the route asks for
 * no session; every answer, refusal or not, is audited by the cluster.
 */
export function serveJoin(app: FastifyInstance, cluster: Cluster) {
  app.post(clusterRoutes.join, { bodyLimit: 64 * 1024 }, async (request, reply) => {
    try {
      return await cluster.join(request.body as Parameters<Cluster["join"]>[0], request.ip);
    } catch (error) {
      if (!(error instanceof WorkspaceError)) throw error;
      const refusal = error instanceof JoinRefused ? { refusal: error.refusal } : {};
      return reply.code(statusOf[error.code] ?? 500).send({ ...error.toBody(), ...refusal });
    }
  });
}

/**
 * This machine as a member of its cluster, when its node file says it is one and its roles hold the stores: its
 * heartbeat in the roster, where this process answers people's requests for `api`, `live` and `collab` (N5), and its control
 * listener at its address. A machine may run its roles in several processes; the one that runs the first of the
 * machine's roles that hold the stores runs the control listener. `removed` is told when it was removed, `state` the
 * machine's state at each heartbeat, and `load` adds what the process counts of itself to each heartbeat.
 *
 * First the machine says which release it runs (N7): the cluster refuses one that would make three releases run side
 * by side, and follows the last machine of an upgrade to the new one.
 */
export async function joinRoster(config: Config, cluster: Cluster, removed: () => void, onError: (error: unknown) => void, state?: (state: NodeState) => void, load?: () => NodeLoad, search?: SearchHandler) {
  const node = config.node;
  if (!node || !holdsStores(node.roles)) return undefined;
  await cluster.arrive();
  const split = (address: string) => {
    const at = address.lastIndexOf(":");
    return { host: address.slice(0, at).replace(/^\[|\]$/g, ""), port: Number(address.slice(at + 1)) };
  };
  const host = split(node.address).host;
  const reached = host.includes(":") ? `[${host}]:${config.port}` : `${host}:${config.port}`;
  const owner = node.roles.find((role) => (storeRoles as readonly string[]).includes(role));
  const entries = config.worker === "only" ? [] : config.roles.filter((role): role is "api" | "collab" | "live" => role === "api" || role === "collab" || role === "live").map((role) => ({ role, address: reached }));
  return await startMember({
    cluster, identity: node, ...(search ? { search } : {}), ...(owner && (config.roles as readonly string[]).includes(owner) ? { listen: split(node.address) } : {}),
    serves: { process: `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`, entries }, removed, onError, ...(state ? { state } : {}), ...(load ? { load } : {}),
  });
}
