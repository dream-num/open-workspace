import type { ChatHistoryItem, ChatModelFunctionCall, ChatModelFunctions, GbnfJsonSchema } from "node-llama-cpp";

export class InvalidInput extends Error {}
const invalid = (message: string): never => { throw new InvalidInput(message); };
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid("Expected an object.");
  return value as Record<string, unknown>;
}
function text(value: unknown) {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return invalid("Only text messages are accepted.");
  return value.map(part => {
    const item = record(part);
    if (item.type !== "text" || typeof item.text !== "string") return invalid("Only text messages are accepted.");
    return item.text;
  }).join("");
}

// Function calls are returned to the workspace. Only the existing workspace pipeline may execute one.
export function history(messages: unknown): ChatHistoryItem[] {
  if (!Array.isArray(messages) || !messages.length || messages.length > 128) return invalid("Send between 1 and 128 messages.");
  const conversation: ChatHistoryItem[] = [], waiting = new Map<string, ChatModelFunctionCall>();
  for (const message of messages) {
    const item = record(message);
    if (item.role === "tool") {
      const call = typeof item.tool_call_id === "string" && waiting.get(item.tool_call_id);
      if (!call) return invalid("A tool result needs its preceding call.");
      call.result = text(item.content); waiting.delete(item.tool_call_id as string);
      continue;
    }
    if (waiting.size) return invalid("A preceding tool call has no result.");
    if (item.role === "user" || item.role === "system" || item.role === "developer") {
      conversation.push({ type: item.role === "user" ? "user" : "system", text: text(item.content) });
    } else if (item.role === "assistant") {
      const response: (string | ChatModelFunctionCall)[] = [];
      if (item.content != null) response.push(text(item.content));
      if (item.tool_calls !== undefined) {
        if (!Array.isArray(item.tool_calls) || item.tool_calls.length > 32) return invalid("Invalid tool calls.");
        for (const raw of item.tool_calls) {
          const call = record(raw), fn = record(call.function);
          if (call.type !== "function" || typeof call.id !== "string" || waiting.has(call.id) || typeof fn.name !== "string" || typeof fn.arguments !== "string") return invalid("Invalid tool call.");
          let params; try { params = JSON.parse(fn.arguments); } catch { return invalid("Invalid tool arguments."); }
          const previous: ChatModelFunctionCall = { type: "functionCall", name: fn.name, params, result: undefined };
          waiting.set(call.id, previous); response.push(previous);
        }
      }
      conversation.push({ type: "model", response });
    } else return invalid("Unknown message role.");
  }
  if (waiting.size) return invalid("A preceding tool call has no result.");
  return [...conversation, { type: "model", response: [] }];
}

function literal(value: unknown) {
  return value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
}

// Native grammar construction happens before inference. Bound its work and refuse unsupported constraints.
export function schema(value: unknown, toolProposal = false): GbnfJsonSchema<{}> {
  if (JSON.stringify(value ?? null).length > 16384) return invalid("The model schema is too large.");
  // Tool arguments are proposals. The caller's original schema remains authoritative when the tool runs.
  const grammar = structuredClone(value);
  let nodes = 0, repetitions = 0;
  const inverted = (min: unknown, max: unknown) => typeof min === "number" && typeof max === "number" && min > max;
  function check(raw: unknown, depth: number) {
    if (++nodes > 96 || depth > 10) return invalid("The model schema is too complex.");
    const item = record(raw);
    if ("anyOf" in item) {
      const choices = item.anyOf;
      if (!Array.isArray(choices) || choices.length !== 2 || "oneOf" in item) return invalid("Expected a nullable model schema.");
      const alternatives = choices.map(record);
      const plainTypes = alternatives.every(choice => typeof choice.type === "string" && !("oneOf" in choice || "anyOf" in choice));
      if (!plainTypes || alternatives.filter(choice => choice.type === "null").length !== 1) return invalid("Expected a nullable model schema.");
      // A typed value and null cannot overlap, so the native union accepts exactly the same values.
      item.oneOf = choices;
      delete item.anyOf;
    }
    if (inverted(item.minLength, item.maxLength) || inverted(item.minItems, item.maxItems)) return invalid("Invalid length bounds.");
    for (const [key, content] of Object.entries(item)) {
      switch (key) {
        case "$schema": case "title": case "description":
          if (typeof content !== "string") return invalid("Invalid schema annotation.");
          break;
        case "type":
          if (typeof content !== "string" || !["object", "array", "string", "integer", "number", "boolean", "null"].includes(content)) return invalid("Unsupported model schema type.");
          break;
        case "properties":
          for (const child of Object.values(record(content))) check(child, depth + 1);
          break;
        case "required":
          if (!Array.isArray(content) || !content.every(name => typeof name === "string" && Object.hasOwn(record(item.properties), name))) return invalid("Unknown required property.");
          break;
        case "additionalProperties":
          if (typeof content === "boolean") break;
          check(content, depth + 1);
          break;
        case "items": check(content, depth + 1); break;
        case "enum":
          if (!Array.isArray(content) || !content.length || content.length > 64 || !content.every(literal)) return invalid("Unsupported enumeration.");
          break;
        case "const":
          if (!literal(content)) return invalid("Unsupported literal.");
          break;
        case "minLength": case "maxLength": case "minItems": case "maxItems": {
          const array = key === "minItems" || key === "maxItems";
          if (item.type !== (array ? "array" : "string") || typeof content !== "number" || !Number.isSafeInteger(content) || content < 0) return invalid("Invalid length bound.");
          // Leave large bounds and array repetitions to the tool caller. Nested native repetitions can multiply.
          const nonemptyStrings = key === "minItems" && content === 1 && item.items && record(item.items).type === "string";
          if (repetitions + content > 256 || (array && !nonemptyStrings)) {
            if (!toolProposal) return invalid("The length constraints are too complex.");
            delete item[key];
          } else repetitions += content;
          break;
        }
        case "minimum": case "maximum": case "exclusiveMinimum": case "exclusiveMaximum":
          // llama.cpp can suggest a number; the workspace enforces its capability bounds before execution.
          if (!toolProposal || typeof content !== "number" || !Number.isFinite(content)) return invalid("Unsupported numeric model constraint.");
          break;
        case "oneOf":
          if (!Array.isArray(content) || !content.length) return invalid("Invalid alternatives.");
          for (const alternative of content) check(alternative, depth + 1);
          break;
        default: return invalid("Unsupported model schema constraint.");
      }
    }
    if (!("type" in item || "enum" in item || "const" in item || "oneOf" in item)) return invalid("Expected a model schema type.");
  }
  check(grammar, 0);
  return grammar as GbnfJsonSchema<{}>;
}

export function functions(value: unknown): ChatModelFunctions | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 128) return invalid("Invalid tool list.");
  const definitions: Record<string, { description?: string; params?: GbnfJsonSchema }> = Object.create(null);
  for (const entry of value) {
    const tool = record(entry), fn = record(tool.function);
    if (tool.type !== "function" || typeof fn.name !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(fn.name) || Object.hasOwn(definitions, fn.name)) return invalid("Invalid or duplicate tool name.");
    definitions[fn.name] = { ...(typeof fn.description === "string" && { description: fn.description }),
      ...(fn.parameters !== undefined && { params: schema(fn.parameters, true) }) };
  }
  return Object.keys(definitions).length ? definitions : undefined;
}
