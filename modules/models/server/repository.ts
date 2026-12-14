import { WorkspaceError } from "@open-workspace/core/errors";
import type { Actor } from "@open-workspace/core/context";
import { agentMeters, type ModelAllowance, type ModelKind, type ReasoningEffort } from "@open-workspace/server-core/models";
import { token } from "@open-workspace/server-core/module";

/*
 * What the models module keeps (docs/design/models.md, section 1). Connections, the models they offer and the
 * default model of each kind are the deployment's; which model serves each use, and whether it is on, is each
 * organization's; usage is recorded per organization. A connection's key is not here: it is a sealed secret, and a
 * connection keeps only its reference. Prompts and answers are kept nowhere.
 */

/** What a model can do. The module's catalog fills them when a connection's models are fetched; an administrator corrects them. */
/**
 * `streaming-transcription` is a transcription model that gives words while audio arrives (design/voice-input.md,
 * section 2); one without it answers at the end.
 */
export const modelCapabilities = ["chat", "tools", "structured-output", "images-in", "reasoning", "embedding", "transcription", "streaming-transcription", "live-voice", "live-interpretation", "speech", "translation", "image"] as const;
export type ModelCapability = (typeof modelCapabilities)[number];

/*
 * Whose cost a call is (AGP-073): a person's conversations with their Workspace Agent, the agent working on its own
 * (an inside agent's lines, `agentMeters`), the organization's agent (a service account in such a line), or a workspace
 * service a person, a program or a flow called. Outside agents bring their own models and appear only by the
 * workspace services they call, under their app. Every line counts against the organization's budget.
 */
export const modelMeters = [...agentMeters, "organizationAgent", "service", "replay"] as const;
export type ModelMeter = (typeof modelMeters)[number];

export interface UsagePlace { type: "rtc.call" | "chat.conversation"; id: string }

export interface ModelAllowanceLimit {
  id: ModelAllowance;
  limit: number;
  periodStart: number;
  periodEnd: number;
}
export interface ModelBudgetReservation {
  id: string; workspace: string; actor: string; meter: ModelMeter; month: number; at: number; expiresAt: number; estimateMicros: number;
  allowance?: ModelAllowance;
  place?: UsagePlace;
}
export interface ModelBudgetLimits { organization?: number; person?: number; line?: number; place?: number; replay?: number; allowance?: ModelAllowanceLimit }
export type ModelBudgetLimit = keyof ModelBudgetLimits;
export type ModelBudgetTotals = Record<"organization" | "person" | "line" | "place" | "replay", number>;

/** A model of a connection, as a use points at it. */
export interface ModelRef { connection: string; model: string }

export interface ConnectionLimits {
  /** Non-secret deployment route name, persisted alongside the connection's network limits. */
  route?: string;
  /** How many calls run at once, in one server. */
  concurrency: number;
  /** At most this many calls start in a minute, in one server. */
  requestsPerMinute?: number;
  /** How long one call may take. */
  timeoutMs: number;
}

/** The outcome of the last test of a connection, or of a call that found it out of order. */
export interface ConnectionHealth { at: number; ok: boolean; message?: string; models?: number }

/** One account with a provider, one relay, or one model server of the company's own. */
export interface ModelConnection {
  id: string;
  name: string;
  /** The preset it was made from: `openai`, `anthropic`, `google`, `openrouter`, `deepseek`, `qwen`, `openai-compatible`. */
  preset: string;
  /** Its address, where the preset has none or it differs from the preset's. */
  address?: string;
  /** The reference of its key, sealed among the workspace's secrets; never the key. */
  keyRef?: string;
  /** Where the provider keeps and processes the data, as an administrator says it. */
  region?: string;
  /** Runs on the company's own machines: data sent through it does not leave the company. */
  private: boolean;
  limits: ConnectionLimits;
  enabled: boolean;
  health?: ConnectionHealth;
  /** Raised by each change, which names the version it was read at. */
  version: number;
  createdAt: number;
  changedAt: number;
  changedBy: string;
}

/** A model a connection offers. */
export interface ModelEntry {
  /** The earliest time the provider accepts another call to this model. */
  restingUntil?: number;
  connection: string;
  /** Its id at the provider. */
  model: string;
  name: string;
  capabilities: ModelCapability[];
  /** The capabilities were set by an administrator, and a new fetch of the list leaves them. */
  corrected: boolean;
  contextLength?: number;
  /** In US dollars per million tokens, for the usage's estimated cost. */
  price?: { input: number; output: number };
  enabled: boolean;
}

/** The deployment's model for a kind of use: what a use that is not assigned takes. */
export interface KindDefault { kind: ModelKind; model: ModelRef; changedAt: number; changedBy: string }

/**
 * An organization's binding of one named model role (`ModelKind`) to a primary model and an optional
 * fallback model (Part R, R.2; decision 0078). Every use following that role resolves dynamically through it.
 */
export interface ModelRoleBinding {
  workspace: string;
  role: ModelKind;
  model?: ModelRef;
  fallback?: ModelRef;
  /** Optional reasoning effort level applied to uses following this role (migration 699). */
  reasoningEffort?: ReasoningEffort;
  version: number;
  updatedBy: string;
  updatedAt: number;
}

/** Aggregated usage totals for one declared use since a timestamp, for role spend and cost-delta previews (Part R, R.3). */
export interface UseUsageSummary {
  calls: number;
  costMicros: number;
  inputTokens: number;
  outputTokens: number;
}

/**
 * An organization's switch of one AI feature (decision 0054). A feature with no row is off: nothing is on until an
 * administrator turns it on and confirms its models, which are kept on its uses.
 */
export interface FeatureSetting {
  workspace: string;
  feature: string;
  enabled: boolean;
  /** The organization's administrators were told of it, or turned it on or off: it is no longer marked new. */
  noticed: boolean;
  /** Raised by each change, which names the version it was read at; 0 before the first. */
  version: number;
  changedAt: number;
  /** Who changed it last; `upgrade` for the step that kept on what an organization used (decision 0054, point 6). */
  changedBy: string;
}

/**
 * When the deployment first had a feature. Those it had when features were introduced are not news; one that came
 * later, with a module installed or an upgrade, is `announced` to every organization's administrators until noticed.
 */
export interface FeatureArrival { feature: string; arrivedAt: number; announced: boolean }

/**
 * An organization's choices for one use. A use with no row is on within its feature and holds no model: its feature
 * is turned on confirming either role-following (`followsRole: true`) or an explicit override (`model`).
 */
export interface UseSetting {
  workspace: string;
  use: string;
  enabled: boolean;
  /** When true, dynamically follows the organization's model role for this use's kind (Part R, decision 0078). */
  followsRole?: boolean;
  /** The model it is explicitly assigned when overriding its role, or none when following its role or unassigned. */
  model?: ModelRef;
  /** Tried in order when the model fails, is out of reach or rate-limited past the wait. */
  fallbacks: ModelRef[];
  /** Optional explanation recorded when an administrator explicitly overrides the role for this use. */
  overrideReason?: string;
  /** Actor id who set the explicit override. */
  overrideBy?: string;
  /** Timestamp when the explicit override was set. */
  overrideAt?: number;
  /** Optional per-use reasoning effort override for reasoning-capable models (migration 699). */
  reasoningEffort?: ReasoningEffort;
  version: number;
  changedAt: number;
  changedBy: string;
}

/** Meters that share a person's `models.budget.ownWorkMonthlyLimit` pool (AGH-031): own work, meeting hosting, and space managing. */
export const ownWorkPoolMeters = ["onItsOwn", "meetingHost", "spaceAgent"] as const;
export const linePoolMeters = (meter: ModelMeter): readonly ModelMeter[] =>
  (ownWorkPoolMeters as readonly string[]).includes(meter) ? ownWorkPoolMeters : [meter];

/** How one attempt at a call ended. */
export type UsageOutcome = "done" | "failed" | "rate_limited" | "timeout" | "waited" | "cancelled";

/** One attempt at a call, as usage keeps it: who, for what, through which model, at what cost and how it ended. */
export function checkedAudioSeconds(seconds: number | undefined): number | undefined {
  if (seconds !== undefined && (!Number.isFinite(seconds) || seconds < 0)) {
    throw new RangeError("Audio usage needs a finite, nonnegative duration in seconds.");
  }
  return seconds;
}

export interface UsageRecord {
  id: string;
  workspace: string;
  at: number;
  actor: Actor;
  module: string;
  use: string;
  connection: string;
  model: string;
  /**
   * `speak` is a text read aloud by a speech model (V5): its attempt, model and outcome, with no count of its own.
   * `draw` is one picture by an image model (GEN-010), counted as the call it is.
   */
  operation: "generate" | "embed" | "transcribe" | "translate" | "speak" | "draw";
  inputTokens?: number;
  outputTokens?: number;
  /** The seconds of audio heard, for speech: how speech is counted and priced. */
  audioSeconds?: number;
  /** The estimated cost, in millionths of a US dollar, from the model's price. */
  costMicros?: number;
  durationMs: number;
  outcome: UsageOutcome;
  /** Why it did not answer, in words. */
  detail?: string;
  /** The request the call was made in, to find it from a log. */
  requestId: string;
  /** Which of the use's models it was: 0 for the first, then its fallbacks. */
  attempt: number;
  /**
   * Whose cost it is (AGP-073): a person's conversations with their agent, the agent on its own, the organization's
   * agent, or a workspace service someone called. Fixed when the call is made, by its feature and its actor.
   */
  meter: ModelMeter;
  /** The meeting or Chat space this call was metered for under an appointment (AGH-031). */
  place?: UsagePlace;
  /** The outside app the call was made through, by the grant its person gave it: a workspace service it called. */
  app?: { id: string; name: string };
  /** The per-person AI allowance this call counted against, if any (BP19, GEN-013). */
  allowance?: ModelAllowance;
}

export interface UsageFilter {
  use?: string;
  outcome?: UsageOutcome;
  meter?: ModelMeter;
  placeType?: UsagePlace["type"];
  placeId?: string;
  /** An earlier time, or the row after which the next page starts. */
  before?: number | { at: number; id: string };
  limit: number;
}

export interface ModelsRepository {
  connections(): Promise<ModelConnection[]>;
  connection(id: string): Promise<ModelConnection | undefined>;
  putConnection(connection: ModelConnection): Promise<void>;
  /** Removes a connection with its models and the defaults that name them. */
  removeConnection(id: string): Promise<void>;
  /** The models of one connection, or of all, by connection and then by id. */
  models(connection?: string): Promise<ModelEntry[]>;
  putModel(model: ModelEntry): Promise<void>;
  /** Persist a provider pause without shortening a longer pause from another worker. */
  rest(ref: ModelRef, until: number): Promise<void>;
  resting(ref: ModelRef): Promise<number | undefined>;
  removeModel(connection: string, model: string): Promise<void>;
  defaults(): Promise<KindDefault[]>;
  putDefault(entry: KindDefault): Promise<void>;
  removeDefault(kind: ModelKind): Promise<void>;
  /** An organization's model role bindings (Part R, R.2). */
  roles(workspace: string): Promise<ModelRoleBinding[]>;
  role(workspace: string, role: ModelKind): Promise<ModelRoleBinding | undefined>;
  putRole(binding: ModelRoleBinding): Promise<void>;
  removeRole(workspace: string, role: ModelKind): Promise<void>;
  /** Organizations queued by migration 652 for one-time use-to-role reconciliation on startup (Part R, R.2). */
  pendingRoleMoves(): Promise<string[]>;
  roleMoved(workspace: string): Promise<void>;
  uses(workspace: string): Promise<UseSetting[]>;
  use(workspace: string, use: string): Promise<UseSetting | undefined>;
  putUse(setting: UseSetting): Promise<void>;
  addUsage(record: UsageRecord): Promise<void>;
  /** An organization's usage, newest first. */
  usage(workspace: string, filter: UsageFilter): Promise<UsageRecord[]>;
  /** The seconds of audio an organization had turned into text since a time: what its speech budget is held against. */
  audioSeconds(workspace: string, since: number): Promise<number>;
  /** How many calls of each use an organization made since a time, attempts that answered or not. */
  calls(workspace: string, since: number): Promise<Record<string, number>>;
  /** Aggregated call counts, cost and token usage per use since a time, for role spend and cost previews (Part R, R.3). */
  usageSummaryByUse(workspace: string, since: number): Promise<Record<string, UseUsageSummary>>;
  /** An organization's switches of its features, by feature id. */
  features(workspace: string): Promise<FeatureSetting[]>;
  feature(workspace: string, feature: string): Promise<FeatureSetting | undefined>;
  putFeature(setting: FeatureSetting): Promise<void>;
  /** The features the deployment has had, with when each came. */
  arrivals(): Promise<FeatureArrival[]>;
  putArrival(arrival: FeatureArrival): Promise<void>;
  /**
   * The organizations whose features were not introduced yet: those that existed when the step that brings features
   * was installed, as its migration wrote them down (decision 0054, point 6). An organization made later has none.
   */
  pendingMoves(): Promise<string[]>;
  /** The organization's features were introduced; it is no longer pending. */
  moved(workspace: string): Promise<void>;
  /**
   * The estimated cost, in millionths of a US dollar, of an organization's calls since a time, or of one person's
   * when `actor` names them: what its budgets are held against (A2).
   */
  spent(workspace: string, since: number, actor?: string, meter?: ModelMeter | readonly ModelMeter[], place?: UsagePlace): Promise<number>;
  /**
   * How many requests of an allowance one person has completed or currently holds in flight during [periodStart, periodEnd)
   * at `now` (BP19, GEN-013).
   */
  allowanceUsed(workspace: string, actor: string, allowance: ModelAllowance, periodStart: number, periodEnd: number, now: number): Promise<number>;
  reserveBudget(hold: ModelBudgetReservation, limits: ModelBudgetLimits): Promise<ModelBudgetLimit | undefined>;
  settleBudget(id: string, usage: UsageRecord): Promise<void>;
  /** The same, by meter: what each line cost since a time. A line with no call is left out. */
  spentByMeter(workspace: string, since: number): Promise<Partial<Record<ModelMeter, number>>>;
  atomically<T>(change: (store: ModelsRepository) => Promise<T>): Promise<T>;
}

export const MODELS_REPOSITORY = token<ModelsRepository>("models.repository", "where connections, models, uses and usage are kept");

/** Storage primitives used under one workspace/month transaction on every adapter. */
type BudgetPeriod = { workspace: string; at: number };
export interface ModelStore extends Omit<ModelsRepository, "reserveBudget" | "settleBudget" | "atomically"> {
  hold(period: BudgetPeriod, id: string): Promise<ModelBudgetReservation | undefined>;
  putHold(hold: ModelBudgetReservation): Promise<void>;
  totals(hold: ModelBudgetReservation): Promise<ModelBudgetTotals>;
  receipt(period: BudgetPeriod, id: string): Promise<UsageRecord | undefined>;
  charge(id: string, usage: UsageRecord): Promise<void>;
  removeHold(period: BudgetPeriod, id: string): Promise<void>;
  atomically<T>(parts: readonly string[], change: (store: ModelStore) => Promise<T>): Promise<T>;
}

function monthOf(at: number) {
  const date = new Date(at);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}
const part = (workspace: string, at: number) => JSON.stringify([workspace, monthOf(at)]);
const conflict = (text: string): never => { throw new WorkspaceError("conflict", text); };
const money = (value: number) => Number.isSafeInteger(value) && value >= 0;

/** Names the data protected by the PostgreSQL transaction, including usage written by older callers. */
export function modelBudgetPart(method: string, input: readonly unknown[]): string | undefined {
  if (["hold", "putHold", "totals", "receipt", "removeHold", "addUsage"].includes(method)) {
    const value = input[0] as ModelBudgetReservation | UsageRecord;
    return part(value.workspace, value.at);
  }
  if (method === "allowanceUsed") return part(input[0] as string, input[3] as number);
  // Other modules read the deployment defaults and workspace role bindings inside their own transactions.
  // Shared part locks keep concurrent readers from attempting to upgrade the models store's lock to exclusive.
  if (method === "defaults") return "deployment-defaults";
  if (method === "role") return `role:${input[0] as string}`;
  if (method === "charge") {
    const usage = input[1] as UsageRecord;
    return part(usage.workspace, usage.at);
  }
  return undefined;
}

export function modelsWithBudgets(store: ModelStore): ModelsRepository {
  return {
    ...store,
    atomically: change => store.atomically([], inside => change(modelsWithBudgets(inside))),
    addUsage: usage => store.atomically([part(usage.workspace, usage.at)], inside => inside.addUsage(usage)),
    async reserveBudget(hold, limits) {
      const allowance = limits.allowance;
      const badDollar = [limits.organization, limits.person, limits.line, limits.place, limits.replay].some(value => value !== undefined && !money(value));
      const badAllowance = allowance !== undefined && (!money(allowance.limit) || !Number.isSafeInteger(allowance.periodStart)
        || !Number.isSafeInteger(allowance.periodEnd) || allowance.periodEnd <= allowance.periodStart
        || hold.at < allowance.periodStart || hold.at >= allowance.periodEnd || hold.allowance !== allowance.id
        || monthOf(allowance.periodStart) !== hold.month);
      if (!hold.id || !money(hold.estimateMicros) || badDollar || badAllowance
        || !Number.isSafeInteger(hold.at) || hold.month !== monthOf(hold.at) || !Number.isSafeInteger(hold.expiresAt) || hold.expiresAt <= hold.at) {
        throw new WorkspaceError("invalid_input", "A model budget reservation needs a valid month, expiry and nonnegative integer costs.");
      }
      return store.atomically([part(hold.workspace, hold.at)], async inside => {
        const existing = await inside.hold(hold, hold.id);
        if (existing) {
          if (existing.workspace !== hold.workspace || existing.actor !== hold.actor || existing.meter !== hold.meter || existing.at !== hold.at
            || existing.month !== hold.month || existing.expiresAt !== hold.expiresAt || existing.estimateMicros !== hold.estimateMicros
            || existing.allowance !== hold.allowance
            || existing.place?.type !== hold.place?.type || existing.place?.id !== hold.place?.id) {
            conflict("This reservation identifier belongs to a different model attempt.");
          }
          return;
        }
        if (await inside.receipt(hold, hold.id)) conflict("This model attempt is already settled.");
        if (limits.organization !== undefined || limits.person !== undefined || limits.line !== undefined || limits.place !== undefined || limits.replay !== undefined) {
          const totals = await inside.totals(hold);
          for (const line of ["organization", "person", "line", "place", "replay"] as const) {
            const limit = limits[line];
            if (limit !== undefined && (totals[line] >= limit || hold.estimateMicros > limit - totals[line])) return line;
          }
        }
        if (allowance) {
          const used = await inside.allowanceUsed(hold.workspace, hold.actor, allowance.id, allowance.periodStart, allowance.periodEnd, hold.at);
          if (used >= allowance.limit) return "allowance";
        }
        await inside.putHold(hold);
      });
    },
    async settleBudget(id, usage) {
      checkedAudioSeconds(usage.audioSeconds);
      if (!money(usage.costMicros ?? 0)) throw new WorkspaceError("invalid_input", "A model charge needs a nonnegative integer cost.");
      await store.atomically([part(usage.workspace, usage.at)], async inside => {
        const existing = await inside.receipt(usage, id);
        if (existing) {
          if (existing.id !== usage.id || existing.workspace !== usage.workspace || existing.actor.id !== usage.actor.id
            || existing.meter !== usage.meter || existing.at !== usage.at || existing.costMicros !== usage.costMicros || existing.outcome !== usage.outcome
            || existing.allowance !== usage.allowance) {
            conflict("This reservation was already settled with a different usage record.");
          }
          return;
        }
        const hold = await inside.hold(usage, id);
        if (!hold || hold.workspace !== usage.workspace || hold.actor !== usage.actor.id || hold.meter !== usage.meter
          || hold.month !== monthOf(usage.at) || hold.allowance !== usage.allowance) {
          conflict("This usage record does not match the model reservation.");
        }
        await inside.charge(id, usage);
        await inside.removeHold(usage, id);
      });
    },
  };
}
