import type { ConfigValue } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { dataKinds, PRIVATE_DATA_SETTING, privateDataRefuses } from "@open-workspace/server-core/data-policy";
import type { ModelUseDeclaration } from "@open-workspace/server-core/models";
import type { RegionPolicyService, ResidencyAction, ResidencyTarget } from "@open-workspace/server-core/region";
import { allowanceSettingKeys, allowanceSettings } from "./allowances.ts";
import { presetOf } from "./presets.ts";
import { linePoolMeters, modelMeters } from "./repository.ts";
import type { ModelBudgetLimits, ModelConnection, ModelEntry, ModelMeter, ModelRef, ModelsRepository, UsagePlace } from "./repository.ts";

/*
 * What an organization allows of a call, asked before it is made (docs/design/models.md, section 4, step 2; A2):
 * whether the model is among those the organization allows, whether the data the use sends may go to the
 * connection, by whose machines they are and by region, and whether the budget holds. `calls.ts` asks it for every
 * model a use would try, so a fallback never crosses it, and answers the refusal with its reason.
 *
 * Each part is a setting of the configuration service (decision 0024: a setting brings versions, history and locks),
 * at the organization's level unless said: the deployment's value is the most any organization may have, where the
 * setting is a limit. Voice input (V1) brought its own two for speech (`voice-settings.ts`); they stay, and are asked
 * beside these.
 */
export interface ModelPolicy {
  /**
   * Why a call of this use may not go to this model for this caller, or `undefined` when it may. With `check`, the
   * call is about to be made: a refusal of where the data may go is recorded in the audit log, as the region module
   * records its own; without it nothing is recorded, for a page that only asks.
   */
  refuses(candidate: { connection: ModelConnection; model: ModelEntry }, use: ModelUseDeclaration, context: ExecutionContext, options?: { check?: boolean }): Promise<string | undefined>;
  /** Why the budget does not hold another call of this priority, or `undefined` when it does. */
  spent(use: ModelUseDeclaration, context: ExecutionContext, priority?: "interactive" | "batch", meter?: ModelMeter, place?: UsagePlace): Promise<string | undefined>;
  /** What to tell the person though the call goes on: a budget nearly used, or used up where interactive work only warns. */
  warns?(use: ModelUseDeclaration, context: ExecutionContext, priority?: "interactive" | "batch", meter?: ModelMeter, place?: UsagePlace): Promise<string | undefined>;
}

/** Add a use's own organization data-location switch to the policy checked for every candidate. */
export function withPrivateConnections(policy: ModelPolicy, config: ConfigurationService): ModelPolicy {
  return {
    ...policy,
    async refuses(candidate, use, context, options) {
      if (use.privateConnectionSetting && !candidate.connection.private) {
        const restricted = await config.value<boolean>(use.privateConnectionSetting, placesOf(context.workspace));
        if (restricted !== false) return "This use is restricted to connections marked private by the deployment.";
      }
      return policy.refuses(candidate, use, context, options);
    },
  };
}

/** Several policies as one: the first refusal holds, and every warning is told. */
export function combinedPolicy(...policies: ModelPolicy[]): ModelPolicy {
  return {
    async refuses(candidate, use, context, options) {
      for (const policy of policies) { const reason = await policy.refuses(candidate, use, context, options); if (reason) return reason; }
      return undefined;
    },
    async spent(use, context, priority, meter, place) {
      for (const policy of policies) { const reason = await policy.spent(use, context, priority, meter, place); if (reason) return reason; }
      return undefined;
    },
    async warns(use, context, priority, meter, place) {
      const told = [];
      for (const policy of policies) { const warning = await policy.warns?.(use, context, priority, meter, place); if (warning) told.push(warning); }
      return told.length ? told.join(" ") : undefined;
    },
  };
}

export const policyKeys = {
  allowedModels: "models.policy.allowedModels", personalChoice: "models.policy.personalChoice", privateData: PRIVATE_DATA_SETTING,
  monthlyLimit: "models.budget.monthlyLimit", personMonthlyLimit: "models.budget.personMonthlyLimit", warnPercent: "models.budget.warnPercent",
  ownWorkMonthlyLimit: "models.budget.ownWorkMonthlyLimit", conversationMonthlyLimit: "models.budget.conversationMonthlyLimit",
  meetingLimit: "models.budget.meetingLimit", spaceMonthlyLimit: "models.budget.spaceMonthlyLimit",
  replayLimit: "models.budget.replay", traceRetentionDays: "models.traces.retentionDays",
  interactive: "models.budget.interactive", personalModel: "models.personal.model",
} as const;

/** The keys an administrator changes on the Policies page, in the order it shows them. */
export const organizationPolicyKeys = [
  policyKeys.allowedModels, policyKeys.personalChoice, policyKeys.privateData, policyKeys.monthlyLimit, policyKeys.personMonthlyLimit,
  policyKeys.ownWorkMonthlyLimit, policyKeys.conversationMonthlyLimit, policyKeys.meetingLimit, policyKeys.spaceMonthlyLimit,
  policyKeys.replayLimit, policyKeys.traceRetentionDays, policyKeys.warnPercent, policyKeys.interactive,
  ...allowanceSettingKeys,
] as const;

/** A model as a setting names it: its connection's id, a slash, and its id there, which may hold slashes itself. */
export const refKey = (ref: ModelRef) => `${ref.connection}/${ref.model}`;
export function refOfKey(key: string): ModelRef | undefined {
  const at = key.indexOf("/");
  return at > 0 && at < key.length - 1 ? { connection: key.slice(0, at), model: key.slice(at + 1) } : undefined;
}
const modelKeys = (key: string) => (value: ConfigValue) => {
  const wrong = (value as string[]).find((entry) => !refOfKey(entry));
  if (wrong) throw new WorkspaceError("invalid_input", `${key} lists models as <connection>/<model>, as models.model.list names them, not "${wrong}".`);
  return value;
};

/*
 * The numbers are published defaults a deployment and an organization change (AGENTS.md, "A number is not a
 * question"). No budget is set until someone sets one, as Google Cloud Billing and Azure Cost Management start with
 * none; the warning at 90 per cent is the last of the thresholds Google Cloud Billing proposes for a new budget (50,
 * 90 and 100 per cent). Budgets run by the calendar month in UTC, as voice input's does, and count the estimated cost
 * of the usage records: a model without a price counts nothing.
 */
export const policySettings: ServerConfigDefinition[] = [{
  key: policyKeys.allowedModels, version: 1, type: "list", label: "AI models: models allowed",
  description: "The models the organization's uses, fallbacks and people may use, each as <connection>/<model>. Unset, every model the deployment offers is allowed. A limit: the deployment's list is the most an organization may allow.",
  scopes: ["organization"], narrows: true, effect: "live", minimumItems: 0, normalize: modelKeys(policyKeys.allowedModels),
}, {
  key: policyKeys.personalChoice, version: 1, type: "boolean", label: "AI models: people choose their own model",
  description: "Lets each person choose their own model for Copilot and writing help, among the models allowed. Off, everyone gets the organization's model; a person's choice is kept and used again once it is turned back on.",
  default: true, scopes: ["organization"], narrows: true, effect: "live",
}, {
  key: policyKeys.privateData, version: 1, type: "list", label: "AI models: data kept on the company's own servers",
  description: `Kinds of data that go only to connections marked private, which run on the company's own machines: ${dataKinds.join(", ")}. A call that sends them never goes to, or falls back to, an outside provider; it waits or fails with the reason.`,
  scopes: ["organization"], effect: "live", minimumItems: 0,
  normalize(value: ConfigValue) {
    const wrong = (value as string[]).find((entry) => !(dataKinds as readonly string[]).includes(entry));
    if (wrong) throw new WorkspaceError("invalid_input", `${policyKeys.privateData} lists ${dataKinds.join(", ")}, not "${wrong}".`);
    return dataKinds.filter((kind) => (value as string[]).includes(kind));
  },
}, {
  key: policyKeys.monthlyLimit, version: 1, type: "number", minimum: 0, label: "AI models: monthly budget (US dollars)",
  description: "The estimated cost of the organization's calls of models in a calendar month (UTC), from the prices of the models. Reached, batch work is refused with the reason, and interactive work warns or is refused as set below. Unset, there is no budget.",
  scopes: ["organization"], narrows: true, effect: "live",
}, {
  key: policyKeys.personMonthlyLimit, version: 1, type: "number", minimum: 0, label: "AI models: monthly quota per person (US dollars)",
  description: "The same for each person's own calls: a quota that one person reaching does not stop the others. Unset, there is none.",
  scopes: ["organization"], narrows: true, effect: "live",
}, {
  key: policyKeys.ownWorkMonthlyLimit, version: 1, type: "number", minimum: 0, label: "AI models: autonomous work per person per month (US dollars)",
  description: "Hard monthly limit on each person's autonomous agent work. The daily call limit also applies. Unset leaves this line unlimited.",
  scopes: ["organization"], narrows: true, effect: "live",
}, {
  key: policyKeys.conversationMonthlyLimit, version: 1, type: "number", minimum: 0, label: "AI models: conversations per person per month (US dollars)",
  description: "Hard monthly limit on each person's conversations with their agent, including tools called during the conversation. Unset leaves this line unlimited.",
  scopes: ["organization"], narrows: true, effect: "live",
}, {
  key: policyKeys.meetingLimit, version: 1, type: "number", minimum: 0, label: "AI models: budget per meeting (US dollars)",
  description: "Hard limit on what a hosting agent may spend in one meeting (models, live transcription and voice). Unset, the appointer's agent budget applies.",
  scopes: ["organization"], narrows: true, effect: "live",
}, {
  key: policyKeys.spaceMonthlyLimit, version: 1, type: "number", minimum: 0, label: "AI models: monthly budget per space (US dollars)",
  description: "Hard monthly limit on what a managing agent may spend in one space. Unset, the appointer's agent budget applies.",
  scopes: ["organization"], narrows: true, effect: "live",
}, {
  key: policyKeys.replayLimit, version: 1, type: "number", minimum: 0, label: "AI models: monthly sandbox replay budget (US dollars)",
  description: "Dedicated hard monthly spending cap for sandbox release replays (Part M.4). Shown in every replay cost preview and enforced before and during replay calls. Unset leaves the replay line unlimited.",
  scopes: ["organization"], narrows: true, effect: "live",
}, {
  key: policyKeys.warnPercent, version: 1, type: "integer", minimum: 1, maximum: 100, label: "AI models: warn at (per cent of the budget)",
  description: "The soft limit: from this share of a budget or quota on, calls go on and the people making them are told. 90 is the last threshold Google Cloud Billing proposes before a budget is reached.",
  default: 90, scopes: ["organization"], effect: "live",
}, {
  key: policyKeys.interactive, version: 1, type: "enum", options: ["refuse", "warn"], optionLabels: { refuse: "Refuse", warn: "Warn and go on" }, label: "AI models: interactive work once the budget is reached",
  description: "What a call someone waits for does once a budget or quota is reached: refuse, as batch work is, or warn and go on. A limit: refuse is the stricter.",
  default: "warn", scopes: ["organization"], narrows: true, effect: "live",
}, {
  key: policyKeys.personalModel, version: 1, type: "string", label: "AI models: my model",
  description: "The model a person chose for Copilot and writing help, as <connection>/<model>. Used where the organization lets people choose and allows the model; otherwise the organization's model answers, and says so.",
  scopes: ["user"], effect: "live",
  normalize(value: ConfigValue) {
    if (!refOfKey(value as string)) throw new WorkspaceError("invalid_input", `${policyKeys.personalModel} names a model as <connection>/<model>.`);
    return value;
  },
}, ...allowanceSettings];

/** The first moment of the calendar month a time is in, in UTC: budgets run by the month. */
export const monthStart = (at: number) => { const date = new Date(at); return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1); };
const dollars = (micros: number) => `$${(micros / 1e6).toFixed(2)}`;

async function monthlyLimits(configuration: ConfigurationService, workspace: string, meter?: ModelMeter, place?: UsagePlace) {
  const at = placesOf(workspace);
  const micros = async (key: string) => {
    const usd = await configuration.value<number>(key, at);
    return usd === undefined ? undefined : Math.round(usd * 1e6);
  };
  const [organization, person, ownWork, conversation, meeting, space, replay, interactive] = await Promise.all([
    micros(policyKeys.monthlyLimit), micros(policyKeys.personMonthlyLimit),
    meter === "onItsOwn" || meter === "meetingHost" || meter === "spaceAgent" ? micros(policyKeys.ownWorkMonthlyLimit) : undefined,
    meter === "conversation" ? micros(policyKeys.conversationMonthlyLimit) : undefined,
    meter === "meetingHost" ? micros(policyKeys.meetingLimit) : undefined,
    meter === "spaceAgent" ? micros(policyKeys.spaceMonthlyLimit) : undefined,
    meter === "replay" ? micros(policyKeys.replayLimit) : undefined,
    configuration.value<"refuse" | "warn">(policyKeys.interactive, at),
  ]);
  const placeLimit = meter === "meetingHost" && place?.type === "rtc.call" ? meeting
    : meter === "spaceAgent" && place?.type === "chat.conversation" ? space : undefined;
  // AGH-031: a budget on the meeting or space limits its agent there; unset, the appointer's agent budget applies.
  const line = meter === "onItsOwn" ? ownWork
    : meter === "conversation" ? conversation
    : meter === "meetingHost" ? (placeLimit !== undefined ? undefined : ownWork)
    : meter === "spaceAgent" ? (placeLimit !== undefined ? undefined : ownWork) : undefined;
  return { organization, person, line, place: placeLimit, replay, interactive: interactive ?? "warn" };
}

/** A warning-only interactive call still reserves its share of the shared budget while batch work is running. */
const nonReplayMeters = modelMeters.filter((m) => m !== "replay");

export async function limitsForCall(configuration: ConfigurationService, context: ExecutionContext, meter: ModelMeter, priority: "interactive" | "batch", place?: UsagePlace): Promise<ModelBudgetLimits | undefined> {
  const { organization, person, line, place: placeLimit, replay, interactive } = await monthlyLimits(configuration, context.workspace, meter, place);
  if (meter === "replay") {
    return replay === undefined ? undefined : { replay };
  }
  if (organization === undefined && person === undefined && line === undefined && placeLimit === undefined) return;
  return priority === "interactive" && interactive === "warn" ? { line, place: placeLimit } : { organization, person, line, place: placeLimit };
}

/** Where a budget stands for one caller: the organization's, then the person's quota. */
export interface BudgetState {
  /** `ok`, past the soft limit, or reached. */
  state: "ok" | "warning" | "reached";
  /** Whose limit decided it. */
  of?: "organization" | "person" | "onItsOwn" | "conversation" | "meetingHost" | "spaceAgent" | "replay";
  spentMicros: number;
  limitMicros?: number;
  personSpentMicros?: number;
  personLimitMicros?: number;
  lineSpentMicros?: number;
  lineLimitMicros?: number;
  placeSpentMicros?: number;
  placeLimitMicros?: number;
  replaySpentMicros?: number;
  replayLimitMicros?: number;
  interactive: "refuse" | "warn";
  warnPercent: number;
}

export async function budgetOf(configuration: ConfigurationService, repository: ModelsRepository, context: Pick<ExecutionContext, "workspace" | "actor">, now: number, meter?: ModelMeter, place?: UsagePlace): Promise<BudgetState> {
  const [{ organization, person, line, place: placeLimit, replay, interactive }, warnPercent] = await Promise.all([
    monthlyLimits(configuration, context.workspace, meter, place), configuration.value<number>(policyKeys.warnPercent, placesOf(context.workspace)),
  ]);
  const since = monthStart(now);
  const spentMicros = await repository.spent(context.workspace, since, undefined, nonReplayMeters);
  const personSpentMicros = person !== undefined ? await repository.spent(context.workspace, since, context.actor.id, nonReplayMeters) : undefined;
  const lineSpentMicros = line !== undefined && meter ? await repository.spent(context.workspace, since, context.actor.id, linePoolMeters(meter)) : undefined;
  const placeSpentMicros = placeLimit !== undefined && place ? await repository.spent(context.workspace, since, undefined, meter, place) : undefined;
  const replaySpentMicros = replay !== undefined ? await repository.spent(context.workspace, since, undefined, "replay") : undefined;
  const state: BudgetState = {
    state: "ok", spentMicros, interactive, warnPercent: warnPercent ?? 90,
    ...(organization !== undefined ? { limitMicros: organization } : {}),
    ...(person !== undefined ? { personSpentMicros, personLimitMicros: person } : {}),
    ...(line !== undefined ? { lineSpentMicros, lineLimitMicros: line } : {}),
    ...(placeLimit !== undefined ? { placeSpentMicros, placeLimitMicros: placeLimit } : {}),
    ...(replay !== undefined ? { replaySpentMicros, replayLimitMicros: replay } : {}),
  };
  // Dedicated replay calls are metered strictly against `models.budget.replay` and isolated from interactive org/person budgets (Part M.4).
  const lines: [NonNullable<BudgetState["of"]>, number | undefined, number | undefined][] = meter === "replay"
    ? (replay !== undefined ? [["replay", replaySpentMicros, replay]] : [])
    : [["organization", spentMicros, organization], ["person", personSpentMicros, person]];
  if (meter === "onItsOwn" || meter === "conversation") lines.unshift([meter, lineSpentMicros, line]);
  else if (meter === "meetingHost" || meter === "spaceAgent") {
    if (placeLimit !== undefined) lines.unshift([meter, placeSpentMicros, placeLimit]);
    else if (line !== undefined) lines.unshift([meter, lineSpentMicros, line]);
  }
  for (const [of, spent, cap] of lines) {
    if (cap === undefined || spent === undefined) continue;
    if (spent >= cap) return { ...state, state: "reached", of };
    if (state.state === "ok" && spent >= cap * state.warnPercent / 100) Object.assign(state, { state: "warning", of });
  }
  return state;
}

/** The sentence a caller is told about a budget, by whose it is. */
function budgetWords(budget: BudgetState) {
  if (budget.of === "replay") {
    return { whose: "your organization's monthly sandbox replay budget", amounts: `${dollars(budget.replaySpentMicros ?? 0)} of ${dollars(budget.replayLimitMicros ?? 0)}` };
  }
  if (budget.of === "meetingHost" || budget.of === "spaceAgent") {
    if (budget.placeLimitMicros !== undefined) {
      const whose = budget.of === "meetingHost" ? "this meeting's agent budget" : "this space's monthly agent budget";
      return { whose, amounts: `${dollars(budget.placeSpentMicros ?? 0)} of ${dollars(budget.placeLimitMicros)}` };
    }
    const name = budget.of === "meetingHost" ? "meeting hosting" : "space managing";
    return { whose: `your monthly agent budget for ${name}`, amounts: `${dollars(budget.lineSpentMicros ?? 0)} of ${dollars(budget.lineLimitMicros ?? 0)}` };
  }
  if (budget.of === "onItsOwn" || budget.of === "conversation") {
    const name = budget.of === "onItsOwn" ? "autonomous work" : "conversations";
    return { whose: `your monthly budget for ${name}`, amounts: `${dollars(budget.lineSpentMicros ?? 0)} of ${dollars(budget.lineLimitMicros ?? 0)}` };
  }
  const organization = budget.of === "organization";
  const spent = organization ? budget.spentMicros : budget.personSpentMicros ?? 0;
  const cap = organization ? budget.limitMicros ?? 0 : budget.personLimitMicros ?? 0;
  const whose = organization ? "your organization's AI budget for this month" : "your own AI quota for this month";
  return { whose, amounts: `${dollars(spent)} of ${dollars(cap)}` };
}

/**
 * The organization's policy (A2): the models it allows, the kinds of data it keeps on its own servers, where its
 * data may go by region (asked of the region module, where it is loaded), and its budgets.
 */
export function organizationPolicy(options: {
  configuration: ConfigurationService;
  repository: ModelsRepository;
  region?: RegionPolicyService;
  now?: () => number;
}): ModelPolicy {
  const { configuration, repository, region } = options;
  const now = options.now ?? Date.now;

  /** Asks the residency check; with `check`, a refusal is recorded by the region module. Answers the reason of a refusal. */
  async function residency(context: ExecutionContext, action: ResidencyAction, target: ResidencyTarget, check: boolean) {
    if (!region) return undefined;
    if (!check) { const decision = await region.decide(context, action, target); return decision.allowed ? undefined : decision.reason; }
    try { await region.check(context, action, target); return undefined; } catch (error) {
      if (isWorkspaceError(error)) return error.message;
      throw error;
    }
  }

  async function whereRefuses(connection: ModelConnection, context: ExecutionContext, check: boolean) {
    if (!region) return undefined;
    const regionId = connection.region?.trim().toLowerCase() || undefined;
    const target = { service: "models", ...(regionId ? { region: regionId } : {}) };
    if (!connection.private) {
      const address = connection.address ?? presetOf(connection.preset)?.address;
      let destination: string | undefined;
      try { destination = address ? new URL(address).hostname : undefined; } catch { destination = undefined; }
      const sent = await residency(context, "send", { ...target, ...(destination ? { destination } : {}) }, check);
      if (sent) return sent;
      // Nobody said where an outside provider computes: a policy that limits where data is processed does not let
      // it through, as the region module treats a provider placement without a region.
      if (!regionId) {
        const decision = await region.decide(context, "process", target);
        if (decision.limited) return `${connection.name} declares no region, and your organization limits where its data may be processed. A deployment administrator sets the connection's region in Admin › Apps › AI models.`;
        return undefined;
      }
    }
    return residency(context, "process", target, check);
  }

  async function budget(use: ModelUseDeclaration, context: ExecutionContext, priority: "interactive" | "batch" | undefined, meter?: ModelMeter, place?: UsagePlace) {
    const state = await budgetOf(configuration, repository, context, now(), meter, place);
    const effective = priority ?? use.priority ?? "interactive";
    if (state.state === "ok") return {};
    const { whose, amounts } = budgetWords(state);
    if (state.state === "warning") return { warn: `${whose[0].toUpperCase()}${whose.slice(1)} is ${state.warnPercent}% used or more (${amounts}).` };
    if (state.of === "replay") {
      return { refuse: `${whose} is used up (${amounts}). Sandbox replays pause until next month or until an administrator raises models.budget.replay.` };
    }
    if (state.of === "meetingHost" && state.placeLimitMicros !== undefined) return { refuse: `${whose} is used up (${amounts}). The agent stopped model calls for this meeting until an administrator raises the meeting budget.` };
    if (state.of === "spaceAgent" && state.placeLimitMicros !== undefined) return { refuse: `${whose} is used up (${amounts}). The agent paused model calls for this space until next month or until an administrator raises the space budget.` };
    if (state.of === "onItsOwn" || state.of === "conversation" || state.of === "meetingHost" || state.of === "spaceAgent") {
      return { refuse: `${whose} is used up (${amounts}). This line becomes available again next month or when its limit is raised.` };
    }
    if (effective === "batch" || state.interactive === "refuse") {
      return { refuse: `${whose} is used up (${amounts}). ${effective === "batch" ? "Background work" : "AI features"} start again next month, or once an administrator raises the budget in Admin › Apps › AI models › Policies.` };
    }
    return { warn: `${whose[0].toUpperCase()}${whose.slice(1)} is used up (${amounts}). Work you wait for goes on for now; background work is refused until an administrator raises the budget.` };
  }

  return {
    async refuses({ connection, model }, use, context, options) {
      const at = placesOf(context.workspace);
      const allowed = await configuration.value<string[]>(policyKeys.allowedModels, at);
      if (allowed && !allowed.includes(refKey({ connection: connection.id, model: model.model }))) {
        return `${model.name} is not among the models your organization allows. An administrator allows it in Admin › Apps › AI models › Policies.`;
      }
      const kept = privateDataRefuses(use.sends, await configuration.value<string[]>(policyKeys.privateData, at), { name: connection.name, private: connection.private });
      if (kept) return kept;
      return whereRefuses(connection, context, options?.check ?? false);
    },
    async spent(use, context, priority, meter, place) { return (await budget(use, context, priority, meter, place)).refuse; },
    async warns(use, context, priority, meter, place) { return (await budget(use, context, priority, meter, place)).warn; },
  };
}
