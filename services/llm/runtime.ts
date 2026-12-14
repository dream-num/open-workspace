import { randomUUID } from "node:crypto";
import type { GbnfJsonSchema, LlamaModel } from "node-llama-cpp";
import { functions, history, InvalidInput, record, schema } from "./chat.ts";
import { installedModels } from "./catalog.ts";

const contextSize = 4096;
export async function localModels(directory: string, metal = false) {
  const appleSilicon = process.platform === "darwin" && process.arch === "arm64";
  if (metal && !appleSilicon) throw new Error("Metal inference requires Apple silicon.");
  const entries = await installedModels(directory);
  const { getLlama, LlamaChat } = await import("node-llama-cpp");
  // The Apple silicon binding supports both modes. Offload only chat, and only when requested.
  const llama = await getLlama({ gpu: appleSilicon ? "metal" : false,
    build: "never", skipDownload: true, maxThreads: 2 });
  const models = new Map<string, LlamaModel>();
  async function close() { await llama.dispose(); }
  try {
    for (const entry of entries) {
      const gpuLayers = metal && entry.kind === "chat" ? "max" : 0;
      models.set(entry.id, await llama.loadModel({ modelPath: entry.path, gpuLayers }));
    }
  } catch (error) { await close(); throw error; }
  function modelFor(id: unknown, kind: "chat" | "embedding") {
    const entry = entries.find(entry => entry.id === id && entry.kind === kind);
    if (!entry) throw new InvalidInput("Select an installed " + kind + " model.");
    return models.get(entry.id)!;
  }
  return {
    ids: entries.map(entry => entry.id), close,
    async chat(body: Record<string, unknown>, signal: AbortSignal, onText?: (text: string) => void) {
      const model = modelFor(body.model, "chat");
      const messages = history(body.messages), tools = body.tool_choice === "none" ? undefined : functions(body.tools);
      if (body.tool_choice && body.tool_choice !== "auto" && body.tool_choice !== "none") throw new InvalidInput("Only automatic or disabled tool selection is supported.");
      const format = body.response_format === undefined ? undefined : record(body.response_format);
      const rawLimit = body.max_completion_tokens ?? body.max_tokens ?? 512, temperature = body.temperature ?? 0;
      if (typeof rawLimit !== "number" || !Number.isInteger(rawLimit) || rawLimit < 1 || typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2) throw new InvalidInput("Invalid generation limits.");

      if (format && !["text", "json_object", "json_schema"].includes(String(format.type))) throw new InvalidInput("Unsupported response format.");
      if (format && format.type !== "text" && tools) throw new InvalidInput("Choose either tools or a structured response.");
      let grammar;
      if (format?.type === "json_object") grammar = await llama.getGrammarFor("json");
      if (format?.type === "json_schema") grammar = await llama.createGrammarForJsonSchema<GbnfJsonSchema<{}>, {}>(schema(record(format.json_schema).schema));
      const context = await model.createContext({ contextSize, threads: 2, createSignal: signal });
      try {
        const seq = context.getSequence();
        const chat = new LlamaChat({ contextSequence: seq });
        const prompt = chat.chatWrapper.generateContextState({ chatHistory: messages, availableFunctions: tools }).contextText;
        const available = context.contextSize - prompt.tokenize(model.tokenizer).length - 1;
        if (available < 1) throw new InvalidInput("The conversation exceeds the 4096-token context.");
        const maxTokens = Math.min(rawLimit, available);
        const result = await chat.generateResponse(messages, { temperature, maxTokens, signal, onTextChunk: onText,
          ...(grammar ? { grammar } : { functions: tools }) });
        signal.throwIfAborted();
        const calls = result.functionCalls?.map(call => ({ id: "call_" + randomUUID(), type: "function" as const,
          function: { name: String(call.functionName), arguments: JSON.stringify(call.params ?? {}) } })) ?? [];
        const used = seq.tokenMeter.getState();
        return { text: result.response, calls, finish: calls.length ? "tool_calls" : result.metadata.stopReason === "maxTokens" ? "length" : "stop",
          usage: { prompt_tokens: used.usedInputTokens, completion_tokens: used.usedOutputTokens, total_tokens: used.usedInputTokens + used.usedOutputTokens } };
      } finally { await context.dispose(); }
    },
    async embed(body: Record<string, unknown>, signal: AbortSignal) {
      const model = modelFor(body.model, "embedding");
      const inputs = typeof body.input === "string" ? [body.input] : body.input;
      if (!Array.isArray(inputs) || !inputs.length || inputs.length > 64 || !inputs.every(value => typeof value === "string" && value.trim())) throw new InvalidInput("Supply 1 to 64 nonempty texts.");
      if (body.encoding_format && body.encoding_format !== "float") throw new InvalidInput("Only float embeddings are supported.");
      const context = await model.createEmbeddingContext({ contextSize: 2048, threads: 2, createSignal: signal });
      try {
        let tokens = 0;
        const data = [];
        for (const text of inputs) {
          signal.throwIfAborted();
          const count = context.calculateInputLength(text);
          if (count > 2048) throw new InvalidInput("An embedding input exceeds the 2048-token context.");
          tokens += count;
          data.push({ object: "embedding", index: data.length, embedding: (await context.getEmbeddingFor(text)).vector });
        }
        signal.throwIfAborted();
        return { object: "list", model: body.model, data, usage: { prompt_tokens: tokens, total_tokens: tokens } };
      } finally { await context.dispose(); }
    },
  };
}

export type LocalModels = Awaited<ReturnType<typeof localModels>>;
