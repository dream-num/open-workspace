import { mkdir } from "node:fs/promises";
import type { IncomingMessage, Server } from "node:http";
import { resolve } from "node:path";
import type { Express, RequestHandler } from "express";
import type { Principal, Scope } from "../../shared/api.ts";
import type { Config } from "./config.ts";
import type { Identity } from "./identity.ts";

/*
 * The server is put together from modules: document conversion is one, file covers another, and a meeting
 * room's signaling or a mailbox would each be one more. A module adds its routes when the server starts, says
 * what it can do when the page asks, and names the tools it offers to programs. server/main.ts lists the
 * modules; nothing else knows them all, and a module does not import another.
 *
 * A module has two kinds of caller and serves both from the same code: the page, through HTTP routes, and
 * programs such as an AI assistant, through tools (the Model Context Protocol; server/core/mcp.ts). Each is
 * told who is asking, as a Principal, and neither is a second way around the rules of the other.
 */

/** What the server hands every module when it starts. */
export interface ServerContext {
  config: Config;
  /** The HTTP application. A module adds its routes under `/workspace-api`, unless an SDK fixes the path. */
  app: Express;
  /** The HTTP server itself, for a module that upgrades connections, as a WebSocket endpoint does. */
  http: Server;
  /** Who a request acts for, or `undefined` when the caller has to sign in first (server/core/identity.ts). */
  identify(request?: IncomingMessage): Principal | undefined;
  /**
   * Guards a route: the request goes on only when its principal has the scope, with the principal in
   * `response.locals.principal`. Without a principal the answer is 401, without the scope 403.
   */
  allow(scope: Scope): RequestHandler;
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
  /** Names the module in the status report. It matches a key of `ModuleStatus` in shared/api.ts. */
  name: string;
  start(context: ServerContext): RunningModule | Promise<RunningModule>;
}

export function createContext(config: Config, app: Express, http: Server, identity: Identity): ServerContext {
  return {
    config, app, http,
    identify: (request) => identity.identify(request),
    allow: (scope) => (request, response, next) => {
      const principal = identity.identify(request);
      if (!principal) return void response.status(401).json({ message: "Sign in to use the workspace." });
      if (!principal.scopes.includes(scope)) return void response.status(403).json({ message: `This needs permission to ${scope}.` });
      response.locals.principal = principal;
      next();
    },
    async directory(name) {
      const path = resolve(config.data, name);
      await mkdir(path, { recursive: true });
      return path;
    },
  };
}
