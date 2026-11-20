import { mkdir } from "node:fs/promises";
import type { IncomingMessage, Server } from "node:http";
import { resolve } from "node:path";
import type { FastifyInstance, preHandlerAsyncHookHandler } from "fastify";
import type { Principal, Scope } from "@open-workspace/core/api";
import type { Config } from "./config.ts";
import type { Identity } from "./identity.ts";

/*
 * The server is put together from modules: document conversion is one, file covers another, and a meeting
 * room's signaling or a mailbox would each be one more. A module adds its routes when the server starts, says
 * what it can do when the page asks, and names the tools it offers to programs. apps/api/src/main.ts lists the
 * modules; nothing else knows them all, and a module does not import another.
 *
 * A module has two kinds of caller and serves both from the same code: the page, through HTTP routes, and
 * programs such as an AI assistant, through tools (the Model Context Protocol; protocols/mcp/src/mcp.ts). Each is
 * told who is asking, as a Principal, and neither is a second way around the rules of the other.
 */

/**
 * A setting that has to be put right before the server can start. A module throws it from `start`, and
 * apps/api/src/main.ts prints its message on one line and stops, where any other failure shows where it came from.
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
   * Guards a route, as its `preHandler`: the request goes on only when its principal has the scope, with the
   * principal in `request.principal`. Without a principal the answer is 401, without the scope 403.
   */
  allow(scope: Scope): preHandlerAsyncHookHandler;
  /** A folder of the module's own inside the data directory, made when first asked for. */
  directory(name: string): Promise<string>;
}

/** What a tool answers with: text, or a picture with an optional line about it. */
export type ToolOutput = { text: string } | { image: Uint8Array; mimeType: string; text?: string };

/**
 * Something a program can ask the module to do. The fields are what MCP lists for a tool, so a client reads
 * `description` and `input` to decide when and how to call it.
 */
export interface Tool {
  /** In snake_case, and not used by any other module. */
  name: string;
  description: string;
  /** The JSON Schema of the arguments. */
  input: { type: "object"; properties?: Record<string, object>; required?: string[] };
  /** What the caller must be allowed to do. A principal without the scope does not see the tool. */
  scope: Scope;
  call(input: Record<string, unknown>, principal: Principal): ToolOutput | Promise<ToolOutput>;
}

/** What a started module gives back. Every part is optional. */
export interface RunningModule {
  /** The module's tools, offered to MCP clients at POST /workspace-api/mcp. */
  tools?: Tool[];
  /** What the page may know about the module, reported under its name by GET /workspace-api/server. */
  status?(): unknown;
  /** Lines to print once the server listens, for anything a person should set up before the module is of use. */
  notes?(): string[] | Promise<string[]>;
  /** Lets go of what the module holds. Modules close in the reverse of the order they started in. */
  close?(): void | Promise<void>;
}

export interface ServerModule {
  /** Names the module in the status report. It matches a key of `ModuleStatus` in platform/core/src/api.ts. */
  name: string;
  start(context: ServerContext): RunningModule | Promise<RunningModule>;
}

declare module "fastify" {
  interface FastifyRequest {
    /** Who the request acts for, once a route's `allow` guard has let it through. */
    principal: Principal | null;
  }
}

/** The size up to which a route that takes a whole file's content accepts a body. */
export const WHOLE_FILE = 64 * 1024 * 1024;

export function createContext(config: Config, app: FastifyInstance, identity: Identity): ServerContext {
  app.decorateRequest("principal", null);
  return {
    config, app, http: app.server,
    identify: (request) => identity.identify(request),
    allow: (scope) => async (request, reply) => {
      const principal = await identity.identify(request.raw);
      if (!principal) return reply.code(401).send({ message: "Sign in to use the workspace." });
      if (!principal.scopes.includes(scope)) return reply.code(403).send({ message: `This needs permission to ${scope}.` });
      request.principal = principal;
    },
    async directory(name) {
      const path = resolve(config.data, name);
      await mkdir(path, { recursive: true });
      return path;
    },
  };
}
