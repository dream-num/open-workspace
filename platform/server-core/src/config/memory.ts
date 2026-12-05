import { randomBytes } from "node:crypto";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import type { ConfigRepository, SettingChange, StoredExceptionOrder, StoredSetting } from "./repository.ts";

/** Settings kept in memory: for tests, and for a server that is not to keep any. It passes the contract in testing.ts. */
export function memoryConfig(): ConfigRepository {
  let values = new Map<string, StoredSetting>();
  let history: SettingChange[] = [];
  let secrets = new Map<string, { sealed: string; version: number }>();
  let exceptionOrders = new Map<string, StoredExceptionOrder>();
  const id = (scope: string, scopeId: string, key: string) => `${scope}\u0000${scopeId}\u0000${key}`;
  const orderId = (workspaceId: string, key: string) => `${workspaceId}\u0000${key}`;
  const repository: ConfigRepository = {
    list: async (scope, scopeId) => [...values.values()].filter((value) => value.scope === scope && value.scopeId === scopeId),
    listAt: async (places) => [...values.values()].filter(({ scope, scopeId }) => Boolean(scopeId) && [places[scope]].flat().includes(scopeId)),
    get: async (scope, scopeId, key) => values.get(id(scope, scopeId, key)),
    put: async (setting) => { values.set(id(setting.scope, setting.scopeId, setting.key), { ...setting }); },
    remove: async (scope, scopeId, key) => { values.delete(id(scope, scopeId, key)); },
    record: async (change) => { history.push({ ...change }); },
    history: async (scope, scopeId, key) => history.filter((change) => change.scope === scope && change.scopeId === scopeId && change.key === key).reverse(),
    secret: async (key) => secrets.get(key),
    putSecret: async (key, sealed, version) => { secrets.set(key, { sealed, version }); },
    exceptionOrder: async (workspaceId, key) => {
      const found = exceptionOrders.get(orderId(workspaceId, key));
      return found ? { ...found, groupIds: [...found.groupIds] } : undefined;
    },
    listExceptionOrders: async (workspaceId) => [...exceptionOrders.values()]
      .filter((entry) => entry.workspaceId === workspaceId)
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((entry) => ({ ...entry, groupIds: [...entry.groupIds] })),
    putExceptionOrder: async (order) => {
      exceptionOrders.set(orderId(order.workspaceId, order.key), { ...order, groupIds: [...order.groupIds] });
    },
    async atomically(change) {
      const saved = { values: new Map(values), history: [...history], secrets: new Map(secrets), exceptionOrders: new Map(exceptionOrders) };
      try {
        return await change(repository);
      } catch (error) {
        ({ values, history, secrets, exceptionOrders } = saved);
        throw error;
      }
    },
  };
  return repository;
}

/**
 * A configuration service on settings kept in memory, with the platform's settings and `definitions`, for a
 * module's tests. `env` stands for the deployment's variables.
 */
export async function memoryConfiguration(definitions: ConfigDefinition[] = [], env: Record<string, string> = {}) {
  const { createConfiguration } = await import("./service.ts");
  const { loadDeployment } = await import("./loader.ts");
  const { sealedSecrets } = await import("./secrets.ts");
  const { platformSettings } = await import("./platform.ts");
  const all = [...platformSettings, ...definitions];
  const repository = memoryConfig();
  return createConfiguration({ definitions: all, deployment: loadDeployment(all, env), repository, secrets: sealedSecrets(repository, randomBytes(32)) });
}
