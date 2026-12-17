import { modelBatches, requestCost, textCost } from "@open-workspace/server-core/models";
import { refusalMessages } from "./refusals.ts";
import { randomUUID } from "node:crypto";
import { Ajv } from "ajv";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { readOggOpus } from "@open-workspace/core/ogg-opus";
import { joinTranscript, speechExcerpt } from "@open-workspace/core/voice";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import { appointmentMark, appointmentPlace } from "@open-workspace/server-core/agent-delegations";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import {
  spokenFormats, type FeatureTranslation, type AgentMeter, type DrawInput, type DrawnImage, type ImageShape, type ModelAllowance, type TranslateInput, type EmbedInput, type Embeddings, type GenerateInput, type GenerateResult,
  type ModelNeed, type ModelService, type ModelUseDeclaration, type ReasoningEffort, type ResolvedModelBinding, type SpeakInput, type SpeakStreamInput, type SpokenAudio, type SpokenStream, type TranscribeInput, type TranscriptResult, type TranscriptStream,
} from "@open-workspace/server-core/models";
import type { QueueDefinition, Tasks } from "@open-workspace/server-core/tasks";
import { allowanceDenied, allowanceRefused } from "./allowances.ts";
import { budgetRefused, createAttemptBudget, type AttemptBudget } from "./attempt-budget.ts";
import { serves } from "./catalog.ts";
import { recordingPcm, resampler, wavOf } from "./engines/audio.ts";
import { drawingEngineFor as sdkDrawing, type DrawingEngine } from "./engines/draw.ts";
import { bufferedSpeech, ENGINE_RATE, secondsOf, speechEngineFor as sdkSpeech, type SpeechEngine, type SpeechEvent } from "./engines/index.ts";
import { LIVE_MAX_SECONDS, MAX_SPEECH_CHARACTERS } from "./voice-settings.ts";
import { liveReply } from "./engines/live-reply.ts";
import { synthesisEngineFor as sdkSynthesis, type SynthesisEngine } from "./engines/speak.ts";
import type { ModelPolicy } from "./policy.ts";
import { presetOf } from "./presets.ts";
import { modelNetwork, type ModelNetwork } from "./network.ts";
import { failureOf, ProviderFailure, providerFor as sdkProvider, type Endpoint, type Provider } from "./providers/index.ts";
import { translateBatches, translateWith } from "./providers/translation.ts";
import type { ModelAllowanceLimit, ModelBudgetLimits, ModelConnection, ModelEntry, ModelMeter, ModelRef, ModelsRepository, UsageOutcome, UsagePlace, UsageRecord, UseSetting } from "./repository.ts";

/*
 * One call (docs/design/models.md, section 4). A use is served only while its feature is on for the caller's
 * organization (decision 0054), and is resolved to the model the organization confirmed for it and its fallbacks: a
 * kind's default is only what Admin proposes, never what a call takes. Each attempt waits its turn on its connection's queue (W14): the connection's
 * concurrency and rate, someone waiting before background work, a queue that rests while its service keeps failing.
 * When the provider rate-limits a model, the model is left alone for as long as it asked (`Retry-After`); a use waits
 * for it if that is within what it may wait, and otherwise goes on to its next model, as it does when a model fails or
 * times out. Every attempt is recorded as usage. Prompts and answers are kept nowhere.
 *
 * A call is a task of the connection's queue whose input names the call and nothing of what it asks: the prompt stays
 * in the memory of the server that asked, which waits for the answer. When the task's turn comes, the worker hands the
 * call its slot, and the call is made there and then. A task whose call this server does not hold (after a restart,
 * or taken by another server) fails at once, since nobody waits for its answer.
 *
 * Speech (docs/design/voice-input.md, section 4). A whole recording is a call like the others. A streaming session
 * holds its place on the connection's queue for as long as audio comes, so the connection's concurrency is respected,
 * and is told "busy" when none is free within seconds, rather than listening into a queue; once audio has reached a
 * model the session does not change to another. A model that only answers at the end takes the audio the session
 * kept in memory when it ends. Speech is counted as usage in seconds of audio; the audio is kept nowhere.
 *
 * Reading aloud (V5; section 7 there) is a call like the others, through a use of the kind `speech`: the text an
 * organization lets a voice read at once goes to the model, the audio comes back in memory, and the attempt is
 * recorded as usage with its outcome. Neither the text nor the audio is kept.
 *
 * A picture (BP19; GEN-010) is a call like the others, through a use of the kind `image`: the description goes to
 * the model, one picture comes back in memory, and the attempt is recorded as usage. Neither is kept here.
 */

/**
 * The longest description of a picture, in characters: what OpenAI's DALL·E 3 takes
 * (platform.openai.com/docs/api-reference/images/create), the shortest limit among its current image models.
 */
export const MAX_IMAGE_PROMPT = 4000;

/** A use as a module declared it, with the module. */
/** A use a loaded module declares, with the inside agent's line its feature is metered in, where it names one. */
export interface DeclaredUse { declaration: ModelUseDeclaration; module: string; meter?: AgentMeter }

/**
 * Whose cost a call is (AGP-073), from what the server set on the call's context and the use's declaration. A call an
 * inside agent makes, which its module names on the actor, is that agent's: the organization's agent for a service
 * account, else the agent on its own where its module says so, else its person's conversation. A call nobody's agent
 * makes takes the line its use's feature declares, the organization's agent again for a service account; anything
 * else is a workspace service, whoever asked: a person, a flow, an outside app.
 */
export function meterOf(use: Pick<DeclaredUse, "meter">, context: Pick<ExecutionContext, "actor">): ModelMeter {
  const place = appointmentPlace(context as ExecutionContext);
  if (place?.type === "rtc.call") return "meetingHost";
  if (place?.type === "chat.conversation") return "spaceAgent";
  if (use.meter === "meetingHost" || use.meter === "spaceAgent") return use.meter;
  const { actor } = context;
  if (actor.agent) return actor.kind === "service" ? "organizationAgent" : actor.agent.onItsOwn ? "onItsOwn" : "conversation";
  if (!use.meter) return "service";
  return actor.kind === "service" ? "organizationAgent" : use.meter;
}

export interface CallsOptions {
  network?: ModelNetwork;
  repository: ModelsRepository;
  secrets: SecretStore;
  tasks: Tasks;
  /** The uses the loaded modules declare, by id. */
  uses: ReadonlyMap<string, DeclaredUse>;
  /** Whether this server runs the queues; without it a call would wait for a worker that does not hold it. */
  runsQueues: boolean;
  /** How long an attempt may wait for its turn, Retry-After included, by priority. */
  waitMs?: { interactive: number; batch: number };
  /** How often a waiting call looks at its task, for a task that ended without being run. */
  pollMs?: number;
  /** How long a model is left alone after a 429 that says nothing of when to come back. */
  restMs?: number;
  providerFor?(endpoint: Endpoint): Provider;
  speechFor?(endpoint: Endpoint): SpeechEngine;
  synthesisFor?(endpoint: Endpoint): SynthesisEngine;
  drawingFor?(endpoint: Endpoint): DrawingEngine;
  /** What an organization set for reading aloud: the voice, and the most characters read at once. */
  reading?(context: ExecutionContext): Promise<{ voice?: string; maxCharacters: number }>;
  /** The longest live utterance of a call taken, in seconds (`models.live.maxSeconds`). */
  liveMaxSeconds?(): Promise<number>;
  /** What the organization allows of a call; without it, everything its uses name. */
  policy?: ModelPolicy;
  budgetLimits?(context: ExecutionContext, meter: ModelMeter, priority: "interactive" | "batch", place?: UsagePlace): Promise<ModelBudgetLimits | undefined>;
  /** Resolves an organization's per-person allowance limit and period bounds for one call (GEN-013). */
  allowanceLimit?(context: ExecutionContext, allowance: ModelAllowance, at: number): Promise<ModelAllowanceLimit>;
  /**
   * Why the use's feature does not serve the organization now: off, or not offered by the deployment (decision 0054).
   * Asked before anything else; without it, every use is served as far as its own switch and model allow.
   */
  feature?(use: DeclaredUse, context: ExecutionContext): Promise<string | undefined>;
  /** A translated feature name when the use itself only has an English label. */
  translation?(use: DeclaredUse, context: ExecutionContext): FeatureTranslation | undefined;
  /** How long a streaming session waits for its place on a connection's queue before it is told "busy". */
  streamWaitMs?: number;
  /**
   * The model a person chose for uses that let them (`personal`), and whether their organization lets people choose
   * now; without it the organization's choice holds for everyone (A2).
   */
  personal?(context: ExecutionContext): Promise<{ ref: ModelRef; refused?: string } | undefined>;
  /** Gradual model rollout override for one use and caller department (BP54). */
  rollout?(use: string, context: ExecutionContext): Promise<ModelRef | undefined>;
  /** Role-based, release-aware, and task/flow-step model resolution hook (Part R + Part M.7). */
  resolveBinding?(
    workspace: string,
    useId: string,
    context?: Pick<ExecutionContext, "workspace"> & Partial<ExecutionContext>,
    hints?: { taskId?: string; flowStepModel?: ModelRef },
  ): Promise<ResolvedModelBinding>;
  /** Automatic private call tracing hook (BP59 Part M.6). Caller context is used only to resolve department & content-capture opt-out; never persisted. */
  onCallTrace?(trace: {
    workspace: string;
    useId: string;
    app?: string;
    caller?: ExecutionContext;
    taskId?: string;
    processId?: string;
    stepName?: string;
    correlationId?: string;
    releaseId?: string;
    connectionId: string;
    modelId: string;
    latencyMs: number;
    tokensIn: number;
    tokensOut: number;
    costUsd: number;
    status: "done" | "failed" | "fallback_done" | "degraded_rules_only";
    fallbackUsed: boolean;
    promptText?: string;
    outputText?: string;
  }): Promise<void>;
  /** Triggered when a primary model candidate fails and a fallback candidate succeeds (BP59 Part L.3 specialist fallback capture — metadata only, never raw prompt/output). */
  onFallbackSucceeded?(fallback: {
    context: ExecutionContext;
    useId: string;
    taskId?: string;
    primaryModel: ModelRef;
    fallbackModel: ModelRef;
    reason: string;
  }): Promise<void>;
  /** Rules-only degradation notifier when primary and all fallbacks fail (BP59 Part M.8). */
  onProviderUnavailable?(context: ExecutionContext, useId: string, reason: string): Promise<void>;
  /** Automatic AI disclosure stamping & auditing for generated images and audio (BP65 Requirement W). */
  onMediaGenerated?(input: {
    workspace: string;
    useId: string;
    bytes: Uint8Array;
    mediaType: string;
    contentKind: "media" | "audio";
    locale?: string;
  }): Promise<{ bytes: Uint8Array; mediaType: string }>;
  /** Automatic privacy-safe AI disclosure auditing by modelUse for text generations (BP65 Requirement W). */
  onTextGenerated?(input: { workspace: string; useId: string }): Promise<void>;
  /** Where a call refused by the policy or the budget is recorded, with which of the two it was. */
  audit?: AuditRepository;
  now?(): number;
}

/** The queue of a connection, and the kind of task its calls are. */
export const queueOf = (connection: string) => `models.${connection}`;
export const kindOf = (connection: string) => `models.${connection}.call`;

interface Candidate { connection: ModelConnection; model: ModelEntry }
type Answered = GenerateResult | Embeddings | TranscriptResult | SpokenAudio | DrawnImage | string[];
type Attempted = { ok: true; result: Answered } | { ok: false; outcome: UsageOutcome; detail: string; retryAfterMs?: number; temporary?: boolean; invalidOutput?: boolean; providerStatus?: number; denied?: WorkspaceError; oversized?: boolean };
/** A recording on its way to an engine: PCM at the engines' rate, or a file as it was recorded. */
interface Recording { live?: boolean; pcm?: Uint8Array; file?: Uint8Array; recordedSeconds?: number; authorize?: () => Promise<void>; language?: string; hints?: string[] }
interface Call {
  operation: "generate" | "embed" | "transcribe" | "translate" | "speak" | "draw";
  use: DeclaredUse;
  context: ExecutionContext;
  priority: "interactive" | "batch";
  generate?: GenerateInput;
  embed?: EmbedInput;
  transcribe?: Recording;
  translate?: TranslateInput;
  /** What a voice reads: the excerpt, the voice, and whether the excerpt is the whole text. */
  speak?: { text: string; voice?: string; complete: boolean; authorize?: SpeakInput["authorize"] };
  /** What an image model draws or edits: the description, shape, and optional source image for subject isolation. */
  draw?: { prompt: string; shape: ImageShape; sourceImage?: { bytes: Uint8Array; mediaType: string }; mask?: Uint8Array; transparentBackground?: boolean; authorize?: DrawInput["authorize"] };
  /** The per-person AI allowance this call counts against, if any (BP19, GEN-013). */
  allowance?: ModelAllowance;
  /** Active AI configuration release that resolved this call (BP59 Part M.3/M.6). */
  releaseId?: string;
  /** Resolved AI task card id for trace attribution & specialist fallback tracking (BP59 Part M.7/L.3). */
  taskId?: string;
  /** Optional business process id/slug for trace attribution (BP59 Part M.6/M.7). */
  processId?: string;
  /** Optional step name for trace attribution (BP59 Part M.6/M.7). */
  stepName?: string;
  /** Optional explicit usage meter override (e.g. `"replay"` for Part M.4 sandbox replay calls). */
  meterOverride?: ModelMeter;
  /** Effective reasoning effort resolved from caller input, per-use setting, or model role binding. */
  reasoningEffort?: ReasoningEffort;
  selected?: (candidate: Candidate) => void;
  /** Text has reached the caller: the call can no longer fall back. */
  delivered: boolean;
  dispatched?: boolean;
  signal?: AbortSignal;
}

/** The audit log's name for a call of a model refused before it was queued (A2). */
export const CALL_AUDIT = "models.call";
const nameOf = (use: DeclaredUse) => `${use.declaration.label} (${use.declaration.id})`;
function budgetDenied(error: unknown): error is WorkspaceError {
  if (!(error instanceof WorkspaceError) || error.code !== "rate_limited") return false;
  const detail = error.toBody().detail;
  return typeof detail === "object" && detail.state === "budget";
}
const same = (left: ModelRef | undefined, right: ModelRef | undefined) => Boolean(left && right && left.connection === right.connection && left.model === right.model);

/** Extracts a numeric `confidence` field from a structured generate output or JSON text for Part M.7 `minConfidence` checks. */
function extractConfidence(result: GenerateResult): number | undefined {
  const read = (value: unknown): number | undefined => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const raw = (value as Record<string, unknown>).confidence;
    return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
  };
  const fromOutput = read(result.output);
  if (fromOutput !== undefined) return fromOutput;
  const trimmed = result.text.trim();
  if (trimmed.startsWith("{")) {
    try {
      return read(JSON.parse(trimmed));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Whether this call needs what the use did not declare: tools offered, a schema asked for, an image sent. */
function needsOf(input: GenerateInput | undefined): ModelNeed[] {
  if (!input) return [];
  const needs: ModelNeed[] = [];
  if (input.tools?.length) needs.push("tools");
  if (input.output) needs.push("structured-output");
  if (input.messages.some((message) => typeof message.content !== "string" && message.content.some((part) => part.type === "image"))) needs.push("images-in");
  return needs;
}

/**
 * Why a use cannot be called now, as the refusal's `detail.state` says it: turned off, no model, the policy leaves
 * none, the budget is used up, nothing free or reachable.
 */
export type Refused = "off" | "no_engine" | "policy" | "budget" | "unavailable" | "unsupported";

/** One streaming session of speech recognition: audio in, text out, on one model. */
export interface SpeechSession {
  connection: ModelConnection;
  model: ModelEntry;
  /** Whether words come while audio arrives; without it the text comes after `end`. */
  partials: boolean;
  signal: AbortSignal;
  /** The longest the session may last before its connection's queue ends it. */
  timeoutMs: number;
  /** PCM, 16-bit, mono, at 16 kHz. */
  write(pcm: Uint8Array): void;
  /** No more audio: the last finals follow, then `events` ends. */
  end(): void;
  events: AsyncIterable<SpeechEvent>;
  /** Records the session as usage and gives its place back. Once. */
  close(outcome: UsageOutcome, seconds: number, detail?: string): Promise<void>;
}

export interface Calls {
  service: ModelService;
  recording(input: TranscribeInput, context: ExecutionContext, maxSeconds: number, selected: (candidate: Candidate) => void): Promise<TranscriptResult>;
  /** Check a proposal before the feature is enabled, without spending a budget or calling the provider. */
  proposalIssue(use: DeclaredUse, ref: ModelRef, context: ExecutionContext): Promise<string | undefined>;
  /** The models a use would try for this caller, or why none: thrown as the refusal a call would get. */
  ready(use: string, context: ExecutionContext): Promise<{ partials: boolean }>;
  /** Opens a streaming session of the use on the first of its models with a free place. */
  speech(use: string, context: ExecutionContext, input: { language?: string; hints?: string[]; signal: AbortSignal }): Promise<SpeechSession>;
  /** Defines the queue of a connection, or follows a change of its limits. */
  queue(connection: ModelConnection): void;
  /** The models a use would try now for an organization, in order. */
  candidates(use: string, workspace: string): Promise<ModelRef[]>;
  /** The models a call of the use would try now for this caller, in order, their own model first where it applies, and why it does not where not. */
  serving(use: string, context: ExecutionContext): Promise<{ list: ModelRef[]; notice?: string }>;
  /** Evaluates one explicitly chosen model ref through policy, residency, budget, metering, and error sanitization (BP54/M.4). */
  evaluateModel(ref: ModelRef, input: GenerateInput, context: ExecutionContext, evalOptions?: { meter?: ModelMeter }): Promise<GenerateResult>;
  /** Until when this server leaves a model alone, if it does. */
  resting(model: ModelEntry): number | undefined;
}

const configuredModelInflight = new WeakMap<object, Promise<boolean>>();

/**
 * Whether the workspace has at least one enabled model connection with at least one enabled model.
 * Makes zero provider calls and never throws when empty (BP70 / Part P.3).
 * Coalesces concurrent in-flight checks on the same repository (e.g. during a full capability
 * catalog sweep) without retaining any cached result once settled.
 */
export function hasConfiguredModel(
  repository: Pick<ModelsRepository, "connections" | "models">,
  _workspace?: string,
): Promise<boolean> {
  const existing = configuredModelInflight.get(repository);
  if (existing) return existing;
  const pending = Promise.all([
    repository.connections(),
    repository.models(),
  ]).then(([connections, models]) => {
    const enabledConnections = new Set(connections.filter((entry) => entry.enabled).map((entry) => entry.id));
    if (enabledConnections.size === 0) return false;
    return models.some((entry) => entry.enabled && enabledConnections.has(entry.connection));
  }).finally(() => {
    if (configuredModelInflight.get(repository) === pending) {
      configuredModelInflight.delete(repository);
    }
  });
  configuredModelInflight.set(repository, pending);
  return pending;
}

export function createCalls(options: CallsOptions): Calls {
  const { repository, secrets, tasks, uses } = options;
  const network = options.network ?? modelNetwork();
  const now = options.now ?? Date.now;
  const waitMs = options.waitMs ?? { interactive: 30_000, batch: 10 * 60_000 };
  const pollMs = options.pollMs ?? 250;
  const restMs = options.restMs ?? 5_000;
  const providerFor = options.providerFor ?? sdkProvider;
  const speechFor = options.speechFor ?? sdkSpeech;
  const synthesisFor = options.synthesisFor ?? sdkSynthesis;
  const drawingFor = options.drawingFor ?? sdkDrawing;
  const streamWaitMs = options.streamWaitMs ?? 3_000;
  const ajv = new Ajv({ allErrors: true, allowUnionTypes: true, strict: false });
  const queues = new Map<string, QueueDefinition>();
  /** The calls this server waits for, by the id their task carries. */
  const waiting = new Map<string, (signal: AbortSignal) => Promise<unknown>>();

  function queue(connection: ModelConnection) {
    const limits = { concurrency: Math.max(1, connection.limits.concurrency), perMinute: connection.limits.requestsPerMinute, timeoutMs: connection.limits.timeoutMs };
    const known = queues.get(connection.id);
    // The queues read a definition at each pass, so a change of a connection's limits holds from the next one.
    if (known) { Object.assign(known, limits, { organizationShare: Math.max(1, Math.ceil(limits.concurrency / 2)) }); return; }
    const definition: QueueDefinition = {
      name: queueOf(connection.id), ...limits, maxWaiting: 10_000, maxWaitingPerOrganization: 1_000,
      organizationShare: Math.max(1, Math.ceil(limits.concurrency / 2)), breaker: { failures: 5, cooldownMs: 30_000 },
    };
    tasks.defineQueue(definition);
    tasks.define({
      kind: kindOf(connection.id), queue: definition.name, maxAttempts: 1,
      description: `Calls a model of the connection ${connection.name}, for a module that waits for the answer.`,
      run: async (input: { call: string }, { signal }) => {
        const call = waiting.get(input.call);
        if (!call) throw new WorkspaceError("not_found", "Nobody waits for this call any more: the server that asked for it started again, or another server took it.");
        return call(signal);
      },
    });
    queues.set(connection.id, definition);
  }

  async function candidateOf(ref: ModelRef, kind: ModelUseDeclaration["kind"], wanted: ModelNeed[]): Promise<Candidate | undefined> {
    const connection = await repository.connection(ref.connection);
    const model = (await repository.models(ref.connection)).find((entry) => entry.model === ref.model);
    return connection?.enabled && model?.enabled && serves(model, kind, wanted) ? { connection, model } : undefined;
  }

  /**
   * The person's own model for a use that lets them choose, when it can serve this call: allowed by their
   * organization, on, able to do what the use needs, and not kept from the data by the policy. Otherwise why not, in
   * words the person is told beside the organization's answer (AI-06).
   */
  async function personalOf(use: DeclaredUse, context: ExecutionContext, wanted: ModelNeed[]): Promise<{ candidate?: Candidate; notice?: string } > {
    if (!use.declaration.personal || !options.personal || !context.actor) return {};
    const chosen = await options.personal(context);
    if (!chosen) return {};
    const model = (await repository.models(chosen.ref.connection)).find((entry) => entry.model === chosen.ref.model);
    const name = model?.name ?? chosen.ref.model;
    const instead = (why: string) => ({ notice: `Your own model, ${name}, ${why} Your organization's model answers instead.` });
    if (chosen.refused) return instead(chosen.refused);
    const candidate = await candidateOf(chosen.ref, use.declaration.kind, wanted);
    if (!candidate) return instead(model ? "is turned off or cannot do what this needs." : "is no longer offered.");
    const refused = await options.policy?.refuses(candidate, use.declaration, context);
    if (refused) return instead(`cannot be used: ${refused}`);
    return { candidate };
  }

  async function resolve(
    id: string,
    context: Pick<ExecutionContext, "workspace"> & Partial<ExecutionContext>,
    needs: ModelNeed[] = [],
    hints?: { taskId?: string; flowStepModel?: ModelRef },
  ) {
    const use = uses.get(id);
    if (!use) throw new WorkspaceError("not_found", `No module declares the use ${id}.`);
    const { kind } = use.declaration;
    const setting = await repository.use(context.workspace, id);
    // Role-based, release-aware, and task/flow-step resolution when wired (Part R + Part M.7); otherwise the use's confirmed model.
    let primary = setting?.model;
    let fallbacks = setting?.fallbacks ?? [];
    let bindingSource: ResolvedModelBinding["source"] = primary ? "use_override" : "none";
    let releaseId: string | undefined;
    let resolvedTaskId: string | undefined;
    let minConfidence: number | undefined;
    let constraintReason: string | undefined;
    let reasoningEffort: ReasoningEffort | undefined = setting?.reasoningEffort;
    if (options.resolveBinding) {
      const bound = await options.resolveBinding(context.workspace, id, context, hints);
      primary = bound.primary;
      fallbacks = bound.fallbacks;
      bindingSource = bound.source;
      releaseId = bound.releaseId;
      resolvedTaskId = bound.taskId;
      minConfidence = bound.minConfidence;
      constraintReason = bound.constraintReason;
      reasoningEffort = bound.reasoningEffort ?? setting?.reasoningEffort;
    } else if (!reasoningEffort) {
      reasoningEffort = (await repository.role(context.workspace, kind))?.reasoningEffort;
    }
    const wanted = [...use.declaration.needs ?? [], ...needs];
    const explicitBinding = bindingSource === "flow_step" || bindingSource === "task_override";
    // A person's own choice goes first for ordinary uses (never overriding explicit flow-step/task bindings);
    // then any active BP54 rollout when no Part R/M release or explicit override applies; then the resolved model and fallbacks.
    const own = context.actor && !explicitBinding ? await personalOf(use, context as ExecutionContext, wanted) : {};
    const mine = own.candidate ? { connection: own.candidate.connection.id, model: own.candidate.model.model } : undefined;
    const rolledOut = context.actor && options.rollout && !explicitBinding && bindingSource !== "release_use" && bindingSource !== "release_role"
      ? await options.rollout(id, context as ExecutionContext).catch(() => undefined)
      : undefined;
    const refs = [mine, rolledOut, primary, ...fallbacks].filter((ref, index, all): ref is ModelRef => Boolean(ref) && all.findIndex((other) => same(other, ref)) === index);
    const list: Candidate[] = [];
    for (const ref of refs) {
      const candidate = await candidateOf(ref, kind, wanted);
      if (candidate) list.push(candidate);
    }
    return {
      use, setting, list,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(releaseId ? { releaseId } : {}),
      ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
      ...(minConfidence !== undefined ? { minConfidence } : {}),
      ...(constraintReason ? { constraintReason } : {}),
      ...(own.notice ? { notice: own.notice } : {}),
    };
  }

  async function unavailable(context: ExecutionContext, use: DeclaredUse, setting: UseSetting | undefined, found: number, durable = false): Promise<Availability | undefined> {
    const disabled = setting && !setting.enabled;
    if (!disabled && found && (options.runsQueues || durable)) return undefined;
    const t = await refusalMessages(context);
    const translation = options.translation?.(use, context);
    const name = translation?.name ?? use.declaration.label;
    if (disabled) return { state: "not_enabled", reason: t("models.feature.off", { name }) };
    if (!found) return { state: "not_configured", reason: translation?.noModel ?? t("models.feature.noModel", { name }) };
    return { state: "unavailable", reason: t("models.feature.queues") };
  }

  const refusedAs: Record<string, Refused> = { not_enabled: "off", not_configured: "no_engine", unavailable: "unavailable", unsupported: "unsupported" };
  /**
   * The models a call of the use may try for this caller, in order: those the use names that are on and can serve it,
   * less those the organization's policy keeps the data from. Throws the refusal a call gets when there is none, or
   * the budget is used up, with which of the reasons it is as its `detail.state`.
   */
  async function admitted(
    id: string,
    context: ExecutionContext,
    needs: ModelNeed[] = [],
    how: { priority?: "interactive" | "batch"; check?: boolean; asking?: boolean; durable?: boolean; allowance?: ModelAllowance; hints?: { taskId?: string; flowStepModel?: ModelRef } } = {},
  ) {
    const { use, setting, list, notice, reasoningEffort, releaseId, taskId, minConfidence, constraintReason } = await resolve(id, context, needs, how.hints);
    // The feature's switch first (A6, decision 0054), then the use's own, then task constraints, then the policy for every model it could try (A2).
    const off = await options.feature?.(use, context);
    if (off) throw new WorkspaceError("not_enabled", off, { detail: { state: "off" } });
    if (!list.length && constraintReason) {
      if (how.check) await refusal(context, use, "forbidden", "policy");
      throw new WorkspaceError("forbidden", `${use.declaration.label} is not available: ${constraintReason}`, { detail: { state: "policy" } });
    }
    const refused = await unavailable(context, use, setting, list.length, how.durable);
    if (refused) throw new WorkspaceError(refused.state === "ready" ? "internal" : refused.state, refused.reason!, { detail: { state: refusedAs[refused.state] ?? "unavailable" } });
    const notices = notice ? [notice] : [];
    if (!options.policy) {
      if (use.declaration.privateConnectionSetting) throw new WorkspaceError("forbidden", "This use needs its organization model policy.");
      return {
        use, list, notices, kept: [] as string[],
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(releaseId ? { releaseId } : {}),
        ...(taskId ? { taskId } : {}),
        ...(minConfidence !== undefined ? { minConfidence } : {}),
      };
    }
    const allowed: Candidate[] = [];
    const kept: string[] = [];
    let last = "";
    for (const candidate of list) {
      const reason = await options.policy.refuses(candidate, use.declaration, context, { check: how.check });
      if (reason) { last = reason; kept.push(`${candidate.model.name} was not asked: ${reason}`); } else allowed.push(candidate);
    }
    if (!allowed.length) {
      if (how.check) await refusal(context, use, "forbidden", "policy");
      throw new WorkspaceError("forbidden", `${use.declaration.label} is not available: ${last}`, { detail: { state: "policy" } });
    }
    const meter = meterOf(use, context);
    const atPlace = appointmentPlace(context);
    const spent = await options.policy.spent(use.declaration, context, how.priority, meter, atPlace);
    // Whether the budget holds depends on how a call is made, batch or interactive: asked without a call, the use
    // stays offered and says where the budget stands; the call itself is refused, and recorded.
    if (spent && how.asking) notices.push(spent);
    else if (spent) {
      if (how.check) await refusal(context, use, "rate_limited", "budget");
      throw budgetRefused(`${use.declaration.label} is not available: ${spent}`, false);
    }
    const warning = await options.policy.warns?.(use.declaration, context, how.priority, meter, atPlace);
    if (warning) notices.push(warning);
    if (!how.asking && how.allowance && options.allowanceLimit) {
      const at = now();
      const lim = await options.allowanceLimit(context, how.allowance, at);
      const used = await repository.allowanceUsed(context.workspace, context.actor.id, lim.id, lim.periodStart, lim.periodEnd, at);
      if (used >= lim.limit) {
        if (how.check) await refusal(context, use, "rate_limited", "allowance");
        throw allowanceRefused(lim.id, lim.limit, used, at, false);
      }
    }
    return {
      use, list: allowed, notices, kept,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(releaseId ? { releaseId } : {}),
      ...(taskId ? { taskId } : {}),
      ...(minConfidence !== undefined ? { minConfidence } : {}),
    };
  }

  /** A call the policy, budget or allowance refused, in the audit log beside the capability that asked: which use, and why. */
  async function refusal(context: ExecutionContext, use: DeclaredUse, outcome: "forbidden" | "rate_limited", why: "policy" | "budget" | "allowance", meterOverride?: ModelMeter) {
    if (!options.audit) return;
    const atPlace = appointmentPlace(context);
    await options.audit.add({
      id: randomUUID(), workspace: context.workspace, at: now(), actor: context.actor, channel: context.channel, capability: CALL_AUDIT, outcome,
      requestId: context.requestId, ...(context.correlationId ? { correlationId: context.correlationId } : {}), ...(context.taskId ? { taskId: context.taskId } : {}),
      ...(context.delegation ? { delegation: context.delegation } : {}),
      operation: { service: "models", use: use.declaration.id, ending: why, meter: meterOverride ?? meterOf(use, context), ...(atPlace ? { place: atPlace } : {}) },
    // The call is refused either way; a record that cannot be written does not let it through.
    }).catch(() => undefined);
  }

  async function record(call: Pick<Call, "context" | "use" | "operation" | "allowance" | "releaseId" | "taskId" | "processId" | "stepName" | "meterOverride" | "generate">, candidate: Candidate, attempt: number, started: number, outcome: UsageOutcome, detail?: string,
    tokens: { inputTokens?: number; outputTokens?: number; audioSeconds?: number } = {}, budget?: AttemptBudget, unbilled = false, outputText?: string) {
    const { connection, model } = candidate;
    const atPlace = appointmentPlace(call.context);
    const entry: UsageRecord = {
      id: randomUUID(), workspace: call.context.workspace, at: started, actor: call.context.actor, module: call.use.module, use: call.use.declaration.id,
      connection: connection.id, model: model.model, operation: call.operation, durationMs: Math.max(0, now() - started), outcome, requestId: call.context.requestId, attempt,
      meter: call.meterOverride ?? meterOf(call.use, call.context), ...(atPlace ? { place: atPlace } : {}), ...(call.context.delegation ? { app: { id: call.context.delegation.client, name: call.context.delegation.name } } : {}),
      ...(call.allowance ? { allowance: call.allowance } : {}),
      ...(tokens.inputTokens !== undefined ? { inputTokens: tokens.inputTokens } : {}), ...(tokens.outputTokens !== undefined ? { outputTokens: tokens.outputTokens } : {}),
      ...(tokens.audioSeconds !== undefined ? { audioSeconds: Math.round(tokens.audioSeconds * 100) / 100 } : {}), ...(detail ? { detail: call.operation === "transcribe" || call.operation === "translate" ? outcome : detail } : {}),
    };
    if (model.price && (tokens.inputTokens !== undefined || tokens.outputTokens !== undefined)) {
      entry.costMicros = Math.round((tokens.inputTokens ?? 0) * model.price.input + (tokens.outputTokens ?? 0) * model.price.output);
    }
    // The call happened either way: a record that cannot be written does not undo it.
    await (budget ? budget.settle(entry, unbilled) : repository.addUsage(entry)).catch(() => undefined);
    if (options.onCallTrace) {
      const promptMsg = call.generate?.messages.findLast((m) => m.role === "user");
      const promptText = promptMsg
        ? (typeof promptMsg.content === "string" ? promptMsg.content : promptMsg.content.map((p) => (p.type === "text" ? p.text : "")).join(" "))
        : undefined;
      const traceTaskId = call.generate?.taskId ?? call.taskId ?? call.context.taskId;
      const traceProcessId = call.generate?.processId ?? call.processId;
      const traceStepName = call.generate?.stepName ?? call.stepName;
      await options.onCallTrace({
        workspace: call.context.workspace,
        useId: call.use.declaration.id,
        app: call.use.module,
        caller: call.context,
        ...(traceTaskId ? { taskId: traceTaskId } : {}),
        ...(traceProcessId ? { processId: traceProcessId } : {}),
        ...(traceStepName ? { stepName: traceStepName } : {}),
        ...(call.context.correlationId ? { correlationId: call.context.correlationId } : {}),
        ...(call.releaseId ? { releaseId: call.releaseId } : {}),
        connectionId: connection.id,
        modelId: model.model,
        latencyMs: entry.durationMs,
        tokensIn: tokens.inputTokens ?? 0,
        tokensOut: tokens.outputTokens ?? 0,
        costUsd: (entry.costMicros ?? 0) / 1_000_000,
        status: outcome === "done" ? (attempt > 0 ? "fallback_done" : "done") : "failed",
        fallbackUsed: attempt > 0,
        ...(promptText ? { promptText } : {}),
        ...(outputText ? { outputText } : {}),
      }).catch(() => undefined);
    }
  }

  async function budgetFor(call: Pick<Call, "context" | "use" | "priority" | "allowance" | "meterOverride">, model: ModelEntry, at: number, onDispatch?: () => void) {
    const meter = call.meterOverride ?? meterOf(call.use, call.context);
    const atPlace = appointmentPlace(call.context);
    const dollarLimits = await options.budgetLimits?.(call.context, meter, call.priority, atPlace);
    const allowanceLimit = call.allowance ? await options.allowanceLimit?.(call.context, call.allowance, at) : undefined;
    const limits: ModelBudgetLimits | undefined = dollarLimits || allowanceLimit
      ? { ...dollarLimits, ...(allowanceLimit ? { allowance: allowanceLimit } : {}) }
      : undefined;
    return limits && createAttemptBudget(repository, call.context, meter, model, limits, at, onDispatch, atPlace);
  }

  /** Makes the call on the provider, in the slot the queue gave it. */
  // A queued prompt or microphone may outlive an administrator's edit. Health
  // checks also bump the version, so compare only the actual routing decisions.
  async function checkConnection(connection: ModelConnection) {
    const current = await repository.connection(connection.id);
    if (!current?.enabled || current.address !== connection.address || current.preset !== connection.preset
      || current.keyRef !== connection.keyRef || current.private !== connection.private || current.region !== connection.region
      || current.limits.route !== connection.limits.route) {
      throw new WorkspaceError("conflict", "The model connection changed before dispatch. Try again.");
    }
  }

  async function make(call: Call, candidate: Candidate, attempt: number, slot: AbortSignal): Promise<Attempted> {
    const started = now();
    // Source permissions and connection classification can change while the request waits in the queue.
    if (call.embed?.authorize || call.use.declaration.privateConnectionSetting) {
      try {
        await call.embed?.authorize?.();
        if (call.use.declaration.privateConnectionSetting) {
          const { list } = await admitted(call.use.declaration.id, call.context);
          const current = list.find(entry => entry.connection.id === candidate.connection.id && entry.model.model === candidate.model.model);
          if (!current) {
            const detail = "This connection is no longer allowed for the use.";
            await record(call, candidate, attempt, started, "cancelled", detail);
            return { ok: false, outcome: "failed", detail };
          }
          candidate = current;
        }
      } catch {
        const detail = "The source or its model policy no longer permits this call.";
        await record(call, candidate, attempt, started, "cancelled", detail);
        return { ok: false, outcome: "cancelled", detail };
      }
    }
    // The policy may have changed while the call waited: asked again where the call is made, and a refusal recorded.
    if (options.policy) {
      const reason = await options.policy.refuses(candidate, call.use.declaration, call.context, { check: true });
      if (reason) {
        const detail = `Not asked: ${reason}`;
        await record(call, candidate, attempt, started, "cancelled", detail);
        return { ok: false, outcome: "cancelled", detail };
      }
    }
    const { connection, model } = candidate;
    const until = await repository.resting(model);
    if (until && until > started) {
      const detail = `Not asked: the provider asked to be left alone until ${new Date(until).toISOString()}.`;
      await record(call, candidate, attempt, started, "rate_limited", detail);
      return { ok: false, outcome: "rate_limited", detail, retryAfterMs: until - started };
    }
    const preset = presetOf(connection.preset);
    const address = connection.address ?? preset?.address;
    if (!preset || !address) {
      const detail = `The connection ${connection.name} has no address.`;
      await record(call, candidate, attempt, started, "failed", detail);
      return { ok: false, outcome: "failed", detail };
    }
    const signal = call.signal ? AbortSignal.any([slot, call.signal]) : slot;
    const authorizeSource = call.generate?.authorize ?? call.translate?.authorize ?? call.transcribe?.authorize ?? call.speak?.authorize ?? call.draw?.authorize;
    if (authorizeSource) {
      try { await authorizeSource(); }
      catch (error) {
        const denied = error instanceof WorkspaceError ? error : new WorkspaceError("forbidden", "Source access could not be confirmed.");
        return { ok: false, outcome: "cancelled", detail: "The operation stopped before contacting the provider.", denied };
      }
    }
    await checkConnection(connection);
    const key = connection.keyRef ? await secrets.read(connection.keyRef) : undefined;
    const endpoint: Endpoint = { transport: await network.transport(connection, address), preset: preset.id, family: preset.family, address, ...(key ? { key } : {}) };
    const base = providerFor(endpoint);
    const budget = await budgetFor(call, model, started, () => { call.dispatched = true; });
    const provider = budget ? budget.provider(base) : base;
    const finish = (outcome: UsageOutcome, detail?: string, tokens?: { inputTokens?: number; outputTokens?: number; audioSeconds?: number }, unbilled = false, outputText?: string) =>
      record(call, candidate, attempt, started, outcome, detail, tokens, budget, unbilled, outputText);
    try {
      if (!budget) call.dispatched = true;
      else if (call.operation === "transcribe" || call.operation === "speak" || call.operation === "draw" || (call.operation === "translate" && endpoint.family === "deepl")) await budget.reserveUnmetered();
      if (call.operation === "translate") {
        const answer = await translateWith(endpoint, provider, model.model, call.translate!, signal);
        await finish("done", undefined, answer.usage);
        return { ok: true, result: answer.texts };
      }
      if (call.operation === "transcribe") {
        const input = call.transcribe!;
        call.selected?.(candidate);
        const answer = await speechFor(endpoint).transcribe({
          model: model.model, signal, ...(input.pcm ? { pcm: input.pcm } : { file: input.file!, live: input.live }),
          ...(input.language ? { language: input.language } : {}), ...(input.hints?.length ? { hints: input.hints } : {}),
        });
        const seconds = input.pcm ? secondsOf(input.pcm.byteLength, ENGINE_RATE) : input.recordedSeconds ?? answer.seconds;
        await finish("done", undefined, seconds !== undefined ? { audioSeconds: seconds } : {});
        return { ok: true, result: { text: answer.text, ...(input.file && answer.segments?.length ? { segments: answer.segments } : {}), ...(answer.language ? { language: answer.language } : {}), ...(seconds !== undefined ? { seconds } : {}) } };
      }
      if (call.operation === "speak") {
        const { text, voice, complete } = call.speak!;
        const answer = await synthesisFor(endpoint).speak({ model: model.model, text, voice, signal });
        if (!answer.bytes.byteLength) throw new ProviderFailure("failed", "The provider answered without audio.");
        await finish("done");
        return { ok: true, result: { bytes: answer.bytes, mediaType: answer.mediaType, characters: text.length, complete } };
      }
      if (call.operation === "draw") {
        const { prompt, shape, sourceImage, mask, transparentBackground } = call.draw!;
        const answer = await drawingFor(endpoint).draw({
          model: model.model, prompt, shape, signal,
          ...(sourceImage ? { sourceImage } : {}),
          ...(mask ? { mask } : {}),
          ...(transparentBackground ? { transparentBackground } : {}),
        });
        if (!answer.bytes.byteLength) throw new ProviderFailure("failed", "The provider answered without a picture.");
        await finish("done");
        return { ok: true, result: { bytes: answer.bytes, mediaType: answer.mediaType } };
      }
      if (call.operation === "embed") {
        const answer = await provider.embed(model.model, call.embed!.values, signal);
        await finish("done", undefined, { inputTokens: answer.inputTokens });
        return { ok: true, result: { embeddings: answer.embeddings, ...(call.embed!.includeSource ? { source: { connection: connection.id, model: model.model } } : {}), usage: { inputTokens: answer.inputTokens } } };
      }
      const input = call.generate!;
      const reasoningEffort = input.reasoningEffort ?? call.reasoningEffort;
      const answer = await provider.generate(model.model, {
        ...(call.use.declaration.id === "copilot.callHost" ? { preferLowLatency: true } : {}),
        messages: input.messages, ...(input.tools ? { tools: input.tools } : {}), ...(input.output ? { output: input.output } : {}),
        maxOutputTokens: input.maxOutputTokens ?? Math.min(4096, Math.floor((model.contextLength ?? 16_384) / 4)), ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(input.onText ? { onText: (delta: string) => { call.delivered = true; input.onText!(delta); } } : {}),
      }, signal);
      if (input.output) {
        const check = ajv.compile(input.output);
        if (!check(answer.output)) {
          const detail = `The answer does not fit the schema asked for: ${ajv.errorsText(check.errors)}.`;
          await finish("failed", detail, answer.usage);
          return { ok: false, outcome: "failed", detail, invalidOutput: answer.finish === "stop" };
        }
      }
      await finish("done", undefined, answer.usage, false, answer.text);
      return { ok: true, result: { ...answer, source: { connection: connection.id, model: model.model, provider: connection.preset } } };
    } catch (error) {
      if (budgetDenied(error) || allowanceDenied(error)) return { ok: false, outcome: "rate_limited", detail: error.message, denied: error };
      const failure = failureOf(error, signal);
      if (failure.kind === "rate_limited") {
        const at = now();
        // Provider extensions may give fractional milliseconds; the stored deadline is an integer timestamp.
        const until = Math.min(8_640_000_000_000_000, at + Math.max(0, Math.ceil(failure.retryAfterMs ?? restMs)));
        const after = until - at;
        await repository.rest(model, until);
        const detail = `${failure.message} It asked to wait ${Math.ceil(after / 1000)} s.`;
        await finish("rate_limited", detail, failure.usage, true);
        return { ok: false, outcome: "rate_limited", detail, retryAfterMs: after };
      }
      if (failure.kind === "aborted") {
        const stopped = call.signal?.aborted;
        const detail = stopped ? "The caller stopped the call." : `It took longer than ${Math.round(connection.limits.timeoutMs / 1000)} s.`;
        await finish(stopped ? "cancelled" : "timeout", detail);
        return { ok: false, outcome: stopped ? "cancelled" : "timeout", detail, temporary: !stopped };
      }
      await finish("failed", failure.message, failure.usage, failure.kind === "refused");
      return { ok: false, outcome: "failed", detail: failure.message, providerStatus: failure.status, temporary: failure.temporary, invalidOutput: failure.kind === "invalid_output" };
    }
  }

  /** One attempt: waits for the connection's queue to give it a slot, then calls. */
  async function attempt(call: Call, candidate: Candidate, index: number): Promise<Attempted> {
    const { connection, model } = candidate;
    const started = now();
    // Admission happens before queueing or reserving spend. Check each permitted fallback independently.
    if (call.generate || call.embed) {
      const window = model.contextLength ?? 16_384;
      const cost = call.generate ? requestCost(call.generate) : call.embed!.values.reduce((sum, value) => sum + textCost(value) + 1, 0);
      const output = call.generate ? call.generate.maxOutputTokens ?? Math.min(4096, Math.floor(window / 4)) : 0;
      if (cost + output > window || cost > 12_288) {
        const detail = "The request exceeds the model context budget. Select fewer records or a shorter time range.";
        await record(call, candidate, index, started, "failed", detail);
        return { ok: false, outcome: "failed", detail, oversized: true, denied: new WorkspaceError("invalid_input", detail, { detail: { state: "context" }, retryable: false }) };
      }
    }
    const budget = waitMs[call.priority];
    const until = await repository.resting(model);
    // Left alone for longer than this use may wait: it goes on to its next model without asking.
    if (until && until > started && (until - started > budget || call.transcribe?.file)) {
      const detail = `Not asked: the provider asked to be left alone until ${new Date(until).toISOString()}.`;
      await record(call, candidate, index, started, "rate_limited", detail);
      return { ok: false, outcome: "rate_limited", detail, retryAfterMs: until - started };
    }
    queue(connection);
    const id = randomUUID();
    let settle!: (outcome: Attempted | Promise<Attempted>) => void;
    const settled = new Promise<Attempted>((resolve) => { settle = resolve; });
    let ran = false;
    waiting.set(id, async (slot) => {
      ran = true;
      // A failed repository read must also release the caller waiting for this slot.
      const making = make(call, candidate, index, slot);
      settle(making);
      const outcome = await making;
      // What the task keeps of the call is a count, never the answer: not the text, and not the audio.
      if (outcome.ok) return Array.isArray(outcome.result) ? { segments: outcome.result.length }
        : "characters" in outcome.result ? { characters: outcome.result.characters }
        : "bytes" in outcome.result ? { images: 1 }
        : "usage" in outcome.result ? outcome.result.usage : { seconds: outcome.result.seconds };
      if (outcome.denied) return { sent: false };
      // The task fails as the call did, so the queue counts a service out of reach, and the person's task says why.
      throw new WorkspaceError(outcome.outcome === "rate_limited" ? "rate_limited" : "unavailable", outcome.detail);
    });
    const timers: NodeJS.Timeout[] = [];
    let settledRace = false;
    let onAbort: (() => void) | undefined;
    try {
      let task;
      try {
        // The queue revalidates an internal service against the exact appointment that asked for the model slot.
        const appointment = call.context.actor.kind === "service" ? appointmentMark(call.context) : undefined;
        task = await tasks.enqueue(kindOf(connection.id), { call: id, use: call.use.declaration.id, model: model.model, ...(appointment && { appointment }) }, call.context,
          { priority: call.priority, maxAttempts: 1, ...(until && until > started ? { runAfter: until } : {}) });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        await record(call, candidate, index, started, "waited", detail);
        return { ok: false, outcome: "waited", detail };
      }
      const late = new Promise<"late">((resolve) => {
        const timer = setTimeout(() => resolve("late"), budget + Math.max(0, (until ?? 0) - started));
        timer.unref?.();
        timers.push(timer);
      });
      const stopped = new Promise<"stopped">((resolve) => {
        if (call.signal?.aborted) resolve("stopped");
        else if (call.signal) {
          onAbort = () => resolve("stopped");
          call.signal.addEventListener("abort", onAbort, { once: true });
        }
      });
      // A task that ended without its call being made, refused by its queue or turned off, says so here.
      const ended = new Promise<Attempted>((resolve) => {
        const scheduleLook = () => {
          if (settledRace) return;
          const timer = setTimeout(() => void look(), pollMs);
          timer.unref?.();
          timers.push(timer);
        };
        const look = async () => {
          if (settledRace) return;
          const seen = await tasks.get(task.id).catch(() => undefined);
          if (settledRace) return;
          if (seen && !ran && (seen.state === "failed" || seen.state === "cancelled" || seen.state === "done")) {
            resolve({ ok: false, outcome: "failed", detail: seen.error?.message ?? "The queue ended the call before it was made." });
          } else scheduleLook();
        };
        scheduleLook();
      });
      const first = await Promise.race([settled, ended, late, stopped]);
      if (first === "late" || first === "stopped") {
        // A call under way is left to finish, within the connection's timeout; one still waiting gives up its place.
        if (ran) return await settled;
        await tasks.cancel(task.id).catch(() => undefined);
        const detail = first === "stopped" ? "The caller stopped the call while it waited." : `It waited ${Math.round(budget / 1000)} s for its turn on ${connection.name}.`;
        await record(call, candidate, index, started, first === "stopped" ? "cancelled" : "waited", detail);
        return { ok: false, outcome: first === "stopped" ? "cancelled" : "waited", detail };
      }
      if (!first.ok && !ran) await record(call, candidate, index, started, "failed", first.detail);
      return first;
    } finally {
      settledRace = true;
      for (const timer of timers) clearTimeout(timer);
      if (onAbort) call.signal?.removeEventListener("abort", onAbort);
      waiting.delete(id);
    }
  }

  /** Tries the use's models in order until one answers. */
  async function call(operation: Call["operation"], useId: string, context: ExecutionContext,
    input: GenerateInput | EmbedInput | TranslateInput | ((Recording | NonNullable<Call["speak"]> | NonNullable<Call["draw"]>) & { priority?: "interactive" | "batch"; signal?: AbortSignal; allowance?: ModelAllowance }),
    selected?: (candidate: Candidate) => void): Promise<Answered> {
    const generate = operation === "generate" ? input as GenerateInput : undefined;
    const declared = uses.get(useId);
    const priority = input.priority ?? declared?.declaration.priority ?? (context.taskId ? "batch" : "interactive");
    const allowance: ModelAllowance | undefined = operation === "draw"
      ? ((input as { allowance?: ModelAllowance }).allowance ?? "imageGeneration")
      : (input as { allowance?: ModelAllowance }).allowance;
    const callHintsInput = input as { taskId?: string; processId?: string; stepName?: string; flowStepModel?: ModelRef };
    const effectiveTaskId = callHintsInput.taskId ?? context.taskId;
    const hints = effectiveTaskId || callHintsInput.flowStepModel
      ? { ...(effectiveTaskId ? { taskId: effectiveTaskId } : {}), ...(callHintsInput.flowStepModel ? { flowStepModel: callHintsInput.flowStepModel } : {}) }
      : undefined;
    const { use, list, notices, kept, reasoningEffort: resolvedReasoningEffort, releaseId, taskId: resolvedTaskId, minConfidence } = await admitted(
      useId,
      context,
      needsOf(generate),
      { priority, check: true, ...(allowance ? { allowance } : {}), ...(hints ? { hints } : {}) },
    );
    if (operation !== "translate" && use.declaration.kind === "translation") throw new WorkspaceError("invalid_input", "A translation use must be called through translate.");
    if (operation !== "draw" && use.declaration.kind === "image") throw new WorkspaceError("invalid_input", "An image use must be called through draw.");
    if (!list.length) throw new WorkspaceError("unavailable", `None of the models of ${nameOf(use)} answered.`);
    if (generate && !generate.messages.length) throw new WorkspaceError("invalid_input", "A call needs at least one message.");
    if (operation === "embed" && !(input as EmbedInput).values.length) throw new WorkspaceError("invalid_input", "There is nothing to embed.");
    const effectiveReasoningEffort = generate?.reasoningEffort ?? resolvedReasoningEffort;
    const current: Call = {
      operation, use, context, selected, priority,
      ...(allowance ? { allowance } : {}),
      ...(effectiveReasoningEffort ? { reasoningEffort: effectiveReasoningEffort } : {}),
      ...(releaseId ? { releaseId } : {}),
      ...(resolvedTaskId ?? callHintsInput.taskId ? { taskId: resolvedTaskId ?? callHintsInput.taskId } : {}),
      ...(callHintsInput.processId ? { processId: callHintsInput.processId } : {}),
      ...(callHintsInput.stepName ? { stepName: callHintsInput.stepName } : {}),
      delivered: false, ...(input.signal ? { signal: input.signal } : {}),
      ...(generate ? { generate } : operation === "embed" ? { embed: input as EmbedInput } : operation === "translate" ? { translate: input as TranslateInput }
        : operation === "speak" ? { speak: input as NonNullable<Call["speak"]> } : operation === "draw" ? { draw: input as NonNullable<Call["draw"]> } : { transcribe: input as Recording }),
    };
    let last = "";
    let retryAt: number | undefined;
    let budgetRefusal: WorkspaceError | undefined;
    let temporary = false;
    let onlyInvalidOutput = true;
    let lastProviderStatus: number | undefined;
    let oversized = 0;
    for (const [position, candidate] of list.entries()) {
      const index = position;
      // A model that asked to be left alone for less than the use waits is asked again once it may be; twice at most.
      for (let waited = 0; ; waited += 1) {
        const outcome = await attempt(current, candidate, index);
        if (outcome.ok) {
          const { result } = outcome;
          // Part M.7 / L.3: When a specialist call returns structured confidence below `minConfidence` and a fallback
          // remains (and no streamed text was delivered), fall back to the next candidate (typically the role's main model).
          if (operation === "generate" && minConfidence !== undefined && index < list.length - 1 && !current.delivered) {
            const confidence = extractConfidence(result as GenerateResult);
            if (confidence !== undefined && confidence < minConfidence) {
              last = `confidence ${confidence.toFixed(3)} below minConfidence ${minConfidence}`;
              break;
            }
          }
          if (index > 0 && options.onFallbackSucceeded && list[0]) {
            await options.onFallbackSucceeded({
              context,
              useId,
              ...(current.taskId ? { taskId: current.taskId } : {}),
              primaryModel: { connection: list[0].connection.id, model: list[0].model.model },
              fallbackModel: { connection: candidate.connection.id, model: candidate.model.model },
              reason: last || "primary model failed",
            }).catch(() => undefined);
          }
          return notices.length && !Array.isArray(result) && ("usage" in result || operation === "draw") ? { ...result, notices } : result;
        }
        if (allowanceDenied(outcome.denied)) {
          await refusal(context, use, "rate_limited", "allowance");
          throw outcome.denied;
        }
        if (budgetDenied(outcome.denied)) {
          budgetRefusal = outcome.denied;
          break; // A cheaper permitted fallback can fit.
        }
        if (outcome.oversized && outcome.denied) {
          if (++oversized === list.length) throw outcome.denied;
          break;
        }
        if (outcome.denied) throw outcome.denied;
        onlyInvalidOutput &&= outcome.invalidOutput === true;
        last = outcome.detail;
        lastProviderStatus = outcome.providerStatus;
        if (current.delivered) throw new WorkspaceError("unavailable", `${nameOf(use)}: the model stopped in the middle of its answer. ${outcome.detail}`);
        if (outcome.outcome === "cancelled") throw new WorkspaceError("unavailable", `${nameOf(use)}: ${outcome.detail}`);
        // Recordings already have a durable worker. Try its other models now, then return the earliest safe retry to that worker.
        if (current.transcribe?.file) {
          if (outcome.retryAfterMs !== undefined) retryAt = Math.min(retryAt ?? Infinity, now() + outcome.retryAfterMs);
          temporary ||= outcome.temporary === true;
          break;
        }
        const again = outcome.outcome === "rate_limited" && outcome.retryAfterMs !== undefined && outcome.retryAfterMs <= waitMs[current.priority] && waited < 2;
        if (!again) break;
      }
    }
    // Models the policy kept the data from were not tried in their place: say so (AI-04).
    if (budgetRefusal) {
      await refusal(context, use, "rate_limited", "budget");
      throw budgetRefused(budgetRefusal.message, Boolean(current.dispatched));
    }
    const message = `None of the models of ${nameOf(use)} answered. The last: ${last}${kept.length ? ` ${kept.join(" ")}` : ""}`;
    if (onlyInvalidOutput) throw new WorkspaceError("invalid_input", "The available models returned values outside the requested schema.");
    // M.8: When primary and all fallbacks fail, record degradation and notify the person once.
    await options.onProviderUnavailable?.(context, useId, message).catch(() => undefined);
    if (retryAt !== undefined) throw new WorkspaceError("rate_limited", message, { retryable: true, retryAfter: Math.max(0, Math.ceil((retryAt - now()) / 1000)) });
    throw new WorkspaceError("unavailable", message, { ...(temporary ? { retryable: true } : {}), ...(lastProviderStatus === 403 ? { detail: { providerStatus: 403 } } : {}) });
  }

  /** A recording as an engine takes it: PCM at the engines' rate where it is PCM or WAV, the file itself otherwise. */
  function requireTranscription(id: string) {
    const use = uses.get(id);
    if (!use) throw new WorkspaceError("not_found", `No module declares the use ${id}.`);
    if (use.declaration.kind !== "transcription") throw new WorkspaceError("invalid_input", `${id} is not a transcription use.`);
  }

  const m7HintsOf = (input: { taskId?: string; processId?: string; stepName?: string; flowStepModel?: ModelRef }) => ({
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.processId ? { processId: input.processId } : {}),
    ...(input.stepName ? { stepName: input.stepName } : {}),
    ...(input.flowStepModel ? { flowStepModel: input.flowStepModel } : {}),
  });

  async function recording(input: TranscribeInput, context: ExecutionContext, maxSeconds = Infinity, selected?: (candidate: Candidate) => void) {
    requireTranscription(input.use);
    if (!("bytes" in input.audio)) throw new WorkspaceError("unsupported", "Pass the audio bytes of the recording.");
    const m7 = m7HintsOf(input);
    /*
     * An utterance heard in a call (MA2; docs/design/agent-host.md, section 3): Opus in Ogg pages as the call carried
     * it, in memory and kept nowhere. Nothing here decodes it. The pages are read to see that it is one whole stream
     * whose packets last as long as its caller says, since that duration is what is metered; the engine that takes a
     * recorder's file takes it as it is, at once, and the caller's `authorize` runs immediately before it is sent,
     * so that an utterance that waited for a slot is not sent after the call stopped being heard.
     */
    if ("live" in input.audio) {
      const { bytes, durationMs, authorize } = input.audio;
      // Read no further than the longest utterance taken: a stream made to be long is refused before it is all read.
      const most = (await options.liveMaxSeconds?.() ?? LIVE_MAX_SECONDS) * 1000;
      if (input.audio.live === true && input.audio.mediaType === "audio/L16" && maxSeconds === Infinity
        && typeof authorize === "function" && bytes.length > 0 && bytes.length % 2 === 0
        && durationMs === bytes.length / 32 && durationMs <= most) {
        return await call("transcribe", input.use, context, { file: wavOf(bytes, ENGINE_RATE), live: true, recordedSeconds: durationMs / 1000,
          authorize, language: input.language, hints: input.hints, priority: "interactive", signal: input.signal, ...m7 }, selected) as TranscriptResult;
      }
      const read = input.audio.live === true && input.audio.mediaType === "audio/ogg" && maxSeconds === Infinity ? readOggOpus(bytes, { maxDurationMs: most }) : undefined;
      if (!read || "problem" in read || typeof authorize !== "function" || read.durationMs !== durationMs) {
        throw new WorkspaceError("invalid_input", "A live utterance needs Ogg Opus or mono 16 kHz PCM with the matching duration." + (read && "problem" in read ? " " + read.problem : ""));
      }
      return await call("transcribe", input.use, context, { file: bytes, live: true, recordedSeconds: durationMs / 1000, authorize,
        language: input.language, hints: input.hints, priority: "interactive", signal: input.signal, ...m7 }, selected) as TranscriptResult;
    }
    // A recorder job supplies measured, stored Opus audio. Public voice uploads still require decoded PCM within their limit.
    if ((input.audio.mediaType === "audio/ogg" || input.audio.mediaType === "audio/flac") && "durationMs" in input.audio && context.taskId && maxSeconds === Infinity) {
      const { bytes, durationMs } = input.audio;
      const header = 27 + (bytes[26] ?? 0);
      const signature = Buffer.from(bytes.subarray(0, 4)).toString("ascii");
      let valid = signature === "OggS" && Buffer.from(bytes.subarray(header, header + 8)).toString("ascii") === "OpusHead";
      if (input.audio.mediaType === "audio/flac") {
        // STREAMINFO stores the sample rate and exact 36-bit playable sample count, before the first audio frame.
        valid = false;
        if (signature === "fLaC" && bytes.length > 42 && (bytes[4] & 127) === 0 && bytes[5] === 0 && bytes[6] === 0 && bytes[7] === 34) {
          const info = Buffer.from(bytes.subarray(18, 26)).readBigUInt64BE();
          const rate = Number(info >> 44n), samples = Number(info & 0xfffffffffn);
          valid = rate > 0 && Math.round(samples * 1000 / rate) === durationMs && bytes.length <= 25_000_000 && durationMs <= 30 * 60_000;
        }
      }
      if (typeof input.audio.authorize !== "function" || !Number.isSafeInteger(durationMs) || durationMs <= 0 || !valid) {
        throw new WorkspaceError("invalid_input", "A recorded track needs verified, timed Opus or FLAC audio.");
      }
      return await call("transcribe", input.use, context, { file: bytes, recordedSeconds: durationMs / 1000, authorize: input.audio.authorize,
        language: input.language, hints: input.hints, priority: "batch", signal: input.signal, ...m7 }, selected) as TranscriptResult;
    }
    const found = recordingPcm(input.audio.bytes, input.audio.mediaType);
    if (!found?.pcm.byteLength) throw new WorkspaceError("invalid_input", "A recording needs complete 16-bit PCM samples or a PCM WAV file.");
    if (secondsOf(found.pcm.byteLength, found.sampleRate) > maxSeconds) {
      throw new WorkspaceError("invalid_input", `A recording is at most ${maxSeconds} seconds long.`);
    }
    const pcm = found.sampleRate === ENGINE_RATE ? found.pcm : resampler(found.sampleRate, ENGINE_RATE)(found.pcm);
    return await call("transcribe", input.use, context, { pcm, language: input.language, hints: input.hints, priority: input.priority, signal: input.signal, ...m7 }, selected) as TranscriptResult;
  }

  /** Reads a text aloud through a use of the kind `speech`: what the organization lets a voice read at once, as audio in memory. */
  async function speak(input: SpeakInput, context: ExecutionContext): Promise<SpokenAudio> {
    const use = uses.get(input.use);
    if (!use) throw new WorkspaceError("not_found", `No module declares the use ${input.use}.`);
    if (use.declaration.kind !== "speech") throw new WorkspaceError("invalid_input", `${input.use} is not a use that reads text aloud.`);
    if (input.liveInterpretation) {
      const stream = await speakStream({ ...input, formats: ["pcm"] }, context);
      const chunks: Uint8Array[] = [];
      for await (const chunk of stream.audio) chunks.push(chunk);
      const result = await stream.done;
      return { ...result, transcript: stream.transcript?.(), bytes: wavOf(Buffer.concat(chunks), stream.sampleRate!), mediaType: "audio/wav" };
    }
    if (use.declaration.needs?.some(need => need === "live-voice" || need === "live-interpretation")) {
      throw new WorkspaceError("invalid_input", "This use requires live microphone audio.");
    }
    const reading = await options.reading?.(context) ?? { maxCharacters: MAX_SPEECH_CHARACTERS };
    const excerpt = speechExcerpt(input.text, reading.maxCharacters);
    if (!excerpt.text) throw new WorkspaceError("invalid_input", "There is nothing to read aloud.");
    const result = await call("speak", input.use, context, { ...excerpt, voice: input.voice ?? reading.voice, priority: input.priority, signal: input.signal, authorize: input.authorize, ...(input.allowance ? { allowance: input.allowance } : {}), ...m7HintsOf(input) }) as SpokenAudio;
    if (options.onMediaGenerated && result.bytes.byteLength > 0) {
      const stamped = await options.onMediaGenerated({
        workspace: context.workspace,
        useId: input.use,
        bytes: result.bytes,
        mediaType: result.mediaType,
        contentKind: "audio",
        locale: context.localization?.uiLocale,
      }).catch(() => undefined);
      if (stamped) return { ...result, bytes: stamped.bytes, mediaType: stamped.mediaType };
    }
    return result;
  }

  const maxSpeechBytes = 20 * 1024 * 1024;

  /**
   * Streams speech synthesis for a call's agent (MA3; docs/design/agent-host.md, section 3): requests `opus` or `pcm`
   * directly from the synthesis engine on a held slot of the connection's queue and yields chunks as they arrive.
   */
  async function speakStream(input: SpeakStreamInput, context: ExecutionContext): Promise<SpokenStream> {
    const declared = uses.get(input.use);
    if (!declared) throw new WorkspaceError("not_found", `No module declares the use ${input.use}.`);
    if (declared.declaration.kind !== "speech") throw new WorkspaceError("invalid_input", `${input.use} is not a use that reads text aloud.`);
    const microphone = input.liveQuestion ?? input.liveInterpretation;
    if (Boolean(input.liveQuestion) !== Boolean(declared.declaration.needs?.includes("live-voice")) ||
        Boolean(input.liveInterpretation) !== Boolean(declared.declaration.needs?.includes("live-interpretation")) ||
        (microphone && (!input.authorize || !input.formats.includes("pcm")))) {
      throw new WorkspaceError("invalid_input", "Microphone turns require an authorized live voice use.");
    }
    if (!input.formats.length || !input.formats.every((format) => (spokenFormats as readonly string[]).includes(format))) {
      throw new WorkspaceError("invalid_input", `Formats must be one or more of ${spokenFormats.join(", ")}.`);
    }
    const reading = await options.reading?.(context) ?? { maxCharacters: MAX_SPEECH_CHARACTERS };
    const excerpt = speechExcerpt(input.text, reading.maxCharacters);
    if (!excerpt.text) throw new WorkspaceError("invalid_input", "There is nothing to read aloud.");
    const priority = input.priority ?? declared.declaration.priority ?? "interactive";
    const { use, list } = await admitted(input.use, context, [], { priority, check: true });
    const started = now();
    const asCall = { context, use, operation: "speak" as const };
    const callerSignal = input.signal ?? new AbortController().signal;
    let last = "";
    let budgetRefusal: WorkspaceError | undefined;
    for (const [index, candidate] of list.entries()) {
      const { connection, model } = candidate;
      const until = await repository.resting(model);
      if (until && until > now()) {
        last = `Not asked: the provider asked to be left alone until ${new Date(until).toISOString()}.`;
        await record(asCall, candidate, index, started, "rate_limited", last);
        continue;
      }
      const preset = presetOf(connection.preset);
      const address = connection.address ?? preset?.address;
      if (!preset || !address) {
        last = `The connection ${connection.name} has no address.`;
        await record(asCall, candidate, index, started, "failed", last);
        continue;
      }
      callerSignal.throwIfAborted();
      const wait = started + waitMs[priority] - now();
      if (wait <= 0) break;
      const held = await place(candidate, use, context, callerSignal, wait);
      if ("refused" in held) {
        last = held.refused;
        await record(asCall, candidate, index, started, "waited", held.refused);
        continue;
      }
      const stop = new AbortController();
      const signal = AbortSignal.any([held.signal, callerSignal, stop.signal]);
      const dispatched = now();
      let budget: AttemptBudget | undefined;
      try {
        if (options.policy) {
          const reason = await options.policy.refuses(candidate, use.declaration, context, { check: true });
          if (reason) {
            held.release();
            await record(asCall, candidate, index, dispatched, "cancelled", `Not asked: ${reason}`);
            last = `Not asked: ${reason}`;
            continue;
          }
        }
        if (input.authorize) {
          try { await input.authorize(); }
          catch (error) {
            throw error instanceof WorkspaceError ? error : new WorkspaceError("forbidden", "Source access could not be confirmed.");
          }
        }
        await checkConnection(connection);
        const key = connection.keyRef ? await secrets.read(connection.keyRef) : undefined;
        const endpoint: Endpoint = { transport: await network.transport(connection, address), preset: preset.id, family: preset.family, address, ...(key ? { key } : {}) };
        const engine = synthesisFor(endpoint);
        if (!engine.speakStream) {
          held.release();
          last = "This speech synthesis engine does not support streaming.";
          await record(asCall, candidate, index, dispatched, "failed", last);
          continue;
        }
        signal.throwIfAborted();
        budget = await budgetFor({ context, use, priority }, model, dispatched);
        await budget?.reserveUnmetered();
        signal.throwIfAborted();
        const stream = microphone
          ? await liveReply(endpoint, model.model, microphone, signal, input.authorize!, input.language, !!input.liveInterpretation)
          : await engine.speakStream({
          model: model.model, text: excerpt.text, voice: input.voice ?? reading.voice, language: input.language, formats: input.formats, signal,
        });
        let settled = false;
        let resolveDone!: (value: Pick<SpokenAudio, "characters" | "complete">) => void;
        let rejectDone!: (error: unknown) => void;
        const done = new Promise<Pick<SpokenAudio, "characters" | "complete">>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
        void done.catch(() => undefined);
        const close = async (outcome: UsageOutcome, detail?: string, failure?: string) => {
          if (settled) return;
          settled = true;
          held.release(failure);
          await record(asCall, candidate, index, dispatched, outcome, detail, {}, budget);
        };
        // Playback can be refused or stopped before RTC reads even the first chunk.
        const abandon = () => {
          const outcome = callerSignal.aborted ? "cancelled" : "timeout";
          void close(outcome, "Playback ended before reading the stream.").then(
            () => resolveDone({ characters: 0, complete: false }), rejectDone,
          );
        };
        if (signal.aborted) abandon();
        else signal.addEventListener("abort", abandon, { once: true });
        async function* audio(): AsyncIterable<Uint8Array> {
          signal.removeEventListener("abort", abandon);
          let bytes = 0;
          try {
            signal.throwIfAborted();
            for await (const chunk of stream.audio) {
              signal.throwIfAborted();
              if (!chunk.byteLength) continue;
              bytes += chunk.byteLength;
              if (bytes > maxSpeechBytes) {
                stop.abort();
                throw new ProviderFailure("failed", `The speech stream exceeded the ${maxSpeechBytes}-byte limit.`);
              }
              yield chunk;
            }
            signal.throwIfAborted();
            if (!bytes) throw new ProviderFailure("failed", "The provider answered without audio.");
            await close("done");
            resolveDone({ characters: excerpt.text.length, complete: excerpt.complete });
          } catch (error) {
            const failure = failureOf(error, signal);
            const outcome: UsageOutcome = failure.kind === "aborted" ? (callerSignal.aborted || stop.signal.aborted ? "cancelled" : "timeout") : "failed";
            await close(outcome, failure.message, outcome === "failed" || outcome === "timeout" ? failure.message : undefined);
            rejectDone(error);
            throw error;
          } finally {
            if (!settled) {
              stop.abort();
              await close("cancelled", "The caller stopped reading the audio stream.");
              resolveDone({ characters: excerpt.text.length, complete: false });
            }
          }
        }
        return { ...("transcript" in stream && typeof stream.transcript === "function" ? { transcript: stream.transcript as () => string } : {}), format: stream.format, ...(stream.sampleRate !== undefined ? { sampleRate: stream.sampleRate } : {}), audio: audio(), done };
      } catch (error) {
        if (budgetDenied(error)) { held.release(); budgetRefusal = error; continue; }
        if (error instanceof WorkspaceError) { held.release(); throw error; }
        const failure = failureOf(error, signal);
        held.release(failure.kind === "aborted" ? undefined : failure.message);
        if (failure.kind === "rate_limited") {
          const at = now();
          const untilAt = Math.min(8_640_000_000_000_000, at + Math.max(0, Math.ceil(failure.retryAfterMs ?? restMs)));
          await repository.rest(model, untilAt);
          last = `${failure.message} It asked to wait ${Math.ceil((untilAt - at) / 1000)} s.`;
          await record(asCall, candidate, index, dispatched, "rate_limited", last, {}, budget, true);
          continue;
        }
        last = failure.message;
        await record(asCall, candidate, index, dispatched, failure.kind === "aborted" ? (callerSignal.aborted ? "cancelled" : "timeout") : "failed", last, {}, budget, failure.kind === "refused");
        if (callerSignal.aborted) throw new WorkspaceError("unavailable", `${nameOf(use)}: the caller stopped the call.`);
      }
    }
    if (budgetRefusal) {
      await refusal(context, use, "rate_limited", "budget");
      throw budgetRefusal;
    }
    throw new WorkspaceError("unavailable", `None of the models of ${nameOf(use)} answered. The last: ${last}`);
  }

  /** Draws one picture through a use of the kind `image`: the description to the model, the file back in memory. */
  async function draw(input: DrawInput, context: ExecutionContext): Promise<DrawnImage> {
    const use = uses.get(input.use);
    if (!use) throw new WorkspaceError("not_found", `No module declares the use ${input.use}.`);
    if (use.declaration.kind !== "image") throw new WorkspaceError("invalid_input", `${input.use} is not a use that draws pictures.`);
    const prompt = input.prompt.trim();
    if (!prompt) throw new WorkspaceError("invalid_input", "There is nothing to draw: describe the picture.");
    // Cutting a description would draw something else than was asked for, so a long one is refused.
    if (prompt.length > MAX_IMAGE_PROMPT) throw new WorkspaceError("invalid_input", `A picture's description is at most ${MAX_IMAGE_PROMPT} characters long.`);
    if (input.mask && !input.sourceImage) throw new WorkspaceError("invalid_input", "A mask says which part of a picture may change, so it needs that picture.");
    const result = await call("draw", input.use, context, {
      prompt, shape: input.shape ?? "square", priority: input.priority, signal: input.signal, authorize: input.authorize,
      ...(input.sourceImage ? { sourceImage: input.sourceImage } : {}),
      ...(input.mask ? { mask: input.mask } : {}),
      ...(input.transparentBackground ? { transparentBackground: input.transparentBackground } : {}),
      ...(input.allowance ? { allowance: input.allowance } : {}),
      ...m7HintsOf(input),
    }) as DrawnImage;
    if (options.onMediaGenerated && !input.markedByCaller && result.bytes.byteLength > 0) {
      const stamped = await options.onMediaGenerated({
        workspace: context.workspace,
        useId: input.use,
        bytes: result.bytes,
        mediaType: result.mediaType,
        contentKind: "media",
        locale: context.localization?.uiLocale,
      }).catch(() => undefined);
      if (stamped) return { ...result, bytes: stamped.bytes, mediaType: stamped.mediaType };
    }
    return result;
  }

  async function engineOf(candidate: Candidate) {
    const preset = presetOf(candidate.connection.preset);
    const address = candidate.connection.address ?? preset?.address;
    if (!preset || !address) throw new WorkspaceError("unavailable", `The connection ${candidate.connection.name} has no address.`);
    const key = candidate.connection.keyRef ? await secrets.read(candidate.connection.keyRef) : undefined;
    return speechFor({ transport: await network.transport(candidate.connection, address), preset: preset.id, family: preset.family, address, ...(key ? { key } : {}) });
  }

  /**
   * A place on a connection's queue, held until it is given back: a task of the queue that runs for as long as the
   * session does. `undefined` with the reason when none came free in time.
   */
  async function place(candidate: Candidate, use: DeclaredUse, context: ExecutionContext, signal: AbortSignal, wait: number): Promise<{ signal: AbortSignal; release(failure?: string): void } | { refused: string }> {
    const { connection, model } = candidate;
    queue(connection);
    const id = randomUUID();
    let grant!: (slot: AbortSignal) => void;
    const granted = new Promise<AbortSignal>((resolve) => { grant = resolve; });
    let release!: (failure?: string) => void;
    const released = new Promise<string | undefined>((resolve) => { release = resolve; });
    waiting.set(id, async (slot) => {
      grant(slot);
      const failure = await released;
      if (failure) throw new WorkspaceError("unavailable", failure);
      return {};
    });
    let timer: NodeJS.Timeout | undefined;
    let stop!: () => void;
    const giveUp = async (task: string | undefined, reason: string) => {
      waiting.delete(id);
      release();
      if (task) await tasks.cancel(task).catch(() => undefined);
      return { refused: reason };
    };
    try {
      let task;
      try {
        task = await tasks.enqueue(kindOf(connection.id), { call: id, use: use.declaration.id, model: model.model }, context, { priority: "interactive", maxAttempts: 1 });
      } catch (error) {
        return await giveUp(undefined, error instanceof Error ? error.message : String(error));
      }
      const late = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), wait); timer.unref?.(); });
      const stopped = new Promise<"stopped">((resolve) => { stop = () => resolve("stopped"); if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true }); });
      const first = await Promise.race([granted, late, stopped]);
      if (first === "late") return await giveUp(task.id, `${connection.name} is busy: no place came free within ${Math.round(streamWaitMs / 1000)} s.`);
      if (first === "stopped") return await giveUp(task.id, "The caller stopped before the session began.");
      return { signal: first, release: (failure) => { waiting.delete(id); release(failure); } };
    } finally {
      clearTimeout(timer);
      if (stop) signal.removeEventListener("abort", stop);
    }
  }

  async function speech(useId: string, context: ExecutionContext, input: { language?: string; hints?: string[]; signal: AbortSignal }): Promise<SpeechSession> {
    requireTranscription(useId);
    const { use, list } = await admitted(useId, context, [], { priority: "interactive", check: true });
    const started = now();
    const asCall = { context, use, operation: "transcribe" as const };
    let last = "";
    let budgetRefusal: WorkspaceError | undefined;
    for (const [index, candidate] of list.entries()) {
      input.signal.throwIfAborted();
      const wait = started + streamWaitMs - now();
      if (wait <= 0) break;
      const held = await place(candidate, use, context, input.signal, wait);
      if ("refused" in held) {
        last = held.refused;
        await record(asCall, candidate, index, started, "waited", held.refused);
        continue;
      }
      const signal = AbortSignal.any([held.signal, input.signal]);
      const dispatched = now();
      let budget: AttemptBudget | undefined;
      let closed = false;
      try {
        budget = await budgetFor({ context, use, priority: "interactive" }, candidate.model, dispatched);
        await budget?.reserveUnmetered();
        await checkConnection(candidate.connection);
        const engine = await engineOf(candidate);
        const remaining = Math.max(1, started + streamWaitMs - now());
        const setupTimeoutMs = index + 1 < list.length ? Math.ceil(remaining / 2) : remaining;
        const request = { model: candidate.model.model, signal, language: input.language, hints: input.hints, setupTimeoutMs };
        const partials = engine.streams(candidate.model);
        const stream = partials ? await engine.stream(request) : bufferedSpeech(engine, request);
        return {
          connection: candidate.connection, model: candidate.model, partials, signal, timeoutMs: candidate.connection.limits.timeoutMs,
          write: (pcm) => stream.write(pcm), end: () => stream.end(), events: stream.events,
          async close(outcome, seconds, detail) {
            if (closed) return;
            closed = true;
            held.release(outcome === "failed" || outcome === "timeout" ? "The speech engine failed." : undefined);
            await record(asCall, candidate, index, dispatched, outcome, detail, { audioSeconds: seconds }, budget);
          },
        };
      } catch (error) {
        if (budgetDenied(error)) {
          held.release();
          budgetRefusal = error;
          continue;
        }
        if (signal.aborted) {
          held.release();
          await record(asCall, candidate, index, dispatched, input.signal.aborted ? "cancelled" : "timeout", "Speech setup stopped.", {}, budget);
          input.signal.throwIfAborted();
          continue;
        }
        last = error instanceof Error ? error.message : String(error);
        held.release("The speech engine failed.");
        await record(asCall, candidate, index, dispatched, "failed", last, {}, budget);
      }
    }
    if (budgetRefusal) {
      await refusal(context, use, "rate_limited", "budget");
      throw budgetRefusal;
    }
    throw new WorkspaceError("unavailable", `${nameOf(use)} is busy or out of reach. ${last}`, { detail: { state: "unavailable" }, retryable: true });
  }


  const service: ModelService = {
    generate: async (input, context) => {
      const result = await call("generate", input.use, context, input) as GenerateResult;
      if (options.onTextGenerated) {
        await options.onTextGenerated({ workspace: context.workspace, useId: input.use }).catch(() => undefined);
      }
      return result;
    },
    async embed(input, context) {
      const batches = modelBatches(input.values, undefined, value => value);
      if (batches.length <= 1) return call("embed", input.use, context, input) as Promise<Embeddings>;
      const embeddings: number[][] = [];
      let source: Embeddings["source"];
      let tokens = 0;
      const notices = new Set<string>();
      for (const values of batches) {
        const page = await call("embed", input.use, context, { ...input, values, includeSource: true }) as Embeddings;
        if (page.embeddings.length !== values.length || (source && (source.model !== page.source?.model || source.connection !== page.source.connection)))
          throw new WorkspaceError("unavailable", "The embedding provider changed or returned an incomplete batch.");
        source = page.source;
        embeddings.push(...page.embeddings);
        tokens += page.usage.inputTokens ?? 0;
        for (const notice of page.notices ?? []) notices.add(notice);
      }
      return { embeddings, usage: { inputTokens: tokens }, ...(input.includeSource && { source }), ...(notices.size && { notices: [...notices] }) };
    },
    transcribe: (input, context) => recording(input, context),
    async streamTranscribe(input, context): Promise<TranscriptStream> {
      const rate = input.format.sampleRate ?? ENGINE_RATE;
      if (!/^audio\/(l16|pcm)\b/i.test(input.format.mediaType) || (input.format.channels ?? 1) !== 1) {
        throw new WorkspaceError("unsupported", "Audio is streamed as 16-bit PCM, mono (audio/L16).");
      }
      const resample = resampler(rate, ENGINE_RATE);
      const stop = new AbortController();
      const signal = AbortSignal.any([stop.signal, input.signal]);
      const session = await speech(input.use, context, { language: input.language, hints: input.hints, signal });
      let bytes = 0;
      const finals: string[] = [];
      const unread: SpeechEvent[] = [];
      let wake: (() => void) | undefined;
      let ended = false;
      async function pump() {
        for await (const piece of input.audio) {
          session.signal.throwIfAborted();
          const pcm = resample(piece);
          bytes += pcm.byteLength;
          session.write(pcm);
        }
        session.end();
      }
      async function collect() {
        for await (const event of session.events) {
          if (event.type === "final") finals[event.segment] = event.text;
          // A pending partial is superseded by the next piece of that same segment.
          const previous = unread.at(-1);
          if (previous?.type === "partial" && previous.segment === event.segment) unread.pop();
          unread.push(event);
          wake?.();
        }
      }
      const done = (async () => {
        let abort!: () => void;
        const cancelled = new Promise<never>((_, reject) => {
          abort = () => reject(session.signal.reason);
          if (session.signal.aborted) abort();
          else session.signal.addEventListener("abort", abort, { once: true });
        });
        try {
          await Promise.race([Promise.all([pump(), collect()]), cancelled]);
          const seconds = secondsOf(bytes, ENGINE_RATE);
          await session.close("done", seconds);
          return { text: joinTranscript(finals, input.language), language: input.language, seconds };
        } catch (error) {
          const outcome = signal.aborted ? "cancelled" : session.signal.aborted ? "timeout" : "failed";
          stop.abort();
          await session.close(outcome, secondsOf(bytes, ENGINE_RATE), outcome);
          throw error;
        } finally {
          session.signal.removeEventListener("abort", abort);
          ended = true;
          wake?.();
        }
      })();
      void done.catch(() => undefined);
      async function* text() {
        try {
          while (!ended || unread.length) {
            const event = unread.shift();
            if (!event) { await new Promise<void>(resolve => { wake = resolve; }); continue; }
            yield { text: event.text, final: event.type === "final", segment: event.segment, start: event.start, end: event.end };
          }
          await done;
        } finally {
          if (!ended) stop.abort();
        }
      }
      return { text: text(), done, partials: session.partials };
    },
    speak,
    speakStream,
    draw,
    async translate(input, context) {
      const use = uses.get(input.use);
      if (!use) throw new WorkspaceError("not_found", `No module declares the use ${input.use}.`);
      if (use.declaration.kind !== "translation") throw new WorkspaceError("invalid_input", `${input.use} is not a translation use.`);
      return translateBatches(input, batch => call("translate", batch.use, context, batch) as Promise<string[]>);
    },
    async hearing(id, context) {
      requireTranscription(id);
      const { list } = await admitted(id, context, [], { priority: "interactive", check: true });
      if (!list.length) throw new WorkspaceError("unavailable", `None of the models of ${id} can be asked now.`);
      const [first] = list;
      // One organization runs at most half of a connection's calls at once, as its queue shares them (W14).
      return { streams: await engineOf(first).then((engine) => engine.streams(first.model), () => false), concurrency: Math.max(1, Math.ceil(first.connection.limits.concurrency / 2)) };
    },
    async available(id, context, execution) {
      try {
        const { notices } = await admitted(id, context, [], { asking: true, durable: execution === "durable-task" });
        return notices.length ? { state: "ready", reason: notices.join(" ") } : { state: "ready" };
      } catch (error) {
        if (error instanceof WorkspaceError && (error.code === "not_enabled" || error.code === "not_configured" || error.code === "unsupported")) return { state: error.code, reason: error.message };
        if (error instanceof WorkspaceError && error.code !== "not_found") return { state: "unavailable", reason: error.message };
        return { state: "unsupported", reason: error instanceof Error ? error.message : String(error) };
      }
    },
    async supports(id, need, context) {
      try {
        const { list } = await admitted(id, context, [need], { asking: true });
        return list.length > 0;
      } catch {
        return false;
      }
    },
    configured: (workspace) => hasConfiguredModel(repository, workspace),
  };

  return {
    service, queue, speech, recording,
    async proposalIssue(use, ref, context) {
      const candidate = await candidateOf(ref, use.declaration.kind, use.declaration.needs ?? []);
      if (!candidate) return "The proposed model is no longer available.";
      return options.policy?.refuses(candidate, use.declaration, context);
    },
    async ready(id, context) {
      const { list } = await admitted(id, context);
      return { partials: await engineOf(list[0]).then((engine) => engine.streams(list[0].model), () => false) };
    },
    candidates: async (use, workspace) => (await resolve(use, { workspace })).list.map(({ connection, model }) => ({ connection: connection.id, model: model.model })),
    async serving(use, context) {
      const found = await resolve(use, context);
      return { list: found.list.map(({ connection, model }) => ({ connection: connection.id, model: model.model })), ...(found.notice ? { notice: found.notice } : {}) };
    },
    /**
     * Evaluates one explicitly chosen connection/model under the full organization policy, region residency,
     * capability (`serves`), budget reservation, usage metering, rate-limit queue, and error sanitization pipeline (BP54).
     */
    async evaluateModel(ref: ModelRef, input: GenerateInput, context: ExecutionContext, evalOptions?: { meter?: ModelMeter }): Promise<GenerateResult> {
      const use = uses.get(input.use);
      if (!use) throw new WorkspaceError("not_found", `No module declares the use ${input.use}.`);
      const candidate = await candidateOf(ref, "chat", []);
      if (!candidate) {
        throw new WorkspaceError("invalid_input", `Model ${ref.connection}/${ref.model} is missing, disabled, or does not serve chat.`);
      }
      const priority = input.priority ?? "batch";
      const meter = evalOptions?.meter ?? meterOf(use, context);
      if (options.policy) {
        const refused = await options.policy.refuses(candidate, use.declaration, context, { check: true });
        if (refused) throw new WorkspaceError("forbidden", refused);
        const spent = await options.policy.spent(use.declaration, context, priority, meter, appointmentPlace(context));
        if (spent) {
          await refusal(context, use, "rate_limited", "budget", meter);
          throw budgetRefused(`${use.declaration.label} is not available: ${spent}`, false);
        }
      }
      if (!input.messages.length) throw new WorkspaceError("invalid_input", "A call needs at least one message.");
      const current: Call = {
        operation: "generate",
        use,
        context,
        priority,
        ...(evalOptions?.meter ? { meterOverride: evalOptions.meter } : {}),
        ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
        delivered: false,
        ...(input.signal ? { signal: input.signal } : {}),
        generate: input,
      };
      const outcome = await attempt(current, candidate, 0);
      if (outcome.ok) return outcome.result as GenerateResult;
      const denied: unknown = outcome.denied;
      if (allowanceDenied(denied)) {
        await refusal(context, use, "rate_limited", "allowance", meter);
        throw denied;
      }
      if (budgetDenied(denied)) {
        await refusal(context, use, "rate_limited", "budget", meter);
        throw budgetRefused(denied.message, Boolean(current.dispatched));
      }
      if (denied instanceof WorkspaceError) throw denied;
      if (outcome.outcome === "rate_limited") {
        throw new WorkspaceError("rate_limited", outcome.detail, {
          retryable: true,
          ...(outcome.retryAfterMs !== undefined ? { retryAfter: Math.max(1, Math.ceil(outcome.retryAfterMs / 1000)) } : {}),
        });
      }
      throw new WorkspaceError("unavailable", outcome.detail, outcome.temporary ? { retryable: true } : {});
    },
    resting: model => model.restingUntil && model.restingUntil > now() ? model.restingUntil : undefined,
  };
}
