import { readFileSync } from "node:fs";
import { envName, type ConfigValue } from "@open-workspace/core/configuration";
import { WorkspaceError } from "@open-workspace/core/errors";
import { toolVariables } from "./platform.ts";
import { check, fromText, type ServerConfigDefinition } from "./values.ts";

/*
 * The deployment's values (ENV-01 to ENV-03): read once, at start, by the definitions the platform and the modules
 * registered. The deployment file comes first and the environment overrides it. A value that does not fit its
 * definition stops the server with every reason at once; a WORKSPACE_ variable no definition names is reported,
 * with the name it was probably meant to be.
 */

export interface DeploymentValues {
  values: Map<string, { value: ConfigValue; source: "file" | "environment" }>;
  /** Lines saying which variables no setting reads. */
  unknown: string[];
}

export class DeploymentError extends Error {}

function distance(left: string, right: string) {
  const row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= right.length; j++) {
      const kept = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (left[i - 1] === right[j - 1] ? 0 : 1));
      previous = kept;
    }
  }
  return row[right.length];
}

/** The deployment file's settings by key, or nothing when there is no file. */
export function readDeploymentFile(path: string | undefined): Record<string, unknown> | undefined {
  if (!path) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path, "utf8")); } catch (error) {
    throw new DeploymentError(`The deployment file WORKSPACE_CONFIG_FILE names could not be read as JSON: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new DeploymentError("The deployment file holds one JSON object of settings by key.");
  return parsed as Record<string, unknown>;
}

export function loadDeployment(definitions: ServerConfigDefinition[], env: NodeJS.ProcessEnv, file?: Record<string, unknown>): DeploymentValues {
  const values: DeploymentValues["values"] = new Map();
  const problems: string[] = [];
  const byKey = new Map(definitions.map((definition) => [definition.key, definition]));
  for (const [key, value] of Object.entries(file ?? {})) {
    const definition = byKey.get(key);
    if (!definition) { problems.push(`The deployment file sets ${key}, which is not a setting of this server.`); continue; }
    try { values.set(key, { value: check(definition, value), source: "file" }); } catch (error) { problems.push((error as Error).message); }
  }
  for (const definition of definitions) {
    const raw = env[envName(definition)];
    if (raw === undefined) continue;
    try {
      const value = fromText(definition, raw);
      if (value !== undefined) values.set(definition.key, { value, source: "environment" });
    } catch (error) {
      problems.push(`${envName(definition)}: ${(error as WorkspaceError).message}`);
    }
  }
  if (problems.length) throw new DeploymentError(`The deployment's settings are not all right:\n  ${problems.join("\n  ")}`);

  const known = new Set([...definitions.map(envName), ...toolVariables]);
  const unknown = Object.keys(env).filter((name) => name.startsWith("WORKSPACE_") && !known.has(name)).sort().map((name) => {
    const near = [...known].map((other) => ({ other, apart: distance(name, other) })).sort((a, b) => a.apart - b.apart)[0];
    return `${name} is not a setting of this server${near && near.apart <= 3 ? `; did you mean ${near.other}?` : "."}`;
  });
  return { values, unknown };
}
