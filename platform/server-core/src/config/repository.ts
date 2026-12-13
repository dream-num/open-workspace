import type { ConfigScope } from "@open-workspace/core/configuration";
import { token } from "../module.ts";

/*
 * What the configuration service asks of a database: the values kept for organizations, installations and people,
 * the history of their changes, and sealed secrets. The SQL that answers it lives with each database
 * (platform/database/src/sqlite/config.ts, postgres/config.ts); both pass the contract in testing.ts.
 */

/** A value kept at one place: its JSON, the lock a higher place puts on those below, and its version. */
export interface StoredSetting {
  scope: ConfigScope;
  scopeId: string;
  key: string;
  /** JSON. A secret's is the reference to it, never the secret. */
  value: string | null;
  /** With a reason, nothing below this place may set the key. */
  lock: string | null;
  version: number;
  changedBy: string;
  changedAt: number;
}

/** One change, as the history keeps it. `value` null is a reset. */
export type SettingChange = Omit<StoredSetting, "lock"> & { lock: string | null };

/** Per-setting precedence order for IT group exceptions in one organization (BP51 Step B, decision 0074). */
export interface StoredExceptionOrder {
  workspaceId: string;
  key: string;
  groupIds: string[];
  updatedBy: string;
  updatedAt: number;
  version: number;
}

export type ConfigPlaces = Partial<Record<ConfigScope, string | readonly string[]>>;

/** The place identifiers submitted together to a database snapshot read. */
export function placePairs(places: ConfigPlaces): [string, string][] {
  return Object.entries(places).flatMap(([scope, ids]) => [ids].flat().filter(Boolean).map((id): [string, string] => [scope, id]));
}

export interface ConfigRepository {
  /** Read a consistent set of settings and memberships alongside other readers, when supported. */
  readSnapshot?<T>(read: (store: Pick<ConfigRepository, "listAt" | "listExceptionOrders">) => Promise<T>): Promise<T>;
  /** Every value kept at one place. */
  list(scope: ConfigScope, scopeId: string): Promise<StoredSetting[]>;
  /** Read the supplied places together in a single database snapshot. */
  listAt(places: ConfigPlaces): Promise<StoredSetting[]>;
  get(scope: ConfigScope, scopeId: string, key: string): Promise<StoredSetting | undefined>;
  put(setting: StoredSetting): Promise<void>;
  remove(scope: ConfigScope, scopeId: string, key: string): Promise<void>;
  record(change: SettingChange): Promise<void>;
  /** A key's changes at one place, the newest first. */
  history(scope: ConfigScope, scopeId: string, key: string): Promise<SettingChange[]>;
  secret(id: string): Promise<{ sealed: string; version: number } | undefined>;
  putSecret(id: string, sealed: string, version: number, now: number): Promise<void>;
  /** Per-setting group exception precedence order for one organization. */
  exceptionOrder(workspaceId: string, key: string): Promise<StoredExceptionOrder | undefined>;
  /** All per-setting group exception precedence orders for one organization (used by snapshots). */
  listExceptionOrders(workspaceId: string): Promise<StoredExceptionOrder[]>;
  /** Saves or updates the group exception precedence order for one setting in an organization. */
  putExceptionOrder(order: StoredExceptionOrder): Promise<void>;
  /** As the other repositories' `atomically`: all of it is kept, or none. */
  atomically<T>(change: (store: ConfigRepository) => Promise<T>): Promise<T>;
}

export const CONFIG_REPOSITORY = token<ConfigRepository>("workspace.config-repository", "the store of settings and secrets");
