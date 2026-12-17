import { mkdir } from "node:fs/promises";
import type { IncomingMessage, Server } from "node:http";
import { resolve } from "node:path";
import type { FastifyInstance, FastifyRequest, preHandlerAsyncHookHandler } from "fastify";
import type { AdminPrivilegeDefinition } from "@open-workspace/core/admin-roles";
import type { AttentionKindDeclaration } from "@open-workspace/core/attention";
import type { ResourceRoleMapping } from "@open-workspace/core/access";
import type { Principal, Scope } from "@open-workspace/core/api";
import type { ServiceDisplay } from "@open-workspace/core/configuration";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import type { LocalizationContext } from "@open-workspace/core/localization";
import type { KnowledgeDeclaration } from "@open-workspace/core/ontology";
import type { ResourceLinkDeclaration } from "@open-workspace/core/resource-links";
import type { SetupStepDeclaration } from "@open-workspace/core/setup";
import type { Config } from "./config.ts";
import type { ServerConfigDefinition } from "./config/values.ts";
import type { Identity } from "./identity.ts";
import type { LocalizationResolver } from "./localization.ts";
import type { Capability } from "./capabilities.ts";
import type { ModelFeatureDeclaration, ModelUseDeclaration } from "./models.ts";
import { principalSetup, type WithSetup } from "./setup-session.ts";

/*
 * The server is put together from modules: document conversion is one, file covers another, and a meeting
 * room's signaling or a mailbox would each be one more. A module adds its routes when the server starts, says
 * what it can do when the page asks, and contributes the capabilities it offers to programs. apps/api/src/server.ts
 * lists the modules; nothing else knows them all, and a module does not import another. What one module needs from
 * another it names in its manifest by a token, and the host hands it whatever provides that token
 * (platform/server-core/src/host.ts).
 *
 * A module has two kinds of caller and serves both from the same code: the page, through HTTP routes, and
 * programs such as an AI assistant or a flow, through capabilities that the protocol adapters serve. Each is
 * told who is asking, as a Principal, and neither is a second way around the rules of the other.
 */

/**
 * A setting that has to be put right before the server can start. A module throws it from `start`, and
 * the server prints its message on one line and stops (apps/api/src/main.ts), where any other failure shows where
 * it came from.
 */
export class SettingError extends Error {}

/** What the server hands every module when it starts. */
export interface ServerContext {
  config: Config;
  /**
   * The HTTP application, a Fastify instance. A module adds its routes under `/workspace-api`, unless an SDK
   * fixes the path, and gives each a `schema`: Fastify checks the input against it, and the description of
   * the whole interface at GET /workspace-api/openapi.json is put together from the schemas.
   */
  app: FastifyInstance;
  /** The HTTP server itself, for a module that upgrades connections, as a WebSocket endpoint does. */
  http: Server;
  /** Who a request acts for, or `undefined` when the caller has to sign in first (platform/server-core/src/identity.ts). */
  identify(request?: IncomingMessage): Promise<Principal | undefined>;
  /**
   * Guards a route, as its `preHandler`: the request goes on only when its principal has the scope and works in an
   * organization, with the principal in `request.principal`. Without a principal the answer is 401; without the
   * scope, or without an organization, 403.
   *
   * A route is the page's: a person's own session. A program, which is an app acting for a person or a service
   * account, is refused with the capability to call instead, unless the route says with `programs` what it is for
   * them; then the pipeline's own admission decides the call and records it (AGP-070, `ProgramRoute`).
   */
  allow(scope: Scope, programs?: ProgramRoute): preHandlerAsyncHookHandler;
  /** Guards a route that a signed-in person may use before they belong to any organization, such as answering an invitation. */
  signedIn(): preHandlerAsyncHookHandler;
  /** A folder of the module's own inside the data directory, made when first asked for. */
  directory(name: string): Promise<string>;
  /**
   * Whether the organization has the module on (EXT-11). `allow` already refuses a module's routes where it is off;
   * a module that serves through a transport of its own, such as a WebSocket, asks this before it lets a caller in.
   * Use fresh inside the transaction that commits an unsigned public action after asynchronous preparation.
   */
  isOn(workspace: string, options?: { fresh: true }): Promise<boolean>;
  /**
   * The manifests of the modules the server loaded, in the order they start, for a module that serves what the others
   * declare, as the models module lists every module's uses of models. Set by the host.
   */
  modules?: readonly ModuleManifest[];
  /** Injectable wall clock for time-bounded policies and tests; defaults to Date.now. */
  now?: () => number;
}

/** What a call to a module the organization turned off is told. */
export const turnedOffReason = (module: string) => `Your organization has turned ${module} off. An administrator can turn it on in Admin › Apps.`;

/** The context the host starts with, which hands each module one of its own. */
export interface HostContext extends ServerContext {
  of(module: string): ServerContext;
}

/** What a started module gives back. Every part is optional. */
export interface RunningModule {
  /**
   * What the module offers to programs and to automation, each described once (capabilities.ts). The server
   * registers them in its catalog, and the protocol adapters serve them: over HTTP at /workspace-api/capabilities
   * and to MCP clients at /workspace-api/mcp.
   */
  capabilities?: Capability[];
  /** What the page may know about the module, reported under its name by GET /workspace-api/server. */
  status?(): unknown;
  /** Lines to print once the server listens, for anything a person should set up before the module is of use. */
  notes?(): string[] | Promise<string[]>;
  /**
   * What the module counts of itself in this process now, by short names such as `rooms` (N7): read when Prometheus
   * scrapes, as `workspace_module_measure`, and sent with the machine's heartbeat as part of its load. Counts only,
   * never who or what.
   */
  measures?(): Record<string, number>;
  /** Lets go of what the module holds. Modules close in the reverse of the order they started in. */
  close?(): void | Promise<void>;
}

/**
 * The handle of a service one module offers another, or the server entry binds for a module (DI-01). The
 * service's interface and its token are defined together, in the package that owns the interface; the
 * implementation stays private to whoever provides it. Nothing is matched by name.
 */
export interface Token<T> {
  readonly key: string;
  /** What the service is, for the reasons the server gives when one is missing. */
  readonly description: string;
  /** An optional consumer looks this up when used, so the provider need not start first. */
  readonly lookup?: "on-use";
  /** Carries the service's type; never set. */
  readonly type?: T;
}
export const token = <T>(key: string, description: string, lookup?: "on-use"): Token<T> => ({ key, description, ...(lookup && { lookup }) });

/** Declared display names and translations of installed modules, generated from each module's own metadata. */
export const SERVICE_LABELS = token<Readonly<Record<string, ServiceDisplay>>>("workspace.serviceLabels", "declared display names and translations of installed modules");

/** The version of this contract. A module built for another one is refused at start, with the reason. */
export const PLATFORM_API = 1;

/**
 * What a module is and what it needs, checked before anything starts (DI-02, EXT-03): two modules with one id,
 * a module built for another version of this contract, a service nobody provides or two provide, and modules
 * that need each other in a circle each stop the server with the reason. Modules start in the order their
 * needs give and close in the reverse.
 */
export interface ModuleManifest {
  /** Names the module in the status report and in WORKSPACE_MODULES. It matches a key of `ModuleStatus`. */
  id: string;
  version: string;
  /** The `PLATFORM_API` it was built for. */
  platform: number;
  /** Services it cannot start without. */
  requires?: Token<unknown>[];
  /** Services it uses when they are there. */
  optional?: Token<unknown>[];
  /** Services it offers to the others, each provided while it starts. */
  provides?: Token<unknown>[];
  /**
   * Its settings, each under a key that starts with its id (CFG-01). The deployment's variables are read for them
   * when the server starts, and Admin shows them as forms; the module reads them through `CONFIGURATION`.
   */
  configuration?: ServerConfigDefinition[];
  /**
   * The kinds of event it publishes, each with a type that starts with its id (EVT-05). Checked when the server
   * starts and listed with the module; publishing them is W7's (platform/core/src/event.ts).
   */
  events?: EventDefinition[];
  /**
   * Where it calls a model, each use under an id that starts with its id. Checked when the server starts; the models
   * module lists them in Admin › Apps › AI models, where an administrator chooses the model of each, and resolves the
   * module's calls by them (models.ts).
   */
  models?: ModelUseDeclaration[];
  /**
   * Its AI features (decision 0054): each use above belongs to exactly one, which says when it runs; what it sends is
   * what its uses send.
   * A feature is off for an organization until an administrator turns it on in Admin › Apps › AI models › Features.
   * Checked when the server starts with the uses.
   */
  aiFeatures?: ModelFeatureDeclaration[];
  /**
   * What it adds to the organization's knowledge (KNO-011): types and relations of its own, each under a name that
   * starts with its id, and the facts its events state, each taken from a resource. Checked when the server starts;
   * the knowledge module reads them from the manifests, lists the types and builds the graph from the events.
   */
  knowledge?: KnowledgeDeclaration;
  /**
   * Administrative privileges this module declares for the workspace privilege catalog (BP57; ROL-BP-001).
   * Checked at server startup and by `scripts/capabilities.mjs`, which requires every administrative
   * capability to be covered by at least one declared privilege.
   */
  privileges?: AdminPrivilegeDefinition[];
  /**
   * Mandatory mapping of this module's resource kinds and app-specific roles onto the four core workspace
   * roles (`viewer`, `commenter`, `editor`, `manager`) (BP57 Step D; Part A.3.4).
   * Checked by `scripts/capabilities.mjs` in `pnpm check`.
   */
  resourceRoles?: readonly ResourceRoleMapping[];
  /**
   * Attention item kinds this module emits (Part K, K.3, K.8): each kind declares its default priority level
   * (`P0`–`P3`), whether it asks for a decision (requiring non-empty `defaultActions`), and written P0 criteria.
   * Checked by `scripts/capabilities.mjs` in `pnpm check`.
   */
  attentionKinds?: readonly AttentionKindDeclaration[];
  /** Details of deliveries for these targets require the recipient to retain read access. */
  notificationResources?: readonly { app: string; type: string }[];
  /**
   * Workspace link patterns and resource types this module resolves into per-reader cards (LK0; CHAT-129).
   * Checked by `scripts/resource-links.mjs` in `pnpm check` and verified at server startup.
   */
  resourceLinks?: readonly ResourceLinkDeclaration[];
  /**
   * Its steps of the first set-up (FR1, SET-002), each under an id that starts with its id: the set-up pages and the
   * list of what is left in Admin show the steps of the loaded modules and no others. Checked when the server starts;
   * their states are kept by the admin module (setup.ts).
   */
  setup?: SetupStepDeclaration[];
  /**
   * `planned`: the module's place is made and its plan written (its README), and it does nothing yet. The server
   * lists it and never starts it, and a deployment cannot load it.
   */
  state?: "planned";
  /**
   * Made for the end-to-end tests, as a fixture that declares what no module declares yet: the server has it only
   * when it runs for the tests (WORKSPACE_TESTING), and otherwise does not list it, check it or start it.
   */
  testing?: boolean;
  /**
   * An organization cannot turn it off (EXT-11): signing in, belonging, permissions, administering and keeping files
   * are what every other service stands on.
   */
  essential?: boolean;
}

/** A module's view of the services: only what its manifest names. */
export interface Services {
  /** A service the manifest requires. */
  get<T>(token: Token<T>): T;
  /** A service the manifest names as optional, or `undefined` when nobody provides it. */
  find<T>(token: Token<T>): T | undefined;
  /** Provides a service the manifest says the module provides. */
  provide<T>(token: Token<T>, service: T): void;
}

export interface ServerModule {
  manifest: ModuleManifest;
  start(context: ServerContext, services: Services): RunningModule | Promise<RunningModule>;
}

/**
 * What a route is for a program (AGP-070: one decision for every way in). Programs call capabilities; a route that
 * they need as a route, because bytes go in or come out of it or a protocol fixes it, declares one of these:
 *
 * - `capability`: the capability the route stands for, by its id or from the request, with `input`: what of the
 *   capability's input the request names, which is how the call's resources are found (the acts' `target` and `when`
 *   read it, and the capability's `resources` hook). The pipeline's admission then decides the call as it decides
 *   the capability's own: the policy, the caller's access, the app's grant item, a task's reach, with the same
 *   refusals and `detail.resolution`, and writes its audit record before the route's handler runs. The route's own
 *   checks still run after it. Without a capability for a request, the route is refused as an undeclared one is.
 * - `pipeline`: the route is a protocol's adapter and its handler does everything for the caller by running
 *   capabilities through the registry, which decides each of them.
 * - `instead`: the capability a program calls in place of a route that stays the page's, named in the refusal.
 */
export interface ProgramRoute {
  capability?: string | ((request: FastifyRequest) => string | undefined);
  input?(request: FastifyRequest): Record<string, unknown>;
  pipeline?: true;
  instead?: string;
}

/** Decides and records a program's call on a route as the pipeline does the capability's own; throws the refusal. */
export type AdmitRoute = (capability: string, input: Record<string, unknown>, principal: RequestPrincipal, requestId: string) => Promise<void>;

/** The status a refusal is sent with on a route, as the capability routes send it (protocols/http). */
const refusalStatus: Record<ErrorCode, number> = {
  invalid_input: 400, unauthenticated: 401, forbidden: 403, not_found: 404, conflict: 409, precondition_failed: 412,
  unsupported: 501, not_enabled: 403, not_configured: 503, unavailable: 503, rate_limited: 429, internal: 500,
};

declare module "fastify" {
  interface FastifyRequest {
    /** Who the request acts for, once a route's `allow` guard has let it through. */
    principal: Principal | null;
  }
}

/** What someone who signed in and belongs to no organization is told when they reach for one's content. */
export const NO_ORGANIZATION = "You are not a member of an organization in this workspace yet. Ask an administrator to invite you.";

/** What a set-up session is told on every route: it makes the administrator and nothing else (FR1). */
export const SETUP_ONLY = "The set-up's session makes the administrator and does nothing else until they can sign in.";

/** The size up to which a route that takes a whole file's content accepts a body. */
export const WHOLE_FILE = 64 * 1024 * 1024;

export const principalLocalization = Symbol("principal localization");
export type RequestPrincipal = Principal & { [principalLocalization]?: LocalizationContext };

/**
 * The context the modules share. `identity` is asked for at each request: the service that answers it may be
 * provided by a module that starts after the others.
 */
export function createContext(config: Config, app: FastifyInstance, identity: () => Identity,
  modulesOff?: (workspace: string, options?: { fresh: true }) => Promise<ReadonlySet<string>>, localize?: LocalizationResolver, admitRoute?: AdmitRoute, now?: () => number): HostContext {
  app.decorateRequest("principal", null);
  async function localized(principal: Principal): Promise<RequestPrincipal> {
    if (!principal.workspace || !localize) return principal;
    const localization = await localize({ workspace: principal.workspace.id, user: principal.user.id });
    return { ...principal, [principalLocalization]: localization };
  }
  const isOn = async (module: string | undefined, workspace: string, options?: { fresh: true }) => !module || !(await modulesOff?.(workspace, options))?.has(module);
  const allow = (module?: string) => (scope: Scope, programs?: ProgramRoute): preHandlerAsyncHookHandler => async (request, reply) => {
    let principal: Principal | undefined;
    try {
      principal = await identity().identify(request.raw);
    } catch (error) {
      if (!isWorkspaceError(error)) throw error;
      return reply.code(refusalStatus[error.code]).header("Cache-Control", "no-store").send(error.toBody());
    }
    if (!principal) return reply.code(401).send({ message: "Sign in to use the workspace." });
    if ((principal as WithSetup)[principalSetup]) return reply.code(403).send({ code: "forbidden", message: SETUP_ONLY });
    if (!principal.workspace) return reply.code(403).send({ code: "forbidden", message: NO_ORGANIZATION });
    if (!principal.scopes.includes(scope)) return reply.code(403).send({ message: `This needs permission to ${scope}.` });
    if (!await isOn(module, principal.workspace.id)) return reply.code(403).send({ code: "not_enabled", message: turnedOffReason(module!) });
    const admitted = await localized(principal);
    // The page's routes are a person's own session's. A program is decided by the pipeline or not let in at all.
    if ((principal.via || principal.kind === "service") && !programs?.pipeline) {
      const capability = typeof programs?.capability === "function" ? programs.capability(request) : programs?.capability;
      try {
        if (!capability || !admitRoute) {
          const instead = programs?.instead;
          throw new WorkspaceError("forbidden", "This address is for the workspace's own page. A program calls a capability.", {
            hint: instead ? `Call ${instead} instead.` : "Find the capability for this in the catalog at GET /workspace-api/capabilities, or among the MCP tools.",
            ...(instead ? { hintCapabilities: [instead] } : {}),
          });
        }
        await admitRoute(capability, programs?.input?.(request) ?? {}, admitted, request.id);
      } catch (error) {
        if (!isWorkspaceError(error)) throw error;
        return reply.code(refusalStatus[error.code]).header("Cache-Control", "no-store").send(error.toBody());
      }
    }
    request.principal = admitted;
  };
  const context: HostContext = {
    config, app, http: app.server, ...(now ? { now } : {}),
    async identify(request) {
      const principal = await identity().identify(request);
      return principal && localized(principal);
    },
    allow: allow(),
    isOn: async () => true,
    of: (module) => ({ ...context, allow: allow(module), isOn: (workspace, options) => isOn(module, workspace, options) }),
    signedIn: () => async (request, reply) => {
      let principal: Principal | undefined;
      try {
        principal = await identity().identify(request.raw);
      } catch (error) {
        if (!isWorkspaceError(error)) throw error;
        return reply.code(refusalStatus[error.code]).header("Cache-Control", "no-store").send(error.toBody());
      }
      if (!principal) return reply.code(401).send({ message: "Sign in to use the workspace." });
      if ((principal as WithSetup)[principalSetup]) return reply.code(403).send({ code: "forbidden", message: SETUP_ONLY });
      request.principal = await localized(principal);
    },
    async directory(name) {
      const path = resolve(config.data, name);
      await mkdir(path, { recursive: true });
      return path;
    },
  };
  return context;
}
