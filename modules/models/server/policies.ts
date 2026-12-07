import { randomUUID } from "node:crypto";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { administers } from "@open-workspace/core/organization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import { dataKinds } from "@open-workspace/server-core/data-policy";
import type { Events } from "@open-workspace/server-core/events";
import type { Calls, DeclaredUse } from "./calls.ts";
import { serves } from "./catalog.ts";
import { budgetOf, monthStart, organizationPolicyKeys, policyKeys, refKey, refOfKey, type ModelPolicy } from "./policy.ts";
import { modelMeters, type ModelRef, type ModelsRepository } from "./repository.ts";

/*
 * Policies and budgets as capabilities (A2; docs/design/models.md, sections 3 and 6). An organization's
 * administrators read its policy with what was spent this month on Admin › Apps › AI models › Policies, and change
 * each part with `admin.setting.change`, since each is a setting (decision 0024). A person reads and sets their own
 * model for the uses that let them, among those their organization allows; where their choice no longer applies,
 * the answer says why and which model answers instead (AI-06). Every change is announced as `models.policy.changed`.
 */

export const policyEvents: EventDefinition[] = [{
  type: "models.policy.changed", version: 1, resource: "models.policy",
  description: "An organization's policy for AI models changed (the models allowed, whether people choose their own, the data kept on its own servers, a budget), or a person chose their own model. `scope` says whose; `settings` which keys changed.",
  data: {
    type: "object", additionalProperties: false, required: ["scope", "settings"],
    properties: {
      scope: { enum: ["organization", "person"], description: "Whose setting changed: the organization's, or the person who made the change." },
      settings: { type: "array", items: { type: "string" }, description: "The keys that changed, such as models.policy.allowedModels." },
    },
  },
}];

const watched = new Set<string>([...organizationPolicyKeys, policyKeys.personalModel]);

/** Tells a change of the policy, or of a person's own model, in the transaction that keeps it. */
export function tellPolicyChanges(configuration: ConfigurationService, events: Events) {
  configuration.onChange("models", async (scope, at, changes, _reader, context) => {
    const settings = changes.map(({ key }) => key).filter((key) => watched.has(key));
    const workspace = context?.workspace ?? at.organization;
    if (!settings.length || !workspace || (scope !== "organization" && scope !== "user")) return;
    const teller: ExecutionContext = context ?? { workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() };
    await events.publish(teller, "models.policy.changed", { scope: scope === "user" ? "person" : "organization", settings },
      { subject: scope === "user" ? `person:${at.user ?? teller.actor.id}` : `organization:${workspace}` });
  });
}

const refSchema: JsonSchema = { type: "object", required: ["connection", "model"], additionalProperties: false, properties: { connection: { type: "string" }, model: { type: "string" } } };
const settingSchema: JsonSchema = {
  type: "object", required: ["key", "source", "version"],
  properties: {
    key: { type: "string" }, value: { description: "The value in effect: a list, a switch, a number or an option, as the setting's type says. Absent: not set." },
    source: { type: "string", description: "Where the value in effect comes from: default, deployment, organization." },
    locked: { type: "object", properties: { by: { type: "string" }, reason: { type: "string" } }, description: "Set above the organization so that it cannot change it." },
    version: { type: "integer", description: "The version of the organization's own value, to change it against with admin.setting.change: 0 when it has none." },
  },
};
const budgetSchema: JsonSchema = {
  type: "object", required: ["month", "spentMicros", "meters", "state", "warnPercent", "interactive"],
  properties: {
    month: { type: "number", description: "The first moment of the calendar month (UTC) the budget runs over." },
    spentMicros: { type: "integer", description: "The estimated cost of the organization's calls this month, in millionths of a US dollar." },
    meters: {
      type: "object", required: [...modelMeters], additionalProperties: false,
      description: "The same month's cost by whose it is, in millionths of a US dollar (AGP-073, AGH-031): people's conversations with their Workspace Agent, the agents working on their own, meeting hosting agents, space managing agents, the organization's agent, and the workspace's services people, programs and flows called. They add up to `spentMicros`. Outside agents bring their own models: only the workspace services they call are here.",
      properties: Object.fromEntries(modelMeters.map((meter) => [meter, { type: "integer" }])),
    },
    limitMicros: { type: "integer", description: "The organization's monthly budget, in millionths of a US dollar. Absent: none." },
    personLimitMicros: { type: "integer", description: "Each person's monthly quota, in millionths of a US dollar. Absent: none." },
    meetingLimitMicros: { type: "integer", description: "The budget per meeting for a hosting agent, in millionths of a US dollar. Absent: appointer's agent budget applies." },
    spaceMonthlyLimitMicros: { type: "integer", description: "The monthly budget per space for a managing agent, in millionths of a US dollar. Absent: appointer's agent budget applies." },
    replayLimitMicros: { type: "integer", description: "The monthly sandbox replay budget for the organization, in millionths of a US dollar. Absent: unlimited." },
    state: { enum: ["ok", "warning", "reached"], description: "Below the soft limit, past it, or at the budget." },
    warnPercent: { type: "integer" }, interactive: { enum: ["refuse", "warn"] },
  },
};
const choiceSchema: JsonSchema = {
  type: "object", required: ["connection", "model", "name", "connectionName"],
  properties: { connection: { type: "string" }, model: { type: "string" }, name: { type: "string" }, connectionName: { type: "string" } },
};
const personalSchema: JsonSchema = {
  type: "object", required: ["allowed", "choices", "uses", "version"],
  properties: {
    allowed: { type: "boolean", description: "Whether the organization lets people choose their own model now." },
    model: { ...refSchema, description: "The model the caller chose, if any; kept when it no longer applies." },
    version: { type: "integer", description: "The version of the caller's choice, to change it against." },
    choices: { type: "array", items: choiceSchema, description: "The models the caller may choose: allowed by the organization, on, and able to serve a use that lets people choose." },
    uses: {
      type: "array", description: "Each use that lets people choose, with the model a call would take now.",
      items: {
        type: "object", required: ["id", "label", "own"],
        properties: {
          id: { type: "string" }, label: { type: "string" }, serving: refSchema,
          own: { type: "boolean", description: "Whether the caller's own model answers it." },
          notice: { type: "string", description: "Why the caller's own model does not answer it, and that the organization's does instead." },
        },
      },
    },
  },
};

export interface PolicyOptions {
  configuration: ConfigurationService;
  repository: ModelsRepository;
  calls: Calls;
  uses: ReadonlyMap<string, DeclaredUse>;
  policy: ModelPolicy;
  now?(): number;
}

export function policyCapabilitiesOf(options: PolicyOptions): Capability[] {
  const { configuration, repository, calls, uses, policy } = options;
  const now = options.now ?? Date.now;
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  const administering = (context: ExecutionContext) => {
    if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the organization's administrators manage its AI models.");
  };
  const personal = () => [...uses.values()].filter((use) => use.declaration.personal);

  /** The models a person may choose: allowed, on, and able to serve at least one use that lets them, by the policy. */
  async function choices(context: ExecutionContext) {
    const connections = new Map((await repository.connections()).map((connection) => [connection.id, connection]));
    const found = [];
    for (const model of await repository.models()) {
      const connection = connections.get(model.connection);
      if (!connection?.enabled || !model.enabled) continue;
      for (const use of personal()) {
        if (!serves(model, use.declaration.kind, use.declaration.needs ?? [])) continue;
        if (await policy.refuses({ connection, model }, use.declaration, context)) continue;
        found.push({ connection: connection.id, model: model.model, name: model.name, connectionName: connection.name });
        break;
      }
    }
    return found;
  }

  async function personalState(context: ExecutionContext) {
    const at = placesOf(context.workspace, context.actor.id);
    const [allowed, own] = await Promise.all([configuration.value<boolean>(policyKeys.personalChoice, placesOf(context.workspace)), configuration.stored(policyKeys.personalModel, "user", at)]);
    const chosen = await configuration.value<string>(policyKeys.personalModel, at);
    const model = chosen ? refOfKey(chosen) : undefined;
    const shown = await Promise.all(personal().sort((left, right) => left.declaration.id.localeCompare(right.declaration.id)).map(async (use) => {
      const serving = await calls.serving(use.declaration.id, context);
      const first = serving.list[0];
      return {
        id: use.declaration.id, label: use.declaration.label, ...(first ? { serving: first } : {}),
        own: Boolean(model && first && first.connection === model.connection && first.model === model.model), ...(serving.notice ? { notice: serving.notice } : {}),
      };
    }));
    return { allowed: allowed !== false, ...(model ? { model } : {}), version: own.version, choices: allowed === false ? [] : await choices(context), uses: shown };
  }

  return [
    capability({
      version: 1, module: "models", execution: "inline", channels: ["http", "cli"], leftOut: administrationLeftOut, openWorld: false, administrative: true,
      kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "models.policy.get",
      acts: [{ act: "read", resource: "models.policy" }],
      description: "The caller's organization's policy for AI models, for its administrators: each of its settings (the models allowed, whether people choose their own, the kinds of data kept on its own servers, the monthly budget, each person's quota, the share at which people are warned, what interactive work does at the budget) with its value in effect, where it comes from and the version to change it against with admin.setting.change; what was spent this month, by whose cost it is (people's conversations with their agent, the agents on their own, the organization's agent, the workspace's services), and where the budget stands; and every model of the deployment with whether the organization allows it.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: {
        type: "object", required: ["settings", "budget", "models", "dataKinds"],
        properties: {
          settings: { type: "array", items: settingSchema }, budget: budgetSchema, dataKinds: { type: "array", items: { enum: [...dataKinds] } },
          models: {
            type: "array", items: {
              type: "object", required: ["connection", "model", "name", "connectionName", "private", "enabled", "allowed"],
              properties: {
                connection: { type: "string" }, model: { type: "string" }, name: { type: "string" }, connectionName: { type: "string" },
                private: { type: "boolean" }, enabled: { type: "boolean" }, allowed: { type: "boolean", description: "Whether the organization's list allows it; true for every model when the list is not set." },
              },
            },
          },
        },
      },
    }, async (_input, context) => {
      administering(context);
      const at = placesOf(context.workspace);
      const settings = await Promise.all(organizationPolicyKeys.filter((key) => Boolean(configuration.definition(key))).map(async (key) => {
        const [effective, own] = await Promise.all([configuration.resolve(key, at), configuration.stored(key, "organization", at)]);
        return { key, ...(effective.value !== undefined ? { value: effective.value } : {}), source: effective.source, ...(effective.locked ? { locked: effective.locked } : {}), version: own.version };
      }));
      const allowed = settings.find((entry) => entry.key === policyKeys.allowedModels)?.value as string[] | undefined;
      // One moment for the whole answer, and the month's spend read once, by line: the lines always add up to it,
      // even when a call is recorded while this is read (AGP-073).
      const moment = now();
      const month = monthStart(moment);
      const budget = await budgetOf(configuration, repository, context, moment);
      const lines = await repository.spentByMeter(context.workspace, month);
      const meters = Object.fromEntries(modelMeters.map((meter) => [meter, lines[meter] ?? 0])) as Record<(typeof modelMeters)[number], number>;
      const spentMicros = Object.values(meters).reduce((sum, micros) => sum + micros, 0);
      // The organization's own standing, whatever the reader's own quota says (dedicated replay spend does not starve org interactive budget).
      const limit = budget.limitMicros;
      const orgSpentMicros = spentMicros - (meters.replay ?? 0);
      const state = limit === undefined ? "ok" : orgSpentMicros >= limit ? "reached" : orgSpentMicros >= limit * budget.warnPercent / 100 ? "warning" : "ok";
      const connections = new Map((await repository.connections()).map((connection) => [connection.id, connection]));
      const meetingUsd = settings.find((entry) => entry.key === policyKeys.meetingLimit)?.value as number | undefined;
      const spaceUsd = settings.find((entry) => entry.key === policyKeys.spaceMonthlyLimit)?.value as number | undefined;
      const replayUsd = settings.find((entry) => entry.key === policyKeys.replayLimit)?.value as number | undefined;
      return {
        settings, dataKinds: [...dataKinds],
        budget: {
          month, spentMicros, meters,
          ...(limit !== undefined ? { limitMicros: limit } : {}),
          ...(budget.personLimitMicros !== undefined ? { personLimitMicros: budget.personLimitMicros } : {}),
          ...(meetingUsd !== undefined ? { meetingLimitMicros: Math.round(meetingUsd * 1e6) } : {}),
          ...(spaceUsd !== undefined ? { spaceMonthlyLimitMicros: Math.round(spaceUsd * 1e6) } : {}),
          ...(replayUsd !== undefined ? { replayLimitMicros: Math.round(replayUsd * 1e6) } : {}),
          state, warnPercent: budget.warnPercent, interactive: budget.interactive,
        },
        models: (await repository.models()).map((model) => {
          const connection = connections.get(model.connection);
          return {
            connection: model.connection, model: model.model, name: model.name, connectionName: connection?.name ?? model.connection, private: connection?.private ?? false,
            enabled: model.enabled && (connection?.enabled ?? false), allowed: !allowed || allowed.includes(refKey(model)),
          };
        }),
      };
    }),

    capability({
      version: 1, module: "models", execution: "inline", channels: ["http", "mcp", "cli"], openWorld: false,
      leftOut: { automation: "Not a step of flows: it is a person's own choice of model, and a flow runs with its owner's organization's models." },
      kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, id: "models.personal.get",
      acts: [{ act: "read", resource: "models.preference" }],
      description: "The caller's own model for the uses that let people choose (Copilot's conversations, writing help): whether their organization lets them choose, the model they chose, the models they may choose among, and for each such use the model a call would take now. Where their choice no longer applies (not allowed, turned off, kept from the data by the policy), the use's notice says why and that the organization's model answers instead.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: personalSchema,
    }, (_input, context) => personalState(context)),

    capability<{ model: ModelRef | null; expectedVersion?: number }>({
      version: 1, module: "models", execution: "inline", channels: ["http", "mcp", "cli"], openWorld: false,
      leftOut: { automation: "Not a step of flows: it is a person's own choice of model, and a flow runs with its owner's organization's models." },
      kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, id: "models.personal.set",
      acts: [{ act: "edit", resource: "models.preference" }],
      description: "Chooses the caller's own model for the uses that let people choose, among the models models.personal.get offers, or takes the organization's again (null). Refused where the organization does not let people choose, or for a model it does not allow. Against the version read, when given. Answers what models.personal.get would.",
      input: {
        type: "object", required: ["model"], additionalProperties: false,
        properties: {
          model: { oneOf: [refSchema, { type: "null" }], description: "The model, as models.personal.get lists it; null for the organization's." },
          expectedVersion: { type: "integer", minimum: 0, description: "The version of the choice when it was read; left out, the current one." },
        },
      },
      output: personalSchema,
    }, async ({ model, expectedVersion }, context) => {
      if (!context.actor || context.actor.kind !== "person") throw new WorkspaceError("forbidden", "Only a person chooses their own model.");
      const at = placesOf(context.workspace, context.actor.id);
      if (model) {
        if (await configuration.value<boolean>(policyKeys.personalChoice, placesOf(context.workspace)) === false) {
          throw new WorkspaceError("forbidden", "Your organization does not let people choose their own model. Its administrators choose the model of each use.");
        }
        if (!(await choices(context)).some((entry) => entry.connection === model.connection && entry.model === model.model)) {
          throw new WorkspaceError("invalid_input", `${model.model} is not among the models you may choose: your organization does not allow it, it is turned off, or it cannot serve a use that lets people choose. models.personal.get lists them.`);
        }
      }
      const version = expectedVersion ?? (await configuration.stored(policyKeys.personalModel, "user", at)).version;
      await configuration.change(policyKeys.personalModel, "user", at, { ...(model ? { value: refKey(model) } : {}), expectedVersion: version, actor: context.actor.id }, context);
      return personalState(context);
    }),
  ];
}
