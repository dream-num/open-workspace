import { randomUUID } from "node:crypto";
import { Ajv } from "ajv";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type {
  EmbedInput, Embeddings, GenerateInput, GenerateResult, ModelNeed, ModelService, ModelUseDeclaration,
} from "@open-workspace/server-core/models";
import type { QueueDefinition, Tasks } from "@open-workspace/server-core/tasks";
import { serves } from "./catalog.ts";
import { presetOf } from "./presets.ts";
import { failureOf, providerFor as sdkProvider, type Endpoint, type Provider } from "./providers/index.ts";
import type { ModelConnection, ModelEntry, ModelRef, ModelsRepository, UsageOutcome, UsageRecord, UseSetting } from "./repository.ts";

/*
 * One call (docs/design/models.md, section 4). A use is resolved for the caller's organization to its model and
 * fallbacks, or its kind's default. Each attempt waits its turn on its connection's queue (W14): the connection's
 * concurrency and rate, someone waiting before background work, a queue that rests while its service keeps failing.
 * When the provider rate-limits a model, the model is left alone for as long as it asked (`Retry-After`); a use waits
 * for it if that is within what it may wait, and otherwise goes on to its next model, as it does when a model fails or
 * times out. Every attempt is recorded as usage. Prompts and answers are kept nowhere.
 *
 * A call is a task of the connection's queue whose input names the call and nothing of what it asks: the prompt stays
 * in the memory of the server that asked, which waits for the answer. When the task's turn comes, the worker hands the
 * call its slot, and the call is made there and then. A task whose call this server does not hold (after a restart,
 * or taken by another server) fails at once, since nobody waits for its answer.
 */

/** A use as a module declared it, with the module. */
export interface DeclaredUse { declaration: ModelUseDeclaration; module: string }

export interface CallsOptions {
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
  now?(): number;
}

/** The queue of a connection, and the kind of task its calls are. */
export const queueOf = (connection: string) => `models.${connection}`;
export const kindOf = (connection: string) => `models.${connection}.call`;

interface Candidate { connection: ModelConnection; model: ModelEntry }
type Attempted = { ok: true; result: GenerateResult | Embeddings } | { ok: false; outcome: UsageOutcome; detail: string; retryAfterMs?: number };
interface Call {
  operation: "generate" | "embed";
  use: DeclaredUse;
  context: ExecutionContext;
  priority: "interactive" | "batch";
  generate?: GenerateInput;
  embed?: EmbedInput;
  /** Text has reached the caller: the call can no longer fall back. */
  delivered: boolean;
  signal?: AbortSignal;
}

const ON_A_PAGE = "Admin › Apps › AI models";
const nameOf = (use: DeclaredUse) => `${use.declaration.label} (${use.declaration.id})`;
const same = (left: ModelRef | undefined, right: ModelRef | undefined) => Boolean(left && right && left.connection === right.connection && left.model === right.model);

/** Whether this call needs what the use did not declare: tools offered, a schema asked for, an image sent. */
function needsOf(input: GenerateInput | undefined): ModelNeed[] {
  if (!input) return [];
  const needs: ModelNeed[] = [];
  if (input.tools?.length) needs.push("tools");
  if (input.output) needs.push("structured-output");
  if (input.messages.some((message) => typeof message.content !== "string" && message.content.some((part) => part.type === "image"))) needs.push("images-in");
  return needs;
}

export interface Calls {
  service: ModelService;
  /** Defines the queue of a connection, or follows a change of its limits. */
  queue(connection: ModelConnection): void;
  /** The models a use would try now for an organization, in order. */
  candidates(use: string, workspace: string): Promise<ModelRef[]>;
  /** Until when this server leaves a model alone, if it does. */
  resting(connection: string, model: string): number | undefined;
}

export function createCalls(options: CallsOptions): Calls {
  const { repository, secrets, tasks, uses } = options;
  const now = options.now ?? Date.now;
  const waitMs = options.waitMs ?? { interactive: 30_000, batch: 10 * 60_000 };
  const pollMs = options.pollMs ?? 250;
  const restMs = options.restMs ?? 5_000;
  const providerFor = options.providerFor ?? sdkProvider;
  const ajv = new Ajv({ allErrors: true, allowUnionTypes: true, strict: false });
  const queues = new Map<string, QueueDefinition>();
  /** The models a provider asked this server to leave alone, until when. */
  const rests = new Map<string, number>();
  /** The calls this server waits for, by the id their task carries. */
  const waiting = new Map<string, (signal: AbortSignal) => Promise<unknown>>();
  const restKey = (ref: ModelRef) => `${ref.connection}\u0000${ref.model}`;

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

  async function resolve(id: string, workspace: string, needs: ModelNeed[] = []) {
    const use = uses.get(id);
    if (!use) throw new WorkspaceError("not_found", `No module declares the use ${id}.`);
    const { kind } = use.declaration;
    const setting = await repository.use(workspace, id);
    const primary = setting?.model ?? (await repository.defaults()).find((entry) => entry.kind === kind)?.model;
    const refs = [primary, ...setting?.fallbacks ?? []].filter((ref, index, all): ref is ModelRef => Boolean(ref) && all.findIndex((other) => same(other, ref)) === index);
    const wanted = [...use.declaration.needs ?? [], ...needs];
    const list: Candidate[] = [];
    for (const ref of refs) {
      const connection = await repository.connection(ref.connection);
      const model = (await repository.models(ref.connection)).find((entry) => entry.model === ref.model);
      if (connection?.enabled && model?.enabled && serves(model, kind, wanted)) list.push({ connection, model });
    }
    return { use, setting, list };
  }

  function unavailable(use: DeclaredUse, setting: UseSetting | undefined, found: number): Availability | undefined {
    const { declaration } = use;
    if (declaration.kind === "transcription" || declaration.kind === "speech") {
      return { state: "unsupported", reason: `${declaration.label}: speech is not called through the models module yet; it comes with voice input (V1).` };
    }
    if (setting && !setting.enabled) return { state: "not_enabled", reason: `${declaration.label} is turned off for your organization. An administrator can turn it on in ${ON_A_PAGE}.` };
    if (!found) {
      return {
        state: "not_configured",
        reason: `No model is chosen for ${declaration.label}, and no ${declaration.kind} model is the default. An administrator chooses one in ${ON_A_PAGE}.`,
      };
    }
    if (!options.runsQueues) return { state: "unavailable", reason: "This server does not run the queues (WORKSPACE_WORKER is off), and models are called from them." };
    return undefined;
  }

  async function record(call: Call, candidate: Candidate, attempt: number, started: number, outcome: UsageOutcome, detail?: string, tokens: { inputTokens?: number; outputTokens?: number } = {}) {
    const { connection, model } = candidate;
    const entry: UsageRecord = {
      id: randomUUID(), workspace: call.context.workspace, at: started, actor: call.context.actor, module: call.use.module, use: call.use.declaration.id,
      connection: connection.id, model: model.model, operation: call.operation, durationMs: Math.max(0, now() - started), outcome, requestId: call.context.requestId, attempt,
      ...(tokens.inputTokens !== undefined ? { inputTokens: tokens.inputTokens } : {}), ...(tokens.outputTokens !== undefined ? { outputTokens: tokens.outputTokens } : {}),
      ...(detail ? { detail } : {}),
    };
    if (model.price && (tokens.inputTokens !== undefined || tokens.outputTokens !== undefined)) {
      entry.costMicros = Math.round((tokens.inputTokens ?? 0) * model.price.input + (tokens.outputTokens ?? 0) * model.price.output);
    }
    // The call happened either way: a record that cannot be written does not undo it.
    await repository.addUsage(entry).catch(() => undefined);
  }

  /** Makes the call on the provider, in the slot the queue gave it. */
  async function make(call: Call, candidate: Candidate, attempt: number, slot: AbortSignal): Promise<Attempted> {
    const { connection, model } = candidate;
    const started = now();
    const until = rests.get(restKey({ connection: connection.id, model: model.model }));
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
    const key = connection.keyRef ? await secrets.read(connection.keyRef) : undefined;
    const provider = providerFor({ family: preset.family, address, ...(key ? { key } : {}) });
    const signal = call.signal ? AbortSignal.any([slot, call.signal]) : slot;
    try {
      if (call.operation === "embed") {
        const answer = await provider.embed(model.model, call.embed!.values, signal);
        await record(call, candidate, attempt, started, "done", undefined, { inputTokens: answer.inputTokens });
        return { ok: true, result: { embeddings: answer.embeddings, usage: { inputTokens: answer.inputTokens } } };
      }
      const input = call.generate!;
      const answer = await provider.generate(model.model, {
        messages: input.messages, ...(input.tools ? { tools: input.tools } : {}), ...(input.output ? { output: input.output } : {}),
        ...(input.maxOutputTokens ? { maxOutputTokens: input.maxOutputTokens } : {}), ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
        ...(input.onText ? { onText: (delta: string) => { call.delivered = true; input.onText!(delta); } } : {}),
      }, signal);
      if (input.output) {
        const check = ajv.compile(input.output);
        if (!check(answer.output)) {
          const detail = `The answer does not fit the schema asked for: ${ajv.errorsText(check.errors)}.`;
          await record(call, candidate, attempt, started, "failed", detail, answer.usage);
          return { ok: false, outcome: "failed", detail };
        }
      }
      await record(call, candidate, attempt, started, "done", undefined, answer.usage);
      return { ok: true, result: answer };
    } catch (error) {
      const failure = failureOf(error, signal);
      if (failure.kind === "rate_limited") {
        const after = failure.retryAfterMs ?? restMs;
        rests.set(restKey({ connection: connection.id, model: model.model }), now() + after);
        const detail = `${failure.message} It asked to wait ${Math.ceil(after / 1000)} s.`;
        await record(call, candidate, attempt, started, "rate_limited", detail);
        return { ok: false, outcome: "rate_limited", detail, retryAfterMs: after };
      }
      if (failure.kind === "aborted") {
        const stopped = call.signal?.aborted;
        const detail = stopped ? "The caller stopped the call." : `It took longer than ${Math.round(connection.limits.timeoutMs / 1000)} s.`;
        await record(call, candidate, attempt, started, stopped ? "cancelled" : "timeout", detail);
        return { ok: false, outcome: stopped ? "cancelled" : "timeout", detail };
      }
      await record(call, candidate, attempt, started, "failed", failure.message);
      return { ok: false, outcome: "failed", detail: failure.message };
    }
  }

  /** One attempt: waits for the connection's queue to give it a slot, then calls. */
  async function attempt(call: Call, candidate: Candidate, index: number): Promise<Attempted> {
    const { connection, model } = candidate;
    const started = now();
    const budget = waitMs[call.priority];
    const until = rests.get(restKey({ connection: connection.id, model: model.model }));
    // Left alone for longer than this use may wait: it goes on to its next model without asking.
    if (until && until - started > budget) {
      const detail = `Not asked: the provider asked to be left alone until ${new Date(until).toISOString()}, longer than this use waits.`;
      await record(call, candidate, index, started, "rate_limited", detail);
      return { ok: false, outcome: "rate_limited", detail, retryAfterMs: until - started };
    }
    queue(connection);
    const id = randomUUID();
    let settle!: (outcome: Attempted) => void;
    const settled = new Promise<Attempted>((resolve) => { settle = resolve; });
    let ran = false;
    waiting.set(id, async (slot) => {
      ran = true;
      const outcome = await make(call, candidate, index, slot);
      settle(outcome);
      if (outcome.ok) return outcome.result.usage;
      // The task fails as the call did, so the queue counts a service out of reach, and the person's task says why.
      throw new WorkspaceError(outcome.outcome === "rate_limited" ? "rate_limited" : "unavailable", outcome.detail);
    });
    const timers: NodeJS.Timeout[] = [];
    try {
      let task;
      try {
        task = await tasks.enqueue(kindOf(connection.id), { call: id, use: call.use.declaration.id, model: model.model }, call.context,
          { priority: call.priority, maxAttempts: 1, ...(until && until > started ? { runAfter: until } : {}) });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        await record(call, candidate, index, started, "waited", detail);
        return { ok: false, outcome: "waited", detail };
      }
      const late = new Promise<"late">((resolve) => timers.push(setTimeout(() => resolve("late"), budget + Math.max(0, (until ?? 0) - started))));
      const stopped = new Promise<"stopped">((resolve) => {
        if (call.signal?.aborted) resolve("stopped");
        call.signal?.addEventListener("abort", () => resolve("stopped"), { once: true });
      });
      // A task that ended without its call being made, refused by its queue or turned off, says so here.
      const ended = new Promise<Attempted>((resolve) => {
        const look = async () => {
          const seen = await tasks.get(task.id).catch(() => undefined);
          if (seen && !ran && (seen.state === "failed" || seen.state === "cancelled" || seen.state === "done")) {
            resolve({ ok: false, outcome: "failed", detail: seen.error?.message ?? "The queue ended the call before it was made." });
          } else timers.push(setTimeout(() => void look(), pollMs));
        };
        timers.push(setTimeout(() => void look(), pollMs));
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
      for (const timer of timers) clearTimeout(timer);
      waiting.delete(id);
    }
  }

  /** Tries the use's models in order until one answers. */
  async function call(operation: Call["operation"], useId: string, context: ExecutionContext, input: GenerateInput | EmbedInput): Promise<GenerateResult | Embeddings> {
    const generate = operation === "generate" ? input as GenerateInput : undefined;
    const { use, setting, list } = await resolve(useId, context.workspace, needsOf(generate));
    const refused = unavailable(use, setting, list.length);
    if (refused) throw new WorkspaceError(refused.state === "ready" ? "internal" : refused.state, refused.reason!);
    if (generate && !generate.messages.length) throw new WorkspaceError("invalid_input", "A call needs at least one message.");
    if (operation === "embed" && !(input as EmbedInput).values.length) throw new WorkspaceError("invalid_input", "There is nothing to embed.");
    const current: Call = {
      operation, use, context, priority: input.priority ?? use.declaration.priority ?? (context.taskId ? "batch" : "interactive"),
      delivered: false, ...(input.signal ? { signal: input.signal } : {}),
      ...(generate ? { generate } : { embed: input as EmbedInput }),
    };
    let last = "";
    for (const [index, candidate] of list.entries()) {
      // A model that asked to be left alone for less than the use waits is asked again once it may be; twice at most.
      for (let waited = 0; ; waited += 1) {
        const outcome = await attempt(current, candidate, index);
        if (outcome.ok) return outcome.result;
        last = outcome.detail;
        if (current.delivered) throw new WorkspaceError("unavailable", `${nameOf(use)}: the model stopped in the middle of its answer. ${outcome.detail}`);
        if (outcome.outcome === "cancelled") throw new WorkspaceError("unavailable", `${nameOf(use)}: ${outcome.detail}`);
        const again = outcome.outcome === "rate_limited" && outcome.retryAfterMs !== undefined && outcome.retryAfterMs <= waitMs[current.priority] && waited < 2;
        if (!again) break;
      }
    }
    throw new WorkspaceError("unavailable", `None of the models of ${nameOf(use)} answered. The last: ${last}`);
  }

  const unsupported = (what: string, comes: string) => async () => {
    throw new WorkspaceError("unsupported", `${what} through the models module comes with ${comes}.`);
  };

  const service: ModelService = {
    generate: (input, context) => call("generate", input.use, context, input) as Promise<GenerateResult>,
    embed: (input, context) => call("embed", input.use, context, input) as Promise<Embeddings>,
    transcribe: unsupported("Transcription", "voice input (V1)"),
    streamTranscribe: unsupported("Transcription", "voice input (V1)"),
    translate: unsupported("Translation", "the translation module (A3)"),
    async available(id, context) {
      try {
        const { use, setting, list } = await resolve(id, context.workspace);
        return unavailable(use, setting, list.length) ?? { state: "ready" };
      } catch (error) {
        return { state: "unsupported", reason: error instanceof Error ? error.message : String(error) };
      }
    },
  };

  return {
    service, queue,
    candidates: async (use, workspace) => (await resolve(use, workspace)).list.map(({ connection, model }) => ({ connection: connection.id, model: model.model })),
    resting: (connection, model) => { const until = rests.get(restKey({ connection, model })); return until && until > now() ? until : undefined; },
  };
}
