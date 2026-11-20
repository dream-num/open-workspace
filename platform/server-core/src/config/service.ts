import type { ConfigDefinition, ConfigLayer, ConfigScope, ConfigValue, EffectiveSetting, StoredSettingState } from "@open-workspace/core/configuration";
import { configScopes } from "@open-workspace/core/configuration";
import { WorkspaceError } from "@open-workspace/core/errors";
import { token } from "../module.ts";
import type { DeploymentValues } from "./loader.ts";
import type { ConfigRepository, SettingChange, StoredSetting } from "./repository.ts";
import { isSecretReference, type SecretStore } from "./secrets.ts";
import { check, narrowable, within } from "./values.ts";

/*
 * The configuration service (CFG-01 to CFG-07). Each setting is resolved on its own, through the layers of the
 * architecture's section 12: the module's default, the deployment file, the environment, then the organization,
 * the installation and the person, each where the setting lets it. A limit only narrows on the way down, and its
 * value in effect is the strictest. A place may lock a setting for the places below it, with a reason. A change
 * names the version it was read at and is refused when someone saved in between. Secrets are written here and
 * never read back through it, except by the server for its own use.
 */

/** The places a setting is resolved for. A layer whose place is not given is passed over. */
export interface ConfigContext { organization?: string; installation?: string; user?: string }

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

export interface ConfigurationService {
  definitions(): ConfigDefinition[];
  definition(key: string): ConfigDefinition | undefined;
  resolve(key: string, at?: ConfigContext): Promise<EffectiveSetting>;
  /** The value in effect, for the module that owns the setting. A secret's is read with `secret`. */
  value<T extends ConfigValue>(key: string, at?: ConfigContext): Promise<T | undefined>;
  secret(key: string, at?: ConfigContext): Promise<string | undefined>;
  /** What one place keeps of its own, with the version to change it against. */
  stored(key: string, scope: ConfigScope, at: ConfigContext): Promise<StoredSettingState>;
  /** Checks a change as `change` would and says what it would bring about, without keeping it. */
  preview(key: string, scope: ConfigScope, at: ConfigContext, request: ChangeRequest): Promise<EffectiveSetting>;
  change(key: string, scope: ConfigScope, at: ConfigContext, request: ChangeRequest): Promise<StoredSettingState>;
  history(key: string, scope: ConfigScope, at: ConfigContext): Promise<StoredSettingState[]>;
  /** The deployment variables no setting reads, as lines for the server to print. */
  unknownVariables(): string[];
}

export const CONFIGURATION = token<ConfigurationService>("workspace.configuration", "the settings of the deployment, its organizations and its people");

/** The places a call is made from: its workspace, which is the organization until W4 brings more, and its person. */
export const placesOf = (workspace: string, user?: string): ConfigContext => ({ organization: workspace, user });

const layerOf: Record<ConfigScope, ConfigLayer> = { organization: "organization", installation: "installation", user: "user" };
const scopeNames: Record<ConfigScope, string> = { organization: "an organization", installation: "an installation", user: "a person" };

export function createConfiguration(options: {
  definitions: ConfigDefinition[];
  deployment: DeploymentValues;
  repository: ConfigRepository;
  secrets: SecretStore;
  /** When this server started: a restart setting changed after it is pending. */
  startedAt?: number;
  now?: () => number;
}): ConfigurationService {
  const { deployment, repository, secrets } = options;
  const now = options.now ?? Date.now;
  const startedAt = options.startedAt ?? now();
  const byKey = new Map<string, ConfigDefinition>();
  const problems: string[] = [];
  for (const definition of options.definitions) {
    if (byKey.has(definition.key)) problems.push(`${definition.key} is declared twice.`);
    if (definition.narrows && !narrowable(definition)) problems.push(`${definition.key} cannot be a limit: only switches, numbers and lists narrow.`);
    if (definition.type === "secret" && definition.narrows) problems.push(`${definition.key} is a secret and cannot be a limit.`);
    if (definition.default !== undefined) {
      try { check(definition, definition.default); } catch (error) { problems.push(`The default of ${(error as Error).message}`); }
    }
    byKey.set(definition.key, definition);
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
  const parse = (definition: ConfigDefinition, stored: StoredSetting): ConfigValue | undefined => {
    if (stored.value === null) return undefined;
    const value = JSON.parse(stored.value) as ConfigValue;
    // A value kept before the definition changed is read only if it still fits.
    if (definition.type === "secret") return isSecretReference(value) ? value : undefined;
    try { return check(definition, value); } catch { return undefined; }
  };
  const state = (definition: ConfigDefinition, stored: StoredSetting | undefined): StoredSettingState => {
    if (!stored) return { version: 0 };
    const value = parse(definition, stored);
    return {
      ...(definition.type === "secret" ? { set: value !== undefined } : { value }),
      version: stored.version, lock: stored.lock ?? undefined, changedBy: stored.changedBy, changedAt: stored.changedAt,
    };
  };

  /** The layers that have something to say about `key` at `at`, from the top, as far as `below` (excluded). */
  async function layers(definition: ConfigDefinition, at: ConfigContext, below?: ConfigScope) {
    const found: { layer: ConfigLayer; value?: ConfigValue; lock?: string; changedAt?: number }[] = [];
    if (definition.default !== undefined) found.push({ layer: "default", value: definition.default });
    const fixed = deployment.values.get(definition.key);
    if (fixed) found.push({ layer: fixed.source, value: fixed.value });
    for (const scope of configScopes) {
      if (scope === below) break;
      const id = at[scope];
      if (!id || !definition.scopes.includes(scope)) continue;
      const stored = await repository.get(scope, id, definition.key);
      if (!stored) continue;
      found.push({ layer: layerOf[scope], value: parse(definition, stored), lock: stored.lock ?? undefined, changedAt: stored.changedAt });
    }
    return found;
  }

  function combine(definition: ConfigDefinition, found: Awaited<ReturnType<typeof layers>>): EffectiveSetting {
    let effective: EffectiveSetting = { key: definition.key, source: "default" };
    let current: ConfigValue | undefined;
    let changedAt: number | undefined;
    for (const entry of found) {
      if (entry.value !== undefined) {
        // The deployment sets a limit as it likes. Below it, a limit takes a value only where it is stricter;
        // anything that is not a limit overrides.
        const deploymentLayer = entry.layer === "default" || entry.layer === "file" || entry.layer === "environment";
        const takes = !definition.narrows || current === undefined || deploymentLayer || within(definition, current, entry.value);
        if (takes) {
          current = entry.value;
          effective = { ...effective, source: entry.layer };
          changedAt = entry.changedAt;
        }
      }
      if (entry.lock) {
        effective = { ...effective, locked: { by: entry.layer, reason: entry.lock } };
        break;
      }
    }
    if (definition.type === "secret") effective = { ...effective, set: current !== undefined };
    else if (current !== undefined) effective = { ...effective, value: current };
    if (definition.effect === "restart" && changedAt !== undefined && changedAt > startedAt) effective = { ...effective, pending: true };
    return effective;
  }

  async function plan(key: string, scope: ConfigScope, at: ConfigContext, request: ChangeRequest) {
    const definition = known(key);
    if (!definition.scopes.includes(scope)) {
      throw new WorkspaceError("forbidden", definition.scopes.length
        ? `${key} cannot be set for ${scopeNames[scope]}; it can be set for ${definition.scopes.map((name) => scopeNames[name]).join(" or ")}.`
        : `${key} is the deployment's, set in its environment; Admin does not change it.`);
    }
    const id = placeOf(scope, at);
    const above = combine(definition, await layers(definition, at, scope));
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

  const service: ConfigurationService = {
    definitions: () => [...byKey.values()],
    definition: (key) => byKey.get(key),
    async resolve(key, at = {}) {
      const definition = known(key);
      return combine(definition, await layers(definition, at));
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
    async stored(key, scope, at) {
      const definition = known(key);
      return state(definition, await repository.get(scope, placeOf(scope, at), key));
    },
    async preview(key, scope, at, request) {
      const { definition, value } = await plan(key, scope, at, request);
      const found = (await layers(definition, at)).filter((entry) => entry.layer !== layerOf[scope]);
      const own = { layer: layerOf[scope], value: definition.type === "secret" && value !== undefined ? "secret:00000000-0000-0000-0000-000000000000" : value, lock: request.lock ?? undefined, changedAt: now() };
      // The place's own entry goes where its layer is, among the others.
      const order = (layer: ConfigLayer) => ["default", "file", "environment", "organization", "installation", "user"].indexOf(layer);
      const merged = [...found, own].sort((left, right) => order(left.layer) - order(right.layer));
      return combine(definition, merged);
    },
    async change(key, scope, at, request) {
      const { definition, id, value } = await plan(key, scope, at, request);
      return repository.atomically(async (store) => {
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
        if (json === null && lock === null) await store.remove(scope, id, key);
        else await store.put(change);
        await store.record(change);
        return state(definition, change);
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
