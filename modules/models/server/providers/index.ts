import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { APICallError, embedMany, generateText, jsonSchema, Output, RetryError, streamText, type JSONValue, type ModelMessage, type ToolSet } from "ai";
import type { JsonSchema } from "@open-workspace/core/capability";
import type { GenerateResult, Message, MessagePart, ToolDefinition } from "@open-workspace/server-core/models";

/*
 * The providers inside the models module: the one place that imports the Vercel AI SDK (decision 0018). What leaves
 * this folder is the module's own types, so the SDK can be replaced here and nowhere else. Every call is made once:
 * the SDK's own retries are off, because the connection's queue, `Retry-After` and the use's fallbacks decide what
 * happens after a failure (calls.ts). A model is always handed to the SDK as an object of a connection, never as a
 * name alone, which the SDK would send to Vercel's gateway.
 */

/** Which of the SDK's providers speaks a connection's protocol. */
export type Family = "openai" | "anthropic" | "google" | "openai-compatible";

/** How a connection is reached: its protocol, its address and its key, unsealed only for the call. */
export interface Endpoint { family: Family; address: string; key?: string }

/** A model a connection lists, with what its listing says about it. */
export interface FoundModel { id: string; name?: string; contextLength?: number; embeds?: boolean }

export interface GenerateRequest {
  messages: Message[];
  tools?: ToolDefinition[];
  output?: JsonSchema;
  maxOutputTokens?: number;
  temperature?: number;
  onText?(delta: string): void;
}

/** Why a provider did not answer. `refused` and `failed` are its answer; `rate_limited` asks to come back later. */
export class ProviderFailure extends Error {
  readonly kind: "rate_limited" | "refused" | "failed" | "aborted";
  readonly status?: number;
  readonly retryAfterMs?: number;
  constructor(kind: ProviderFailure["kind"], message: string, options: { status?: number; retryAfterMs?: number } = {}) {
    super(message);
    this.name = "ProviderFailure";
    this.kind = kind;
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
  }
}

/** `Retry-After` in seconds or as a date, or the `retry-after-ms` some providers send. */
export function retryAfterOf(headers: Record<string, string | undefined> | undefined, now = Date.now()): number | undefined {
  const lower = Object.fromEntries(Object.entries(headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
  const milliseconds = Number(lower["retry-after-ms"]);
  if (lower["retry-after-ms"] && Number.isFinite(milliseconds)) return Math.max(0, milliseconds);
  const value = lower["retry-after"]?.trim();
  if (!value) return undefined;
  if (/^\d+(\.\d+)?$/.test(value)) return Math.round(Number(value) * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/** What went wrong, in the module's terms. The key is never part of a message. */
export function failureOf(error: unknown, signal?: AbortSignal): ProviderFailure {
  if (error instanceof ProviderFailure) return error;
  if (RetryError.isInstance(error)) return failureOf(error.lastError, signal);
  if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) return new ProviderFailure("aborted", "The call was stopped.");
  if (APICallError.isInstance(error)) {
    const status = error.statusCode;
    if (status === 429) return new ProviderFailure("rate_limited", "The provider is rate-limiting this model.", { status, retryAfterMs: retryAfterOf(error.responseHeaders) });
    if (status === 401 || status === 403) return new ProviderFailure("refused", `The provider refused the key (${status}).`, { status });
    if (status !== undefined && status >= 400 && status < 500) return new ProviderFailure("refused", `The provider did not accept the request (${status}).`, { status });
    if (status !== undefined) return new ProviderFailure("failed", `The provider failed (${status}).`, { status });
    return new ProviderFailure("failed", "The provider could not be reached.");
  }
  return new ProviderFailure("failed", "The provider could not complete the request.");
}

const trimmed = (address: string) => address.replace(/\/+$/, "");

function languageModel(endpoint: Endpoint, model: string) {
  const baseURL = trimmed(endpoint.address);
  switch (endpoint.family) {
    case "openai": return createOpenAI({ baseURL, apiKey: endpoint.key ?? "" }).chat(model);
    case "anthropic": return createAnthropic({ baseURL, apiKey: endpoint.key ?? "" }).languageModel(model);
    case "google": return createGoogleGenerativeAI({ baseURL, apiKey: endpoint.key ?? "" }).languageModel(model);
    case "openai-compatible":
      return createOpenAICompatible({ name: "connection", baseURL, apiKey: endpoint.key, includeUsage: true, supportsStructuredOutputs: true }).chatModel(model);
  }
}

function embeddingModel(endpoint: Endpoint, model: string) {
  const baseURL = trimmed(endpoint.address);
  switch (endpoint.family) {
    case "openai": return createOpenAI({ baseURL, apiKey: endpoint.key ?? "" }).embeddingModel(model);
    case "google": return createGoogleGenerativeAI({ baseURL, apiKey: endpoint.key ?? "" }).embeddingModel(model);
    case "openai-compatible": return createOpenAICompatible({ name: "connection", baseURL, apiKey: endpoint.key }).embeddingModel(model);
    case "anthropic": throw new ProviderFailure("refused", "Anthropic offers no embedding models.");
  }
}

/** The SDK serializes JSON results itself. Text from an agent tool is already ready to send. */
function toolOutput(part: Extract<MessagePart, { type: "tool-result" }>) {
  if (typeof part.output === "string") {
    return part.error ? { type: "error-text" as const, value: part.output } : { type: "text" as const, value: part.output };
  }
  const value = (part.output ?? null) as JSONValue;
  return part.error ? { type: "error-json" as const, value } : { type: "json" as const, value };
}

const partOf = (part: MessagePart) => {
  switch (part.type) {
    case "text": return { type: "text" as const, text: part.text };
    case "image": return { type: "image" as const, image: part.data, mediaType: part.mediaType };
    case "tool-call": return { type: "tool-call" as const, toolCallId: part.id, toolName: part.name, input: part.input };
    case "tool-result": return {
      type: "tool-result" as const, toolCallId: part.id, toolName: part.name,
      output: toolOutput(part),
    };
  }
};

/** The conversation in the SDK's terms; system messages become its instructions. */
function conversation(messages: Message[]) {
  const instructions = messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n");
  const rest = messages.filter((message) => message.role !== "system").map((message) =>
    ({ role: message.role, content: typeof message.content === "string" ? message.content : message.content.map(partOf) }) as ModelMessage);
  return { ...(instructions ? { instructions } : {}), messages: rest };
}

const finishOf = (reason: string): GenerateResult["finish"] =>
  reason === "stop" || reason === "length" || reason === "tool-calls" || reason === "content-filter" ? reason : "other";

export interface Provider {
  /** The models the connection lists, where it publishes a list. */
  listModels(signal: AbortSignal): Promise<FoundModel[]>;
  generate(model: string, request: GenerateRequest, signal: AbortSignal): Promise<Omit<GenerateResult, "output"> & { output?: unknown }>;
  embed(model: string, values: string[], signal: AbortSignal): Promise<{ embeddings: number[][]; inputTokens?: number }>;
}

export function providerFor(endpoint: Endpoint): Provider {
  return {
    async listModels(signal) {
      const base = trimmed(endpoint.address);
      const headers: Record<string, string> = endpoint.family === "anthropic" ? { "x-api-key": endpoint.key ?? "", "anthropic-version": "2023-06-01" }
        : endpoint.family === "google" ? { "x-goog-api-key": endpoint.key ?? "" }
        : endpoint.key ? { Authorization: `Bearer ${endpoint.key}` } : {};
      let response: Response;
      try {
        response = await fetch(`${base}/models`, { headers, signal });
      } catch (error) {
        if (signal.aborted) throw failureOf(error, signal);
        throw new ProviderFailure("failed", "The provider could not be reached.");
      }
      if (!response.ok) {
        const headersOf = Object.fromEntries(response.headers.entries());
        throw failureOf(new APICallError({ message: "Model list request failed.", url: `${base}/models`, requestBodyValues: {}, statusCode: response.status, responseHeaders: headersOf }), signal);
      }
      try {
        const body = await response.json() as {
          data: { id: string; display_name?: string; name?: string; context_length?: number }[];
          models: { name: string; displayName?: string; inputTokenLimit?: number; supportedGenerationMethods?: string[] }[];
        };
        const models = endpoint.family === "google"
          ? body.models.map((entry) => ({
            id: entry.name.replace(/^models\//, ""), name: entry.displayName, contextLength: entry.inputTokenLimit,
            embeds: entry.supportedGenerationMethods?.includes("embedContent") && !entry.supportedGenerationMethods.includes("generateContent"),
          }))
          : body.data.map((entry) => ({ id: entry.id, name: entry.display_name ?? entry.name, contextLength: entry.context_length }));
        if (models.every((model) => typeof model.id === "string" && model.id.trim()
          && (model.name === undefined || typeof model.name === "string")
          && (model.contextLength === undefined || Number.isSafeInteger(model.contextLength) && model.contextLength > 0))) return models;
      } catch (error) {
        if (signal.aborted) throw failureOf(error, signal);
      }
      throw new ProviderFailure("failed", "The provider returned an invalid model list.");
    },

    async generate(model, request, signal) {
      const tools = request.tools?.length
        ? Object.fromEntries(request.tools.map((tool) => [tool.name, { description: tool.description, inputSchema: jsonSchema(tool.input as never) }])) as ToolSet
        : undefined;
      const options = {
        model: languageModel(endpoint, model), ...conversation(request.messages), maxRetries: 0, abortSignal: signal,
        ...(tools ? { tools } : {}), ...(request.output ? { output: Output.object({ schema: jsonSchema(request.output as never) }) } : {}),
        ...(request.maxOutputTokens ? { maxOutputTokens: request.maxOutputTokens } : {}), ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      };
      try {
        if (!request.onText) {
          const answer = await generateText(options);
          return {
            text: answer.text, ...(request.output ? { output: answer.output } : {}),
            toolCalls: answer.toolCalls.map((call) => ({ id: call.toolCallId, name: call.toolName, input: call.input })),
            finish: finishOf(answer.finishReason), usage: { inputTokens: answer.usage.inputTokens, outputTokens: answer.usage.outputTokens },
          };
        }
        // The SDK reports a failure while streaming as a part of the stream; it is thrown from here, as generateText would.
        const stream = streamText({ ...options, onError: () => undefined });
        for await (const part of stream.fullStream) {
          if (part.type === "text-delta") request.onText(part.text);
          else if (part.type === "error") throw part.error;
        }
        const [text, toolCalls, finish, usage] = await Promise.all([stream.text, stream.toolCalls, stream.finishReason, stream.usage]);
        return {
          text, ...(request.output ? { output: await stream.output } : {}), toolCalls: toolCalls.map((call) => ({ id: call.toolCallId, name: call.toolName, input: call.input })),
          finish: finishOf(finish), usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens },
        };
      } catch (error) {
        throw failureOf(error, signal);
      }
    },

    async embed(model, values, signal) {
      try {
        const answer = await embedMany({ model: embeddingModel(endpoint, model), values, maxRetries: 0, abortSignal: signal });
        return { embeddings: answer.embeddings, inputTokens: answer.usage.tokens };
      } catch (error) {
        throw failureOf(error, signal);
      }
    },
  };
}
