import { ProviderFailure, failureOf } from "./failures.ts";
import { scribeRealtime, supportsReasoningEffort } from "../catalog.ts";
import type { ModelCapability } from "../repository.ts";
import { deepLRequest } from "./translation.ts";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { APICallError, embedMany, generateText, jsonSchema, Output, streamText, type JSONValue, type ModelMessage, type ToolSet } from "ai";
import type { JsonSchema } from "@open-workspace/core/capability";
import type { GenerateResult, Message, MessagePart, ReasoningEffort, ToolDefinition } from "@open-workspace/server-core/models";

/*
 * The providers inside the models module: the one place that imports the Vercel AI SDK (decision 0018). What leaves
 * this folder is the module's own types, so the SDK can be replaced here and nowhere else. Every call is made once:
 * the SDK's own retries are off, because the connection's queue, `Retry-After` and the use's fallbacks decide what
 * happens after a failure (calls.ts). A model is always handed to the SDK as an object of a connection, never as a
 * name alone, which the SDK would send to Vercel's gateway.
 */

/** Which of the SDK's providers speaks a connection's protocol. */
export type Family = "openai" | "anthropic" | "google" | "openai-compatible" | "deepl";

/** How a connection is reached: its protocol, its address and its key, unsealed only for the call. */
export interface Endpoint { transport?: import("../network.ts").ModelTransport; family: Family; address: string; key?: string; preset?: string }

interface ListedModel {
  id: string; display_name?: string; name?: string; context_length?: number;
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
  supported_parameters?: string[];
}

/** OpenRouter lists dedicated speech endpoints and chat model capabilities in the same catalog. */
function openRouterCapabilities(entry: ListedModel): ModelCapability[] | undefined {
  if (entry.id === scribeRealtime) return ["transcription", "streaming-transcription"];
  const outputs = entry.architecture?.output_modalities;
  if (outputs?.includes("speech")) return ["speech"];
  if (outputs?.includes("transcription")) return ["transcription"];
  if (!outputs?.includes("text") || !entry.supported_parameters) return undefined;
  const capabilities: ModelCapability[] = ["chat"];
  if (entry.supported_parameters.includes("tools")) capabilities.push("tools");
  if (entry.supported_parameters.includes("structured_outputs")) capabilities.push("structured-output");
  if (entry.architecture?.input_modalities?.includes("image")) capabilities.push("images-in");
  if (entry.supported_parameters.includes("reasoning")) capabilities.push("reasoning");
  return capabilities;
}

/** A model a connection lists, with what its listing says about it. */
export interface FoundModel { id: string; name?: string; contextLength?: number; embeds?: boolean; translates?: boolean; capabilities?: ModelCapability[] }

export interface GenerateRequest {
  preferLowLatency?: boolean;
  messages: Message[];
  tools?: ToolDefinition[];
  output?: JsonSchema;
  maxOutputTokens?: number;
  temperature?: number;
  reasoningEffort?: ReasoningEffort;
  onText?(delta: string): void;
}

/**
 * Maps an optional `reasoningEffort` into provider-specific Vercel AI SDK `providerOptions` only when the
 * provider family and model explicitly support adjustable reasoning effort. Never sends unsupported reasoning
 * fields to DeepSeek or arbitrary OpenAI-compatible servers.
 */
export function reasoningProviderOptions(
  endpoint: Pick<Endpoint, "family" | "preset">,
  model: string,
  reasoningEffort?: ReasoningEffort,
  capabilities: readonly ModelCapability[] = [],
): Record<string, Record<string, JSONValue>> | undefined {
  // Bailian enables thinking by default on this hybrid model. The toggle is a
  // provider extension, so never forward it to a generic compatible endpoint.
  if (reasoningEffort === "off" && endpoint.family === "openai-compatible" && endpoint.preset === "qwen" &&
    /^qwen3\.7-plus$/i.test(model)) return { connection: { enable_thinking: false } };
  if (!reasoningEffort || !supportsReasoningEffort(endpoint.family, model, capabilities)) return undefined;
  switch (endpoint.family) {
    case "openai":
      if (reasoningEffort === "off") return undefined;
      return { openai: { reasoningEffort } };
    case "anthropic":
      return {
        anthropic: {
          thinking: reasoningEffort === "off"
            ? { type: "disabled" }
            : { type: "enabled", budgetTokens: reasoningEffort === "low" ? 2048 : reasoningEffort === "medium" ? 8192 : 20480 },
        },
      };
    case "google":
      return {
        google: {
          thinkingConfig: {
            thinkingBudget: reasoningEffort === "off" ? 0 : reasoningEffort === "low" ? 2048 : reasoningEffort === "medium" ? 8192 : 24576,
          },
        },
      };
    case "openai-compatible":
    case "deepl":
      return undefined;
  }
}

export { ProviderFailure, failureOf, retryAfterOf } from "./failures.ts";

const trimmed = (address: string) => address.replace(/\/+$/, "");

function languageModel(endpoint: Endpoint, model: string) {
  const baseURL = trimmed(endpoint.address);
  switch (endpoint.family) {
    case "deepl": throw new ProviderFailure("refused", "DeepL serves translation only.");
    case "openai": return createOpenAI({ baseURL, fetch: endpoint.transport?.send, apiKey: endpoint.key ?? "" }).chat(model);
    case "anthropic": return createAnthropic({ baseURL, fetch: endpoint.transport?.send, apiKey: endpoint.key ?? "" }).languageModel(model);
    case "google": return createGoogleGenerativeAI({ baseURL, fetch: endpoint.transport?.send, apiKey: endpoint.key ?? "" }).languageModel(model);
    case "openai-compatible":
      return createOpenAICompatible({ name: "connection", baseURL, fetch: endpoint.transport?.send, apiKey: endpoint.key, includeUsage: true, supportsStructuredOutputs: true }).chatModel(model);
  }
}

function embeddingModel(endpoint: Endpoint, model: string) {
  const baseURL = trimmed(endpoint.address);
  switch (endpoint.family) {
    case "deepl": throw new ProviderFailure("refused", "DeepL serves translation only.");
    case "openai": return createOpenAI({ baseURL, fetch: endpoint.transport?.send, apiKey: endpoint.key ?? "" }).embeddingModel(model);
    case "google": return createGoogleGenerativeAI({ baseURL, fetch: endpoint.transport?.send, apiKey: endpoint.key ?? "" }).embeddingModel(model);
    case "openai-compatible": return createOpenAICompatible({ name: "connection", baseURL, fetch: endpoint.transport?.send, apiKey: endpoint.key }).embeddingModel(model);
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
      if (endpoint.family === "deepl") {
        await deepLRequest(endpoint, "usage", signal);
        return [{ id: "deepl-translation", name: "DeepL Translate", translates: true }];
      }
      const base = trimmed(endpoint.address);
      const headers: Record<string, string> = endpoint.family === "anthropic" ? { "x-api-key": endpoint.key ?? "", "anthropic-version": "2023-06-01" }
        : endpoint.family === "google" ? { "x-goog-api-key": endpoint.key ?? "" }
        : endpoint.key ? { Authorization: `Bearer ${endpoint.key}` } : {};
      const openRouter = endpoint.preset === "openrouter";
      const listUrl = `${base}/models${openRouter ? "?output_modalities=text,speech,transcription" : ""}`;
      let response: Response;
      try {
        response = await (endpoint.transport?.send ?? fetch)(listUrl, { headers, signal });
      } catch (error) {
        if (signal.aborted) throw failureOf(error, signal);
        throw new ProviderFailure("failed", "The provider could not be reached.");
      }
      if (!response.ok) {
        const headersOf = Object.fromEntries(response.headers.entries());
        throw failureOf(new APICallError({ message: "Model list request failed.", url: listUrl, requestBodyValues: {}, statusCode: response.status, responseHeaders: headersOf }), signal);
      }
      try {
        const body = await response.json() as {
          data: ListedModel[];
          nextPageToken?: string;
          models: { name: string; displayName?: string; inputTokenLimit?: number; supportedGenerationMethods?: string[] }[];
        };
        // Live models may appear after the first page of the Gemini catalog. Keep every
        // request on the configured origin, including through the connection's proxy.
        if (endpoint.family === "google") {
          const seen = new Set<string>();
          let token = body.nextPageToken;
          while (token) {
            if (typeof token !== "string" || seen.has(token) || seen.size >= 100) throw new Error("Invalid catalog pagination.");
            seen.add(token);
            const url = new URL(listUrl);
            url.searchParams.set("pageToken", token);
            const page = await (endpoint.transport?.send ?? fetch)(url.toString(), { headers, signal });
            if (!page.ok) throw new Error("Catalog page unavailable.");
            const next = await page.json() as typeof body;
            body.models.push(...next.models);
            token = next.nextPageToken;
          }
        }
        // The HTTP catalog omits the separate WebSocket preview. Show it
        // disabled until an administrator has obtained workspace access.
        if (openRouter && body.data.length && !body.data.some(entry => entry.id === scribeRealtime)) {
          body.data.push({ id: scribeRealtime, name: "Scribe v2 Realtime (preview, live only)" });
        }
        // Bailian can omit audio models from its compatible HTTP catalog.
        if (endpoint.preset === "qwen" && body.data.length) {
          for (const id of ["qwen3-asr-flash", "qwen3.8-omni-flash-realtime", "qwen3.8-livetranslate-flash-realtime"]) {
            if (!body.data.some(entry => entry.id === id)) body.data.push({ id, name: id });
          }
        }
        const models = endpoint.family === "google"
          ? body.models.map((entry) => ({
            id: entry.name.replace(/^models\//, ""), name: entry.displayName, contextLength: entry.inputTokenLimit,
            embeds: entry.supportedGenerationMethods?.includes("embedContent") && !entry.supportedGenerationMethods.includes("generateContent"),
          }))
          : body.data.map((entry) => ({
            id: entry.id, name: entry.display_name ?? entry.name,
            // OpenRouter reports zero when a speech model has no token context limit.
            contextLength: openRouter && entry.context_length === 0 ? undefined : entry.context_length,
            capabilities: openRouter ? openRouterCapabilities(entry) : undefined,
          }));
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
      // Keep the selected model and the organization's fallback order. Only the
      // upstream provider for a spoken reply is sorted by time to first token.
      const providerOptions = endpoint.preset === "openrouter" && request.preferLowLatency
        ? { connection: { provider: { sort: "latency" } } }
        : reasoningProviderOptions(endpoint, model, request.reasoningEffort);
      const options = {
        model: languageModel(endpoint, model), ...conversation(request.messages), maxRetries: 0, abortSignal: signal,
        ...(tools ? { tools } : {}), ...(request.output ? { output: Output.object({ schema: jsonSchema(request.output as never) }) } : {}),
        ...(request.maxOutputTokens ? { maxOutputTokens: request.maxOutputTokens } : {}), ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(providerOptions ? { providerOptions } : {}),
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
