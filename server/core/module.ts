import { mkdir } from "node:fs/promises";
import type { IncomingMessage, Server } from "node:http";
import { resolve } from "node:path";
import type { Express } from "express";
import type { User } from "../../shared/api.ts";
import type { Config } from "./config.ts";

/*
 * The server is put together from modules: document conversion is one, file covers another, and a meeting
 * room's signaling or a mailbox would each be one more. A module adds its routes when the server starts and
 * says what it can do when the page asks. server/main.ts lists the modules; nothing else knows them all, and
 * a module does not import another.
 */

/** What the server hands every module when it starts. */
export interface ServerContext {
  config: Config;
  /** The HTTP application. A module adds its routes under `/workspace-api`, unless an SDK fixes the path. */
  app: Express;
  /** The HTTP server itself, for a module that upgrades connections, as a WebSocket endpoint does. */
  http: Server;
  /** Who a request comes from. A local workspace has one person, so today every request is theirs. */
  identify(request?: IncomingMessage): User;
  /** A folder of the module's own inside the data directory, made when first asked for. */
  directory(name: string): Promise<string>;
}

/** What a started module gives back. Every part is optional. */
export interface RunningModule {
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

// One person uses a local workspace. Accounts replace this fixed user when sharing is added.
const localUser: User = { id: "local-user", name: "Local user" };

export function createContext(config: Config, app: Express, http: Server): ServerContext {
  return {
    config, app, http,
    identify: () => localUser,
    async directory(name) {
      const path = resolve(config.data, name);
      await mkdir(path, { recursive: true });
      return path;
    },
  };
}
