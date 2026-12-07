import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ModelUsage } from "@open-workspace/server-core/models";
import { allowanceRefused } from "./allowances.ts";
import { monthStart } from "./policy.ts";
import type { GenerateRequest, Provider } from "./providers/index.ts";
import type { ModelBudgetLimits, ModelEntry, ModelMeter, ModelsRepository, UsagePlace, UsageRecord } from "./repository.ts";

/** A priced call reserves a bounded response even when its caller left the length up to the provider. */
const defaultOutputLimit = 4096;
export const budgetRefused = (message: string, providerContacted?: boolean) => new WorkspaceError("rate_limited", message, {
  detail: { state: "budget", ...(providerContacted !== undefined ? { providerContacted } : {}) }, retryable: false,
});

export function createAttemptBudget(repository: ModelsRepository, context: ExecutionContext, meter: ModelMeter, model: ModelEntry, limits: ModelBudgetLimits, at: number, onDispatch?: () => void, place?: UsagePlace) {
  const id = randomUUID();
  const month = monthStart(at);
  const date = new Date(month);
  // A lost acknowledgement can mean the provider billed the call. Keep its estimate against its originating month.
  const nextMonth = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
  const dollarCapped = limits.organization !== undefined || limits.person !== undefined || limits.line !== undefined || limits.place !== undefined || limits.replay !== undefined;
  const expiresAt = !dollarCapped && limits.allowance ? limits.allowance.periodEnd : nextMonth;
  let estimateMicros: number | undefined;
  let reported: ModelUsage | undefined;

  async function reserve(inputTokens?: number, outputTokens = 0) {
    const free = model.price?.input === 0 && model.price.output === 0;
    const price = model.price;
    if ((!price || inputTokens === undefined) && !free && limits.line !== undefined) {
      throw budgetRefused("This agent has a monthly spending limit. This operation needs a model with a known, measurable price or an explicitly free model.");
    }
    const estimate = price && inputTokens !== undefined ? Math.ceil(inputTokens * price.input + outputTokens * price.output) : 0;
    if (!Number.isSafeInteger(estimate) || estimate < 0) throw budgetRefused("The model call has no usable cost estimate.");
    const limit = await repository.reserveBudget({
      id, workspace: context.workspace, actor: context.actor.id, meter, ...(place ? { place } : {}), at, month, expiresAt, estimateMicros: estimate,
      ...(limits.allowance ? { allowance: limits.allowance.id } : {}),
    }, limits);
    if (limit === "allowance" && limits.allowance) {
      throw allowanceRefused(limits.allowance.id, limits.allowance.limit, limits.allowance.limit, at, false);
    }
    if (limit) {
      const name = limit === "replay" ? "your organization's monthly sandbox replay budget"
        : limit === "organization" ? "your organization's AI budget" : limit === "person" ? "your AI quota"
        : limit === "place" ? (meter === "meetingHost" ? "this meeting's agent budget" : "this space's monthly agent budget")
        : meter === "onItsOwn" ? "your autonomous work budget" : meter === "meetingHost" ? "your meeting hosting budget"
        : meter === "spaceAgent" ? "your space managing budget" : "your conversation budget";
      throw budgetRefused(`This call would exceed ${name}, including calls already in progress.`);
    }
    estimateMicros = estimate;
    onDispatch?.();
  }

  function inputBound(request: GenerateRequest): number | undefined {
    // Image token costs depend on decoded dimensions. The model's entire context bounds their input.
    if (request.messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === "image"))) return model.contextLength;
    const bytes = Buffer.byteLength(JSON.stringify({ messages: request.messages, tools: request.tools, output: request.output }));
    // UTF-8 bytes bound ordinary text tokens; leave room for provider framing, schema and tool markers.
    return Math.min(model.contextLength ?? Infinity, bytes + 128 + 32 * (request.messages.length + (request.tools?.length ?? 0)));
  }

  return {
    reserveUnmetered: () => reserve(),
    provider(base: Provider): Provider {
      return {
        ...base,
        async generate(name, request, signal) {
          const maxOutputTokens = Math.min(request.maxOutputTokens ?? defaultOutputLimit, model.contextLength ?? Infinity);
          if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1) throw budgetRefused("The model call needs a positive output token limit.");
          await reserve(inputBound(request), maxOutputTokens);
          const answer = await base.generate(name, { ...request, maxOutputTokens }, signal);
          reported = answer.usage;
          return answer;
        },
        async embed(name, values, signal) {
          await reserve(values.reduce((total, text) => total + Buffer.byteLength(text) + 32, 0));
          const answer = await base.embed(name, values, signal);
          reported = { inputTokens: answer.inputTokens };
          return answer;
        },
      };
    },
    async settle(entry: UsageRecord, unbilled: boolean) {
      if (estimateMicros === undefined) return repository.addUsage(entry);
      if (reported?.inputTokens !== undefined) entry.inputTokens = reported.inputTokens;
      if (reported?.outputTokens !== undefined) entry.outputTokens = reported.outputTokens;
      if (model.price && entry.inputTokens !== undefined && (entry.operation === "embed" || entry.outputTokens !== undefined)) {
        entry.costMicros = Math.round(entry.inputTokens * model.price.input + (entry.outputTokens ?? 0) * model.price.output);
      } else if (!unbilled) {
        entry.costMicros = estimateMicros;
      }
      // Both attempts use the same usage id. An ambiguous acknowledgement must never debit the account twice.
      await repository.settleBudget(id, entry).catch(() => repository.settleBudget(id, entry));
    },
  };
}

export type AttemptBudget = ReturnType<typeof createAttemptBudget>;
