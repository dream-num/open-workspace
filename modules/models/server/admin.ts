import { randomBytes } from "node:crypto";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import { holdToConfirmed, type Capability } from "@open-workspace/server-core/capabilities";
import type { ConfirmedAct } from "@open-workspace/core/request";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { Events } from "@open-workspace/server-core/events";
import { isReasoningEffort, modelAllowances, modelKinds, reasoningEfforts, type ModelKind, type ReasoningEffort } from "@open-workspace/server-core/models";
import type { Calls, DeclaredUse } from "./calls.ts";
import { entryOf, liveBindingProblem, serves } from "./catalog.ts";
import { presetOf, presets } from "./presets.ts";
import { modelNetwork, type ModelNetwork } from "./network.ts";
import { failureOf, providerFor as sdkProvider, type Endpoint, type FoundModel, type Provider } from "./providers/index.ts";
import { modelCapabilities, modelMeters, type ModelMeter, type ConnectionLimits, type ModelConnection, type ModelEntry, type ModelRef, type ModelsRepository, type UseSetting } from "./repository.ts";

/*
 * Admin › Apps › AI models as capabilities (docs/design/models.md, section 6), served over HTTP to the page and the
 * command line, and to MCP clients where an organization opened administration to them (ADM-06). Connections, their
 * models and the defaults by kind are the deployment's, changed by its administrators; each organization's
 * administrators see them and choose, for their organization, the model of each use and whether it is on, and read
 * its usage. A connection's key is written and never read back: it is shown as set or not (NFR-02). Each change names
 * the version it was read at, and is announced as an event.
 */

export const modelEvents = [{
  type: "models.connection.changed", version: 1, resource: "models.connection",
  description: "A connection to a model provider was added, changed, tested or removed, or the models it offers were corrected. `change` says which; `fields` what changed.",
  data: {
    type: "object" as const, required: ["connection", "change", "fields"],
    properties: { connection: { type: "string" }, change: { enum: ["created", "updated", "tested", "removed"] }, fields: { type: "array", items: { type: "string" } } },
  },
}, {
  type: "models.use.changed", version: 1, resource: "models.use",
  description: "Which model serves a use changed: an organization's role binding (`role`), an organization's choice for one use (`use`), or the deployment's default for a kind of use (`kind`). `fields` says what changed and `affectedUses` lists following uses updated by a role change.",
  data: {
    type: "object" as const, required: ["fields"],
    properties: {
      use: { type: "string" },
      kind: { type: "string" },
      role: { type: "string", description: "The model role kind whose binding changed for the organization." },
      affectedUses: { type: "array", items: { type: "string" }, description: "Enabled following uses immediately affected by a role change." },
      fields: { type: "array", items: { type: "string" } },
    },
  },
}];

const base = { version: 1, module: "models", execution: "inline", channels: ["http", "cli"], leftOut: administrationLeftOut, openWorld: false, administrative: true } as const;
const look = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const change = { ...base, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] } } as const;

const routeSchema: JsonSchema = {
  type: "string", pattern: "^[a-zA-Z][a-zA-Z0-9_-]{0,39}$",
  description: "Network route from models.preset.list. Use default to inherit the server network or direct to bypass proxies.",
};
const limitsSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["concurrency", "timeoutMs"],
  properties: {
    concurrency: { type: "integer", minimum: 1, maximum: 100, description: "How many calls run at once, in one server." },
    requestsPerMinute: { type: "integer", minimum: 1, description: "At most this many calls start in a minute, in one server." },
    timeoutMs: { type: "integer", minimum: 1000, maximum: 600_000, description: "How long one call may take, in milliseconds." },
  },
};
const refSchema: JsonSchema = { type: "object", required: ["connection", "model"], additionalProperties: false, properties: { connection: { type: "string" }, model: { type: "string" } } };
const connectionSchema: JsonSchema = {
  type: "object", required: ["id", "name", "preset", "keySet", "private", "limits", "enabled", "version", "models"],
  properties: {
    id: { type: "string" }, name: { type: "string" }, preset: { type: "string" }, address: { type: "string" },
    keySet: { type: "boolean", description: "Whether a key is kept for it. The key itself is never shown." },
    region: { type: "string" }, private: { type: "boolean", description: "It runs on the company's own machines: data sent through it does not leave the company." },
    route: routeSchema, limits: limitsSchema, enabled: { type: "boolean" },
    health: { type: "object", properties: { at: { type: "number" }, ok: { type: "boolean" }, message: { type: "string" }, models: { type: "number" } } },
    version: { type: "integer" }, models: { type: "integer", description: "How many models it offers." },
  },
};
const modelSchema: JsonSchema = {
  type: "object", required: ["connection", "connectionName", "model", "name", "capabilities", "corrected", "enabled", "private"],
  properties: {
    connection: { type: "string" }, connectionName: { type: "string" }, model: { type: "string" }, name: { type: "string" },
    capabilities: { type: "array", items: { enum: [...modelCapabilities] } }, corrected: { type: "boolean" }, contextLength: { type: "integer" },
    price: { type: "object", properties: { input: { type: "number" }, output: { type: "number" } }, description: "US dollars per million tokens in and out." },
    enabled: { type: "boolean" }, private: { type: "boolean" }, restingUntil: { type: "number", description: "The provider asked to leave it alone until then." },
  },
};
const availabilitySchema: JsonSchema = { type: "object", required: ["state"], properties: { state: { type: "string" }, reason: { type: "string" } } };
const useSchema: JsonSchema = {
  type: "object", required: ["id", "module", "kind", "role", "followsRole", "needs", "label", "description", "enabled", "fallbacks", "version", "availability", "serving"],
  properties: {
    id: { type: "string" }, module: { type: "string" }, feature: { type: "string", description: "The AI feature it belongs to, which is turned on with models.feature.enable." },
    kind: { enum: [...modelKinds] }, role: { enum: [...modelKinds], description: "The named model role this use follows by default." },
    followsRole: { type: "boolean", description: "True when this use dynamically follows its role's model rather than holding an explicit override." },
    overrideReason: { type: "string", description: "Reason recorded when an administrator explicitly overrode this use's role." },
    overrideBy: { type: "string", description: "Actor id who set the explicit override." },
    overrideAt: { type: "number", description: "Timestamp when the explicit override was set." },
    reasoningEffort: { enum: [...reasoningEfforts], description: "Optional reasoning effort level applied to reasoning-capable models for this use." },
    needs: { type: "array", items: { type: "string" } },
    label: { type: "string" }, description: { type: "string" }, priority: { enum: ["interactive", "batch"] }, enabled: { type: "boolean" },
    model: refSchema, fallbacks: { type: "array", items: refSchema }, version: { type: "integer" }, availability: availabilitySchema,
    serving: { type: "array", items: refSchema, description: "The models a call would try now, in order: its resolved primary model, then its inherited role fallback and per-use fallbacks." },
  },
};
const usageSchema: JsonSchema = {
  type: "object", required: ["id", "at", "actor", "module", "use", "connection", "model", "operation", "durationMs", "outcome", "requestId", "attempt", "meter"],
  properties: {
    id: { type: "string" }, at: { type: "number" }, actor: { type: "object" }, module: { type: "string" }, use: { type: "string" }, connection: { type: "string" },
    connectionName: { type: "string" }, model: { type: "string" }, operation: { type: "string" }, inputTokens: { type: "integer" }, outputTokens: { type: "integer" },
    audioSeconds: { type: "number", description: "The seconds of audio heard, for speech." },
    costMicros: { type: "integer", description: "The estimated cost, in millionths of a US dollar." }, durationMs: { type: "integer" },
    outcome: { enum: ["done", "failed", "rate_limited", "timeout", "waited", "cancelled"] }, detail: { type: "string" }, requestId: { type: "string" },
    attempt: { type: "integer", description: "0 for the use's first model, then its fallbacks in order." },
    meter: { enum: [...modelMeters], description: "Whose cost it is (AGP-073, AGH-031): a person's `conversation` with their Workspace Agent, the agent working `onItsOwn`, a `meetingHost` agent in a call, a `spaceAgent` managing a space, the `organizationAgent`, or a workspace `service` a person, a program or a flow called." },
    place: { type: "object", required: ["type", "id"], properties: { type: { enum: ["rtc.call", "chat.conversation"] }, id: { type: "string" } }, description: "The meeting or space whose appointed agent made this call (AGH-031)." },
    app: { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } }, description: "The outside app the call came through, by the grant its person gave it: a workspace service it called. Its own model is its owner's cost and is never here." },
    allowance: { type: "string", enum: [...modelAllowances], description: "The per-person AI allowance this call counted against, if any (BP19, GEN-013)." },
  },
};

const forbidden = (message: string) => new WorkspaceError("forbidden", message);
const deploymentOnly = (context: ExecutionContext) => {
  if (!context.scopes.includes("admin")) throw forbidden("Only the deployment's administrators connect model providers and choose the deployment's models.");
};
const administering = (context: ExecutionContext) => {
  if (!administers(context.role) && !context.scopes.includes("admin")) throw forbidden("Only the organization's administrators manage its AI models.");
};
const ADDRESS = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;
const MODEL_ID = /^[^\s\x00-\x1f\x7f?#\\]+$/;

// Earlier versions persisted arbitrary provider error text. Only reconstruct public diagnostics from known forms.
function publicFailure(message: string, connectionName: string | undefined): string {
  const http = /^The provider (?:failed|refused the key|denied access|did not accept the request) \(([1-5]\d{2})\)(?:\.$|:)/.exec(message);
  if (http) {
    const status = Number(http[1]);
    if (status === 401) return "The provider refused the key (401).";
    if (status === 403) return "The provider denied access (403).";
    if (status >= 400 && status < 500) return `The provider did not accept the request (${status}).`;
    return `The provider failed (${status}).`;
  }
  if (message.startsWith("The provider could not be reached:")) return "The provider could not be reached.";
  if (message.startsWith("The answer does not fit the schema asked for:")) return "The answer does not fit the schema asked for.";
  if (connectionName && message === `The connection ${connectionName} has no address.`) return message;
  switch (message) {
    case "The provider could not be reached.":
    case "The provider returned an invalid model list.":
    case "The provider is rate-limiting this model.":
    case "The call was stopped.":
    case "The connection has no address.":
    case "Anthropic offers no embedding models.":
    case "The queue ended the call before it was made.":
    case "Nobody waits for this call any more: the server that asked for it started again, or another server took it.":
      return message;
    default:
      return "The provider could not complete the request.";
  }
}

export interface AdminOptions {
  network?: ModelNetwork;
  repository: ModelsRepository;
  secrets: SecretStore;
  events?: Events;
  calls: Calls;
  uses: ReadonlyMap<string, DeclaredUse>;
  providerFor?(endpoint: Endpoint): Provider;
  now?(): number;
  /** The AI feature a use belongs to. */
  featureOf?(use: string): { declaration: { id: string } } | undefined;
  /** Resolves the effective model for a use when it follows its role (Part R). */
  roleModelForUse?(workspace: string, use: DeclaredUse): Promise<{ model?: ModelRef; fallback?: ModelRef; reasoningEffort?: ReasoningEffort; role: ModelKind; source: string }>;
}

export function modelCapabilitiesOf(options: AdminOptions): Capability[] {
  const { repository, secrets, events, calls, uses } = options;
  const network = options.network ?? modelNetwork();
  const now = options.now ?? Date.now;
  const providerFor = options.providerFor ?? sdkProvider;
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  const announce = async (context: ExecutionContext, type: string, data: Record<string, unknown>, subject: string) => {
    if (events) await events.publish(context, type, data, { subject });
  };

  async function shownConnection(connection: ModelConnection, showRoute = true) {
    const { keyRef, health, limits: { route, ...limits }, ...rest } = connection;
    // A key whose secret cannot be opened, or was emptied, reads as not set.
    const keySet = Boolean(keyRef && await secrets.read(keyRef));
    return {
      ...rest, limits, ...(showRoute && route ? { route } : {}), keySet, models: (await repository.models(connection.id)).length,
      ...(health && { health: health.message ? { ...health, message: publicFailure(health.message, connection.name) } : health }),
    };
  }
  /**
   * Where a connection's test sends its key, as a confirmation shows and binds it (AGP-031): the provider's address, and,
   * bound, the connection at its version with the key it holds. The input names only the connection.
   */
  function reachOf(connection: ModelConnection): ConfirmedAct {
    const address = connection.address ?? presetOf(connection.preset)?.address;
    // A connection without an address sends nothing anywhere, which is what the confirmation shows.
    return { shown: address ? { audience: address } : {}, bound: { connection: connection.id, version: connection.version, address: address ?? null, key: connection.keyRef ?? null } };
  }
  /** A connection's test, with whom it reaches resolved for its confirmation. */
  const tested = (made: Capability): Capability => ({ ...made, confirmation: async (input, context) => {
    // Only those who may test it are told where it points.
    deploymentOnly(context);
    return reachOf(await found(String(input.id)));
  } });
  async function found(id: string, store = repository) {
    const connection = await store.connection(id);
    if (!connection) throw new WorkspaceError("not_found", `There is no connection ${id}.`);
    return connection;
  }
  async function shownModels(connection?: string) {
    const connections = new Map((await repository.connections()).map((entry) => [entry.id, entry]));
    return (await repository.models(connection)).map((model) => {
      const owner = connections.get(model.connection);
      const until = calls.resting(model);
      const { restingUntil: _previous, ...catalog } = model;
      return { ...catalog, connectionName: owner?.name ?? model.connection, private: owner?.private ?? false, ...(until ? { restingUntil: until } : {}) };
    });
  }
  async function modelOf(ref: ModelRef) {
    const model = (await repository.models(ref.connection)).find((entry) => entry.model === ref.model);
    if (!model) throw new WorkspaceError("not_found", `The connection ${ref.connection} offers no model ${ref.model}.`);
    return model;
  }
  async function shownUse(context: ExecutionContext, declared: DeclaredUse) {
    const { declaration } = declared;
    const setting = await repository.use(context.workspace, declaration.id);
    const followsRole = Boolean(setting?.followsRole);
    const resolvedRole = followsRole ? await options.roleModelForUse?.(context.workspace, declared) : undefined;
    const effectiveModel = followsRole ? resolvedRole?.model : setting?.model;
    const effectiveEffort = setting?.reasoningEffort ?? resolvedRole?.reasoningEffort;
    return {
      id: declaration.id, module: declared.module, ...(options.featureOf?.(declaration.id) ? { feature: options.featureOf(declaration.id)!.declaration.id } : {}),
      kind: declaration.kind, role: declaration.kind, followsRole,
      ...(!followsRole && setting?.overrideReason ? { overrideReason: setting.overrideReason } : {}),
      ...(!followsRole && setting?.overrideBy ? { overrideBy: setting.overrideBy } : {}),
      ...(!followsRole && setting?.overrideAt !== undefined ? { overrideAt: setting.overrideAt } : {}),
      ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
      needs: declaration.needs ?? [], label: declaration.label, description: declaration.description,
      ...(declaration.priority ? { priority: declaration.priority } : {}), enabled: setting?.enabled ?? true,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      fallbacks: setting?.fallbacks ?? [], version: setting?.version ?? 0,
      availability: await calls.service.available(declaration.id, context), serving: await calls.candidates(declaration.id, context.workspace),
    };
  }
  /** A key is sealed, and only its reference kept; an empty one forgets what the reference held. */
  async function seal(key: string | null | undefined, reference: string | undefined) {
    if (key === undefined) return reference;
    if (key === null || !key.trim()) {
      if (reference) await secrets.write("", reference);
      return undefined;
    }
    return secrets.write(key.trim(), reference);
  }
  function checkedLimits(limits: ConnectionLimits | undefined, fallback: ConnectionLimits): ConnectionLimits {
    const chosen = limits ?? fallback;
    return { concurrency: chosen.concurrency, timeoutMs: chosen.timeoutMs, ...(chosen.requestsPerMinute ? { requestsPerMinute: chosen.requestsPerMinute } : {}) };
  }

  return [
    capability({
      ...look, id: "models.preset.list", acts: [{ act: "read", resource: "models.model" }],
      description: "Lists the kinds of connection to a model provider an administrator can add: each with its id, its name, its address when the preset has one, whether it needs a key, and curated built-in speech-to-text and text-to-speech models where supported.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: {
        type: "array",
        items: {
          type: "object",
          required: ["id", "name", "key", "description"],
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            address: { type: "string" },
            private: { type: "boolean" },
            routes: { type: "array", items: routeSchema },
            key: { enum: ["required", "optional"] },
            description: { type: "string" },
            speechModels: {
              type: "array",
              description: "Curated built-in speech-to-text (transcription) model IDs for presets supporting /audio/transcriptions.",
              items: {
                type: "object",
                required: ["id", "note"],
                properties: {
                  id: { type: "string" },
                  note: { type: "string" },
                  recommended: { type: "boolean" },
                },
              },
            },
            ttsModels: {
              type: "array",
              description: "Curated built-in text-to-speech (reading aloud) model IDs for presets supporting speech synthesis.",
              items: {
                type: "object",
                required: ["id", "note"],
                properties: {
                  id: { type: "string" },
                  note: { type: "string" },
                  recommended: { type: "boolean" },
                },
              },
            },
          },
        },
      },
    }, async (_input, context) => {
      administering(context);
      const routes = context.scopes.includes("admin") ? await network.availableRoutes() : undefined;
      return presets.map(({ family: _family, ...preset }) => routes ? { ...preset, routes } : preset);
    }),

    capability({
      ...look, id: "models.connection.list", acts: [{ act: "read", resource: "models.connection" }],
      description: "Lists the deployment's connections to model providers: each with its preset, address, region, whether it is private, its limits, its health at its last test and how many models it offers. A key is only said to be set or not.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: { type: "array", items: connectionSchema },
    }, async (_input, context) => {
      administering(context);
      return Promise.all((await repository.connections()).map(connection => shownConnection(connection, context.scopes.includes("admin"))));
    }),

    capability<{ preset: string; name?: string; address?: string; key?: string; region?: string; private?: boolean; route?: string; limits?: ConnectionLimits; models?: string[] }>({
      ...change, idempotent: false, id: "models.connection.create",
      acts: [{ act: "create", resource: "models.connection", undo: "models.connection.remove" }],
      description: "Adds a connection to a model provider from a preset, with its key, which is sealed and never shown again, or the address of a server of the company's own, plus optional model ids for servers that do not publish /v1/models. Test it next with models.connection.test, which fetches its models. For the deployment's administrators.",
      input: {
        type: "object", required: ["preset"], additionalProperties: false,
        properties: {
          preset: { type: "string", description: "A preset's id, from models.preset.list." }, name: { type: "string", minLength: 1, maxLength: 80 },
          address: { type: "string", description: "The address of its API, such as http://models.example.internal/v1. Needed where the preset has none." },
          key: { type: "string", description: "The provider's key. Kept sealed; never shown again." },
          region: { type: "string", maxLength: 80, description: "Where the provider keeps and processes the data." },
          private: { type: "boolean", description: "It runs on the company's own machines." }, route: routeSchema, limits: limitsSchema,
          models: {
            type: "array", items: { type: "string", minLength: 1, maxLength: 160, pattern: "^[^\\s\\x00-\\x1f\\x7f?#\\\\]+$" }, maxItems: 100, uniqueItems: true,
            description: "Optional model ids offered by a model server of the company's own, for servers that do not publish /v1/models or before testing.",
          },
        },
      },
      output: connectionSchema,
    }, async (input, context) => {
      deploymentOnly(context);
      const preset = presetOf(input.preset);
      if (!preset) throw new WorkspaceError("invalid_input", `There is no preset ${input.preset}. The presets are ${presets.map((entry) => entry.id).join(", ")}.`);
      const address = input.address?.trim() || undefined;
      if (!address && !preset.address) throw new WorkspaceError("invalid_input", `A connection to ${preset.name} needs its address.`);
      if (address && !ADDRESS.test(address)) throw new WorkspaceError("invalid_input", "The address is an http or https URL, such as http://models.example.internal/v1.");
      if (preset.key === "required" && !input.key?.trim()) throw new WorkspaceError("invalid_input", `A connection to ${preset.name} needs its key.`);
      const isPrivate = input.private ?? preset.private ?? false;
      network.validate(input.route ?? "default", address ?? preset.address!, isPrivate);
      const initialModels: string[] = [];
      if (input.models?.length) {
        if (preset.address) {
          throw new WorkspaceError("invalid_input", `Initial model ids are only supported for custom-address presets, not ${preset.name}.`);
        }
        if (input.models.length > 100) throw new WorkspaceError("invalid_input", "At most 100 initial model ids may be specified.");
        const seen = new Set<string>();
        for (const raw of input.models) {
          if (typeof raw !== "string" || raw.length < 1 || raw.length > 160 || !MODEL_ID.test(raw) || raw.split("/").includes("..")) {
            throw new WorkspaceError("invalid_input", "Each model id must be 1 to 160 characters without whitespace, control characters, query/fragment delimiters, backslashes or '..' path segments.");
          }
          if (!seen.has(raw)) { seen.add(raw); initialModels.push(raw); }
        }
      }
      const at = now();
      const id = `c${randomBytes(6).toString("hex")}`;
      const keyRef = await seal(input.key, undefined);
      const connection: ModelConnection = {
        id, name: input.name?.trim() || preset.name, preset: preset.id, ...(address && address !== preset.address ? { address } : {}), ...(keyRef ? { keyRef } : {}),
        ...(input.region?.trim() ? { region: input.region.trim() } : {}), private: isPrivate,
        limits: {
          ...checkedLimits(input.limits, { concurrency: 4, timeoutMs: 120_000 }),
          ...(input.route && input.route !== "default" ? { route: input.route } : {}),
        }, enabled: true, version: 1, createdAt: at, changedAt: at, changedBy: context.actor.id,
      };
      await repository.atomically(async (store) => {
        await store.putConnection(connection);
        for (const modelId of initialModels) await store.putModel(entryOf(id, { id: modelId }));
        await announce(context, "models.connection.changed", { connection: id, change: "created", fields: initialModels.length ? ["models"] : [] }, id);
      });
      calls.queue(connection);
      return shownConnection(connection);
    }),

    capability<{ id: string; expectedVersion: number; name?: string; address?: string | null; key?: string | null; region?: string | null; private?: boolean; route?: string; limits?: ConnectionLimits; enabled?: boolean }>({
      ...change, id: "models.connection.update", acts: [{ act: "edit", resource: "models.connection" }],
      description: "Changes a connection: its name, address, key (a new one is sealed; null removes it), region, whether it is private, its limits, or whether it is on. Against the version it was read at. For the deployment's administrators.",
      input: {
        type: "object", required: ["id", "expectedVersion"], additionalProperties: false,
        properties: {
          id: { type: "string" }, expectedVersion: { type: "integer", minimum: 1 }, name: { type: "string", minLength: 1, maxLength: 80 },
          address: { type: ["string", "null"] }, key: { type: ["string", "null"], description: "A new key, sealed and never shown; null removes the key." },
          region: { type: ["string", "null"], maxLength: 80 }, private: { type: "boolean" }, route: routeSchema, limits: limitsSchema, enabled: { type: "boolean" },
        },
      },
      output: connectionSchema,
    }, async (input, context) => {
      deploymentOnly(context);
      const { id, expectedVersion, ...fields } = input;
      // A new key is sealed under a reference of its own before the change, which the secrets' store cannot join; the
      // old one is forgotten once the change is kept, and the new one if it is not.
      const sealed = fields.key?.trim() ? await secrets.write(fields.key.trim()) : undefined;
      let before: ModelConnection;
      let changed: ModelConnection;
      try {
        [before, changed] = await repository.atomically(async (store) => {
          const current = await store.connection(id);
          if (!current) throw new WorkspaceError("not_found", `There is no connection ${id}.`);
          if (current.version !== expectedVersion) {
            throw new WorkspaceError("conflict", `The connection ${current.name} was changed by someone else since it was read (version ${current.version}, read at ${expectedVersion}). Read it again before saving.`);
          }
          const preset = presetOf(current.preset);
          const next: ModelConnection = { ...current, version: current.version + 1, changedAt: now(), changedBy: context.actor.id };
          if (fields.name !== undefined) next.name = fields.name.trim();
          if (fields.address !== undefined) {
            const address = fields.address?.trim() || undefined;
            if (address && !ADDRESS.test(address)) throw new WorkspaceError("invalid_input", "The address is an http or https URL.");
            if (!address && !preset?.address) throw new WorkspaceError("invalid_input", "This connection needs its address.");
            if (address && address !== preset?.address) next.address = address; else delete next.address;
          }
          if (fields.key !== undefined) {
            if (!sealed && preset?.key === "required") throw new WorkspaceError("invalid_input", `A connection to ${preset.name} needs its key.`);
            if (sealed) next.keyRef = sealed; else delete next.keyRef;
          }
          // A kept key goes only to the address it was given for: whoever moves a connection elsewhere gives the key
          // again, or removes it, so the key cannot be sent to a server of their choosing without being known.
          const where = (connection: ModelConnection) => connection.address ?? preset?.address;
          if (where(next) !== where(current) && current.keyRef && fields.key === undefined) {
            throw new WorkspaceError("invalid_input", "A connection that moves to another address needs its key again: a kept key is sent only where it was given.");
          }
          if (fields.region !== undefined) { if (fields.region?.trim()) next.region = fields.region.trim(); else delete next.region; }
          if (fields.private !== undefined) next.private = fields.private;
          // Legacy clients can update numeric limits without resetting the selected route.
          const route = fields.route ?? current.limits.route ?? "default";
          network.validate(route, where(next)!, next.private);
          next.limits = checkedLimits(fields.limits, current.limits);
          if (route !== "default") next.limits.route = route;
          if (where(next) !== where(current) || route !== (current.limits.route ?? "default") || fields.key !== undefined) delete next.health;
          if (fields.enabled !== undefined) next.enabled = fields.enabled;
          await store.putConnection(next);
          await announce(context, "models.connection.changed", { connection: id, change: "updated", fields: Object.keys(fields) }, id);
          return [current, next] as const;
        });
      } catch (error) {
        await seal(null, sealed);
        throw error;
      }
      if (fields.key !== undefined && before.keyRef !== changed.keyRef) await seal(null, before.keyRef);
      calls.queue(changed);
      return shownConnection(changed);
    }),

    capability<{ id: string }>({
      ...change, effect: "destructive", id: "models.connection.remove", acts: [{ act: "delete", resource: "models.connection" }],
      description: "Removes a connection with its models, and forgets its key. Defaults that named its models are left unset; uses that named them go on to their fallbacks. For the deployment's administrators.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string" } } },
      output: { type: "object", required: ["removed"], properties: { removed: { type: "string" } } },
    }, async ({ id }, context) => {
      deploymentOnly(context);
      const keyRef = await repository.atomically(async (store) => {
        const connection = await found(id, store);
        await store.removeConnection(id);
        await announce(context, "models.connection.changed", { connection: id, change: "removed", fields: [] }, id);
        return connection.keyRef;
      });
      await seal(null, keyRef);
      return { removed: id };
    }),

    tested(capability<{ id: string }>({
      ...change, effect: "external", openWorld: true, id: "models.connection.test",
      acts: [{ act: "test_connection", resource: "models.connection", reaches: ["outside"] }],
      description: "Tests a connection: asks the provider for its list of models with the connection's key, keeps the models with what the module's catalog says they can do (an administrator's corrections stay), and records whether it worked. Answers ok, or why not (ADM-05). For the deployment's administrators.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string" } } },
      output: { type: "object", required: ["ok", "connection"], properties: { ok: { type: "boolean" }, message: { type: "string" }, models: { type: "integer" }, elapsedMs: { type: "number" }, connection: connectionSchema } },
    }, async ({ id }, context) => {
      deploymentOnly(context);
      const connection = await found(id);
      const preset = presetOf(connection.preset);
      const address = connection.address ?? preset?.address;
      // Confirmed for an address and a key, the test sends that key there or nowhere (AGP-031, issue #479).
      holdToConfirmed(context, reachOf(connection));
      let outcome: { ok: boolean; message?: string; models?: number };
      let listed: FoundModel[] = [];
      const started = performance.now();
      const lengths = new Map((await repository.models(id)).map((model) => [model.model, model.contextLength]));
      if (!preset || !address) outcome = { ok: false, message: "The connection has no address." };
      else {
        try {
          const key = connection.keyRef ? await secrets.read(connection.keyRef) : undefined;
          listed = await providerFor({ transport: await network.transport(connection, address), preset: preset.id, family: preset.family, address, ...(key ? { key } : {}) }).listModels(AbortSignal.timeout(connection.limits.timeoutMs));
          outcome = { ok: true, models: listed.length };
        } catch (error) {
          outcome = { ok: false, message: failureOf(error).message };
        }
      }
      const elapsedMs = Math.round(performance.now() - started);
      const tested = await repository.atomically(async (store) => {
        const current = await found(id, store);
        if (current.version !== connection.version) {
          throw new WorkspaceError("conflict", "The connection changed while its provider was being tested. Test it again.");
        }
        const next: ModelConnection = { ...current, health: { at: now(), ok: outcome.ok, ...(outcome.message ? { message: outcome.message } : {}), ...(outcome.models !== undefined ? { models: outcome.models } : {}) } };
        await store.putConnection(next);
        if (outcome.ok) {
          // Corrections made while the provider was answering are already in this transaction's catalog.
          const known = new Map((await store.models(id)).map((model) => [model.model, model]));
          const keep = new Set(listed.map((model) => model.id));
          for (const model of listed) {
            const current = known.get(model.id);
            // Providers can revise their context window, but a concurrent local edit wins this refresh.
            const description = current?.contextLength === lengths.get(model.id) ? model : { ...model, contextLength: current?.contextLength };
            await store.putModel(entryOf(id, description, current));
          }
          for (const absent of known.keys()) if (!keep.has(absent)) await store.removeModel(id, absent);
        }
        await announce(context, "models.connection.changed", { connection: id, change: "tested", fields: outcome.ok ? ["health", "models"] : ["health"] }, id);
        return next;
      });
      return { ...outcome, elapsedMs, connection: await shownConnection(tested) };
    })),

    capability<{ connection?: string }>({
      ...look, id: "models.model.list", acts: [{ act: "read", resource: "models.model" }],
      description: "Lists the models the deployment's connections offer: each with its connection, its name, what it can do, its price, whether it is on, whether it runs on the company's own machines, and until when its provider asked to leave it alone.",
      input: { type: "object", additionalProperties: false, properties: { connection: { type: "string", description: "Only this connection's models." } } },
      output: { type: "array", items: modelSchema },
    }, async ({ connection }, context) => {
      administering(context);
      return shownModels(connection);
    }),

    capability<{ connection: string; model: string; enabled?: boolean; name?: string; capabilities?: ModelEntry["capabilities"]; price?: { input: number; output: number } | null; contextLength?: number | null }>({
      ...change, id: "models.model.update", acts: [{ act: "edit", resource: "models.model" }],
      description: "Corrects a model of a connection: turns it on or off, renames it, says what it can do (a correction the next test keeps), or sets its price for the usage's estimated cost. For the deployment's administrators.",
      input: {
        type: "object", required: ["connection", "model"], additionalProperties: false,
        properties: {
          connection: { type: "string" }, model: { type: "string" }, enabled: { type: "boolean" }, name: { type: "string", minLength: 1, maxLength: 120 },
          capabilities: { type: "array", items: { enum: [...modelCapabilities] }, uniqueItems: true },
          price: { type: ["object", "null"], required: ["input", "output"], additionalProperties: false, properties: { input: { type: "number", minimum: 0 }, output: { type: "number", minimum: 0 } } },
          contextLength: { type: ["integer", "null"], minimum: 1 },
        },
      },
      output: modelSchema,
    }, async (input, context) => {
      deploymentOnly(context);
      const { connection, model: id, ...fields } = input;
      await repository.atomically(async (store) => {
        const model = (await store.models(connection)).find((entry) => entry.model === id);
        if (!model) throw new WorkspaceError("not_found", `The connection ${connection} offers no model ${id}.`);
        const next: ModelEntry = { ...model };
        if (fields.enabled !== undefined) next.enabled = fields.enabled;
        if (fields.name !== undefined) next.name = fields.name.trim();
        if (fields.capabilities !== undefined) { next.capabilities = fields.capabilities; next.corrected = true; }
        if (fields.price !== undefined) { if (fields.price) next.price = fields.price; else delete next.price; }
        if (fields.contextLength !== undefined) { if (fields.contextLength) next.contextLength = fields.contextLength; else delete next.contextLength; }
        await store.putModel(next);
        await announce(context, "models.connection.changed", { connection, change: "updated", fields: ["models"] }, connection);
      });
      return (await shownModels(connection)).find((entry) => entry.model === id)!;
    }),

    capability({
      ...look, id: "models.use.list", acts: [{ act: "read", resource: "models.use" }],
      description: "Lists the deployment's default model for each kind of use, which is only proposed when an AI feature is turned on, then every use the loaded modules declare, with its feature, the model the caller's organization confirmed for it, its fallbacks, whether it is on, whether a call would be made now and why not, and the models a call would try. Features themselves are models.feature.list.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: {
        type: "object", required: ["defaults", "uses"],
        properties: {
          defaults: { type: "array", items: { type: "object", required: ["kind"], properties: { kind: { enum: [...modelKinds] }, model: refSchema } } },
          uses: { type: "array", items: useSchema },
        },
      },
    }, async (_input, context) => {
      administering(context);
      const defaults = await repository.defaults();
      return {
        defaults: modelKinds.map((kind) => { const entry = defaults.find((each) => each.kind === kind); return { kind, ...(entry ? { model: entry.model } : {}) }; }),
        uses: await Promise.all([...uses.values()].sort((left, right) => left.module.localeCompare(right.module) || left.declaration.id.localeCompare(right.declaration.id))
          .map((use) => shownUse(context, use))),
      };
    }),

    capability<{ kind: ModelKind; model: ModelRef | null }>({
      ...change, id: "models.default.set", acts: [{ act: "set_policy", resource: "models.use" }],
      description: "Sets the deployment's default model for a kind of use, or unsets it (null): the model proposed when an AI feature with a use of that kind is turned on. It turns nothing on and changes no feature that is on (decision 0054). The model must be able to serve the kind. For the deployment's administrators.",
      input: { type: "object", required: ["kind", "model"], additionalProperties: false, properties: { kind: { enum: [...modelKinds] }, model: { oneOf: [refSchema, { type: "null" }] } } },
      output: { type: "object", required: ["kind"], properties: { kind: { type: "string" }, model: refSchema } },
    }, async ({ kind, model }, context) => {
      deploymentOnly(context);
      if (model && !serves(await modelOf(model), kind)) throw new WorkspaceError("invalid_input", `${model.model} cannot serve ${kind} uses. Correct what it can do in the list of models first, if it can.`);
      await repository.atomically(async (store) => {
        if (model) await store.putDefault({ kind, model, changedAt: now(), changedBy: context.actor.id });
        else await store.removeDefault(kind);
        await announce(context, "models.use.changed", { kind, fields: ["default"] }, `kind:${kind}`);
      });
      return { kind, ...(model ? { model } : {}) };
    }),

    capability<{ use: string; expectedVersion: number; enabled?: boolean; followsRole?: boolean; model?: ModelRef | null; fallbacks?: ModelRef[]; overrideReason?: string | null; reasoningEffort?: ReasoningEffort | null }>({
      ...change, id: "models.use.update", acts: [{ act: "edit", resource: "models.use" }],
      description: "Changes, for the caller's organization, one use of an AI feature: resets it to follow its model role (`followsRole: true`), overrides its role with an explicit model and optional `overrideReason` (`followsRole: false` or `model`), clears its assignment (`model: null`), sets or clears per-use `reasoningEffort`, updates per-use fallbacks, or turns the use on or off within its feature. It does not turn the feature on: models.feature.enable does. Against the version it was read at, 0 before its first change. For the organization's administrators.",
      input: {
        type: "object", required: ["use", "expectedVersion"], additionalProperties: false,
        properties: {
          use: { type: "string", description: "The use's id, as models.use.list gives it." }, expectedVersion: { type: "integer", minimum: 0 }, enabled: { type: "boolean" },
          followsRole: { type: "boolean", description: "True to dynamically follow the use's model role; false to set an explicit override model." },
          model: { oneOf: [refSchema, { type: "null" }] }, fallbacks: { type: "array", items: refSchema, maxItems: 5 },
          overrideReason: { type: ["string", "null"], maxLength: 300, description: "Optional reason explaining why this use overrides its role." },
          reasoningEffort: { oneOf: [{ enum: [...reasoningEfforts] }, { type: "null" }], description: "Optional per-use reasoning effort level (off, low, medium, high), or null to inherit from the role." },
        },
      },
      output: useSchema,
    }, async (input, context) => {
      administering(context);
      const declared = uses.get(input.use);
      if (!declared) throw new WorkspaceError("not_found", `No module declares the use ${input.use}.`);
      if (input.followsRole === true && input.model) {
        throw new WorkspaceError("invalid_input", "Cannot specify an explicit override model when followsRole is true.");
      }
      if (input.reasoningEffort !== undefined && input.reasoningEffort !== null && !isReasoningEffort(input.reasoningEffort)) {
        throw new WorkspaceError("invalid_input", `Unsupported reasoning effort: ${String(input.reasoningEffort)}.`);
      }
      const { kind, needs = [] } = declared.declaration;
      for (const ref of [...(input.model ? [input.model] : []), ...input.fallbacks ?? []]) {
        const model = await modelOf(ref);
        const problem = await liveBindingProblem(repository, model, needs);
        if (problem) throw new WorkspaceError("invalid_input", problem);
        if (!serves(model, kind, needs)) throw new WorkspaceError("invalid_input", `${ref.model} cannot serve ${declared.declaration.label}: it needs a ${kind} model${needs.length ? ` with ${needs.join(" and ")}` : ""}.`);
      }
      await repository.atomically(async (store) => {
        const current = await store.use(context.workspace, input.use);
        const version = current?.version ?? 0;
        if (version !== input.expectedVersion) {
          throw new WorkspaceError("conflict", `${declared.declaration.label} was changed by someone else since it was read (version ${version}, read at ${input.expectedVersion}). Read it again before saving.`);
        }
        const at = now();
        const next: UseSetting = {
          workspace: context.workspace, use: input.use, enabled: current?.enabled ?? true,
          ...(current?.followsRole ? { followsRole: true } : {}),
          ...(current?.model ? { model: current.model } : {}),
          fallbacks: current?.fallbacks ?? [],
          ...(current?.overrideReason ? { overrideReason: current.overrideReason } : {}),
          ...(current?.overrideBy ? { overrideBy: current.overrideBy } : {}),
          ...(current?.overrideAt !== undefined ? { overrideAt: current.overrideAt } : {}),
          ...(current?.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}),
          version: version + 1, changedAt: at, changedBy: context.actor.id,
        };
        if (input.enabled !== undefined) next.enabled = input.enabled;
        if (input.followsRole === true) {
          next.followsRole = true;
          delete next.model;
          delete next.overrideReason;
          delete next.overrideBy;
          delete next.overrideAt;
        } else if (input.followsRole === false) {
          delete next.followsRole;
          if (input.model === null) {
            delete next.model;
            delete next.overrideReason;
            delete next.overrideBy;
            delete next.overrideAt;
          } else if (input.model) {
            next.model = input.model;
            next.overrideBy = context.actor.id;
            next.overrideAt = at;
            if (input.overrideReason !== undefined) {
              const trimmed = input.overrideReason?.trim();
              if (trimmed) next.overrideReason = trimmed; else delete next.overrideReason;
            }
          } else if (!next.model) {
            throw new WorkspaceError("invalid_input", "Specify a model when overriding a role.");
          } else if (input.overrideReason !== undefined) {
            const trimmed = input.overrideReason?.trim();
            if (trimmed) next.overrideReason = trimmed; else delete next.overrideReason;
            next.overrideBy = context.actor.id;
            next.overrideAt = at;
          }
        } else if (input.model !== undefined) {
          if (input.model) {
            delete next.followsRole;
            next.model = input.model;
            next.overrideBy = context.actor.id;
            next.overrideAt = at;
            if (input.overrideReason !== undefined) {
              const trimmed = input.overrideReason?.trim();
              if (trimmed) next.overrideReason = trimmed; else delete next.overrideReason;
            }
          } else {
            delete next.followsRole;
            delete next.model;
            delete next.overrideReason;
            delete next.overrideBy;
            delete next.overrideAt;
          }
        } else if (input.overrideReason !== undefined && !next.followsRole && next.model) {
          const trimmed = input.overrideReason?.trim();
          if (trimmed) next.overrideReason = trimmed; else delete next.overrideReason;
          next.overrideBy = context.actor.id;
          next.overrideAt = at;
        }
        if (input.fallbacks !== undefined) next.fallbacks = input.fallbacks;
        if (input.reasoningEffort !== undefined) {
          if (input.reasoningEffort) next.reasoningEffort = input.reasoningEffort;
          else delete next.reasoningEffort;
        }
        await store.putUse(next);
        const fields = (["enabled", "followsRole", "model", "fallbacks", "overrideReason", "reasoningEffort"] as const).filter((field) => input[field] !== undefined);
        await announce(context, "models.use.changed", { use: input.use, fields }, input.use);
      });
      return shownUse(context, declared);
    }),

    capability<{ use?: string; outcome?: "done" | "failed" | "rate_limited" | "timeout" | "waited" | "cancelled"; meter?: ModelMeter; placeType?: "rtc.call" | "chat.conversation"; placeId?: string; before?: number; beforeId?: string; limit?: number }>({
      ...look, id: "models.usage.list", acts: [{ act: "read", resource: "models.usage" }],
      description: "The organization's calls of models, newest first: who, for which module and use, whose cost it is (a person's conversations with their agent, the agent on its own, a meeting host, a space agent, the organization's agent, or a workspace service), the meeting or space it served, and the outside app it came through, through which model and connection, tokens, speech seconds, estimated cost, elapsed time and outcome. Usage stores no prompts, answers, audio or transcripts. Filter by `use`, `outcome`, `meter`, or `placeType`/`placeId`. Page with `before` and `beforeId`, the time and id of the last record shown. A timestamp alone returns earlier times.",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          use: { type: "string" }, outcome: { enum: ["done", "failed", "rate_limited", "timeout", "waited", "cancelled"] }, meter: { enum: [...modelMeters] },
          placeType: { enum: ["rtc.call", "chat.conversation"] }, placeId: { type: "string", minLength: 1 },
          before: { type: "number" }, beforeId: { type: "string", minLength: 1 }, limit: { type: "integer", minimum: 1, maximum: 200 },
        },
      },
      output: { type: "array", items: usageSchema },
    }, async ({ use, outcome, meter, placeType, placeId, before: at, beforeId, limit = 50 }, context) => {
      administering(context);
      if (beforeId !== undefined && at === undefined) throw new WorkspaceError("invalid_input", "A usage cursor id needs its timestamp.");
      const before = at !== undefined && beforeId !== undefined ? { at, id: beforeId } : at;
      const names = new Map((await repository.connections()).map((connection) => [connection.id, connection.name]));
      return (await repository.usage(context.workspace, {
        ...(use ? { use } : {}), ...(outcome ? { outcome } : {}), ...(meter ? { meter } : {}),
        ...(placeType ? { placeType } : {}), ...(placeId ? { placeId } : {}), ...(before !== undefined ? { before } : {}), limit,
      }))
        .map(({ workspace: _workspace, ...record }) => {
          const connectionName = names.get(record.connection);
          const detail = record.outcome === "failed" && record.detail ? publicFailure(record.detail, connectionName) : record.detail;
          return { ...record, ...(detail && { detail }), ...(connectionName && { connectionName }) };
        });
    }),
  ];
}
