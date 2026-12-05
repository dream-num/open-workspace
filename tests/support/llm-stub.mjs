// Runs the real services/llm HTTP server (serveModels) with an offline in-memory LocalModels
// implementation matching the pinned commercial-use catalog (qwen2.5-0.5b-instruct and
// nomic-embed-text-v1.5), so CI and automated tests exercise the exact services/llm protocol
// (Bearer auth, /v1/models, /v1/catalog, /v1/chat/completions, /v1/embeddings, streaming,
// structured JSON output, tool proposals, and single-slot concurrency) without downloading weights.
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { catalog } from "../../services/llm/catalog.ts";
import { functions, history, InvalidInput, record, schema } from "../../services/llm/chat.ts";
import { serveModels } from "../../services/llm/server.ts";

export const LLM_STUB_KEY = "a4-private-llm-test-key-at-least-32-bytes-long";

function lastUserText(messages) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const item = messages[index];
    if (item.type === "user" && typeof item.text === "string") return item.text;
  }
  return "";
}

function hasSystemMention(messages, pattern) {
  return messages.some((item) => item.type === "system" && typeof item.text === "string" && pattern.test(item.text));
}

function tidyText(spoken) {
  const cleaned = spoken
    .split(/\s+/)
    .filter((word) => !/^(um|uh|er),?$/i.test(word))
    .join(" ")
    .trim();
  if (!cleaned) return spoken;
  const capitalized = cleaned[0].toUpperCase() + cleaned.slice(1);
  return /[.!?]$/.test(capitalized) ? capitalized : `${capitalized}.`;
}

function sampleFromSchema(node) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node.oneOf) && node.oneOf.length) return sampleFromSchema(node.oneOf[0]);
  if (Array.isArray(node.enum) && node.enum.length) return node.enum[0];
  if ("const" in node) return node.const;
  if (node.type === "object") {
    return Object.fromEntries(Object.entries(node.properties ?? {}).map(([key, value]) => [key, sampleFromSchema(value)]));
  }
  if (node.type === "array") return node.minItems ? [sampleFromSchema(node.items)] : [];
  if (node.type === "integer" || node.type === "number") return 1;
  if (node.type === "boolean") return true;
  if (node.type === "string") return "private-ok";
  return null;
}

export async function startLlmStub({ port = 0, key = LLM_STUB_KEY, ids = catalog.map((entry) => entry.id) } = {}) {
  const seen = [];
  const models = {
    ids: [...ids],
    async close() {},
    async chat(body, signal, onText) {
      if (!models.ids.includes(body.model) || body.model === "nomic-embed-text-v1.5") {
        throw new InvalidInput("Select an installed chat model.");
      }
      const conversation = history(body.messages);
      const tools = body.tool_choice === "none" ? undefined : functions(body.tools);
      const format = body.response_format === undefined ? undefined : record(body.response_format);
      let validatedSchema;
      if (format?.type === "json_schema") {
        validatedSchema = schema(record(format.json_schema).schema);
      }
      signal.throwIfAborted();
      const user = lastUserText(conversation);
      seen.push({ operation: "chat", model: body.model, stream: body.stream === true, user });

      let text;
      const calls = [];
      if (validatedSchema) {
        text = JSON.stringify(sampleFromSchema(validatedSchema));
      } else if (format?.type === "json_object") {
        text = JSON.stringify({ ok: true, model: body.model });
      } else if (tools && Object.keys(tools).length && /use the tool/i.test(user)) {
        const [firstName] = Object.keys(tools);
        calls.push({ id: "call_private_1", type: "function", function: { name: firstName, arguments: JSON.stringify({}) } });
        text = "";
      } else if (hasSystemMention(conversation, /tidy the transcript/i)) {
        text = tidyText(user);
      } else {
        text = `Private answer from ${body.model}: ${user}`;
      }

      if (onText && text) {
        const mid = Math.max(1, Math.floor(text.length / 2));
        onText(text.slice(0, mid));
        onText(text.slice(mid));
      }
      const inputTokens = Math.max(1, Math.ceil(user.length / 4));
      const outputTokens = Math.max(1, Math.ceil(text.length / 4));
      return {
        text,
        calls,
        finish: calls.length ? "tool_calls" : "stop",
        usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
      };
    },
    async embed(body, signal) {
      if (!models.ids.includes(body.model) || body.model !== "nomic-embed-text-v1.5") {
        throw new InvalidInput("Select an installed embedding model.");
      }
      const inputs = typeof body.input === "string" ? [body.input] : body.input;
      if (!Array.isArray(inputs) || !inputs.length || inputs.length > 64 || !inputs.every((value) => typeof value === "string" && value.trim())) {
        throw new InvalidInput("Supply 1 to 64 nonempty texts.");
      }
      signal.throwIfAborted();
      seen.push({ operation: "embed", model: body.model, count: inputs.length });
      const data = inputs.map((text, index) => {
        const vector = Array.from({ length: 768 }, (_, slot) => Number((((text.length + slot + 1) % 17) / 17).toFixed(6)));
        return { object: "embedding", index, embedding: vector };
      });
      const tokens = inputs.reduce((sum, text) => sum + Math.max(1, Math.ceil(text.length / 4)), 0);
      return { object: "list", model: body.model, data, usage: { prompt_tokens: tokens, total_tokens: tokens } };
    },
  };

  const server = serveModels(key, models);
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const bound = server.address().port;
  return {
    port: bound,
    key,
    url: `http://127.0.0.1:${bound}/v1`,
    seen,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const started = await startLlmStub({ key: process.env.WORKSPACE_LLM_SECRET || LLM_STUB_KEY });
  process.stdout.write(JSON.stringify({ port: started.port, url: started.url, key: started.key }) + "\n");
  const stop = () => { void started.close().then(() => process.exit(0)); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
