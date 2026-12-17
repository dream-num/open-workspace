import { AsyncResource } from "node:async_hooks";
import type { ConfigDefinition, ConfigLayer, ConfigScope, ConfigValue, EffectiveSetting, GroupExceptionOrder, StoredSettingState } from "@open-workspace/core/configuration";
import { configScopes } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { noticeTopics, settingNotice, type Notices } from "../bus/notices.ts";
import { token } from "../module.ts";
import type { DeploymentValues } from "./loader.ts";
import type { ConfigPlaces, ConfigRepository, SettingChange, StoredExceptionOrder, StoredSetting } from "./repository.ts";
import { isSecretReference, type SecretStore } from "./secrets.ts";
import { check, narrowable, within, type ServerConfigDefinition } from "./values.ts";

/*
 * The configuration service (CFG-01 to CFG-07; BP51 Step B, decision 0074). Each setting is resolved on its own,
 * through the layers: default, deployment file, environment, installation, organization, department (root to the
 * person's primary department), group (ordered IT exceptions) and person. Locks at any layer stop every layer below
 * it, departments and groups included. Settings declared with `floor: true` (safety floors) can never be loosened by
 * any layer below — department settings and group exceptions included — and across groups the strictest value always
 * wins. Non-floor group exceptions override department values in either direction, ordered per setting by
 * `config.exception.order`.
 */

/** The places a setting is resolved for. A layer whose place is not given is passed over. */
export interface ConfigContext { organization?: string; installation?: string; department?: string; group?: string; user?: string }

export interface ChangeRequest {
  /** The new value; `undefined` removes the place's own value, so that it inherits again. */
  value?: unknown;
  /** A reason locks the setting for the places below; `null` lifts a lock; `undefined` leaves it as it is. */
  lock?: string | null;
  /** The version the change was read at: 0 when the place had no value of its own. */
  expectedVersion: number;
  /** Who changes it, for the history. */
  actor: string;
  /** Rechecks authorization alongside the write when it depends on a mutable delegation. */
  authorizeWrite?: () => Promise<void>;
  /** Adds a producer event to the same transaction as the value and its history. */
  afterWrite?: (state: StoredSettingState) => Promise<void>;
}

export interface ConfigReader {
  resolve(key: string, at?: ConfigContext, below?: ConfigScope): Promise<EffectiveSetting>;
  stored(key: string, scope: ConfigScope, at: ConfigContext): Promise<StoredSettingState>;
}

interface ChangedSetting { key: string; state: StoredSettingState }
type ChangeListener = (scope: ConfigScope, at: ConfigContext, settings: ChangedSetting[], reader: ConfigReader, context?: ExecutionContext) => Promise<void>;

export interface ExceptionOrderRequest {
  groupIds: string[];
  expectedVersion?: number;
  actor: string;
  afterWrite?: (order: GroupExceptionOrder) => Promise<void>;
}

export interface ConfigurationService extends ConfigReader {
  definitions(): ConfigDefinition[];
  definition(key: string): ConfigDefinition | undefined;
  /** The value in effect, for the module that owns the setting. A secret's is read with `secret`. */
  value<T extends ConfigValue>(key: string, at?: ConfigContext): Promise<T | undefined>;
  secret(key: string, at?: ConfigContext): Promise<string | undefined>;
  /** Read one snapshot across the supplied places. A restricted reader accepts only the named keys. */
  snapshot(at: ConfigContext, keys?: readonly string[]): Promise<ConfigReader>;
  /** Checks a change as `change` would and says what it would bring about, without keeping it. */
  preview(key: string, scope: ConfigScope, at: ConfigContext, request: ChangeRequest, evaluateAt?: ConfigContext): Promise<EffectiveSetting>;
  inspectMember?(key: string, at: ConfigContext, projection: { departments: string[]; groups: string[] }): Promise<{
    effective: EffectiveSetting; trace: { layer: string; value?: unknown; lock?: string; departmentId?: string; groups?: string[] }[];
  }>;
  change(key: string, scope: ConfigScope, at: ConfigContext, request: ChangeRequest, context?: ExecutionContext): Promise<StoredSettingState>;
  changeMany(scope: ConfigScope, at: ConfigContext, requests: ReadonlyArray<ChangeRequest & { key: string }>, context?: ExecutionContext): Promise<ChangedSetting[]>;
  /** Validate and publish a module's changes while its configuration transaction is still open. */
  onChange(module: string, listener: ChangeListener): void;
  history(key: string, scope: ConfigScope, at: ConfigContext): Promise<StoredSettingState[]>;
  /** Reads the administrator-defined group exception precedence order for one setting in an organization. */
  exceptionOrder(organization: string, key: string): Promise<GroupExceptionOrder>;
  /** Saves the administrator-defined group exception precedence order for one setting in an organization. */
  setExceptionOrder(organization: string, key: string, request: ExceptionOrderRequest): Promise<GroupExceptionOrder>;
  /** Setting keys currently carrying an active value or lock on the named group (BP51, 7.8a). */
  groupExceptions(organization: string, groupId: string): Promise<string[]>;
  /** Setting keys that currently have an active value or lock on any of the named departments. */
  departmentSettingKeys(organization: string, departmentIds: readonly string[]): Promise<string[]>;
  /** Notifies cluster caches that effective values for the given keys changed (e.g. after a department or member move). */
  notifyChanged(organization: string | undefined, keys: readonly string[]): void;
  /** The deployment variables no setting reads, as lines for the server to print. */
  unknownVariables(): string[];
}

export const CONFIGURATION = token<ConfigurationService>("workspace.configuration", "the settings of the deployment, its organizations and its people");

/** The places a call is made from: its workspace, which is the organization until W4 brings more, and its person. */
export const placesOf = (workspace: string, user?: string): ConfigContext => ({ organization: workspace, user });

const layerOf: Record<ConfigScope, ConfigLayer> = {
  installation: "installation", organization: "organization", department: "department", group: "group", user: "user",
};
const scopeNames: Record<ConfigScope, string> = {
  installation: "an installation", organization: "an organization", department: "a department", group: "a group", user: "a person",
};

function withDepartmentScope(definition: ServerConfigDefinition): ServerConfigDefinition {
  if (!definition.scopes.includes("group") || definition.scopes.includes("department")) return definition;
  const idx = definition.scopes.indexOf("group");
  const scopes = [...definition.scopes.slice(0, idx), "department" as const, ...definition.scopes.slice(idx)];
  return { ...definition, scopes };
}

export function createConfiguration(options: {
  definitions: ServerConfigDefinition[];
  deployment: DeploymentValues;
  repository: ConfigRepository;
  secrets: SecretStore;
  /** Resolves all groups a user belongs to (directly or nested) in an organization. */
  groupsOf?: (organization: string, user: string, transactional: boolean) => Promise<string[]>;
  /** Resolves the ordered ancestor department id chain (root to leaf) for a department or a member's primary department. */
  departmentChainOf?: (organization: string, target: { department?: string; user?: string }, transactional: boolean) => Promise<string[]>;
  /** When this server started: a restart setting changed after it is pending. */
  startedAt?: number;
  now?: () => number;
  /**
   * Where a change is told, so that every machine drops its copies of the settings it changed (N3): at once, and
   * again once the transaction it was made in has committed, in case it was made inside a longer one.
   */
  notices?: Notices;
}): ConfigurationService {
  const { deployment, repository, secrets, notices } = options;
  const tell = (organization: string | undefined, keys: readonly string[]) => {
    for (const key of keys) notices?.notify(noticeTopics.settings, settingNotice(key, organization));
  };
  /**
   * Bound here, where the service is made, a transaction of its own does not join the caller's but waits its turn
   * behind it, as the events' listeners do (events/bus.ts): once it runs, the change has committed.
   */
  const tellOnceCommitted = AsyncResource.bind((organization: string | undefined, keys: readonly string[]) => {
    void repository.atomically(async () => undefined).then(() => tell(organization, keys), () => tell(organization, keys));
  });
  const now = options.now ?? Date.now;
  const startedAt = options.startedAt ?? now();
  const byKey = new Map<string, ServerConfigDefinition>();
  const listeners = new Map<string, ChangeListener>();
  const problems: string[] = [];
  for (const raw of options.definitions) {
    const definition = withDepartmentScope(raw);
    if (byKey.has(definition.key)) problems.push(`${definition.key} is declared twice.`);
    if (definition.narrows && !narrowable(definition)) problems.push(`${definition.key} cannot be a limit: only switches, numbers, ordered enums and lists narrow.`);
    if (definition.floor && !narrowable(definition)) problems.push(`${definition.key} cannot be a safety floor: only switches, numbers, ordered enums and lists narrow.`);
    if (definition.type === "secret" && (definition.narrows || definition.floor)) problems.push(`${definition.key} is a secret and cannot be a limit.`);
    try {
      byKey.set(definition.key, definition.default === undefined ? definition : { ...definition, default: check(definition, definition.default) });
    } catch (error) { problems.push(`The default of ${(error as Error).message}`); }
  }
  if (problems.length) throw new WorkspaceError("invalid_input", `The settings the modules declare are not all right:\n  ${problems.join("\n  ")}`);

  const known = (key: string) => {
    const definition = byKey.get(key);
    if (!definition) throw new WorkspaceError("not_found", `${key} is not a setting of this server.`);
    return definition;
  };
  const placeOf = (scope: ConfigScope, at: ConfigContext, definition?: ConfigDefinition) => {
    const id = at[scope];
    if (!id) throw new WorkspaceError("invalid_input", `A change for ${scopeNames[scope]} names which one.`);
    if (scope === "group" || scope === "department" || (scope === "user" && (definition?.scopes.includes("group") || definition?.scopes.includes("department")))) {
      if (!at.organization) throw new WorkspaceError("invalid_input", `A ${scope} setting needs its organization.`);
      return JSON.stringify([at.organization, id]);
    }
    return id;
  };
  const groupsAt = async (at: ConfigContext, transactional: boolean): Promise<string[]> => {
    if (at.user && at.organization) return [...new Set(await options.groupsOf?.(at.organization, at.user, transactional) ?? [])].sort();
    return at.group ? [at.group] : [];
  };
  const departmentsAt = async (at: ConfigContext, transactional: boolean): Promise<string[]> => {
    if (!at.organization || (!at.department && !at.user)) return [];
    if (options.departmentChainOf) {
      const chain = await options.departmentChainOf(at.organization, { department: at.department, user: at.user }, transactional);
      return [...new Set(chain)];
    }
    return at.department ? [at.department] : [];
  };

  interface LayerValue {
    layer: ConfigLayer;
    value?: ConfigValue;
    lock?: string;
    changedAt?: number;
    departmentId?: string;
    groups?: string[];
    candidates?: { id: string; value?: ConfigValue; lock?: string; rank?: number }[];
    groupRank?: number;
    lockGroupId?: string;
  }
  type Reader = Pick<ConfigRepository, "get">;
  type GroupLookup = (at: ConfigContext, transactional: boolean) => Promise<string[]>;
  type DepartmentLookup = (at: ConfigContext, transactional: boolean) => Promise<string[]>;
  type OrderLookup = (organization: string, key: string) => Promise<StoredExceptionOrder | undefined>;

  const parse = (definition: ServerConfigDefinition, stored: StoredSetting): ConfigValue | undefined => {
    if (stored.value === null) return undefined;
    const value = JSON.parse(stored.value) as ConfigValue;
    // A value kept before the definition changed is read only if it still fits.
    if (definition.type === "secret") return isSecretReference(value) ? value : undefined;
    try { return check(definition, value); } catch { return undefined; }
  };
  const state = (definition: ServerConfigDefinition, stored: StoredSetting | undefined): StoredSettingState => {
    if (!stored) return { version: 0 };
    const value = parse(definition, stored);
    return {
      ...(definition.type === "secret" ? { set: value !== undefined } : { value }),
      version: stored.version, lock: stored.lock ?? undefined, changedBy: stored.changedBy, changedAt: stored.changedAt,
    };
  };

  // Until a definition opts into groups or departments, its personal overrides apply across organizations.
  // Keep their previous value and version as a fallback. Every later write, including a reset, is organization-specific.
  async function ownValue(store: Reader, definition: ConfigDefinition, scope: ConfigScope, at: ConfigContext) {
    const stored = await store.get(scope, placeOf(scope, at, definition), definition.key);
    if (stored || scope !== "user" || (!definition.scopes.includes("group") && !definition.scopes.includes("department"))) return stored;
    return store.get("user", at.user!, definition.key);
  }

  /** The layers that have something to say about `key` at `at`, from the top, as far as `below` (excluded). */
  async function layers(
    definition: ServerConfigDefinition,
    at: ConfigContext,
    below?: ConfigScope,
    store: Reader = repository,
    lookup: GroupLookup = groupsAt,
    deptLookup: DepartmentLookup = departmentsAt,
    orderLookup: OrderLookup = (org, key) => repository.exceptionOrder(org, key),
    transactional = false,
  ) {
    const found: LayerValue[] = [];
    if (definition.default !== undefined) found.push({ layer: "default", value: definition.default });
    const fixed = deployment.values.get(definition.key);
    if (fixed) found.push({ layer: fixed.source, value: fixed.value });
    for (const scope of configScopes) {
      if (scope === "department") {
        if (definition.scopes.includes("department")) {
          const chain = await deptLookup(at, transactional);
          let walk = chain;
          if (below === "department") {
            const idx = at.department ? chain.indexOf(at.department) : -1;
            walk = idx >= 0 ? chain.slice(0, idx) : [];
          }
          for (const id of walk) {
            const saved = await store.get("department", placeOf("department", { ...at, department: id }), definition.key);
            if (!saved) continue;
            const value = parse(definition, saved);
            if (value !== undefined || saved.lock) {
              found.push({ layer: "department", departmentId: id, value, lock: saved.lock ?? undefined, changedAt: saved.changedAt });
            }
          }
        }
        if (below === "department") break;
        continue;
      }
      if (scope === below) break;
      if (!definition.scopes.includes(scope)) continue;
      if (scope === "group") {
        const ids = await lookup(at, transactional);
        const storedGroups: { id: string; value?: ConfigValue; lock?: string; changedAt: number }[] = [];
        for (const id of ids) {
          const saved = await store.get("group", placeOf("group", { ...at, group: id }), definition.key);
          if (!saved) continue;
          const value = parse(definition, saved);
          if (value !== undefined || saved.lock) {
            storedGroups.push({ id, value, lock: saved.lock ?? undefined, changedAt: saved.changedAt });
          }
        }
        if (!storedGroups.length) continue;

        const group: LayerValue = { layer: "group", groups: [] };
        const withValue = storedGroups.filter((entry): entry is { id: string; value: ConfigValue; lock?: string; changedAt: number } => entry.value !== undefined);
        const order = !definition.floor && at.organization ? (await orderLookup(at.organization, definition.key))?.groupIds ?? [] : [];

        group.candidates = storedGroups.map(({ id, value, lock }) => ({
          id, value, lock, rank: order.includes(id) ? order.indexOf(id) + 1 : undefined,
        }));
        if (!definition.floor && order.length > 0 && withValue.length > 0) {
          let winner: { id: string; value: ConfigValue; lock?: string; changedAt: number } | undefined;
          let bestRank = Number.POSITIVE_INFINITY;
          for (const entry of withValue) {
            const idx = order.indexOf(entry.id);
            if (idx >= 0 && idx < bestRank) {
              bestRank = idx;
              winner = entry;
            }
          }
          if (winner) {
            group.value = winner.value;
            group.groups = [winner.id];
            group.groupRank = bestRank + 1;
            group.changedAt = winner.changedAt;
            if (winner.lock) {
              group.lock = winner.lock;
              group.lockGroupId = winner.id;
            }
          }
        }

        if (group.value === undefined && withValue.length > 0) {
          if (definition.floor || definition.narrows || (definition.restrictiveUnorderedGroups && narrowable(definition))) {
            for (const entry of withValue) {
              if (Array.isArray(group.value) && Array.isArray(entry.value)) {
                group.value = group.value.filter((item) => (entry.value as string[]).includes(item));
                group.groups!.push(entry.id);
              } else if (group.value === undefined || within(definition, group.value, entry.value)) {
                if (entry.value !== group.value) group.groups = [];
                group.value = entry.value;
                group.groups!.push(entry.id);
              }
              group.changedAt = Math.max(group.changedAt ?? 0, entry.changedAt);
            }
          } else {
            const first = withValue[0];
            group.value = first.value;
            group.groups = [first.id];
            group.changedAt = first.changedAt;
          }
        }

        for (const entry of storedGroups) {
          if (group.lock === undefined && entry.lock) {
            group.lock = entry.lock;
            group.lockGroupId = entry.id;
          }
          group.changedAt = Math.max(group.changedAt ?? 0, entry.changedAt);
        }

        if (group.value !== undefined || group.lock) found.push(group);
        continue;
      }
      if (!at[scope]) continue;
      const stored = await ownValue(store, definition, scope, at);
      if (!stored) continue;
      found.push({ layer: layerOf[scope], value: parse(definition, stored), lock: stored.lock ?? undefined, changedAt: stored.changedAt });
    }
    return found;
  }

  function combine(definition: ServerConfigDefinition, found: LayerValue[]): { effective: EffectiveSetting; hardDeploymentCeiling?: { layer: ConfigLayer; value: ConfigValue }; changedAt?: number } {
    let effective: EffectiveSetting = { key: definition.key, source: "default" };
    let current: ConfigValue | undefined;
    let hardDeploymentCeiling: { layer: ConfigLayer; value: ConfigValue } | undefined;
    let changedAt: number | undefined;
    for (const entry of found) {
      const value = entry.value;
      if (value !== undefined) {
        const deploymentLayer = entry.layer === "default" || entry.layer === "file" || entry.layer === "environment" || entry.layer === "installation";
        if (entry.layer === "file" || entry.layer === "environment" || entry.layer === "installation") {
          hardDeploymentCeiling = { layer: entry.layer, value };
        }
        const upper = current;
        let nextValue: ConfigValue | undefined;
        let takes = false;

        if (deploymentLayer || upper === undefined) {
          nextValue = value;
          takes = true;
        } else if (definition.floor) {
          // Safety floors never loosen below deployment, except when an organization explicitly opts out of a conservative
          // code default (`organizationMayLoosenDefault`) and no deployment/file/installation override is set.
          if (entry.layer === "organization" && definition.organizationMayLoosenDefault && !hardDeploymentCeiling) {
            nextValue = value;
            takes = true;
          } else if (Array.isArray(upper) && Array.isArray(value)) {
            nextValue = value.filter((item) => upper.includes(item));
            takes = true;
          } else if (within(definition, upper, value)) {
            nextValue = value;
            takes = true;
          }
        } else if (definition.narrows) {
          if (entry.layer === "department" || entry.layer === "group") {
            // Non-floor department overrides and IT group exceptions override in either direction, within any explicit deployment ceiling.
            const ceiling = hardDeploymentCeiling?.value;
            if (ceiling !== undefined && Array.isArray(ceiling) && Array.isArray(value)) {
              nextValue = value.filter((item) => ceiling.includes(item));
              takes = true;
            } else if (ceiling === undefined || within(definition, ceiling, value)) {
              nextValue = value;
              takes = true;
            }
          } else {
            // Organization (against deployment) and user (against org/dept/group) only narrow.
            if (Array.isArray(upper) && Array.isArray(value)) {
              nextValue = value.filter((item) => upper.includes(item));
              takes = true;
            } else if (within(definition, upper, value)) {
              nextValue = value;
              takes = true;
            }
          }
        } else {
          nextValue = value;
          takes = true;
        }

        if (takes && nextValue !== undefined) {
          current = nextValue;
          effective = { ...effective, source: entry.layer };
          if (entry.layer === "department" && entry.departmentId) effective.sourceDepartment = entry.departmentId;
          else delete effective.sourceDepartment;
          if (entry.layer === "group" && entry.groups?.length) effective.sourceGroups = entry.groups;
          else delete effective.sourceGroups;
          if (entry.layer === "group" && entry.groupRank !== undefined) effective.sourceGroupRank = entry.groupRank;
          else delete effective.sourceGroupRank;
          changedAt = entry.changedAt;
        }
      }
      if (entry.lock) {
        effective = {
          ...effective,
          locked: {
            by: entry.layer,
            reason: entry.lock,
            ...(entry.layer === "department" && entry.departmentId ? { departmentId: entry.departmentId } : {}),
            ...(entry.layer === "group" && entry.lockGroupId ? { groupId: entry.lockGroupId } : {}),
          },
        };
        break;
      }
    }
    if (definition.type === "secret") effective = { ...effective, set: current !== undefined };
    else if (current !== undefined) effective = { ...effective, value: current };
    if (definition.effect === "restart" && changedAt !== undefined && changedAt > startedAt) effective = { ...effective, pending: true };
    return { effective, hardDeploymentCeiling, changedAt };
  }

  async function plan(key: string, scope: ConfigScope, at: ConfigContext, request: ChangeRequest, store = repository, transactional = false) {
    const definition = known(key);
    if (!definition.scopes.includes(scope)) {
      throw new WorkspaceError("forbidden", definition.scopes.length
        ? `${key} cannot be set for ${scopeNames[scope]}; it can be set for ${definition.scopes.map((name) => scopeNames[name]).join(" or ")}.`
        : `${key} is the deployment's, set in its environment; Admin does not change it.`);
    }
    const id = placeOf(scope, at, definition);
    const orderLookup: OrderLookup = (org, settingKey) => store.exceptionOrder(org, settingKey);
    const { effective: above, hardDeploymentCeiling } = combine(definition, await layers(definition, at, scope, store, groupsAt, departmentsAt, orderLookup, transactional));
    if (above.locked) throw new WorkspaceError("forbidden", `${key} is locked by the ${above.locked.by}: ${above.locked.reason}`);
    let value: ConfigValue | undefined;
    if (request.value !== undefined) {
      value = check(definition, request.value);
      if (definition.floor) {
        const orgMayLoosenDefault = scope === "organization" && definition.organizationMayLoosenDefault && !hardDeploymentCeiling;
        if (!orgMayLoosenDefault && above.value !== undefined && !within(definition, above.value, value)) {
          throw new WorkspaceError("forbidden", `${key} is a safety floor and may only be made stricter here: the ${above.source} allows ${JSON.stringify(above.value)}.`);
        }
      } else if (definition.narrows) {
        if (scope === "department" || scope === "group") {
          if (hardDeploymentCeiling && !within(definition, hardDeploymentCeiling.value, value)) {
            throw new WorkspaceError("forbidden", `${key} may only be made stricter here: the ${hardDeploymentCeiling.layer} allows ${JSON.stringify(hardDeploymentCeiling.value)}.`);
          }
        } else if (above.value !== undefined && !within(definition, above.value, value)) {
          throw new WorkspaceError("forbidden", `${key} may only be made stricter here: the ${above.source} allows ${JSON.stringify(above.value)}.`);
        }
      }
    }
    if (request.lock !== undefined && request.lock !== null && !request.lock.trim()) throw new WorkspaceError("invalid_input", "A lock says why.");
    return { definition, id, value };
  }

  const readerOf = (
    store: Reader,
    lookup: GroupLookup = groupsAt,
    deptLookup: DepartmentLookup = departmentsAt,
    orderLookup: OrderLookup = (org, key) => repository.exceptionOrder(org, key),
    transactional = false,
  ): ConfigReader => ({
    async resolve(key, at = {}, below) {
      const definition = known(key);
      const { effective, changedAt: scheduleChangedAt } = combine(definition, await layers(definition, at, below, store, lookup, deptLookup, orderLookup, transactional));
      if (!definition.repeatInterval) return effective;
      const fallback = known(definition.repeatInterval.fallbackMinutes);
      const { effective: minutes, changedAt: minutesChangedAt } = combine(fallback, await layers(fallback, at, below, store, lookup, deptLookup, orderLookup, transactional));
      if (typeof minutes.value !== "number") return effective;

      const buildFallback = (): EffectiveSetting => {
        const result: EffectiveSetting = {
          key: effective.key,
          source: minutes.source,
          value: `FREQ=MINUTELY;INTERVAL=${minutes.value}`,
        };
        if (minutes.sourceDepartment) result.sourceDepartment = minutes.sourceDepartment;
        if (minutes.sourceGroups?.length) result.sourceGroups = minutes.sourceGroups;
        if (minutes.sourceGroupRank !== undefined) result.sourceGroupRank = minutes.sourceGroupRank;
        if (minutes.locked) result.locked = minutes.locked;
        if (effective.pending || minutes.pending) result.pending = true;
        return result;
      };

      if (effective.value === undefined) return buildFallback();

      // Cross-layer precedence (Part K.7): the highest-specificity scope wins across (agentWakeSchedule, agentWakeMinutes),
      // respecting upper-layer locks symmetrically on BOTH keys (including ancestor department locks via `deptLookup`)
      // and using changedAt as tie-breaker at the same scope.
      const layerRank: Record<ConfigLayer, number> = {
        default: 0,
        file: 1,
        environment: 2,
        installation: 3,
        organization: 4,
        department: 5,
        group: 6,
        user: 7,
      };
      const schedRank = layerRank[effective.source] ?? 0;
      const minRank = layerRank[minutes.source] ?? 0;
      const needsChain = effective.source === "department"
        || minutes.source === "department"
        || effective.locked?.by === "department"
        || minutes.locked?.by === "department";
      const chain = needsChain ? await deptLookup(at, transactional) : [];

      const lockBeats = (
        lock: NonNullable<EffectiveSetting["locked"]> | undefined,
        otherSource: ConfigLayer,
        otherDept: string | undefined,
      ): boolean => {
        if (!lock) return false;
        const lockRank = layerRank[lock.by] ?? 0;
        const otherRank = layerRank[otherSource] ?? 0;
        if (lockRank < otherRank) return true;
        if (lockRank > otherRank) return false;
        if (lock.by === "department") {
          if (!lock.departmentId || lock.departmentId === otherDept) return true;
          if (otherDept) {
            const lockIdx = chain.indexOf(lock.departmentId);
            const otherIdx = chain.indexOf(otherDept);
            if (lockIdx >= 0 && otherIdx >= 0 && lockIdx <= otherIdx) return true;
          }
          return false;
        }
        return true;
      };

      const schedLockBeatsMin = lockBeats(effective.locked, minutes.source, minutes.sourceDepartment);
      const minLockBeatsSched = lockBeats(minutes.locked, effective.source, effective.sourceDepartment);
      if (schedLockBeatsMin && !minLockBeatsSched) return effective;
      if (minLockBeatsSched && !schedLockBeatsMin) return buildFallback();
      if (schedLockBeatsMin && minLockBeatsSched) {
        const sLockRank = layerRank[effective.locked!.by] ?? 0;
        const mLockRank = layerRank[minutes.locked!.by] ?? 0;
        if (sLockRank < mLockRank) return effective;
        if (mLockRank < sLockRank) return buildFallback();
        if (
          effective.locked!.by === "department"
          && effective.locked!.departmentId
          && minutes.locked!.departmentId
          && effective.locked!.departmentId !== minutes.locked!.departmentId
        ) {
          const sIdx = chain.indexOf(effective.locked!.departmentId);
          const mIdx = chain.indexOf(minutes.locked!.departmentId);
          if (sIdx >= 0 && mIdx >= 0) {
            if (sIdx < mIdx) return effective;
            if (mIdx < sIdx) return buildFallback();
          }
        }
        return (minutesChangedAt ?? 0) > (scheduleChangedAt ?? 0) ? buildFallback() : effective;
      }

      if (minRank > schedRank) return buildFallback();
      if (minRank < schedRank) return effective;
      if (minutes.source === "department" && minutes.sourceDepartment && effective.sourceDepartment && minutes.sourceDepartment !== effective.sourceDepartment) {
        const minDeptIdx = chain.indexOf(minutes.sourceDepartment);
        const schedDeptIdx = chain.indexOf(effective.sourceDepartment);
        if (minDeptIdx > schedDeptIdx) return buildFallback();
        if (schedDeptIdx > minDeptIdx) return effective;
      }
      if ((minutesChangedAt ?? 0) > (scheduleChangedAt ?? 0)) return buildFallback();
      return effective;
    },
    async stored(key, scope, at) {
      const definition = known(key);
      return state(definition, await ownValue(store, definition, scope, at));
    },
  });

  const publicDefinition = ({ normalize: _normalize, minimumItems: _minimumItems, retainResetVersion: _retainResetVersion, organizationMayLoosenDefault: _organizationMayLoosenDefault, ...definition }: ServerConfigDefinition): ConfigDefinition => definition;
  const service: ConfigurationService = {
    ...readerOf(repository),
    definitions: () => [...byKey.values()].map(publicDefinition),
    definition: (key) => { const definition = byKey.get(key); return definition && publicDefinition(definition); },
    async snapshot(at, keys) {
      // A single listAt statement already gives a consistent snapshot for settings independent of membership.
      const allowed = keys && new Set(keys);
      const definitions = keys ? keys.flatMap(key => {
        const definition = known(key);
        return definition.repeatInterval ? [definition, known(definition.repeatInterval.fallbackMinutes)] : [definition];
      }) : [...byKey.values()];
      const hasGroup = definitions.some(d => d.scopes.includes("group"));
      const hasDept = definitions.some(d => d.scopes.includes("department"));
      const full = hasGroup || hasDept;

      const read = async (store: Pick<ConfigRepository, "listAt" | "listExceptionOrders">) => {
        const groups = hasGroup ? await groupsAt(at, true) : [];
        const depts = hasDept ? await departmentsAt(at, true) : [];
        const places: ConfigPlaces = { organization: at.organization, installation: at.installation, user: at.user };
        if (depts.length) places.department = depts.map((id) => placeOf("department", { ...at, department: id }));
        if (groups.length) places.group = groups.map((id) => placeOf("group", { ...at, group: id }));
        if (at.organization && at.user) places.user = [at.user, JSON.stringify([at.organization, at.user])];
        const [stored, orders] = await Promise.all([
          store.listAt(places),
          at.organization && hasGroup ? store.listExceptionOrders(at.organization) : Promise.resolve([] as StoredExceptionOrder[]),
        ]);
        const idOf = (scope: ConfigScope, id: string, key: string) => JSON.stringify([scope, id, key]);
        const entries = new Map(stored.map((entry) => [idOf(entry.scope, entry.scopeId, entry.key), entry]));
        const orderMap = new Map(orders.map((entry) => [entry.key, entry]));
        return readerOf(
          { async get(scope, id, key) { return entries.get(idOf(scope, id, key)); } },
          async (target) => target.organization === at.organization && target.user === at.user && target.group === at.group ? groups : [],
          async (target) => target.organization === at.organization && target.user === at.user && target.department === at.department ? depts : [],
          async (org, key) => org === at.organization ? orderMap.get(key) : undefined,
        );
      };
      const reader = full
        ? await (repository.readSnapshot ? repository.readSnapshot(read) : repository.atomically(read))
        : await read(repository);
      if (!allowed) return reader;
      const check = (key: string) => {
        if (!allowed.has(key)) throw new Error(`Setting ${key} was not requested in this snapshot.`);
      };
      return {
        async resolve(key, at, below) { check(key); return reader.resolve(key, at, below); },
        async stored(key, scope, at) { check(key); return reader.stored(key, scope, at); },
      };
    },
    async value(key, at = {}) {
      const definition = known(key);
      if (definition.type === "secret") throw new WorkspaceError("invalid_input", `${key} is a secret: read it with secret().`);
      return (await service.resolve(key, at)).value as never;
    },
    async secret(key, at = {}) {
      const definition = known(key);
      if (definition.type !== "secret") throw new WorkspaceError("invalid_input", `${key} is not a secret.`);
      const found = await layers(definition, at);
      const last = [...found].reverse().find((entry) => entry.value !== undefined);
      if (!last) return undefined;
      // The deployment's secrets come from its environment as they are; the stored ones are references.
      return last.layer === "file" || last.layer === "environment" ? String(last.value) : secrets.read(String(last.value));
    },
    async inspectMember(key, at, projection) {
      const definition = known(key);
      if (definition.type === "secret") throw new WorkspaceError("forbidden", "Secret settings cannot be inspected.");
      const lookup = async () => projection.groups;
      const deptLookup = async () => projection.departments;
      const trace = await layers(definition, at, undefined, repository, lookup, deptLookup);
      const effective = await readerOf(repository, lookup, deptLookup).resolve(key, at);
      return { effective, trace };
    },
    async preview(key, scope, at, request, evaluateAt) {
      const { id, definition, value } = await plan(key, scope, at, request);
      const current = await ownValue(repository, definition, scope, at);
      const proposed: StoredSetting = {
        scope, scopeId: id, key, value: value === undefined ? null : JSON.stringify(definition.type === "secret" ? "secret:00000000-0000-0000-0000-000000000000" : value),
        lock: request.lock === undefined ? current?.lock ?? null : request.lock,
        changedAt: now(), changedBy: request.actor, version: (current?.version ?? 0) + 1,
      };
      return readerOf({ get: (layer, target, setting) => layer === scope && target === id && setting === key
        ? Promise.resolve(proposed) : repository.get(layer, target, setting) }).resolve(key, evaluateAt ?? at);
    },
    async change(key, scope, at, request, context) {
      const [changed] = await service.changeMany(scope, at, [{ ...request, key }], context);
      return changed.state;
    },
    onChange(module, listener) {
      if (listeners.has(module)) throw new Error(`${module} registered two configuration listeners.`);
      listeners.set(module, listener);
    },
    async changeMany(scope, at, requests, context) {
      if (!requests.length) return [];
      const changed = await repository.atomically(async (store) => {
        const changed: ChangedSetting[] = [];
        for (const request of requests) {
          const { key } = request;
          await request.authorizeWrite?.();
          const { definition, id, value } = await plan(key, scope, at, request, store, true);
          const current = await ownValue(store, definition, scope, at);
          const version = current?.version ?? 0;
          if (version !== request.expectedVersion) {
            throw new WorkspaceError("conflict", `${key} was changed by someone else since it was read (version ${version}, read at ${request.expectedVersion}). Read it again before saving.`);
          }
          let json: string | null = null;
          if (value !== undefined) {
            // A secret is sealed under the reference the place had, as its next version, or under a new one.
            const previous = current?.value ? JSON.parse(current.value) : undefined;
            json = JSON.stringify(definition.type === "secret" ? await secrets.write(String(value), isSecretReference(previous) ? previous : undefined, store) : value);
          }
          const lock = request.lock === undefined ? current?.lock ?? null : request.lock;
          const change: SettingChange = { scope, scopeId: id, key, value: json, lock, version: version + 1, changedBy: request.actor, changedAt: now() };
          if (json === null && lock === null && !definition.retainResetVersion && !definition.scopes.includes("group") && !definition.scopes.includes("department")) {
            await store.remove(scope, id, key);
          } else {
            await store.put(change);
          }
          await store.record(change);
          const saved = state(definition, change);
          await request.afterWrite?.(saved);
          changed.push({ key, state: saved });
        }
        const orderLookup: OrderLookup = (org, settingKey) => store.exceptionOrder(org, settingKey);
        for (const [module, listener] of listeners) {
          const own = changed.filter(({ key }) => key.startsWith(`${module}.`));
          if (own.length) await listener(scope, at, own, readerOf(store, groupsAt, departmentsAt, orderLookup, true), context);
        }
        return changed;
      });
      if (notices) {
        const keys = changed.map(({ key }) => key);
        tell(at.organization, keys);
        tellOnceCommitted(at.organization, keys);
      }
      return changed;
    },
    async history(key, scope, at) {
      const definition = known(key);
      const own = await repository.history(scope, placeOf(scope, at, definition), key);
      if (scope !== "user" || (!definition.scopes.includes("group") && !definition.scopes.includes("department"))) return own.map((change) => state(definition, change));
      // Once this organization has its own override, its history branches from the global user's earlier history.
      const first = own.at(-1);
      const legacy = await repository.history("user", at.user!, key);
      const inherited = first ? legacy.filter((change) => change.changedAt <= first.changedAt) : legacy;
      return [...own, ...inherited].map((change) => state(definition, change));
    },
    async exceptionOrder(organization, key) {
      const definition = known(key);
      if (!definition.scopes.includes("group")) {
        throw new WorkspaceError("forbidden", `${key} does not support group exceptions.`);
      }
      const stored = await repository.exceptionOrder(organization, key);
      return stored
        ? { key, groupIds: [...stored.groupIds], version: stored.version, updatedBy: stored.updatedBy, updatedAt: stored.updatedAt }
        : { key, groupIds: [], version: 0 };
    },
    async setExceptionOrder(organization, key, request) {
      const definition = known(key);
      if (!definition.scopes.includes("group")) {
        throw new WorkspaceError("forbidden", `${key} does not support group exceptions.`);
      }
      const cleaned: string[] = [];
      const seen = new Set<string>();
      for (const raw of request.groupIds) {
        const trimmed = raw.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        cleaned.push(trimmed);
      }
      const saved = await repository.atomically(async (store) => {
        const current = await store.exceptionOrder(organization, key);
        const version = current?.version ?? 0;
        if (request.expectedVersion !== undefined && version !== request.expectedVersion) {
          throw new WorkspaceError("conflict", `The exception order for ${key} was changed since it was read (version ${version}, read at ${request.expectedVersion}).`);
        }
        const next: StoredExceptionOrder = {
          workspaceId: organization,
          key,
          groupIds: cleaned,
          updatedBy: request.actor,
          updatedAt: now(),
          version: version + 1,
        };
        await store.putExceptionOrder(next);
        const result: GroupExceptionOrder = {
          key,
          groupIds: [...next.groupIds],
          version: next.version,
          updatedBy: next.updatedBy,
          updatedAt: next.updatedAt,
        };
        await request.afterWrite?.(result);
        return result;
      });
      if (notices) {
        tell(organization, [key]);
        tellOnceCommitted(organization, [key]);
      }
      return saved;
    },
    async groupExceptions(organization, groupId) {
      const rows = await repository.list("group", JSON.stringify([organization, groupId]));
      return rows
        .filter((entry) => entry.value !== null || entry.lock !== null)
        .map((entry) => entry.key)
        .sort();
    },
    async departmentSettingKeys(organization, departmentIds) {
      if (!departmentIds.length) return [];
      const scopeIds = [...new Set(departmentIds)].map((id) => JSON.stringify([organization, id]));
      const rows = await repository.listAt({ department: scopeIds });
      return [...new Set(rows.filter((entry) => entry.value !== null || entry.lock !== null).map((entry) => entry.key))].sort();
    },
    notifyChanged(organization, keys) {
      if (!notices || !keys.length) return;
      tell(organization, keys);
      tellOnceCommitted(organization, keys);
    },
    unknownVariables: () => deployment.unknown,
  };
  return service;
}
