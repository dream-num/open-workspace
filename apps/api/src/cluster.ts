import type { FastifyInstance } from "fastify";
import { clusterRoutes, holdsStores, type ClusterRole } from "@open-workspace/core/cluster";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Config } from "@open-workspace/server-core/config";
import { startMember } from "@open-workspace/server-core/cluster/control";
import { JoinRefused, type Cluster } from "@open-workspace/server-core/cluster";

/*
 * The cluster in the workspace server (N2): the way in machines join by, what a joining machine that holds the stores
 * is given, and this machine's membership when it is one of a cluster's.
 */

/** The variables that say where this machine itself keeps things, which another machine sets for itself. */
const ownToThisMachine = new Set(["WORKSPACE_DATA", "WORKSPACE_WEB_ROOT", "WORKSPACE_RENDER_PAGE", "WORKSPACE_CONFIG_FILE", "WORKSPACE_WORKER", "WORKSPACE_WORKER_INTERVAL"]);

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
 * heartbeat in the roster, and its control listener at its address. `removed` is told when it was removed.
 */
export async function joinRoster(config: Config, cluster: Cluster, removed: () => void, onError: (error: unknown) => void) {
  const node = config.node;
  if (!node || !holdsStores(node.roles)) return undefined;
  const at = node.address.lastIndexOf(":");
  return await startMember({
    cluster, identity: node, listen: { host: node.address.slice(0, at).replace(/^\[|\]$/g, ""), port: Number(node.address.slice(at + 1)) }, removed, onError,
  });
}
