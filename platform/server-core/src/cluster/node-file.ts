import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { NodeIdentity } from "./control.ts";

/*
 * What `init` and `join` leave on a machine (N2; design, section 8): who it is in its cluster, its key and
 * certificate, the authority's certificate, the cluster's address, and the settings its roles were given, as the
 * variables the server reads. Only its user can read the file. `ows start` reads it before the settings
 * (config.ts), so a machine that joined needs no other configuration; a variable set in the environment still wins.
 */

export interface NodeFile extends NodeIdentity {
  /** The cluster's address, where the machine joined. */
  url: string;
  environment: Record<string, string>;
  /** Effective addresses on the first member, independent of its partial environment and credentials. */
  locations?: { redis: string[]; s3?: { bucket: string; region: string; endpoint?: string; prefix?: string } };
  joinedAt: string;
}

/** Where the node file is kept in a data directory. */
export const nodeFilePath = (data: string) => join(data, "cluster", "node.json");

export function readNodeFile(data: string): NodeFile | undefined {
  const path = nodeFilePath(data);
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as NodeFile;
}

export function writeNodeFile(data: string, file: NodeFile) {
  const path = nodeFilePath(data);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

/** The environment with the settings the machine was given beneath it: a variable the environment sets itself wins. */
export function withNodeEnvironment(file: NodeFile | undefined, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!file) return env;
  const given = Object.fromEntries(Object.entries(file.environment).filter(([name]) => env[name] === undefined || env[name] === ""));
  return { ...env, ...given };
}
