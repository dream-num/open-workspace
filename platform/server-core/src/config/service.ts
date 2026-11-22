import type { ConfigDefinition, ConfigLayer, ConfigScope, ConfigValue, EffectiveSetting, SettingExplanation, StoredSettingState } from "@open-workspace/core/configuration";
import { configLayers, configScopes } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { token } from "../module.ts";
import type { DeploymentValues } from "./loader.ts";
import type { ConfigRepository, SettingChange, StoredSetting } from "./repository.ts";
import { isSecretReference, type SecretStore } from "./secrets.ts";
import { check, narrowable, strictest, within, type ServerConfigDefinition } from "./values.ts";

/*
 * The configuration service (CFG-01 to CFG-07). Each setting is resolved on its own, through the layers of the
 * architecture's section 12: the module's default, the deployment file, the environment, then the organization,
 * its groups, the installation and the person, each where the setting lets it. A limit only narrows on the way
 * down, and its value in effect is the strictest. A place may lock a setting for the places below it, with a reason.
 * A change names the version it was read at and is refused when someone saved in between. Secrets are written here
 * and never read back through it, except by the server for its own use.
 *
 * Groups (W16, decision 0042) are one layer with many places: a person belongs to several groups, and what their
 * groups set for them is the strictest of what each sets, its lock included, so that no group's rule loosens
 * another's (WSA-062). That is why only a limit may be set per group.
 */

/**
 * The places a setting is resolved for. A layer whose place is not given is passed over. `group` is the one group a
 * change or a reading is for; `groups` the groups a person is in, which the service asks the organization for when a
 * person and their organization are given and neither is.
 */
export interface ConfigContext { organization?: string; group?: string; groups?: string[]; installation?: string; user?: string }

export interface ChangeRequest {
  /** The new value; `undefined` removes the place's own value, so that it inherits again. */
  value?: unknown;
  /** A reason locks the setting for the places below; `null` lifts a lock; `undefined` leaves it as it is. */
  lock?: string | null;
  /** The version the change was read at: 0 when the place had no value of its own. */
  expectedVersion: number;
  /** Who changes it, for the history. */
  actor: string;
}

export interface ConfigReader {
  resolve(key: string, at?: ConfigContext): Promise<EffectiveSetting>;
  stored(key: string, scope: ConfigScope, at: ConfigContext): Promise<StoredSettingState>;
  /** The value in effect with what each layer holds and why it took or not (WSA-064). Never a secret's value. */
  explain(key: string, at?: ConfigContext): Promise<SettingExplanation>;
}

interface ChangedSetting { key: string; state: StoredSettingState }
type ChangeListener = (scope: ConfigScope, at: ConfigContext, settings: ChangedSetting[], reader: ConfigReader, context?: ExecutionContext) => Promise<void>;

export interface ConfigurationService extends ConfigReader {
  definitions(): ConfigDefinition[];
  definition(key: string): ConfigDefinition | undefined;
  /** The value in effect, for the module that owns the setting. A secret's is read with `secret`. */
  value<T extends ConfigValue>(key: string, at?: ConfigContext): Promise<T | undefined>;
  secret(key: string, at?: ConfigContext): Promise<string | undefined>;
  /** Read several settings from one snapshot across all supplied places. */
  snapshot(at: ConfigContext): Promise<ConfigReader>;
  /** Checks a change as `change` would and says what it would bring about, without keeping it. */
  preview(key: string, scope: ConfigScope, at: ConfigContext, request: ChangeRequest): Promise<EffectiveSetting>;
  change(key: string, scope: ConfigScope, at: ConfigContext, request: ChangeRequest, context?: ExecutionContext): Promise<StoredSettingState>;
  changeMany(scope: ConfigScope, at: ConfigContext, requests: ReadonlyArray<ChangeRequest & { key: string }>, context?: ExecutionContext): Promise<ChangedSetting[]>;
  /** Validate and publish a module's changes while its configuration transaction is still open. */
  onChange(module: string, listener: ChangeListener): void;
  history(key: string, scope: ConfigScope, at: ConfigContext): Promise<StoredSettingState[]>;
  /** The deployment variables no setting reads, as lines for the server to print. */
  unknownVariables(): string[];
}

export const CONFIGURATION = token<ConfigurationService>("workspace.configuration", "the settings of the deployment, its organizations and its people");

/** The places a call is made from: its workspace, which is the organization until W4 brings more, and its person. */
export const placesOf = (workspace: string, user?: string): ConfigContext => ({ organization: workspace, user });

const layerOf: Record<ConfigScope, ConfigLayer> = { organization: "organization", group: "group", installation: "installation", user: "user" };
const scopeNames: Record<ConfigScope, string> = { organization: "an organization", group: "a group", installation: "an installation", user: "a person" };

/** What one layer holds about a setting at the places asked. A group's layer holds one entry per group. */
interface Held { layer: ConfigLayer; group?: string; value?: ConfigValue; lock?: string; changedAt?: number; lockedBy?: string }

export function createConfiguration(options: {
  definitions: ServerConfigDefinition[];
  deployment: DeploymentValues;
  repository: ConfigRepository;
  secrets: SecretStore;
  /** When this server started: a restart setting changed after it is pending. */
  startedAt?: number;
  now?: () => number;
  /** The groups of an organization a person is in, for the settings set per group. Without it, a person has none. */
  groupsOf?: (organization: string, user: string) => Promise<string[]>;
}): ConfigurationService {
  const { deployment, repository, secrets } = options;
  const now = options.now ?? Date.now;
  const startedAt = options.startedAt ?? now();
  const byKey = new Map<string, ServerConfigDefinition>();
  const listeners = new Map<string, ChangeListener>();
  const problems: string[] = [];
  for (const definition of options.definitions) {
    if (byKey.has(definition.key)) problems.push(`${definition.key} is declared twice.`);
    if (definition.narrows && !narrowable(definition)) problems.push(`${definition.key} cannot be a limit: only switches, numbers and lists narrow.`);
    if (definition.type === "secret" && definition.narrows) problems.push(`${definition.key} is a secret and cannot be a limit.`);
    if (definition.scopes.includes("group") && !definition.narrows) {
      problems.push(`${definition.key} is set per group and is not a limit: a person in two groups could not get the stricter of the two.`);
    }
    if (definition.type === "enum" && definition.narrows && !definition.options?.length) problems.push(`${definition.key} is a limit among choices and names none.`);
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
  const placeOf = (scope: ConfigScope, at: ConfigContext) => {
    const id = at[scope];
    if (!id) throw new WorkspaceError("invalid_input", `A change for ${scopeNames[scope]} names which one.`);
    return id;
  };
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

  /** The groups whose values apply at `at`: the one asked for, the ones given, or the person's own. */
  async function groupsAt(definition: ServerConfigDefinition, at: ConfigContext) {
    if (!definition.scopes.includes("group")) return [];
    if (at.group) return [at.group];
    if (at.groups) return at.groups;
    return at.organization && at.user && options.groupsOf ? options.groupsOf(at.organization, at.user) : [];
  }

  /** The layers that have something to say about `key` at `at`, from the top, as far as `below` (excluded). */
  async function layers(definition: ServerConfigDefinition, at: ConfigContext, below?: ConfigScope, store: Pick<ConfigRepository, "get"> = repository) {
    const found: Held[] = [];
    if (definition.default !== undefined) found.push({ layer: "default", value: definition.default });
    const fixed = deployment.values.get(definition.key);
    if (fixed) found.push({ layer: fixed.source, value: fixed.value });
    for (const scope of configScopes) {
      if (scope === below) break;
      if (!definition.scopes.includes(scope)) continue;
      const one = at[scope];
      const ids = scope === "group" ? await groupsAt(definition, at) : one ? [one] : [];
      for (const id of ids) {
        const stored = await store.get(scope, id, definition.key);
        if (!stored) continue;
        found.push({ layer: layerOf[scope], ...(scope === "group" ? { group: id } : {}), value: parse(definition, stored), lock: stored.lock ?? undefined, changedAt: stored.changedAt });
      }
    }
    return found;
  }

  /**
   * The groups' entries as one: the strictest of their values, and the first of their locks (WSA-062). The group
   * named is the one whose value it is, or, for a lock, the one that locked.
   */
  function merged(definition: ConfigDefinition, found: Held[]): Held[] {
    const groups = found.filter((entry) => entry.layer === "group");
    if (groups.length < 2) return found;
    const valued = groups.filter((entry) => entry.value !== undefined);
    const chosen = valued.length ? strictest(definition, valued.map((entry) => entry.value!)) : undefined;
    const locked = groups.find((entry) => entry.lock);
    const one: Held = {
      layer: "group", group: chosen ? valued[chosen.from].group : locked?.group,
      ...(chosen ? { value: chosen.value, changedAt: valued[chosen.from].changedAt } : {}),
      ...(locked ? { lock: locked.lock, lockedBy: locked.group } : {}),
    };
    const at = found.indexOf(groups[0]);
    return [...found.slice(0, at), one, ...found.slice(at).filter((entry) => entry.layer !== "group")];
  }

  /** Walks the layers from the top. `outcome` hears, for each entry, whether its value took and why not. */
  function combine(definition: ConfigDefinition, all: Held[], outcome?: (entry: Held, applied: boolean, passed?: "locked" | "looser") => void): EffectiveSetting {
    const found = merged(definition, all);
    let effective: EffectiveSetting = { key: definition.key, source: "default" };
    let current: ConfigValue | undefined;
    let changedAt: number | undefined;
    let stopped = false;
    for (const entry of found) {
      if (stopped) { outcome?.(entry, false, "locked"); continue; }
      const value = entry.value;
      let took = false;
      if (value !== undefined) {
        // The deployment sets a limit as it likes. Below it, a limit takes a value only where it is stricter;
        // anything that is not a limit overrides.
        const deploymentLayer = entry.layer === "default" || entry.layer === "file" || entry.layer === "environment";
        const upper = current;
        const intersection = definition.narrows && !deploymentLayer && Array.isArray(upper) && Array.isArray(value)
          ? value.filter((item) => upper.includes(item)) : undefined;
        took = Boolean(intersection) || !definition.narrows || current === undefined || deploymentLayer || within(definition, current, value);
        if (took) {
          current = intersection ?? value;
          effective = { key: definition.key, source: entry.layer, ...(entry.group ? { group: entry.group } : {}), ...(effective.locked ? { locked: effective.locked } : {}) };
          changedAt = entry.changedAt;
        }
      }
      outcome?.(entry, took, value !== undefined && !took ? "looser" : undefined);
      if (entry.lock) {
        const by = entry.lockedBy ?? entry.group;
        effective = { ...effective, locked: { by: entry.layer, reason: entry.lock, ...(by ? { group: by } : {}) } };
        stopped = true;
      }
    }
    if (definition.type === "secret") effective = { ...effective, set: current !== undefined };
    else if (current !== undefined) effective = { ...effective, value: current };
    if (definition.effect === "restart" && changedAt !== undefined && changedAt > startedAt) effective = { ...effective, pending: true };
    return effective;
  }

  /** The value in effect with each layer's part in it, each group apart (WSA-064). */
  function explanation(definition: ConfigDefinition, found: Held[]): SettingExplanation {
    const outcomes = new Map<Held, { applied: boolean; passed?: "locked" | "looser" }>();
    const effective = combine(definition, found, (entry, applied, passed) => outcomes.set(entry, { applied, ...(passed ? { passed } : {}) }));
    const groupOutcome = [...outcomes.entries()].find(([entry]) => entry.layer === "group")?.[1];
    const secret = definition.type === "secret";
    return {
      ...effective,
      layers: found.map((entry) => {
        let result = outcomes.get(entry) ?? groupOutcome ?? { applied: false };
        // Of several groups, the one whose value is in effect applied; the others were looser, or locked out above.
        if (entry.layer === "group" && !outcomes.has(entry) && result.applied) {
          result = effective.source === "group" && effective.group === entry.group ? result : entry.value === undefined ? { applied: false } : { applied: false, passed: "looser" };
        }
        return {
          layer: entry.layer, ...(entry.group ? { group: entry.group } : {}),
          ...(secret ? { set: entry.value !== undefined } : entry.value !== undefined ? { value: entry.value } : {}),
          ...(entry.lock ? { lock: entry.lock } : {}), ...result,
        };
      }),
    };
  }

  async function plan(key: string, scope: ConfigScope, at: ConfigContext, request: ChangeRequest, store = repository) {
    const definition = known(key);
    if (!definition.scopes.includes(scope)) {
      throw new WorkspaceError("forbidden", definition.scopes.length
        ? `${key} cannot be set for ${scopeNames[scope]}; it can be set for ${definition.scopes.map((name) => scopeNames[name]).join(" or ")}.`
        : `${key} is the deployment's, set in its environment; Admin does not change it.`);
    }
    const id = placeOf(scope, at);
    const above = combine(definition, await layers(definition, at, scope, store));
    if (above.locked) throw new WorkspaceError("forbidden", `${key} is locked by the ${above.locked.by}: ${above.locked.reason}`);
    let value: ConfigValue | undefined;
    if (request.value !== undefined) {
      value = check(definition, request.value);
      if (definition.narrows && above.value !== undefined && !within(definition, above.value, value)) {
        throw new WorkspaceError("forbidden", `${key} may only be made stricter here: the ${above.source} allows ${JSON.stringify(above.value)}.`);
      }
    }
    if (request.lock !== undefined && request.lock !== null && !request.lock.trim()) throw new WorkspaceError("invalid_input", "A lock says why.");
    return { definition, id, value };
  }

  const readerOf = (store: Pick<ConfigRepository, "get">, groups?: (at: ConfigContext) => Promise<string[] | undefined>): ConfigReader => {
    const places = async (at: ConfigContext) => at.group || at.groups || !groups ? at : { ...at, groups: await groups(at) };
    return {
      async resolve(key, at = {}) {
        const definition = known(key);
        return combine(definition, await layers(definition, await places(at), undefined, store));
      },
      async stored(key, scope, at) {
        const definition = known(key);
        return state(definition, await store.get(scope, placeOf(scope, at), key));
      },
      async explain(key, at = {}) {
        const definition = known(key);
        return explanation(definition, await layers(definition, await places(at), undefined, store));
      },
    };
  };

  const publicDefinition = ({ normalize: _normalize, minimumItems: _minimumItems, retainResetVersion: _retainResetVersion, ...definition }: ServerConfigDefinition): ConfigDefinition => definition;
  const service: ConfigurationService = {
    ...readerOf(repository),
    definitions: () => [...byKey.values()].map(publicDefinition),
    definition: (key) => { const definition = byKey.get(key); return definition && publicDefinition(definition); },
    async snapshot(at) {
      // A person's groups are asked once for the snapshot, and only when a setting is set per group.
      const perGroup = [...byKey.values()].some((definition) => definition.scopes.includes("group"));
      const groups = !perGroup ? [] : at.group ? [at.group] : at.groups ?? (at.organization && at.user && options.groupsOf ? await options.groupsOf(at.organization, at.user) : []);
      const { group: _group, groups: _groups, ...single } = at;
      const places = { ...single, ...(groups.length ? { groups } : {}) };
      const stored = groups.length || single.organization || single.installation || single.user ? await repository.listAt(places) : [];
      const entries = new Map(stored.map((entry) => [`${entry.scope}\u0000${entry.scopeId}\u0000${entry.key}`, entry]));
      return readerOf({ get: async (scope, id, key) => entries.get(`${scope}\u0000${id}\u0000${key}`) },
        async (asked) => asked.organization === at.organization && asked.user === at.user ? groups : undefined);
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
    async preview(key, scope, at, request) {
      const { definition, value, id } = await plan(key, scope, at, request);
      const found = (await layers(definition, at)).filter((entry) => entry.layer !== layerOf[scope] || (scope === "group" && entry.group !== id));
      const own: Held = {
        layer: layerOf[scope], ...(scope === "group" ? { group: id } : {}),
        value: definition.type === "secret" && value !== undefined ? "secret:00000000-0000-0000-0000-000000000000" : value, lock: request.lock ?? undefined, changedAt: now(),
      };
      // The place's own entry goes where its layer is, among the others.
      const order = (layer: ConfigLayer) => configLayers.indexOf(layer);
      const merged = [...found, own].sort((left, right) => order(left.layer) - order(right.layer));
      return combine(definition, merged);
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
      return repository.atomically(async (store) => {
        const changed: ChangedSetting[] = [];
        for (const request of requests) {
          const { key } = request;
          const { definition, id, value } = await plan(key, scope, at, request, store);
          const current = await store.get(scope, id, key);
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
          if (json === null && lock === null && !definition.retainResetVersion) await store.remove(scope, id, key);
          else await store.put(change);
          await store.record(change);
          changed.push({ key, state: state(definition, change) });
        }
        for (const [module, listener] of listeners) {
          const own = changed.filter(({ key }) => key.startsWith(`${module}.`));
          if (own.length) await listener(scope, at, own, readerOf(store), context);
        }
        return changed;
      });
    },
    async history(key, scope, at) {
      const definition = known(key);
      return (await repository.history(scope, placeOf(scope, at), key)).map((change) => state(definition, change));
    },
    unknownVariables: () => deployment.unknown,
  };
  return service;
}
