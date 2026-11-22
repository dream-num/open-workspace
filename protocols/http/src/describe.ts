import { routes } from "@open-workspace/core/api";
import type { CapabilityDefinition, CapabilityExample, JsonSchema } from "@open-workspace/core/capability";
import { errorSchema, retryableByDefault, type ErrorBody, type ErrorCode } from "@open-workspace/core/errors";
import { taskSchema } from "@open-workspace/server-core/tasks/capabilities";

/*
 * The description of the HTTP API that programs are written from (X3, AGF-002, AGF-007). The routes' schemas give
 * @fastify/swagger the paths and the inputs; this completes each capability's operation with what a program needs and
 * a route's schema cannot say: its id as the operation's id, what it does (`x-open-workspace`), the Idempotency-Key a
 * command takes, its output, every refusal it can answer with and the status of each, and examples of its input and
 * output. The TypeScript client (protocols/http-client) is generated from this document, and each release publishes
 * it (scripts/describe.mjs).
 */

/** The status each kind of refusal is sent with. */
export const statusOf: Record<ErrorCode, number> = {
  invalid_input: 400, unauthenticated: 401, forbidden: 403, not_found: 404, conflict: 409, precondition_failed: 412,
  unsupported: 501, not_enabled: 403, not_configured: 503, unavailable: 503, rate_limited: 429, internal: 500,
};

/** What the description says each refusal means, by its status. */
const statusText: Record<number, string> = {
  400: "The input does not fit the capability's schema, or breaks one of its rules.",
  401: "No sign-in, or one that ran out: sign in again.",
  403: "The caller may not do this, or the organization turned the service off.",
  404: "What the input names is not there, or not shared with the caller.",
  409: "It conflicts with the state of what it changes, or the idempotency key was used for another call.",
  412: "What it was to change changed since it was read.",
  429: "A limit was reached: send it again after Retry-After.",
  500: "The server's own error.",
  501: "Not offered over HTTP.",
  503: "The service is not set up, or out of reach for a moment.",
};

/** An example of each kind of refusal, as the wire has it. */
const sampleOf: Record<ErrorCode, Omit<ErrorBody, "code" | "retryable">> = {
  invalid_input: { message: "name is needed.", detail: { fields: ["name"] }, hint: "Send it again with the fields fixed." },
  unauthenticated: { message: "Sign in to use the workspace.", hint: "Sign in again: the access token ran out or was taken back." },
  forbidden: { message: "It needs permission to write.", detail: { scopes: ["write"] }, hint: "Sign in again asking for the scope write." },
  not_found: { message: "There is no such file, or it has not been shared with you." },
  conflict: { message: "That idempotency key was used for another call. Use a new key for a new call." },
  precondition_failed: { message: "It was changed since you read it. Read it again and apply the change to what is there now." },
  unsupported: { message: "It is not offered over http." },
  not_enabled: { message: "An administrator turned the service off for your organization.", detail: { state: "not_enabled" }, hint: "Ask an administrator of the organization to turn the service on." },
  not_configured: { message: "The service is not set up on this server.", detail: { state: "not_configured" } },
  unavailable: { message: "The service does not answer.", detail: { state: "unavailable" }, retryAfter: 30 },
  rate_limited: { message: "Too many calls. Wait before sending more.", retryAfter: 10 },
  internal: { message: "The server failed while it did this.", hint: "If it happens again, report it with the request id." },
};

/**
 * The refusals a capability can answer with: those every call can meet, and those of its own, named in its definition
 * or worked out from it (a field that names something it may not find, a command's idempotency key).
 */
export function refusalsOf(definition: CapabilityDefinition): ErrorCode[] {
  const codes = new Set<ErrorCode>(["invalid_input", "unauthenticated", "forbidden", "not_enabled", "not_configured", "unavailable", "rate_limited", "internal"]);
  const fields = Object.keys((definition.input.properties ?? {}) as Record<string, unknown>);
  if (fields.some((field) => field === "id" || /Id$|^(folder|parent|file|drive|task|grant|subscription)$/.test(field))) codes.add("not_found");
  if (definition.kind === "command") codes.add("conflict");
  for (const code of definition.errors ?? []) codes.add(code);
  return [...codes];
}

/** A value a schema allows, made from what it says: an example, a default, a constant, the first of its values. */
export function exampleOf(schema: JsonSchema | undefined, name = "value", depth = 0): unknown {
  if (!schema || depth > 6) return null;
  if (Array.isArray(schema.examples) && schema.examples.length) return schema.examples[0];
  if ("default" in schema) return schema.default;
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum.find((value) => value !== null) ?? schema.enum[0];
  for (const keyword of ["anyOf", "oneOf"] as const) {
    const options = schema[keyword];
    if (Array.isArray(options) && options.length) return exampleOf(options.find((option) => (option as JsonSchema).type !== "null") as JsonSchema ?? options[0] as JsonSchema, name, depth + 1);
  }
  const types = [schema.type].flat().filter((type): type is string => typeof type === "string");
  const type = types.find((each) => each !== "null") ?? types[0] ?? (schema.properties ? "object" : undefined);
  switch (type) {
    case "object": {
      const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
      const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
      // The required fields, and as many others as the schema asks an object to have at least.
      const least = Math.max(required.size, Number(schema.minProperties ?? 0));
      const chosen = [...Object.keys(properties).filter((key) => required.has(key)), ...Object.keys(properties).filter((key) => !required.has(key))].slice(0, least);
      return Object.fromEntries(chosen.map((key) => [key, exampleOf(properties[key], key, depth + 1)]));
    }
    case "array": return Number(schema.minItems ?? 0) > 0 ? [exampleOf(schema.items as JsonSchema | undefined, name, depth + 1)] : [];
    case "integer": case "number": return typeof schema.minimum === "number" ? schema.minimum : 1;
    case "boolean": return true;
    case "string": {
      if (schema.format === "uri" || schema.format === "url") return "https://example.com/hooks/workspace";
      if (schema.format === "date-time") return "2026-11-22T09:00:00Z";
      if (schema.format === "email") return "ada@example.com";
      const text = (/^(id|.*Id)$/.test(name) ? "f_2Jq8sYbW" : name).padEnd(Number(schema.minLength ?? 0), "x");
      if (typeof schema.pattern !== "string") return text;
      // A value the pattern takes, among the kinds the workspace's patterns are written for.
      const pattern = new RegExp(schema.pattern, "u");
      return [text, "f_2Jq8sYbW", "drive.file.created", "*", "B2", "A1:C10", "en-US", "Europe/Berlin", "2026-11-22", "#1a73e8", "example", "a"].find((candidate) => pattern.test(candidate)) ?? text;
    }
    case "null": return null;
    default: return null;
  }
}

type Operation = {
  operationId?: string; summary?: string; description?: string; tags?: string[]; parameters?: unknown[];
  requestBody?: { content?: Record<string, { schema?: unknown; examples?: unknown }> };
  responses?: Record<string, unknown>; [extension: `x-${string}`]: unknown;
};
export interface OpenApiDocument {
  openapi: string;
  info: { title: string; version: string; description?: string };
  paths: Record<string, Record<string, Operation>>;
  components?: { schemas?: Record<string, unknown>; securitySchemes?: Record<string, unknown>; [key: string]: unknown };
  [key: string]: unknown;
}

const ERROR = "#/components/schemas/Error";
const examplesOf = (entries: CapabilityExample[], value: (example: CapabilityExample) => unknown) =>
  Object.fromEntries(entries.map((example, index) => [`example${index + 1}`, { summary: example.summary, value: value(example) }]));

/** Completes the description that @fastify/swagger made of the routes with what each capability served over HTTP is. */
export function describeCapabilities<Document extends OpenApiDocument>(document: Document, definitions: CapabilityDefinition[], version: string): Document {
  const described = structuredClone(document);
  described.info = {
    ...described.info, version,
    description: "The capabilities of an Open Workspace server over HTTP: POST /workspace-api/capabilities/<id> with the input as JSON answers with the output, or with a refusal whose code, message, detail, hint and retryable say what to do. A command takes an Idempotency-Key: sent again with the same key, it answers with the first answer and does nothing twice.",
  };
  described.components = {
    ...described.components,
    schemas: { ...described.components?.schemas, Error: errorSchema },
    securitySchemes: {
      ...described.components?.securitySchemes,
      bearer: { type: "http", scheme: "bearer", description: "An access token the workspace gave an app for a person (OAuth 2.1, decision 0023). A workspace of one's own needs none." },
    },
  };
  for (const definition of definitions.filter((entry) => entry.channels.includes("http"))) {
    const path = routes.capability(definition.id);
    const operation: Operation = described.paths[path]?.post ?? {};
    described.paths[path] = { ...described.paths[path], post: operation };
    const examples = definition.examples?.length ? [...definition.examples] : [{ summary: "An input its schema allows", input: exampleOf(definition.input) as Record<string, unknown> }];
    operation.operationId = definition.id;
    operation.summary ??= definition.description.split(/(?<=\.)\s/)[0];
    operation.description = definition.description;
    operation.tags = [definition.module];
    operation["x-open-workspace"] = {
      capability: definition.id, version: definition.version, kind: definition.kind, effect: definition.effect, idempotent: definition.idempotent,
      execution: definition.execution, openWorld: definition.openWorld ?? true, channels: [...definition.channels], scopes: [...definition.requires.scopes],
      ...(definition.administrative ? { administrative: true } : {}), ...(definition.leftOut ? { leftOut: definition.leftOut } : {}),
    };
    operation.parameters = [
      ...(operation.parameters ?? []).filter((parameter) => (parameter as { name?: string }).name?.toLowerCase() !== "idempotency-key"),
      ...definition.kind === "command" ? [{
        name: "Idempotency-Key", in: "header", required: false, schema: { type: "string", pattern: "^[A-Za-z0-9._:/-]{1,200}$" },
        description: "Names this call: sent again with the same key and input within a day, it answers with the first answer and does nothing twice.",
      }] : [],
    ];
    operation.requestBody = {
      ...operation.requestBody,
      content: { "application/json": { schema: definition.input, examples: examplesOf(examples, (example) => example.input) } },
    };
    const outputs = examples.filter((example) => example.output !== undefined);
    const output = definition.execution === "task" ? taskSchema : definition.output;
    const responses: Record<string, unknown> = {
      200: {
        description: definition.execution === "task" ? "The task that does the work: follow it with workspace.task.get, or give a callback address." : "Its output.",
        content: { "application/json": { schema: output, ...(outputs.length && definition.execution !== "task" ? { examples: examplesOf(outputs, (example) => example.output) } : {}) } },
      },
    };
    const byStatus = new Map<number, ErrorCode[]>();
    for (const code of refusalsOf(definition)) byStatus.set(statusOf[code], [...byStatus.get(statusOf[code]) ?? [], code]);
    for (const [status, codes] of [...byStatus].sort(([left], [right]) => left - right)) {
      responses[status] = {
        description: `${statusText[status]} Codes: ${codes.join(", ")}.`,
        ...(codes.some((code) => code === "rate_limited" || code === "unavailable") ? { headers: { "Retry-After": { description: "Seconds to wait before sending it again.", schema: { type: "integer" } } } } : {}),
        content: {
          "application/json": {
            schema: { $ref: ERROR },
            examples: Object.fromEntries(codes.map((code) => [code, { value: { code, ...sampleOf[code], retryable: retryableByDefault(code) } }])),
          },
        },
      };
    }
    operation.responses = responses;
  }
  return described;
}
