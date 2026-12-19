import { PROJECT_MATERIALS } from "@open-workspace/projects-server/material-repository";
import { KNOWLEDGE_REPOSITORY } from "@open-workspace/knowledge-server/repository";
import { MEET_REPOSITORY } from "@open-workspace/meet-server/repository";
import { serveEmbedding } from "./embedding.ts";
import { installedInterfaces } from "./interfaces.ts";
import { INSTALLED_INTERFACES, resolveEffectiveInterface } from "@open-workspace/server-core/config/interface";
import { DOCUMENTS } from "@open-workspace/server-core/documents";
import { COLLABORATION } from "@open-workspace/office-server/collaboration";
import { extensionModule } from "@open-workspace/server-core/extension-module";
import { checkExtensionId, extensionInstallations } from "@open-workspace/server-core/extension-installation";
import { developerCapabilities } from "@open-workspace/core/developer";
import { readFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Agent as HttpAgent, type IncomingMessage } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import type { Socket } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import serveFiles from "@fastify/static";
import swagger from "@fastify/swagger";
import fastify, { LogController, type FastifyBaseLogger } from "fastify";
import { API, routes, type Principal, type ServerStatus, type Session } from "@open-workspace/core/api";
import { accountProfileSettings, type AvatarStyle } from "@open-workspace/core/accounts";
import { ancestorIdsOf } from "@open-workspace/core/departments";
import { administrationLeftOut, type CapabilityDefinition } from "@open-workspace/core/capability";
import { openBlobStores, s3BlobStores, s3Client, storageSkills } from "@open-workspace/connector-storage";
import { operationsEvents } from "@open-workspace/core/operations";
import { ACCESS_REASONS, accessReasons } from "@open-workspace/server-core/access-reasons";
import { ADMIN_PRIVILEGES, ADMIN_ROLE_REPOSITORY, createAdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import { SERVER_SKILLS, platformSkills, serverSkills } from "@open-workspace/server-core/server-skills";
import { createJournal, journalKey, journalTarget, type Journal } from "@open-workspace/server-core/operations/journal";
import { createHold, heldIdentity, holdGate, operationsCapabilityList } from "@open-workspace/server-core/operations/restore";
import { databaseKinds, openWorkspaceDatabase, type DatabaseKind } from "@open-workspace/database/open";
import { ACCESS_REPOSITORY } from "@open-workspace/authorization-server/repository";
import { DECISION_RIGHTS_REPOSITORY } from "@open-workspace/authorization-server/decision-rights-repository";
import { GOAL_INITIATION_POLICY_REPOSITORY } from "@open-workspace/authorization-server/goal-policy-repository";
import { APPROVALS_REPOSITORY } from "@open-workspace/approvals-server/repository";
import { PROJECT_RECORDS_REPOSITORY } from "@open-workspace/projects-server/repository";
import { DECISION_EVIDENCE_REPOSITORY } from "@open-workspace/projects-server/evidence-repository";
import { DECISION_STANCES_REPOSITORY } from "@open-workspace/projects-server/stance-repository";
import { DECISION_BRIEFS_REPOSITORY } from "@open-workspace/projects-server/brief-repository";
import { PROJECT_GOVERNANCE_REPOSITORY } from "@open-workspace/projects-server/governance-repository";
import { DECISION_TIME_REPOSITORY } from "@open-workspace/projects-server/time-service";
import { PROJECT_POLICIES_REPOSITORY } from "@open-workspace/projects-server/policy-repository";
import { PROJECTS_REPOSITORY } from "@open-workspace/projects-server/project-repository";
import { EVIDENCE_EXTRACTION_REPOSITORY } from "@open-workspace/server-core/evidence-extraction";
import { createFeatureSuitesService, FEATURE_SUITES, FEATURE_SUITES_REPOSITORY } from "@open-workspace/server-core/feature-suites";
import { PRODUCT_FEEDBACK_REPOSITORY } from "@open-workspace/server-core/product-feedback";
import { CROSS_SYSTEM_OUTCOMES_REPOSITORY } from "@open-workspace/server-core/outcomes-stages";
import { CROSS_SYSTEM_TRACES_REPOSITORY } from "@open-workspace/server-core/trace-propagation";
import { OUTSIDE_HEALTH_TELEMETRY_REPOSITORY } from "@open-workspace/server-core/outside-health-telemetry";
import { PROCESS_STANDARDS_REPOSITORY } from "@open-workspace/server-core/process-standards";
import { AUTOMATION_REPOSITORY, purgeExpiredRunDetails } from "@open-workspace/automation-server/repository";
import { CALENDAR_REPOSITORY } from "@open-workspace/calendar-server/repository";
import { CALENDAR_COEXISTENCE_REPOSITORY } from "@open-workspace/calendar-server/coexistence-repository";
import { CONTACTS_REPOSITORY } from "@open-workspace/contacts-server/repository";
import { TODO_REPOSITORY } from "@open-workspace/todos-server/repository";
import { MAIL_REPOSITORY } from "@open-workspace/mail-server/repository";
import { REGION_REPOSITORY } from "@open-workspace/region-server/repository";
import { CHAT_REPOSITORY } from "@open-workspace/chat-server/repository";
import { COPILOT_REPOSITORY } from "@open-workspace/copilot-server/repository";
import { AI_FEEDBACK_REPOSITORY } from "@open-workspace/copilot-server/feedback-repository";
import { FILES_REPOSITORY } from "@open-workspace/drive-server/repository";
import { GLOSSARY_REPOSITORY } from "@open-workspace/server-core/glossaries";
import { SETUP_PROBES, SETUP_REPOSITORY, setupProbes } from "@open-workspace/server-core/setup";
import { DATA_EXPORT_RESOURCE, dataExportEvents, type DataExportScope } from "@open-workspace/core/data-export";
import { DATA_EXPORT_AREA, DATA_EXPORT_REPOSITORY, DATA_EXPORTERS, dataExporters, purgeExpiredExports } from "@open-workspace/server-core/data-export";
import { EXPORT_IMPORT_AREA, EXPORT_IMPORT_REPOSITORY, purgeExpiredImportPreviews } from "@open-workspace/server-core/export-import/repository";
import { SECURITY_ALERT_REPOSITORY } from "@open-workspace/server-core/security-alerts";
import { AIOPS_BACKUP_STATUS_PORT, AIOPS_REPOSITORY, createEmergencyStopPort, EMERGENCY_STOP_PORT } from "@open-workspace/server-core/aiops";
import { POSTURE_SIGNALS, postureSignals } from "@open-workspace/server-core/security-posture";
import { ACCOUNT_PROVISIONING } from "@open-workspace/server-core/scim";
import { createRetentionService, RETENTION_PORT, RETENTION_REPOSITORY } from "@open-workspace/server-core/retention";
import { PENDING_CHANGES_REPOSITORY } from "@open-workspace/server-core/pending-changes";
import { createStorageQuotaService, STORAGE_QUOTA_PORT, STORAGE_QUOTA_REPOSITORY } from "@open-workspace/server-core/storage-quota";
import { LANGUAGE_PACK_REPOSITORY } from "@open-workspace/server-core/language-packs";
import { MODELS_REPOSITORY } from "@open-workspace/models-server/repository";
import { MODELS } from "@open-workspace/server-core/models";
import { LEARNING_REPOSITORY } from "@open-workspace/models-server/learning-repository";
import { PROCESS_OPS_REPOSITORY } from "@open-workspace/models-server/process-ops-repository";
import { AI_DISCLOSURE_REPOSITORY } from "@open-workspace/models-server/disclosure-repository";
import { LEARNING_GOVERNANCE, LEARNING_S3_UPLOADER } from "@open-workspace/server-core/learning";
import { SITES_REPOSITORY } from "@open-workspace/sites-server/repository";
import { FORMS_REPOSITORY } from "@open-workspace/forms-server/repository";
import { TRANSLATION_REPOSITORY } from "@open-workspace/translation-server/repository";
import { MEETING_SUMMARIES } from "@open-workspace/minutes-server/repository";
import { TRANSCRIPTS } from "@open-workspace/transcription-server/repository";
import { RECORDING_REPOSITORY } from "@open-workspace/recording-server/repository";
import { OFFICE_REPOSITORY, organizationStyleTemplates } from "@open-workspace/office-server/repository";
import { NOTIFICATIONS_REPOSITORY } from "@open-workspace/notifications-server/repository";
import { accountModules, createAccountProvisioning, localAgents } from "@open-workspace/identity-server";
import { ACCOUNTS_REPOSITORY } from "@open-workspace/identity-server/repository";
import { APPS_REPOSITORY } from "@open-workspace/identity-server/apps-repository";
import { PLATFORM_GRANT_REPOSITORY } from "@open-workspace/identity-server/chat-platform-grants-repository";
import { PLATFORM_SCHEDULE_REPOSITORY } from "@open-workspace/identity-server/chat-platform-schedules-repository";
import { CHAT_TARGET_REPOSITORY } from "@open-workspace/identity-server/chat-targets-repository";
import { CHAT_PLATFORM_REPOSITORY, purgeChatDeliveries } from "@open-workspace/identity-server/chat-platform-repository";
import { OUTSIDE_TRANSPORT, type GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";
import { guardOutsideSocket, KEPT_CONNECTIONS, keptConnections, OUTSIDE_SOCKET, openPublicSocket, type OpenOutsideSocket } from "@open-workspace/server-core/kept-connections";
import { checkAddress, guardedLookup, sendPublic } from "@open-workspace/server-core/subscriptions/webhooks";
import { CHAT_PLATFORMS, chatPlatforms } from "@open-workspace/server-core/chat-platforms";
import { createResourceLinks, RESOURCE_LINKS } from "@open-workspace/server-core/resource-links";
import { ORGANIZATION_REPOSITORY } from "@open-workspace/organization-server/repository";
import { COLLABORATION_STORAGE } from "@open-workspace/office-server/storage";
import { serveCapabilities, statusOf } from "@open-workspace/protocol-http";
import { createResultStore, loadInstructions, mcpSkills, resultCapabilities, serveTools, skillCapabilities } from "@open-workspace/protocol-mcp";
import { clusterMediaNodes, RTC_MEDIA_NODES } from "@open-workspace/rtc-server/media-cluster";
import { RTC_REPOSITORY } from "@open-workspace/rtc-server/repository";
import { JOIN_GRANT_USES } from "@open-workspace/server-core/call-permissions";
import { CALL_VOICE_SESSIONS } from "@open-workspace/server-core/call-agents";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { MENTION_TASK_RECORD, TASK_BEARER, type AuthenticateTaskBearer } from "@open-workspace/server-core/task-credentials";
import { CAPABILITIES, contextFor, createRegistry, type Capability } from "@open-workspace/server-core/capabilities";
import { createEvents, EVENTS, type Events } from "@open-workspace/server-core/events";
import { BUS, createMemoryBus, type Bus } from "@open-workspace/server-core/bus";
import { createCache, createNotices, noticeTopics, readSettingNotice } from "@open-workspace/server-core/bus/notices";
import { createRedisBus } from "@open-workspace/server-core/bus/redis";
import { createSubscriptions, subscriptionSettings } from "@open-workspace/server-core/subscriptions";
import { subscriptionCapabilities } from "@open-workspace/server-core/subscriptions/capabilities";
import { taskCapabilities } from "@open-workspace/server-core/tasks/capabilities";
import { searchReplicas, SEARCH_REPLICAS } from "@open-workspace/server-core/search-replicas";
import { createClusterService, sharedStores } from "@open-workspace/server-core/cluster";
import { sharedCooldowns, SHARED_COOLDOWNS } from "@open-workspace/server-core/cluster/repository";
import { clusterCapabilities } from "@open-workspace/server-core/cluster/capabilities";
import { clusterEvents } from "@open-workspace/core/cluster";
import { handOver, joinRoster, serveJoin } from "./cluster.ts";
import { enableCapability } from "./enable.ts";
import { certificateCapabilities } from "./public-https.ts";
import { publicHttps } from "@open-workspace/server-core/tls/public";
import { keepToRoles } from "./roles.ts";
import { announceEndings } from "@open-workspace/server-core/tasks/events";
import { createTasks, TASKS } from "@open-workspace/server-core/tasks";
import { createRequests, REQUESTS, type Requests } from "@open-workspace/server-core/requests";
import { requestCapabilities, requestResourceResolver } from "@open-workspace/server-core/requests/capabilities";
import { DAY_MS, REQUEST_LIFE_DAYS, REQUEST_LIFE_SETTING, requestEvents } from "@open-workspace/core/request";
import { startWorker, type Worker } from "@open-workspace/server-core/worker";
import type { Config } from "@open-workspace/server-core/config";
import { DeploymentError, loadDeployment } from "@open-workspace/server-core/config/loader";
import { purgeExpiredEvents } from "@open-workspace/server-core/events/repository";
import { eventStorageDays, organizationSettings, platformSettings, workspaceDisplay } from "@open-workspace/server-core/config/platform";
import { CONFIG_REPOSITORY } from "@open-workspace/server-core/config/repository";
import { SECRETS, sealedSecrets, sealer, secretKey } from "@open-workspace/server-core/config/secrets";
import { CONFIGURATION, createConfiguration, type ConfigurationService } from "@open-workspace/server-core/config/service";
import { Bindings, startModules } from "@open-workspace/server-core/host";
import { manifestProblems } from "@open-workspace/server-core/manifest";
import { IDENTITY, LOCAL_USER, localIdentity, type Identity } from "@open-workspace/server-core/identity";
import { LOCALIZATION, productLocalization, type LocalizationResolver } from "@open-workspace/server-core/localization";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { AGENT_DELEGATIONS } from "@open-workspace/server-core/agent-delegations";
import { FLOW_TASK_REVIEWERS, SERVICE_ACCOUNTS } from "@open-workspace/server-core/service-accounts";
import { BLOB_STORAGE } from "@open-workspace/server-core/storage";
import { DEFAULT_WORKSPACE, SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { taskEvents } from "@open-workspace/core/task";
import { errorForChannel, isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { transportSettingKeys } from "@open-workspace/core/transport";
import { isAllowedOrigin, parseTrustedProxies, requestTransport } from "@open-workspace/server-core/transport";
import { administers, type Member } from "@open-workspace/core/organization";
import { createContext, SERVICE_LABELS, SettingError, type ServerModule } from "@open-workspace/server-core/module";
import { MONITORING_HEALTH } from "@open-workspace/server-core/monitoring";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import { installationSignIn } from "./installation.ts";
import { serveLive, type AttachLive } from "./live.ts";
import { admitCapabilities } from "./admission.ts";
import { errorFields, fastifyLogger, observeRequests, REQUEST_ID, ROUTE, silent, type Logger, type Routed } from "./logs.ts";
import { collaborationChanges, collaborationRooms, createMetrics, processMetrics, serveMetrics, socketCounter, workspaceMetrics } from "./metrics.ts";
import { createMonitoring } from "./monitoring.ts";
import { collaborationOf } from "@open-workspace/server-core/cluster/gateway";
import { platformTaskPages } from "./chat-platform-task-page.ts";
import { installed, serviceLabels } from "./modules.ts";

/*
 * The workspace server, put together. This is the one place that binds what is not a module's to offer: the
 * stores the database layer answers, and who is asking when there are no accounts. To add a part to the server,
 * write a module (platform/server-core/src/module.ts says what one is, `pnpm new:module` makes one) and say so in
 * its package.json; `pnpm modules` adds it to `installed`, its manifest says what it needs, and the host starts it
 * in order (host.ts).
 *
 * What the deployment loads is its choice: WORKSPACE_MODULES lists the modules, and `none` leaves the host
 * alone, with who is asking, the catalog of capabilities and the server's status (AT-25).
 */

/**
 * The modules this server has, as each says of itself in its package.json (scripts/modules.mjs writes the list into
 * modules.ts). Accounts are loaded by WORKSPACE_AUTH, not by this list.
 */
export { installed };
export const { version } = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { version: string };

const DAY = 24 * 60 * 60 * 1000;

/** The kind of task that runs a capability declared `execution: "task"`. */
const CAPABILITY_RUN = "workspace.capability.run";

/** Stops taking connections and lets the requests in hand finish within `graceMs`; then ends what is still open. */
async function closeHttp(app: ReturnType<typeof fastify>, graceMs: number) {
  let wait: NodeJS.Timeout | undefined;
  const closed = app.close();
  const timedOut = await Promise.race([closed.then(() => false), new Promise<boolean>((resolve) => { wait = setTimeout(() => resolve(true), graceMs); })]);
  clearTimeout(wait);
  if (timedOut) app.server.closeAllConnections();
  await closed;
}

export interface WorkspaceServer {
  app: ReturnType<typeof fastify>;
  /** Lines to print once the server listens. */
  notes(): Promise<string[]>;
  close(): Promise<void>;
}

export async function compose(config: Config, available: ServerModule[] = installed, installation?: { loginLink: boolean },
  /**
   * The bus between machines (N3): one of the process's own unless given, as the tests give machines one they share.
   * The release this machine runs, `version` unless given, as the tests of upgrades give one (N7); the log, which
   * main.ts makes as WORKSPACE_LOG describes: none unless given, so that a server the tests put together is quiet (N7).
   * `accounts` lets a test that stands in for a port of Identity's take it from Identity's own modules.
   */
  machine: { bus?: Bus; version?: string; log?: Logger; outsideTransport?: GuardedOutsideTransport; accounts?: (modules: ServerModule[]) => ServerModule[];
    liveChecks?: Parameters<typeof serveLive>[1]["checks"];
    liveTransport?: (attach: AttachLive) => void;
    /** Optional benchmark adapter. Production installation requires no native routing artifact. */
    liveBinding?: Parameters<typeof serveLive>[1]["localBinding"];
    /** How outside WebSockets are opened, and how fast kept connections change hands: the tests' stand-ins. */
    clock?: () => number; taskClock?: () => number; outsideSocket?: OpenOutsideSocket; keptConnections?: { leaseMs?: number; intervalMs?: number } } = {}): Promise<WorkspaceServer> {
  const release = machine.version ?? version;
  const log = machine.log ?? silent;
  // What this process measures (N7): served to Prometheus only where WORKSPACE_METRICS says, counted all the same.
  const metrics = createMetrics();
  const gauges = workspaceMetrics(metrics, { version: release, roles: config.roles, ...(config.node ? { node: config.node.node } : {}) });
  // The cluster's features are the modules this copy has, whatever extensions a data directory adds (N2).
  const features = available.filter((module) => !module.manifest.testing).map((module) => module.manifest.id);
  const installations = await extensionInstallations(config.data);
  const extensions = installations.filter(entry => entry.state === "enabled").map(entry => entry.manifest);
  for (const extension of extensions) checkExtensionId(extension.id, available);
  available = [...available, ...extensions.map(extensionModule)];
  // A module made for the tests is not there at all unless the server runs for them.
  available = available.filter((module) => !module.manifest.testing || config.testing);
  if (!databaseKinds.includes(config.database as DatabaseKind)) {
    throw new SettingError(`WORKSPACE_DATABASE=${config.database} is not a database this server has. Choose "sqlite", the default, or "postgres".`);
  }
  if (config.database === "postgres" && !config.databaseUrl) {
    throw new SettingError("WORKSPACE_DATABASE=postgres needs WORKSPACE_DATABASE_URL, the address of its database, such as postgres://workspace:…@db.example.com:5432/workspace.");
  }
  const installedIds = new Set(installations.map(entry => entry.manifest.id));
  const unknown = (config.modules ?? []).filter((id) => !available.some((module) => module.manifest.id === id) && !installedIds.has(id));
  if (unknown.length) {
    throw new SettingError(`WORKSPACE_MODULES names ${unknown.join(", ")}, which this server does not have. It has ${available.filter((module) => module.manifest.state !== "planned").map((module) => module.manifest.id).join(", ")}, or none.`);
  }
  // A planned module is listed and never started; naming one is a mistake worth saying.
  const planned = (config.modules ?? []).filter((id) => available.some((module) => module.manifest.id === id && module.manifest.state === "planned"));
  if (planned.length) throw new SettingError(`WORKSPACE_MODULES names ${planned.join(", ")}, which ${planned.length === 1 ? "is" : "are"} planned and not built yet.`);
  const buildable = available.filter((module) => module.manifest.state !== "planned");
  const loaded = config.modules ? buildable.filter((module) => config.modules!.includes(module.manifest.id)) : [...buildable];

  // A machine that joined for a role without the stores runs that service's own package, not this server (N2).
  if (config.node && !config.node.roles.some((role) => ["api", "collab", "worker", "search", "live"].includes(role))) {
    throw new SettingError(`This machine joined its cluster as ${config.node.roles.join(", ")}, which the workspace server does not run: start that service with the node file in ${config.data}.`);
  }
  const stores = { database: config.database, objects: config.storage.kind, bus: config.bus.kind };
  if (config.node && !sharedStores(stores)) {
    throw new SettingError("A joined store role requires PostgreSQL, S3-compatible storage and a shared Redis bus (WORKSPACE_BUS).");
  }
  const storage = openBlobStores(config.storage, config.data);
  try {
    await storage.stores.ping();
  } catch {
    await storage.stores.close();
    throw new SettingError(config.storage.kind === "s3"
      ? "The configured S3 bucket did not answer. Check the endpoint, bucket, region and access credentials."
      : "The local storage directory could not be opened. Check WORKSPACE_DATA and its permissions.");
  }
  // The workspace's data. A module that stores something is handed the database's answer to its repository
  // interface, so the module itself holds no SQL and another database is another set of answers.
  const database = await openWorkspaceDatabase(config.database as DatabaseKind, {
    directory: config.data, url: config.databaseUrl, replicaUrl: config.databaseReplicaUrl, pool: config.databasePool,
    liveDelivery: config.roles.length === 1 && config.roles.includes("live"),
    failoverWait: config.databaseFailoverWait, ...(config.node ? { self: config.node.node } : {}),
  })
    .catch(async (error: unknown) => {
      await storage.stores.close();
      // The address may hold a password, so the reason is the driver's and the address is not repeated.
      throw new SettingError(`The ${config.database === "postgres" ? "PostgreSQL database WORKSPACE_DATABASE_URL names" : "SQLite database in WORKSPACE_DATA"} could not be opened: ${error instanceof Error ? error.message : String(error)}`);
    });
  // The bus on the Redis protocol, once this server opened one of its own: closed with the data on every way out.
  let ownBus: Bus | undefined;
  const closeData = async () => {
    try { await ownBus?.close(); await database.close(); } finally { await storage.stores.close(); }
  };
  // The settings of the platform and of every module the server has, loaded or not, so that a variable meant for
  // a module that is not loaded is not reported as unknown. A value that does not fit stops the server.
  const setup = config.auth === "local"
    ? await installationSignIn(config, database.accounts, installation)
      .catch(async (error: unknown) => { await closeData(); throw error; }) : undefined;
  // The private page of a chat platform task reads the task store itself, so it is put together here (AGP-090).
  // A test that answers the task with an agent of its own passes a module of the same id, which stands in for it.
  const taskPages = platformTaskPages(database);
  const accounts = (machine.accounts ?? (modules => modules))([...accountModules(setup?.sessions), ...(available.some(module => module.manifest.id === taskPages.manifest.id) ? [] : [taskPages])]);
  const hasAccounts = config.auth !== "local" || Boolean(setup);
  const all = [...available, ...accounts];
  const wrong = manifestProblems(all);
  if (wrong.length) {
    await closeData();
    throw new SettingError(wrong.join(" "));
  }
  const definitions = [...platformSettings, ...organizationSettings, ...subscriptionSettings, ...all.flatMap(({ manifest }) => manifest.configuration ?? [])];
  // The server's key seals the settings' secrets, those modules keep of their own, such as the keys of connections to
  // models, and the secrets of outside subscriptions alike.
  const keys = sealer(() => secretKey(config.secretKey, join(config.data, "secret.key")));
  const certificates = publicHttps(config, keys);
  const secrets = sealedSecrets(database.config, keys);
  // A server started on restored data is held until one of the deployment's administrators releases it, and one
  // restored apart, for a drill, never writes the production journal (EN3, decision 0045).
  let startWork = () => {};
  // The release is told as an event of the workspace's, once the bus exists.
  let bus: Events | undefined;
  const hold = createHold({ repository: database.operations.restores, events: () => bus, onRelease: () => startWork() });
  await hold.load();
  let journal: Journal | undefined;
  if (config.journal && !hold.apart()) {
    try {
      const target = journalTarget(config.journal, config.data, config.storage.kind === "s3"
        ? (bucket, prefix) => s3BlobStores({ client: s3Client((config.storage as { s3: Parameters<typeof s3Client>[0] }).s3), bucket, ...(prefix ? { prefix } : {}), owned: true }).area("journal") : undefined);
      journal = createJournal({ target, key: journalKey(secretKey(config.secretKey, join(config.data, "secret.key"))), onError: (error) => console.error(`The journal could not be written: ${error instanceof Error ? error.message : String(error)}`) });
    } catch (error) {
      await closeData();
      throw new SettingError(error instanceof Error ? error.message : String(error));
    }
  }
  // The bus between machines (N3): this machine's id on it is its id in the cluster. A machine of one keeps it in the
  // process; machines that share one speak the Redis protocol to the Valkey WORKSPACE_BUS names, and do not start
  // without it.
  const node = config.node?.node ?? randomUUID();
  const machines = machine.bus ?? (config.bus.kind === "redis"
    ? await createRedisBus({ urls: config.bus.urls, log: (message) => console.error(message) })
      .catch(async (error: unknown) => {
        await closeData();
        throw new SettingError(error instanceof Error ? error.message : String(error));
      })
    : createMemoryBus());
  if (!machine.bus) ownBus = machines;
  const notices = createNotices(machines, { node, log: (error) => log.error("A notice between machines failed.", errorFields(error)) });
  let configuration: ConfigurationService;
  try {
    configuration = createConfiguration({
      definitions, deployment: loadDeployment(definitions, config.variables, config.deploymentFile), repository: database.config, secrets, notices,
      groupsOf(workspace, user, transactional) {
        const lookup = () => database.organization.groupsOf(workspace, user);
        return transactional && database.organization.withTransactionReads ? database.organization.withTransactionReads(lookup) : lookup();
      },
      departmentChainOf(workspace, target, transactional) {
        const lookup = async () => {
          let departmentId = target.department;
          if (!departmentId && target.user) {
            departmentId = (await database.organization.memberDepartments(workspace, target.user)).primaryDepartmentId ?? undefined;
          }
          if (!departmentId) return [];
          const department = await database.organization.department(workspace, departmentId);
          return department ? ancestorIdsOf(department.path) : [];
        };
        return transactional && database.organization.withTransactionReads ? database.organization.withTransactionReads(lookup) : lookup();
      },
    });
  } catch (error) {
    await closeData();
    throw new SettingError(error instanceof DeploymentError || error instanceof Error ? error.message : String(error));
  }
  // Which services each organization has (EXT-11): what the deployment loaded, less what the organization turned off.
  // The modules everything stands on cannot be turned off, whatever the setting holds.
  const essential = new Set(["workspace", ...all.filter(({ manifest }) => manifest.essential).map(({ manifest }) => manifest.id)]);
  // Asked for every call, task and event, so kept for a few seconds, and dropped on every machine when it changes (N3).
  const currentServicesOff = async (workspace: string): Promise<ReadonlySet<string>> =>
    new Set((await configuration.value<string[]>("workspace.servicesOff", { organization: workspace }) ?? []).filter(id => !essential.has(id)));
  const servicesOff = createCache({
    notices, topic: noticeTopics.settings, ttlMs: 5_000,
    load: currentServicesOff,
    keysOf(key) {
      const changed = readSettingNotice(key);
      return changed.key !== "workspace.servicesOff" ? [] : changed.organization ? [changed.organization] : "all";
    },
  });
  const modulesOff = (workspace: string, options?: { fresh: true }) => options?.fresh ? currentServicesOff(workspace) : servicesOff.get(workspace);
  let featureSuitesModelsConfigured: ((workspace: string) => Promise<boolean>) | undefined;
  const featureSuites = createFeatureSuitesService({
    repository: database.featureSuites,
    now: machine.clock,
    modelsConfigured: async (workspace) => Boolean(featureSuitesModelsConfigured && await featureSuitesModelsConfigured(workspace)),
  });
  const localize: LocalizationResolver = async (subject) => await started?.find(LOCALIZATION)?.resolve(subject) ?? productLocalization;
  // Tasks, events and the audit log (decision 0021). A task runs as the one who asked for it, and only while they
  // still belong to its organization: their membership is looked up again before each attempt. One an app asked for
  // runs only while the app's grant stands, with what the grant allows now (AG-04, AT-13).
  // A task someone asked for tells of its end with an event, kept with the end (AGF-005).
  let announce: ((task: Parameters<ReturnType<typeof announceEndings>>[0]) => Promise<void>) | undefined;
  // A task whose step waits for a request asks where the request stands, as it starts waiting and before it runs again (AP3).
  let requests: Requests | undefined;
  // SQLite shares a single synchronous writer with the embedded worker. Let
  // closely spaced page requests (including module imports) keep priority over
  // bulk catch-up. A single request must never suspend background work.
  const interactiveGraceMs = 1000;
  let foregroundUntil = 0;
  let interactiveRequests = 0;
  const foreground = config.worker === "embedded" && config.database === "sqlite"
    ? () => interactiveRequests > 0 || performance.now() < foregroundUntil : undefined;
  const tasks = createTasks({
    foreground,
    databasePool: config.worker === "embedded" ? () => database.pool() : undefined,
    repository: database.work.tasks, now: machine.taskClock, modulesOff, localize, asked: async (id) => requests?.standing(id),
    // A machine of a cluster takes its leases under its own id, so that they go back when it is removed (N2).
    ...(config.node ? { leasePrefix: `${config.node.node}/` } : {}), ending: (task) => announce?.(task) ?? Promise.resolve(),
    // Counted once the end is committed (N7).
    onEnded: (task) => {
      gauges.ended.inc({ queue: task.queue, kind: task.kind, state: task.state });
      if (task.startedAt !== undefined && task.endedAt !== undefined) gauges.taskSeconds.observe({ queue: task.queue }, Math.max(0, task.endedAt - task.startedAt) / 1000);
    },
    async contextOf(task, reach): Promise<ExecutionContext | undefined> {
      const context: ExecutionContext = {
        workspace: task.workspace, actor: task.actor, scopes: task.scopes, channel: "automation", requestId: randomUUID(),
        correlationId: task.correlationId, causationId: task.requestId,
      };
      if (task.grantId) {
        // A trusted terminal's work is trusted at each step only while that trust holds, read again here (K1).
        // Work queued at or before an administrator signed its person out stops with the sign-out (BP18).
        const principal: Principal | null = await identity?.delegation?.(task.grantId, { id: task.actor.id, name: task.actor.name }, reach?.trust, task.createdAt) ?? null;
        if (!principal?.via || principal.workspace?.id !== task.workspace) throw new WorkspaceError("forbidden", "The access of the app that asked for it was taken back.");
        return { ...context, role: principal.workspace.role, scopes: task.scopes.filter((scope) => principal.scopes.includes(scope)), delegation: principal.via };
      }
      if (task.actor.kind === "service" && hasAccounts) {
        // Only an in-process model slot may run for a credentialless agent. A replacement appointment cannot resume it.
        const appointment = (task.input as { appointment?: unknown } | undefined)?.appointment;
        if (typeof appointment === "string" && task.kind.startsWith("models.") && task.kind.endsWith(".call") && !task.scopes.includes("admin")) {
          const active = await started?.find(AGENT_DELEGATIONS)?.of(task.workspace, task.actor.id);
          if (active?.some(entry => entry.id === appointment && entry.agent.kind === "space")) return { ...context, role: "guest" };
        }
        // Organization flows enqueue model work as the service account itself, without a person's membership or an app grant.
        const account = await started?.find(SERVICE_ACCOUNTS)?.of(task.actor.id);
        if (!account?.active || account.workspace !== task.workspace || !task.scopes.every(scope => scope !== "admin" && account.scopes?.includes(scope))) {
          throw new WorkspaceError("forbidden", "The service account can no longer do the queued work in this organization.");
        }
        return { ...context, role: "guest" };
      }
      const memberships = started?.find(MEMBERSHIPS);
      if (task.actor.kind === "system" || !memberships) return context;
      const there = (await memberships.of(task.actor.id)).find((workspace) => workspace.id === task.workspace);
      return there && { ...context, role: there.role };
    },
  });
  // Connections the workers keep open, one process holding each by a lease of the cluster's (BRG-061). The holder is
  // this process, so that two processes of one machine never share a lease.
  const keptOpen = keptConnections({ leases: database.cluster, holder: `${node}/${randomUUID()}`, ...machine.keptConnections,
    onError: (error) => log.error("A kept connection failed.", errorFields(error)) });
  // Multiple processes on one joined machine share its node id. Only the
  // publishing process has already told its listeners about the commit.
  const publisher = randomUUID();
  const events: Events = createEvents({ outbox: database.work.outbox, tasks, modulesOff, bus: {
    bus: machines, node: publisher,
    directTypes: config.liveDirect ? ["chat.message.created", "chat.read.changed", "chat.notification.created"] : undefined,
    log: (error) => log.error("An event could not be relayed between machines.", errorFields(error)),
  } });
  bus = events;
  // The kinds of event every loaded module declares, before any of them publishes one, and the workspace's own.
  for (const module of [...loaded, ...(hasAccounts ? accounts : [localAgents])]) events.declare(module.manifest.id, module.manifest.events ?? []);
  events.declare("workspace", [...taskEvents, ...requestEvents, ...Object.values(operationsEvents), ...clusterEvents]);
  if (journal) events.listen((event) => journal!.observe(event));
  // The cluster this server belongs to (N2): every installation is a cluster of one at first; machines join by token.
  const cluster = createClusterService({
    repository: database.cluster, audit: database.work.audit, events, notices, sealer: keys, version: release, features,
    stores, self: config.node?.node,
    handOver: handOver(config, () => secretKey(config.secretKey, join(config.data, "secret.key"))),
    release: async (node, at) => await database.work.tasks.releaseHeld(`${node}/`, at),
  });
  announce = announceEndings(events, { capabilityOf: (task) => task.kind === CAPABILITY_RUN ? (task.input as { capability?: string }).capability : undefined });
  // Outside subscriptions and callbacks (X1): events delivered as signed webhooks, each as its subscriber may see it.
  const subscriptions = createSubscriptions({
    repository: database.work.subscriptions, outbox: database.work.outbox, events, tasks, sealer: keys, modulesOff, testing: config.testing,
    traces: database.crossSystemTraces,
    authorization: () => started?.find(AUTHORIZATION),
    delegation: async (grant, user) => await identity?.delegation?.(grant, user) ?? null,
    async roleOf(workspace, user) {
      const memberships = started?.find(MEMBERSHIPS);
      return memberships ? (await memberships.of(user)).find((entry) => entry.id === workspace)?.role : null;
    },
    privateNetworks: async () => await configuration.value<boolean>("workspace.webhooks.privateAddresses") ?? false,
    retentionDays: async (workspace) => await configuration.value<number>("workspace.events.retentionDays", { organization: workspace }) ?? 7,
  });
  // The catalog of capabilities. In the tests every output is checked against its schema as well.
  let started: Awaited<ReturnType<typeof startModules>> | undefined;
  // Requests and their decisions (AP3): one service for confirmations, access, grants and exceptions. Its deciders
  // are told by the notifications module, which listens to it; the administrators are read from the directory.
  requests = createRequests({
    taskReviewers: () => started?.find(FLOW_TASK_REVIEWERS),
    async organizationAppearance(workspace, id) {
      const account = await started?.find(SERVICE_ACCOUNTS)?.of(id);
      if (account?.workspace === workspace && account.agentProfile) return { name: account.name, face: account.agentProfile.face };
    },
    repository: database.work.requests, events, tasks, log: (error) => log.error("A request's people could not be told.", errorFields(error)),
    lifeMs: async (workspace) => (await configuration.value<number>(REQUEST_LIFE_SETTING, { organization: workspace }) ?? REQUEST_LIFE_DAYS) * DAY_MS,
    async administrators(workspace) {
      return (await activeMembers(workspace)).filter((member) => administers(member.role)).map((member) => member.userId);
    },
    // A deployment of one person: they hold the administrators' level and the member's, and decide what they asked (AGP-010).
    // Without the organization module there are no members: the workspace's one person is all there is.
    async alone(workspace) {
      try {
        return (await activeMembers(workspace)).length <= 1;
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "not_found") return true;
        throw error;
      }
    },
  });
  async function activeMembers(workspace: string) {
    const members = await registry.execute("organization.member.list", {}, { workspace, role: "admin", actor: SYSTEM_ACTOR, scopes: ["read"], channel: "automation", requestId: randomUUID() }) as Member[];
    return members.filter((member) => member.state === "active");
  }
  const registry = createRegistry({
    requests,
    mentionTask: async (workspace, id) => started?.find(MENTION_TASK_RECORD)?.(workspace, id),
    checkOutputs: config.testing, idempotency: database.work.idempotency, modulesOff,
    enabledFeatureSuites: (workspace) => featureSuites.configuredEnabled(workspace),
    localize,
    // Each call counted, and written to the log with its request id, which its audit record keeps too (N7).
    onExecuted(record) {
      gauges.capabilities.inc({ capability: record.capability, channel: record.channel, outcome: record.outcome });
      log.info("capability", { requestId: record.requestId, capability: record.capability, channel: record.channel, outcome: record.outcome, workspace: record.workspace, actor: record.actor.id });
    },
    // Each audit record also goes to the journal, which keeps those of calls that took access away.
    audit: journal ? { ...database.work.audit, add: async (record, options) => { await database.work.audit.add(record, options); journal!.audited(record); } } : database.work.audit,
    gate: async (id, definition, context) => {
      await holdGate(hold, id, definition.kind);
      if (
        definition.effect !== "none"
        && context.actor.kind !== "system"
        && definition.module !== "region"
        && definition.module !== "regionfixture"
        && definition.module !== "regiontarget"
        && definition.module !== "identity"
        && definition.module !== "workspace"
        && id !== "admin.setting.change"
      ) {
        const region = started?.find(REGION_POLICY);
        if (region) await region.check(context, "store", { service: definition.module });
      }
    },
    // Administration reaches apps over MCP only where the organization opened it (ADM-06, AT-50).
    administrationOverMcp: async (workspace) => await configuration.value<boolean>("workspace.mcpAdministration", { organization: workspace }) ?? false,
    // Long work runs in the worker as whoever asked, checked again when it runs (decision 0021).
    // A caller that gave a callback address is told when the task ends: the callback is made first, for the task's id.
    defer(id, input, context, options) {
      const key = context.idempotencyKey && JSON.stringify([context.actor.id, context.delegation?.grant, context.idempotencyKey]);
      const enqueue = async (task?: string) => {
        // Existing task handles survive an upgrade from the capability-wide key. Only the original principal can resume one.
        const older = key && await database.work.tasks.byKey(context.workspace, CAPABILITY_RUN, `${id}:${context.idempotencyKey}`);
        const prior = older && older.actor.id === context.actor.id && older.grantId === context.delegation?.grant ? await tasks.get(older.id) : undefined;
        const queued = prior ?? await tasks.enqueue(CAPABILITY_RUN, { capability: id, input, channel: context.channel }, context,
          { priority: "interactive", ...(task ? { id: task } : {}), ...(key ? { idempotencyKey: key } : {}) });
        if (key) {
          const saved = (await database.work.tasks.get(queued.id))?.input as { capability: string; input: unknown } | undefined;
          if (!saved || saved.capability !== id || !isDeepStrictEqual(saved.input, input)) {
            throw new WorkspaceError("conflict", "That idempotency key was used for another call. Use a new key for a new call.");
          }
        }
        return queued;
      };
      return options?.callback ? subscriptions.withCallback(context, options.callback, enqueue) : enqueue();
    },
    // What a capability says it does to each resource, the authorization service decides, before it runs (W5).
    async authorize(context, _definition, uses) {
      if (!uses.length) return;
      const authorization = started?.find(AUTHORIZATION);
      if (!authorization) return;
      for (const { resource, action } of uses) await authorization.check(context, resource, action as Parameters<typeof authorization.check>[2]);
    },
  });
  const adminPrivileges = createAdminPrivilegeService({
    manifests: all.map((entry) => entry.manifest),
    repository: database.organization,
    directory: database.organization,
    notices,
    now: machine.clock,
  });
  registry.registerAdminPrivileges(adminPrivileges);
  tasks.defineQueue({ name: "capabilities", concurrency: 4, timeoutMs: 10 * 60_000, maxWaiting: 100_000, maxWaitingPerOrganization: 10_000, organizationShare: 2 });
  tasks.define({
    kind: CAPABILITY_RUN, queue: "capabilities", maxAttempts: 3,
    description: "Runs a capability that answers with a task, as whoever asked for it.",
    // Through the way it was asked, so that what that way may do is checked again when it runs.
    run: (input: { capability: string; input: unknown; channel: ExecutionContext["channel"] }, { context, signal }) =>
      registry.execute(input.capability, input.input, { ...context, channel: input.channel }, signal),
  });
  const platforms = chatPlatforms();
  // The skills agents are given (AGF-018, X9): each module and connector adds its own as it starts; added here are
  // those of what is not a module, the MCP adapter's, the platform's and the storage connector's.
  const skills = serverSkills(version);
  skills.add("mcp", mcpSkills);
  skills.add("workspace", platformSkills);
  skills.add("storage", storageSkills);
  let outside = machine.outsideTransport ?? sendPublic;
  if (config.testing) {
    const { browserChatPlatform, chatFixtureTransport } = await import("./chat-platform-fixture.ts");
    platforms.register(browserChatPlatform);
    outside = chatFixtureTransport(outside);
  }
  let monitoring: ReturnType<typeof createMonitoring> | undefined;
  const replicas = config.node && (config.roles.includes("search") || config.searchEngine === "replicas")
    ? searchReplicas(cluster, config.node) : undefined;
  const bindings = new Bindings()
    .bind(INSTALLED_INTERFACES, installedInterfaces)
    .bind(SERVICE_LABELS, { workspace: workspaceDisplay, ...serviceLabels })
    .bind(MONITORING_HEALTH, { snapshot: () => monitoring!.snapshot() })
    .bind(TASKS, tasks)
    .bind(REQUESTS, requests)
    .bind(EVENTS, events)
    .bind(BUS, machines)
    .bind(AUDIT_LOG, database.work.audit)
    .bind(JOIN_GRANT_USES, database.work.idempotency)
    .bind(RTC_REPOSITORY, database.rtc)
    .bind(RTC_MEDIA_NODES, clusterMediaNodes(cluster, config.node))
    .bind(CAPABILITIES, registry)
    .bind(FILES_REPOSITORY, database.files)
    .bind(OUTSIDE_TRANSPORT, outside)
    .bind(SHARED_COOLDOWNS, sharedCooldowns(database.cluster))
    .bind(KEPT_CONNECTIONS, keptOpen)
    .bind(OUTSIDE_SOCKET, machine.outsideSocket ? guardOutsideSocket(machine.outsideSocket) : openPublicSocket)
    .bind(CHAT_PLATFORMS, platforms)
    .bind(RESOURCE_LINKS, createResourceLinks(config.url ?? `http://localhost:${config.port}`))
    .bind(ACCOUNTS_REPOSITORY, database.accounts)
    .bind(APPS_REPOSITORY, database.apps)
    .bind(PLATFORM_GRANT_REPOSITORY, database.platformGrants)
    .bind(PLATFORM_SCHEDULE_REPOSITORY, database.platformSchedules)
    .bind(CHAT_PLATFORM_REPOSITORY, database.chatPlatforms)
    .bind(CHAT_TARGET_REPOSITORY, database.chatTargets)
    .bind(ORGANIZATION_REPOSITORY, database.organization)
    .bind(ADMIN_ROLE_REPOSITORY, database.organization)
    .bind(ADMIN_PRIVILEGES, adminPrivileges)
    .bind(APPROVALS_REPOSITORY, database.approvals)
    .bind(PROJECT_RECORDS_REPOSITORY, database.projectRecords)
    .bind(DECISION_EVIDENCE_REPOSITORY, database.decisionEvidence)
    .bind(DECISION_STANCES_REPOSITORY, database.decisionStances)
    .bind(DECISION_BRIEFS_REPOSITORY, database.decisionBriefs)
    .bind(PROJECT_GOVERNANCE_REPOSITORY, database.projectsGovernance)
    .bind(DECISION_TIME_REPOSITORY, database.decisionTime)
    .bind(PROJECT_POLICIES_REPOSITORY, database.projectPolicies)
    .bind(PROJECTS_REPOSITORY, database.projects)
    .bind(PROJECT_MATERIALS, database.projectMaterials)
    .bind(EVIDENCE_EXTRACTION_REPOSITORY, database.evidenceExtraction)
    .bind(FEATURE_SUITES_REPOSITORY, database.featureSuites)
    .bind(FEATURE_SUITES, featureSuites)
    .bind(PRODUCT_FEEDBACK_REPOSITORY, database.productFeedback)
    .bind(CROSS_SYSTEM_OUTCOMES_REPOSITORY, database.crossSystemOutcomes)
    .bind(CROSS_SYSTEM_TRACES_REPOSITORY, database.crossSystemTraces)
    .bind(OUTSIDE_HEALTH_TELEMETRY_REPOSITORY, database.outsideHealthTelemetry)
    .bind(PROCESS_STANDARDS_REPOSITORY, database.processStandards)
    .bind(AUTOMATION_REPOSITORY, database.automation)
    .bind(CALENDAR_REPOSITORY, database.calendar)
    .bind(CALENDAR_COEXISTENCE_REPOSITORY, database.calendarCoexistence)
    .bind(CONTACTS_REPOSITORY, database.contacts)
    .bind(TODO_REPOSITORY, database.todos)
    .bind(MAIL_REPOSITORY, database.mail)
    .bind(REGION_REPOSITORY, database.region)
    .bind(ACCESS_REPOSITORY, database.access)
    .bind(DECISION_RIGHTS_REPOSITORY, database.decisionRights)
    .bind(GOAL_INITIATION_POLICY_REPOSITORY, database.projectInitiationPolicy)
    .bind(GLOSSARY_REPOSITORY, database.glossaries)
    .bind(SETUP_REPOSITORY, database.setup)
    .bind(SETUP_PROBES, setupProbes())
    .bind(DATA_EXPORT_REPOSITORY, database.dataExports)
    .bind(EXPORT_IMPORT_REPOSITORY, database.exportImports)
    .bind(SECURITY_ALERT_REPOSITORY, database.securityAlerts)
    .bind(AIOPS_REPOSITORY, database.aiops)
    .bind(EMERGENCY_STOP_PORT, createEmergencyStopPort(database.aiops))
    .bind(AIOPS_BACKUP_STATUS_PORT, {
      async latestBackup() {
        const nowMs = (machine.clock ?? Date.now)();
        const backupDir = join(config.data, "backups");
        let newestBackupMs: number | undefined;
        try {
          const entries = await readdir(backupDir);
          for (const entry of entries) {
            if (!/\.(tar|tar\.gz|tgz|zip|json|bak|dump)$/i.test(entry)) continue;
            const info = await stat(join(backupDir, entry)).catch(() => undefined);
            if (info?.isFile() && info.mtimeMs > (newestBackupMs ?? 0)) newestBackupMs = info.mtimeMs;
          }
        } catch {
          // Backup directory may not exist yet on fresh installations.
        }
        const restore = await database.operations.restores.latest().catch(() => undefined);
        if (newestBackupMs !== undefined) {
          return {
            ageHours: Math.max(0, Number(((nowMs - newestBackupMs) / 3_600_000).toFixed(2))),
            lastBackupAt: newestBackupMs,
            ...(restore ? { lastRestoreAt: restore.restoredAt } : {}),
            held: hold.held(),
            source: "backup_manifest" as const,
          };
        }
        if (restore) {
          const stamp = restore.restoredAt;
          return {
            ageHours: Math.max(0, Number(((nowMs - stamp) / 3_600_000).toFixed(2))),
            lastRestoreAt: restore.restoredAt,
            held: hold.held(),
            source: "restore_report" as const,
          };
        }
        return { held: hold.held(), source: "none" as const };
      },
      async listWorkspaces() {
        const orgs = await database.organization.organizations().catch(() => []);
        return orgs.map((org) => org.id);
      },
    })
    .bind(POSTURE_SIGNALS, postureSignals())
    .bind(RETENTION_REPOSITORY, database.retention)
    .bind(RETENTION_PORT, createRetentionService({ repository: database.retention, events, audit: database.work.audit, now: machine.clock }))
    .bind(PENDING_CHANGES_REPOSITORY, database.pendingChanges)
    .bind(STORAGE_QUOTA_REPOSITORY, database.storageQuota)
    .bind(STORAGE_QUOTA_PORT, createStorageQuotaService({
      repository: database.storageQuota,
      events,
      now: machine.clock,
      licensedSeats: database.organization.licensedSeats,
      members: async (workspace) => (await database.organization.members(workspace)).map((entry) => ({
        userId: entry.userId,
        name: entry.name,
        ...(entry.email ? { email: entry.email } : {}),
        activeLicensed: entry.state === "active" && entry.role !== "guest",
      })),
    }))
    .bind(DATA_EXPORTERS, dataExporters())
    .bind(LANGUAGE_PACK_REPOSITORY, database.languagePacks)
    .bind(MODELS_REPOSITORY, database.models)
    .bind(LEARNING_REPOSITORY, database.learning)
    .bind(PROCESS_OPS_REPOSITORY, database.processOps)
    .bind(AI_DISCLOSURE_REPOSITORY, database.aiDisclosure)
    .bind(LEARNING_GOVERNANCE, {
      async isSourceDeleted(workspace, resourceType, resourceId) {
        if (resourceType === "drive.file" || resourceType === "file") {
          const seen = new Set<string>();
          let currentId: string | null = resourceId;
          for (let depth = 0; currentId && depth < 64; depth++) {
            const targetId: string = currentId;
            if (seen.has(targetId)) break;
            seen.add(targetId);
            const found = (await database.files.catalog(workspace, [targetId])).find((f) => f.id === targetId);
            if (!found || Boolean(found.trashedAt)) return true;
            currentId = found.parentId;
          }
          return false;
        }
        return false;
      },
      async fileAncestors(workspace, fileId) {
        const chain: string[] = [];
        const seen = new Set<string>();
        let currentId: string | null = fileId;
        let driveId: string | undefined;
        for (let depth = 0; currentId && depth < 64; depth++) {
          const targetId: string = currentId;
          if (seen.has(targetId)) break;
          seen.add(targetId);
          chain.push(targetId);
          const found = (await database.files.catalog(workspace, [targetId])).find((f) => f.id === targetId);
          if (!found) break;
          if (found.driveId) driveId = found.driveId;
          currentId = found.parentId;
        }
        if (driveId && !seen.has(driveId)) chain.push(driveId);
        return chain;
      },
      async isFileOrgWide(workspace, fileId) {
        const chain: string[] = [];
        const seen = new Set<string>();
        let currentId: string | null = fileId;
        let driveId: string | undefined;
        for (let depth = 0; currentId && depth < 64; depth++) {
          const targetId: string = currentId;
          if (seen.has(targetId)) break;
          seen.add(targetId);
          const found = (await database.files.catalog(workspace, [targetId])).find((f) => f.id === targetId);
          if (!found || Boolean(found.trashedAt) || Boolean(found.source)) return false;
          chain.push(targetId);
          if (found.driveId) driveId = found.driveId;
          if (found.kind === "project" && !driveId) driveId = found.id;
          currentId = found.parentId;
        }
        if (driveId) {
          const drive = (await database.files.teamDrives(workspace, "")).find((d) => d.id === driveId);
          if (!drive || Boolean(drive.trashedAt) || !drive.settings.allowNonMembers) return false;
          if (!seen.has(driveId)) chain.push(driveId);
        }
        if (!chain.length) return false;
        const grants = await database.access.grants(workspace, "drive.file", chain);
        return grants.some((g) => g.subject.kind === "members");
      },
      async fileOwner(workspace, fileId) {
        const found = (await database.files.catalog(workspace, [fileId])).find((f) => f.id === fileId);
        return found?.owner;
      },
      async fileSensitivityLabels(workspace, fileId) {
        const [attached, definitions] = await Promise.all([
          database.files.fileLabels(workspace, fileId),
          database.files.labelDefinitions(workspace, true),
        ]);
        const byId = new Map(definitions.map((d) => [d.id, d]));
        return attached.map((entry) => {
          const def = byId.get(entry.labelId);
          const restricted = Boolean(def?.rules?.noDownload || def?.rules?.noExternalSharing);
          return { labelId: entry.labelId, ...(def ? { name: def.name } : {}), restricted };
        });
      },
      listOrgTemplates: workspace => organizationStyleTemplates(database.office, workspace),
    })
    .bind(LEARNING_S3_UPLOADER, {
      async upload(input) {
        if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(input.bucket) || input.bucket.includes("..") || /^\d+\.\d+\.\d+\.\d+$/.test(input.bucket)) {
          throw new WorkspaceError("invalid_input", "Invalid S3 bucket name.");
        }
        if (!input.prefix || input.prefix.startsWith("/") || input.prefix.includes("..") || input.prefix.includes("\\") || /[\u0000-\u001f\u007f]/.test(input.prefix)) {
          throw new WorkspaceError("invalid_input", "Invalid S3 export prefix.");
        }
        if (input.region !== undefined && !/^[a-z0-9-]{1,64}$/i.test(input.region)) {
          throw new WorkspaceError("invalid_input", "Invalid S3 region.");
        }
        if (input.endpoint) {
          const parsed = URL.parse(input.endpoint);
          if (!parsed || parsed.search || parsed.hash || parsed.username || parsed.password) {
            throw new WorkspaceError("invalid_input", "S3 endpoint must be a clean HTTP(S) URL without credentials, query, or fragment.");
          }
          await checkAddress(input.endpoint, { privateNetworks: false, loopback: Boolean(input.testing) });
        }
        const s3Config = config.storage.kind === "s3" ? config.storage.s3 : undefined;
        const allowDeploymentCreds = Boolean(
          input.useDeploymentCredentials
          && !input.endpoint
          && s3Config
          && input.bucket === s3Config.bucket,
        );
        if (!allowDeploymentCreds && (!input.accessKeyId || !input.secretAccessKey)) {
          throw new WorkspaceError("invalid_input", "External S3 bucket or endpoint requires explicit sealed credentials.");
        }
        const accessKeyId = allowDeploymentCreds ? s3Config?.accessKeyId : input.accessKeyId;
        const secretAccessKey = allowDeploymentCreds ? s3Config?.secretAccessKey : input.secretAccessKey;
        const endpoint = allowDeploymentCreds ? s3Config?.endpoint : input.endpoint;
        const lookup = guardedLookup({ privateNetworks: false, loopback: Boolean(input.testing) });
        const httpAgent = new HttpAgent({ keepAlive: false, lookup });
        const httpsAgent = new HttpsAgent({ keepAlive: false, lookup });
        const client = s3Client({
          bucket: input.bucket,
          prefix: input.prefix,
          region: input.region ?? (allowDeploymentCreds ? s3Config?.region : undefined) ?? "us-east-1",
          endpoint,
          accessKeyId,
          secretAccessKey,
          pathStyle: true,
        }, { httpAgent, httpsAgent, requestTimeoutMs: 60_000 });
        const stores = s3BlobStores({ client, bucket: input.bucket, prefix: input.prefix, ...(endpoint ? { endpoint } : {}), owned: true });
        try {
          const area = stores.area("package");
          const uploadedFiles: string[] = [];
          for (const file of input.files) {
            const safeKey = file.path.replaceAll("/", "_");
            const pending = await area.begin(safeKey);
            await pending.write([file.bytes], { final: true });
            await pending.commit();
            uploadedFiles.push(file.path);
          }
          return { location: `s3://${input.bucket}/${input.prefix}`, uploadedFiles };
        } finally {
          try {
            await stores.close();
          } finally {
            httpAgent.destroy();
            httpsAgent.destroy();
          }
        }
      },
    })
    .bind(CHAT_REPOSITORY, database.chat)
    .bind(KNOWLEDGE_REPOSITORY, database.knowledge)
    .bind(NOTIFICATIONS_REPOSITORY, database.notifications)
    .bind(MEET_REPOSITORY, database.meet)
    .bind(BLOB_STORAGE, storage.stores)
    .bind(SITES_REPOSITORY, database.sites)
    .bind(FORMS_REPOSITORY, database.forms)
    .bind(TRANSLATION_REPOSITORY, database.translations)
    .bind(RECORDING_REPOSITORY, database.recordings)
    .bind(TRANSCRIPTS, database.transcripts)
    .bind(MEETING_SUMMARIES, database.minutes)
    .bind(OFFICE_REPOSITORY, database.office)
    .bind(COPILOT_REPOSITORY, database.copilot)
    .bind(AI_FEEDBACK_REPOSITORY, database.aiFeedback)
    .bind(CONFIG_REPOSITORY, database.config)
    .bind(SECRETS, secrets)
    .bind(CONFIGURATION, configuration)
    .bind(ACCESS_REASONS, accessReasons())
    .bind(SERVER_SKILLS, skills);
  if (replicas) bindings.bind(SEARCH_REPLICAS, replicas);
  // The Univer Server SDK's storage, in the same database, for the modules that use it.
  const uses = (module: ServerModule) => [...module.manifest.requires ?? [], ...module.manifest.optional ?? []].some((token) => token.key === COLLABORATION_STORAGE.key);
  if (loaded.some(uses)) {
    const kept = await database.collaboration(storage.objects).catch(async (error: unknown) => {
      await closeData();
      throw new SettingError(error instanceof Error ? error.message : String(error));
    });
    // The changes it keeps are counted and timed for the metrics (N7), and nothing else of it changes.
    bindings.bind(COLLABORATION_STORAGE, { ...kept, database: collaborationChanges(metrics, kept.database) });
  }
  // A workspace of one's own has one person and nothing to sign in to, who works in the deployment's first
  // organization as its owner. Any other setting brings accounts, which provide who is asking.
  const local = async () => await started?.find(MEMBERSHIPS)?.local() ?? { id: DEFAULT_WORKSPACE, name: "My organization", role: "owner" as const };
  if (!hasAccounts) {
    bindings.bind(IDENTITY, localIdentity(local));
    bindings.bind(ACCOUNT_PROVISIONING, createAccountProvisioning({ accounts: database.accounts, apps: database.apps, memberships: () => started?.find(MEMBERSHIPS), ownAccountsEnabled: false }));
    // That person is a member like any other, so the organization's pages list them as its owner. When the
    // deployment turns accounts on, the first person to sign in becomes them, files and ownership alike.
    const now = Date.now();
    if (config.worker !== "only" && !await database.organization.member(DEFAULT_WORKSPACE, LOCAL_USER)) await database.organization.putMember(DEFAULT_WORKSPACE, LOCAL_USER, "owner", "active", "local", now);
    // That one person still sees what their own agent did, and undoes it, in My agents (AGP-040).
    loaded.push(localAgents);
  } else loaded.push(...accounts);

  const app = fastify({
    // A request keeps the id a proxy in front of the server gave it, so that one id follows it through every log and
    // into the capabilities it calls; otherwise it gets one. The answer carries it back.
    genReqId: (request) => {
      const given = request.headers["x-request-id"];
      return typeof given === "string" && REQUEST_ID.test(given) ? given : randomUUID();
    },
    // Fastify writes to the server's log; one line per request is written below instead of its own two (N7).
    loggerInstance: fastifyLogger(log) as unknown as FastifyBaseLogger,
    logController: new LogController({ disableRequestLogging: true }),
  });
  // A process that runs api or collab apart answers only what its role is sent (N5), whoever handles it.
  keepToRoles(app, config.roles, config.liveDedicated);
  // Never leak stack traces, SQL fragments, or internal driver errors to HTTP clients (ASVS V7.4.1).
  app.setErrorHandler((error: Error & { statusCode?: number; validation?: unknown; code?: string }, request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (isWorkspaceError(error) && error.code !== "internal") return reply.code(statusOf[error.code]).send(errorForChannel(error, "http"));
    const status = typeof error.statusCode === "number" && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 500;
    if (status < 500) {
      const message = error.validation ? "The request input is not valid."
        : error.code === "FST_ERR_CTP_INVALID_JSON_BODY" ? "The request body is not valid JSON."
        : error.code === "FST_ERR_CTP_BODY_TOO_LARGE" ? "The request body exceeds the maximum allowed size."
        : error.code === "FST_ERR_CTP_INVALID_MEDIA_TYPE" ? "Unsupported content type."
        : error.message;
      return reply.code(status).send({ code: "invalid_input", message });
    }
    request.log.error(error, "Unhandled server error.");
    return reply.code(500).send({ code: "internal", message: "An internal error occurred." });
  });
  // Every request and upgrade, the Univer Server SDK's among them, is given its id, counted and written to the log
  // once answered (N7); WebSocket connections are counted while they are open.
  const sockets = socketCounter(gauges.sockets);
  const rooms = collaborationRooms(metrics);
  observeRequests(app.server, {
    routeOf: (request: Routed) => request[ROUTE] ?? (collaborationOf(request.url ?? "/") ? "/universer-api/*" : "unmatched"),
    started: () => gauges.inFlight.inc(),
    ended(end) {
      gauges.inFlight.dec();
      gauges.requests.inc({ method: end.method, route: end.route, status: String(end.status) });
      gauges.duration.observe({ method: end.method, route: end.route }, end.seconds);
      const isHealth = end.route.startsWith("/workspace-api/health/") || end.route === "/healthz" || end.route === "/readyz";
      const level = end.status >= 500 || end.status === 0 ? "warn" : isHealth ? "debug" : "info";
      log[level]("request", { requestId: end.requestId, method: end.method, route: end.route, status: end.status, ms: Math.round(end.seconds * 1000) });
    },
    upgraded(request, socket) {
      const collaboration = collaborationOf(request.url ?? "/");
      sockets.opened(collaboration ? "collaboration" : request.url?.startsWith(API) ? "live" : "other", socket);
      // Each editor's WebSocket names its document (N4): the rooms of this process, counted (N7).
      if (collaboration) rooms.opened(collaboration.unit, socket);
    },
  });
  // A browser may open a TCP connection before it chooses a resource. Node's HTTP
  // keep-alive cleanup starts only after a request and can leave that connection open.
  const connections = new Set<Socket>();
  let drainingHttp = false;
  app.server.on("connection", (socket) => {
    if (drainingHttp) {
      socket.destroy();
      return;
    }
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });
  app.addHook("preClose", async () => {
    drainingHttp = true;
    for (const socket of connections) if (socket.bytesRead === 0) socket.destroy();
  });
  app.addHook("onRequest", async (request, reply) => {
    if (foreground && request.url !== "/healthz" && request.url !== "/readyz" && !request.headers.upgrade) {
      interactiveRequests++;
      const done = () => {
        reply.raw.off("finish", done);
        reply.raw.off("close", done);
        interactiveRequests--;
        // Catch successive imports and calls even when a new tab is waiting for JS.
        foregroundUntil = performance.now() + interactiveGraceMs;
      };
      reply.raw.once("finish", done);
      reply.raw.once("close", done);
    }
    reply.header("x-request-id", request.id);
    // The route's pattern, for the request's line in the log and its metrics: never the address asked for.
    if (request.routeOptions.url) (request.raw as Routed)[ROUTE] = request.routeOptions.url;
  });
  const trustedProxy = parseTrustedProxies(config.trustedProxies ?? []);
  const pageOrigin = setup?.sessions.origin ?? (config.url && URL.canParse(config.url) ? new URL(config.url).origin : undefined);
  const stateChanging = new Set(["POST", "PUT", "PATCH", "DELETE"]);
  // SAML 2.0 ACS and OIDC RP-Initiated Logout accept cross-origin browser form POSTs and perform their own validation.
  const crossOriginFormPost = (path: string) =>
    /^\/workspace-api\/auth\/saml\/[^/]+\/acs$/.test(path) || path === "/workspace-api/oauth/logout";
  // Reject cross-origin browser state-changing requests across both accounts and local deployments (ASVS V4.2.2).
  app.addHook("onRequest", async (request, reply) => {
    if (!stateChanging.has(request.method)) return;
    const origin = request.headers.origin;
    if (typeof origin !== "string" || !origin) return;
    const path = request.url.split("?", 1)[0];
    if (crossOriginFormPost(path)) return;
    if (!isAllowedOrigin(request.raw, pageOrigin, trustedProxy, { strictConfigured: hasAccounts })) {
      return reply.code(403).header("Cache-Control", "no-store").send({ code: "forbidden", message: "Cross-origin state-changing requests are not allowed." });
    }
  });
  const hstsFor = async (raw: IncomingMessage, workspace?: string): Promise<string | undefined> => {
    if (!requestTransport(raw, trustedProxy).encrypted) return undefined;
    const required = workspace
      ? await configuration.value<boolean>(transportSettingKeys.requireEncrypted, { organization: workspace }).catch(() => false)
      : await configuration.value<boolean>(transportSettingKeys.requireEncrypted).catch(() => false);
    return required ? "max-age=31536000; includeSubDomains" : undefined;
  };
  const apiSecurityHeaders: Record<string, string> = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'",
    "Cache-Control": "no-store",
  };
  // Keep the content hostname reserved even when this installation omits the Sites module.
  const contentOrigin = definitions.some(({ key }) => key === "sites.origin")
    ? await configuration.value<string>("sites.origin") : config.variables.WORKSPACE_SITES_ORIGIN;
  let contentHostname: string | undefined;
  if (contentOrigin) {
    try { contentHostname = new URL(contentOrigin).hostname; }
    catch { await database.close(); throw new SettingError("WORKSPACE_SITES_ORIGIN must be a URL."); }
  }
  const isContentHost = (host?: string) => {
    if (!host || !contentHostname) return false;
    try { return new URL(`http://${host}`).hostname === contentHostname; } catch { return false; }
  };
  app.addHook("onSend", async (request, reply) => {
    const path = request.url.split("?", 1)[0];
    if (!reply.hasHeader("x-content-type-options")) reply.header("X-Content-Type-Options", "nosniff");
    if (!isContentHost(request.headers.host)) {
      if (path.startsWith(`${API}/`) || path === API || path.startsWith("/universer-api/")) {
        for (const [name, value] of Object.entries(apiSecurityHeaders)) {
          if (!reply.hasHeader(name.toLowerCase())) reply.header(name, value);
        }
      } else if (path.startsWith("/embed/")) {
        // Embedded picker and editor frames are hosted inside approved portal iframes (workspace.embedOrigins).
        if (!reply.hasHeader("referrer-policy")) reply.header("Referrer-Policy", "strict-origin-when-cross-origin");
        if (!reply.hasHeader("permissions-policy")) reply.header("Permissions-Policy", "geolocation=(), payment=(), usb=()");
      } else {
        if (!reply.hasHeader("referrer-policy")) reply.header("Referrer-Policy", "strict-origin-when-cross-origin");
        if (!reply.hasHeader("permissions-policy")) reply.header("Permissions-Policy", "camera=(self), microphone=(self), display-capture=(self), geolocation=(), payment=(), usb=()");
        if (!reply.hasHeader("x-frame-options")) reply.header("X-Frame-Options", "SAMEORIGIN");
      }
    }
    if (!reply.hasHeader("strict-transport-security")) {
      const hsts = await hstsFor(request.raw, request.principal?.workspace?.id);
      if (hsts) reply.header("Strict-Transport-Security", hsts);
    }
  });
  app.addHook("onRequest", async (request, reply) => {
    if (!isContentHost(request.headers.host)) return;
    const path = request.url.split("?", 1)[0];
    if (loaded.some(({ manifest }) => manifest.id === "sites") && request.method === "GET" && (path.startsWith("/t/") || path.startsWith("/p/") || path === "/_workspace/bridge.js")) return;
    return reply.code(404).header("Cache-Control", "no-store").send({ message: "Not found." });
  });
  app.addHook("onRequest", admitCapabilities(() => database.pool()));
  // Collects the schema of every route declared from here on into one description of the interface.
  await app.register(swagger, { openapi: { info: { title: "Open Workspace server", version } } });
  setup?.serve(app);
  let identity: Identity | undefined;
  // A program on a route that stands for a capability is decided and recorded by the pipeline (AGP-070).
  const context = createContext(config, app, () => identity!, modulesOff, localize,
    (capability, input, principal, requestId) => registry.admitRoute(capability, input, contextFor(principal, "http", requestId)), machine.clock);
  // The SDK's own HTTP transport and WebSocket endpoints bypass Fastify's route hooks.
  const identifyWorkspace = context.identify;
  context.identify = (request) => isContentHost(request?.headers.host) ? Promise.resolve(undefined) : identifyWorkspace(request);

  const host = await startModules(loaded, bindings, context, [IDENTITY]).catch(async (error: unknown) => {
    await closeData();
    throw error;
  });
  identity = heldIdentity(host.find(IDENTITY)!, hold);
  started = host;
  featureSuitesModelsConfigured = async (workspace: string) => {
    const off = await modulesOff(workspace);
    if (off.has("models")) return false;
    return (await host.find(MODELS)?.configured?.(workspace).catch(() => false)) ?? false;
  };
  // A request and its events reach whoever asked it and whoever may decide it now, and nobody else.
  host.find(AUTHORIZATION)?.register(requestResourceResolver(requests));

  async function status() {
    const report: ServerStatus = { ok: true, modules: {} };
    for (const { module, running } of host.started) {
      if (running.status) (report.modules as Record<string, unknown>)[module.manifest.id] = await running.status();
    }
    const iface = await resolveEffectiveInterface(configuration, installedInterfaces, {});
    report.interface = {
      pack: iface.pack,
      defaultPalette: iface.palette,
      installed: installedInterfaces.map((entry) => entry.id),
    };
    return report;
  }

  // How agents are to work with the workspace, versioned with this server: MCP's instructions and the skills (AGF-018).
  const guidance = { instructions: loadInstructions(version), skills };
  const results = createResultStore(database.work.idempotency);

  // The host's own capabilities: what the server can do, and which modules it has.
  const hostQuery: Omit<CapabilityDefinition, "acts"> = {
    id: "", version: 1, module: "workspace", kind: "query", effect: "none", idempotent: true, openWorld: false,
    channels: ["http", "mcp", "cli"], execution: "inline", requires: { scopes: ["read"] }, description: "", input: { type: "object", properties: {} }, output: {},
  };
  const own: Capability[] = [{
    definition: {
      ...hostQuery, id: "workspace.status.get", acts: [{ act: "read", resource: "workspace.deployment" }],
      description: "Reports which parts of this workspace server are running and what each can do right now, such as whether Office files can be converted and whether pages can be drawn.",
      leftOut: { automation: "Not a step of flows: it reports on the server itself, while a flow's steps work on the organization's content." },
      output: { type: "object", properties: { ok: { type: "boolean" }, modules: { type: "object" } }, required: ["ok", "modules"] },
    },
    run: () => status(),
  }, {
    definition: {
      ...hostQuery, id: "workspace.module.list", acts: [{ act: "read", resource: "workspace.module" }],
      description: "Lists the modules this server has: each with its version, whether this deployment loaded it or it is only planned, the services it needs and provides, and the events it declares.",
      leftOut: { automation: "Not a step of flows: it lists the events and modules flows are made from, for the people and programs that make them." },
      output: {
        type: "array",
        items: {
          type: "object", required: ["id", "version", "state", "requires", "provides", "events"],
          properties: {
            id: { type: "string" }, version: { type: "string" },
            name: { type: "string", description: "The service's English display name." },
            translations: { type: "object", additionalProperties: { type: "string" }, description: "Localized display names by language tag." },
            state: { type: "string", enum: ["running", "not_loaded", "planned"], description: "not_loaded: this deployment left it out (WORKSPACE_MODULES). planned: its plan is written and it is not built yet." },
            requires: { type: "array", items: { type: "string" } }, provides: { type: "array", items: { type: "string" } },
            events: { type: "array", items: { type: "string" }, description: "The types of event it declares." },
            on: { type: "boolean", description: "Whether the caller's organization has it: false when its administrators turned it off." },
            essential: { type: "boolean", description: "Whether every other service stands on it, so that no organization can turn it off." },
          },
        },
      },
    },
    run: async (_input, context) => {
      const off = await modulesOff(context.workspace);
      return [...available, ...(hasAccounts ? accounts : [localAgents])].map(({ manifest }) => ({
        id: manifest.id, version: manifest.version, ...serviceLabels[manifest.id],
        state: manifest.state === "planned" ? "planned" : host.started.some(({ module }) => module.manifest.id === manifest.id) ? "running" : "not_loaded",
        requires: (manifest.requires ?? []).map((entry) => entry.key), provides: (manifest.provides ?? []).map((entry) => entry.key),
        events: (manifest.events ?? []).map((event) => event.type),
        on: !off.has(manifest.id), essential: essential.has(manifest.id),
      }));
    },
  }, {
    definition: developerCapabilities.events,
    run: async (input, context) => {
      const off = await modulesOff(context.workspace);
      const { module } = input as { module?: string };
      return events.definitions().map(event => ({ ...event, module: event.type.split(".")[0] }))
        .filter(event => !module || event.module === module)
        .map(event => ({ ...event, on: !off.has(event.module) }))
        .sort((left, right) => left.type.localeCompare(right.type));
    },
  }, {
    // Per-organization enablement (EXT-11): the deployment loads the code, an organization's administrators decide
    // whether its people have it. The setting is the organization's own, changed with the version it was read at.
    definition: {
      id: "workspace.module.turn", version: 1, module: "workspace", kind: "command", effect: "write", idempotent: true, openWorld: false,
      acts: [{ act: "turn", resource: "workspace.module" }],
      channels: ["http", "cli"], leftOut: administrationLeftOut, execution: "inline", requires: { scopes: ["write"] }, administrative: true,
      description: "Turns one of the deployment's services on or off for the caller's organization. The turn grant covers both directions. Off, its capabilities are refused, its apps leave the launcher and its tasks stop at their next step; what it already did stays done. The services every other one stands on cannot be turned off.",
      input: {
        type: "object", required: ["module", "on"], additionalProperties: false,
        properties: { module: { type: "string", description: "The module's id, as workspace.module.list names it." }, on: { type: "boolean" } },
      },
      output: { type: "object", required: ["module", "on"], properties: { module: { type: "string" }, on: { type: "boolean" } } },
    },
    run: async (input, context) => {
      const { module, on } = input as { module: string; on: boolean };
      if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the organization's administrators turn its services on and off.");
      if (!all.some(({ manifest }) => manifest.id === module && manifest.state !== "planned")) throw new WorkspaceError("not_found", `This server has no service ${module}.`);
      if (essential.has(module)) {
        if (on) return { module, on };
        throw new WorkspaceError("forbidden", `${module} cannot be turned off: every other service stands on it.`);
      }
      const at = { organization: context.workspace };
      const current = await configuration.value<string[]>("workspace.servicesOff", at) ?? [];
      const next = on ? current.filter((id) => id !== module) : [...new Set([...current, module])];
      if (next.length !== current.length) {
        const { version } = await configuration.stored("workspace.servicesOff", "organization", at);
        await configuration.change("workspace.servicesOff", "organization", at, { value: next, expectedVersion: version, actor: context.actor.id });
      }
      return { module, on };
    },
  }];
  try {
    const embed = serveEmbedding(app, {
      sessions: database.embedding, receipts: database.work.idempotency, documents: host.find(DOCUMENTS), collaboration: host.find(COLLABORATION), memberships: host.find(MEMBERSHIPS),
      editorInstalled: host.started.some(({ module }) => module.manifest.id === "office" || module.manifest.id === "exchange"),
      delegation: async (grant, user, since) => await identity?.delegation?.(grant, user, undefined, since) ?? null, modulesOff, apps: Boolean(identity?.delegation),
      enabledOrigins: async organization => await configuration.value<string[]>("workspace.embedOrigins", { organization }) ?? [],
    });
    const hasSpecialistAdminAccess = async (ctx: ExecutionContext) => {
      const standing = await adminPrivileges.myStanding(ctx);
      return standing.orgWidePrivileges.length > 0;
    };
    registry.register([...own, ...embed, ...taskCapabilities(tasks), ...requestCapabilities(requests), ...subscriptionCapabilities(subscriptions), ...operationsCapabilityList(hold, journal), ...clusterCapabilities(cluster), enableCapability(config, keys, () => events), ...certificateCapabilities(certificates), ...skillCapabilities(skills, version, hasSpecialistAdminAccess), ...resultCapabilities(() => registry, results)]);
    // A capability that breaks the catalog's rules stops the server here, with the reasons.
    for (const { running } of host.started) registry.register(running.capabilities ?? []);
  } catch (error) {
    await host.close();
    await closeData();
    throw error;
  }
  // Observe call agent turn and barge-in latency stages for Prometheus metrics (AGH-300, AGH-301).
  const stopCallStages = started?.find(CALL_VOICE_SESSIONS)?.onStage?.((event) => {
    gauges.callAgentStage.observe({ stage: event.stage }, event.ms / 1000);
  });

  // Whether the process serves, and whether it can do its work, for whatever runs it. Neither says anything about
  // the workspace's contents, so neither needs anyone signed in.
  let closing = false;
  let machineDraining = false;
  const health = { tags: ["server"] };
  app.get(routes.live, { schema: { summary: "Whether the server process answers", ...health } }, async (_request, reply) =>
    reply.header("Cache-Control", "no-store").send({ live: true }));
  app.get("/healthz", { schema: { summary: "Single-machine liveness probe", ...health } }, async (_request, reply) =>
    reply.header("Cache-Control", "no-store").send({ status: "ok", live: true }));
  app.get(routes.ready, { schema: { summary: "Whether the server can do its work now", ...health } }, async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (closing) return reply.code(503).send({ ready: false, reason: "The server is shutting down." });
    // A machine that is leaving its cluster takes nothing new, whichever of its processes is asked (N5).
    if (machineDraining) return reply.code(503).send({ ready: false, reason: "This machine is leaving its cluster." });
    // The driver's reason may name the database's host, so the answer gives none.
    const reachable = await database.ping().then(() => true, () => false);
    if (!reachable) return reply.code(503).send({ ready: false, reason: "The database does not answer." });
    const bytesReachable = await storage.stores.ping().then(() => true, () => false);
    if (!bytesReachable) return reply.code(503).send({ ready: false, reason: "The file storage does not answer." });
    // A derived index never gates readiness. Only deployment totals may cross this unauthenticated boundary.
    const index = host.started.find(entry => entry.module.manifest.id === "knowledge")?.running.measures?.();
    const search = index && { state: index.search_active ? "active" : index.search_catching_up ? "catching_up" : "fallback_database",
      docs: index.search_documents, lag: index.search_lag, diskBytes: index.search_disk_bytes };
    return reply.send({ ready: true, ...(search && { search }) });
  });
  app.get("/readyz", { schema: { summary: "Single-machine readiness probe with dependency and optional service summary", ...health } }, async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    const report = await monitoring!.readiness();
    return reply.code(report.ready ? 200 : 503).send(report);
  });

  // Machines join the cluster here, with a token (N2); this machine keeps its row in the roster when it is a member.
  serveJoin(app, cluster);
  let removedFromCluster = false;
  app.addHook("onRequest", async (_request, reply) => {
    if (removedFromCluster) return reply.code(503).header("Cache-Control", "no-store").send({ code: "unavailable", message: "This machine was removed from the cluster and serves nothing more." });
  });


  // The page asks this before it offers what needs the server.
  app.get(routes.status, { schema: { summary: "What the server can do right now", tags: ["server"] } }, async (_request, reply) =>
    reply.header("Cache-Control", "no-store").send(await status()));
  // Who the caller is, and how people sign in when they have to.
  app.get(routes.session, { schema: { summary: "Who is asking, their organizations and how people sign in", tags: ["server"] } }, async (request, reply) => {
    let session: Session;
    try {
      session = await identity!.session(request.raw);
    } catch (error) {
      if (!isWorkspaceError(error)) throw error;
      return reply.code(error.code === "unavailable" ? 503 : 403).header("Cache-Control", "no-store").send(error.toBody());
    }
    request.principal = session.principal;
    const workspace = session.principal?.workspace?.id;
    const off = workspace ? [...await modulesOff(workspace)] : [];
    const visible = workspace ? extensions.filter(extension => !off.includes(extension.id) && loaded.some(module => module.manifest.id === extension.id)) : [];
    const modelsConfigured = workspace && !off.includes("models")
      ? (await host.find(MODELS)?.configured?.(workspace).catch(() => false)) ?? false
      : undefined;
    const enabledSuites = workspace
      ? await featureSuites.visibleSuites(workspace, { modelsConfigured: Boolean(modelsConfigured) })
      : undefined;
    const avatarStyle = workspace && configuration.definition(accountProfileSettings.defaultAvatarStyle)
      ? await configuration.value<AvatarStyle>(accountProfileSettings.defaultAvatarStyle, { organization: workspace })
      : undefined;
    const effectiveInterface = session.principal
      ? await resolveEffectiveInterface(configuration, installedInterfaces, {
          ...(workspace ? { organization: workspace } : {}),
          ...(session.principal.user.id ? { user: session.principal.user.id } : {}),
        })
      : undefined;
    return reply.header("Cache-Control", "no-store").send({
      ...session,
      ...(off.length ? { servicesOff: off } : {}),
      ...(enabledSuites ? { enabledSuites } : {}),
      ...(avatarStyle ? { defaultAvatarStyle: avatarStyle } : {}),
      ...(visible.length ? { extensions: visible } : {}),
      ...(modelsConfigured !== undefined ? { modelsConfigured } : {}),
      ...(effectiveInterface ? { interface: effectiveInterface } : {}),
    });
  });
  app.get(`${API}/openapi.json`, { schema: { hide: true } }, () => app.swagger());

  // The link to a file, as people share it and apps claim it: the page opens it as its kind wants.
  app.get<{ Params: { id: string } }>(routes.fileLink(":id"), {
    schema: { summary: "The link to a file", tags: ["server"], params: { type: "object", properties: { id: { type: "string", pattern: "^[A-Za-z0-9_-]{1,80}$" } }, required: ["id"] } },
  }, async (request, reply) => reply.redirect(`/#/open/${request.params.id}`, 302));
  // The files Apple and Android read before they let an app open those links, for the apps the deployment names.
  const apps = async (key: string) => (await configuration.value<string[]>(key)) ?? [];
  app.get(routes.apple, { schema: { summary: "The iOS apps that open the workspace's links", tags: ["server"] } }, async (_request, reply) => {
    const ids = await apps("workspace.appleApps");
    if (!ids.length) return reply.code(404).send({ message: "No iOS app is named for this workspace (WORKSPACE_APPLE_APPS)." });
    return reply.type("application/json").send({
      applinks: { details: [{ appIDs: ids, components: [{ "/": "/d/*", comment: "A file of the workspace" }] }] },
      webcredentials: { apps: ids },
    });
  });
  app.get(routes.android, { schema: { summary: "The Android apps that open the workspace's links", tags: ["server"] } }, async (_request, reply) => {
    const named = (await apps("workspace.androidApps")).map((entry) => /^([A-Za-z][\w.]*)@((?:[0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2})$/.exec(entry)).filter((found) => found !== null);
    if (!named.length) return reply.code(404).send({ message: "No Android app is named for this workspace (WORKSPACE_ANDROID_APPS)." });
    return reply.send(named.map(([, packageName, fingerprint]) => ({
      relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
      target: { namespace: "android_app", package_name: packageName, sha256_cert_fingerprints: [fingerprint.toUpperCase()] },
    })));
  });
  // The page itself, when this server hands it out (WORKSPACE_WEB_ROOT). Its addresses are hashes (`#/sheet`), so
  // the files are the whole of it. Built files carry their content's hash in their names and never change; the page
  // that names them is asked for again each time.
  if (config.webRoot) {
    await app.register(serveFiles, {
      root: config.webRoot, wildcard: true, preCompressed: true, schemaHide: true,
      setHeaders: (reply, path) => reply.header("Cache-Control", /[/\\]assets[/\\]/.test(path) ? "public, max-age=31536000, immutable" : "no-cache"),
    });
  }
  // The capabilities over HTTP and to MCP clients.
  const authenticateTask = host.find(TASK_BEARER);
  // A restore hold admits deployment administrators only. Task credentials carry ordinary app scopes.
  const taskBearer: AuthenticateTaskBearer = async request => {
    const principal = !hold.held() && await authenticateTask?.(request);
    if (principal && principal.kind === "person" && principal.workspace && principal.via?.task) return principal;
  };
  serveCapabilities(context, registry, taskBearer, results);
  serveTools(context, registry, {
    version, ...guidance, results, taskBearer,
    hasAdminAccess: async (ctx) => (await adminPrivileges.myStanding(ctx)).orgWidePrivileges.length > 0,
    responseHeaders: async (raw, workspace) => {
      const hsts = await hstsFor(raw, workspace);
      const headers: Record<string, string> = { ...apiSecurityHeaders };
      if (hsts) headers["Strict-Transport-Security"] = hsts;
      return headers;
    },
  });
  // The organization's events to the page and to apps as they are committed, each to who may read it (K2).
  const serveSockets = config.roles.includes("live") || (config.roles.includes("api") && !config.liveDedicated);
  const live = serveSockets ? await serveLive(context, { events, checks: machine.liveChecks, authorization: () => started?.find(AUTHORIZATION), modulesOff, transport: machine.liveTransport, localBinding: machine.liveBinding }) : undefined;
  // The worker, beside the API unless the deployment runs it apart.
  // Held, the worker waits for the release: what it would deliver, send or run waits in the queues.
  let worker: Worker | undefined;
  const runWorker = () => startWorker({
      foreground,
      databasePool: config.worker === "embedded" ? () => database.pool() : undefined,
      tasks, events, idempotency: database.work.idempotency, intervalMs: config.workerInterval, now: machine.clock, keepAlive: config.worker === "only", onError: (error) => log.error("The worker failed at a task.", errorFields(error)),
      async purge(now) {
        // Requests nobody decided within their life pass to their next deciders or lapse; decided ones are kept a quarter.
        await requests!.sweep(now);
        await database.work.requests.purge(now - 90 * DAY);
        await database.work.tasks.purge(now - 7 * DAY);
        await purgeExpiredEvents(database.work.outbox, now, workspace => eventStorageDays(configuration, workspace));
        await database.work.subscriptions.purge(now - 30 * DAY);
        await purgeChatDeliveries(database.chatPlatforms, configuration, now);
        await purgeExpiredRunDetails(database.automation, configuration, now);
        await purgeExpiredExports(database.dataExports, storage.stores.area(DATA_EXPORT_AREA), now, 100, async (entry) => {
          const scope: DataExportScope = entry.scope ?? "organization";
          const expiryCtx = {
            workspace: entry.workspace,
            actor: { id: "system:data-export", kind: "service" as const, name: "Data export" },
            scopes: ["write" as const],
            channel: "automation" as const,
            requestId: `export-expire-${entry.id}`,
          };
          await database.work.audit.add({
            id: randomUUID(),
            workspace: entry.workspace,
            at: now,
            actor: expiryCtx.actor,
            channel: expiryCtx.channel,
            capability: "admin.export.expire",
            outcome: "done",
            requestId: expiryCtx.requestId,
            operation: {
              service: "admin",
              resource: { workspace: entry.workspace, type: DATA_EXPORT_RESOURCE, id: entry.id },
              takeout: {
                exportId: entry.id,
                scope,
                stage: "expired",
                apps: entry.apps,
                ...(entry.users ? { usersCount: entry.users.length } : {}),
              },
            },
          }).catch(() => undefined);
          await events.publish(expiryCtx, dataExportEvents.expired.type, {
            id: entry.id,
            scope,
            apps: entry.apps,
          }, { subject: entry.id }).catch(() => undefined);
        });
        await purgeExpiredImportPreviews(database.exportImports, storage.stores.area(EXPORT_IMPORT_AREA), now, 100);
      },
    });
  startWork = () => {
    if (!closing && !worker && config.worker !== "off") {
      if (foreground) foregroundUntil = performance.now() + interactiveGraceMs;
      worker = runWorker();
      keptOpen.start();
    }
  };
  if (!hold.held()) startWork();
  // Another machine may release the hold: each looks again now and then, and starts its work once it is released.
  const holding = hold.held() ? setInterval(() => void hold.load().then(() => { if (!hold.held()) { clearInterval(holding); startWork(); } }).catch(() => undefined), 15_000) : undefined;
  holding?.unref();

  // What the modules count of themselves (N7), by `module.measure`: for Prometheus, and with the heartbeat as load.
  const measures = () => {
    const counted: Record<string, number> = { "workspace.live": live?.hub.size() ?? 0 };
    for (const { module, running } of host.started) {
      try {
        for (const [name, value] of Object.entries(running.measures?.() ?? {})) if (Number.isFinite(value)) counted[`${module.manifest.id}.${name}`] = value;
      } catch { /* A module that cannot count now is left out of this reading. */ }
    }
    for (const [name, value] of Object.entries(replicas?.stats() ?? {})) counted[`search.${name}`] = value;
    return counted;
  };
  // A machine removed while it runs stops serving and taking tasks; the others refuse it already (CL-04).
  const member = await joinRoster(config, cluster, () => {
    removedFromCluster = true;
    replicas?.close();
    closing = true;
    void keptOpen.stop();
    void worker?.stop();
    log.warn("This machine was removed from the cluster: it stopped serving and running tasks.");
  }, (error) => log.error("The machine's heartbeat failed.", errorFields(error)), (state) => {
    machineDraining = state === "draining";
    // A machine that leaves its cluster hands its kept connections over at once, as a clean stop does.
    if (machineDraining) void keptOpen.stop();
  }, () => ({ ...measures(), ...replicas?.stats() }), replicas?.serving ? replicas.execute : undefined).catch(async (error: unknown) => {
    await live?.close();
    await keptOpen.stop();
    await worker?.stop();
    await host.close();
    await closeData();
    // A release the cluster cannot run beside the others is said as it is (N7); anything else is the listener's.
    throw new SettingError(error instanceof WorkspaceError && error.code === "conflict" ? error.message
      : `This machine's control listener could not start at ${config.node?.address}: ${error instanceof Error ? error.message : String(error)}`);
  });

  // Prometheus' listener, where WORKSPACE_METRICS puts it (N7). What is read when it scrapes is read here.
  metrics.collect(() => gauges.ready.set(undefined, closing || machineDraining ? 0 : 1));
  metrics.collect(() => gauges.bus.set(undefined, machines.state() === "up" ? 1 : 0));
  metrics.collect(async () => {
    gauges.tasks.reset();
    for (const { queue, state, count } of await database.work.tasks.counts()) gauges.tasks.set({ queue, state }, count);
  });
  metrics.collect(() => {
    const pool = database.pool();
    if (pool) for (const [state, count] of Object.entries(pool)) gauges.pool.set({ state }, count);
  });
  metrics.collect(() => {
    gauges.measures.reset();
    for (const [key, value] of Object.entries(measures())) {
      const at = key.indexOf(".");
      gauges.measures.set({ module: key.slice(0, at), measure: key.slice(at + 1) }, value);
    }
  });
  const processGauges = processMetrics(metrics);
  monitoring = createMonitoring({
    config,
    version: release,
    isClosing: () => closing,
    isDraining: () => machineDraining,
    isHeld: () => hold.held(),
    pingDatabase: () => database.ping(),
    databasePool: () => database.pool(),
    pingStorage: () => storage.stores.ping(),
    busState: () => machines.state(),
    tasks: database.work.tasks,
    outbox: database.work.outbox,
    configuration,
    moduleStatus: async () => (await status()).modules as Record<string, unknown>,
    publicCertificateExpiresAt: () => certificates.view().serving?.expiresAt,
    socketCounts: () => sockets.counts(),
    collaborationRooms: () => rooms.rooms(),
    eventLoopLag: () => processGauges.lag(),
    metricsEnabled: () => Boolean(config.metrics),
    now: machine.clock,
  });
  metrics.collect(() => monitoring!.collectMetrics(gauges));
  const scraped = config.metrics ? await serveMetrics(config.metrics, metrics).catch(async (error: unknown) => {
    processGauges.stop();
    await member?.close();
    await live?.close();
    await keptOpen.stop();
    await worker?.stop();
    await host.close();
    await closeData();
    throw new SettingError(`The metrics listener could not start at ${config.metrics!.host}:${config.metrics!.port} (WORKSPACE_METRICS): ${error instanceof Error ? error.message : String(error)}`);
  }) : undefined;

  if (!hold.held() && !hold.apart()) await certificates.start();

  // Asked to stop twice, it stops once.
  let stopping: Promise<void> | undefined;
  return {
    app,
    notes: async () => [...setup?.note ? [setup.note] : [],
      ...hold.held() ? ["This server was restored from a backup and is held: only the deployment's administrators sign in, nothing changes and nothing is delivered until one of them releases it in Admin › Reporting › Backup and restore, or with `ows workspace restore release`."] : [],
      ...hold.apart() && config.journal ? ["Restored apart for a drill: the journal of revocations is not written here."] : [],
      ...scraped ? [`Metrics for Prometheus at http://${config.metrics!.host.includes(":") ? `[${config.metrics!.host}]` : config.metrics!.host}:${scraped.port}/metrics.`] : [], ...configuration.unknownVariables(), ...(await Promise.all(host.started.map(({ running }) => running.notes?.() ?? []))).flat()],
    close: () => stopping ??= (async () => {
      // A clean stop (N5): not ready from here on, and listed as draining in the roster, so that a load balancer and the
      // gateway send nothing new while what is under way finishes, for WORKSPACE_DRAIN_SECONDS at most.
      closing = true;
      const until = Date.now() + config.drainMs;
      const left = () => Math.max(0, until - Date.now());
      clearInterval(holding);
      const drainHttp = async () => {
        await member?.drain();
        await certificates.close();
        // Live connections end first: the server does not close while they are open. Their clients reconnect elsewhere.
        await live?.close();
        await closeHttp(app, left());
      };
      // Stop claiming work now. If HTTP uses up the grace period, a late claim could be handed back while its
      // handler is still running. In-flight tasks and requests share the deadline and keep their modules until done.
      await Promise.all([worker?.drain(left()), keptOpen.stop(), drainHttp()]);
      // Out of the roster only now: until here it was a machine whose tasks were in hand.
      replicas?.close();
      await member?.close();
      await journal?.flush();
      stopCallStages?.();
      await host.close();
      servicesOff.close();
      adminPrivileges.close();
      notices.close();
      // Prometheus reads this process until the end, its draining included.
      await scraped?.close();
      processGauges.stop();
      // A bus the tests gave is theirs to close; closeData closes the server's own.
      await closeData();
    })(),
  };
}
