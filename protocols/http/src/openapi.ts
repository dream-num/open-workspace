import { errorBodySchema } from "@open-workspace/core/errors";
import { Ajv } from "ajv";
import { capabilityActsSchema, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import { errorCodes, type ErrorCode } from "@open-workspace/core/errors";
import { taskSchema } from "@open-workspace/server-core/tasks/capabilities";

/** The subset of the Fastify schema used only to describe the public interface. */
interface OperationDocumentation {
  operationId: string;
  response: Record<number, JsonSchema>;
  "x-workspace-scopes"?: CapabilityDefinition["requires"]["scopes"];
  body?: JsonSchema;
  querystring?: JsonSchema;
  headers?: JsonSchema;
}

const output = (description: string, schema: JsonSchema): JsonSchema => ({ ...schema, "x-response-description": description });

const errorMessages: Record<ErrorCode, string> = {
  invalid_input: "The request did not match the capability's input schema.",
  unauthenticated: "Sign in to use the workspace.",
  forbidden: "The caller does not have permission for this action.",
  not_found: "There is no such resource.",
  conflict: "The request conflicts with the current state.",
  precondition_failed: "The condition for applying the request is no longer true.",
  unsupported: "This action is unsupported.",
  not_enabled: "The capability is turned off.",
  not_configured: "The capability has not been set up.",
  unavailable: "The capability is temporarily unavailable.",
  rate_limited: "The caller is making too many requests.",
  internal: "The server could not complete the request.",
};

const transportError: JsonSchema = {
  type: "object", required: ["statusCode", "error", "message"],
  properties: { statusCode: { type: "integer" }, error: { type: "string" }, code: { type: "string" }, message: { type: "string" } },
};

const transportMessages: Record<number, string> = {
  400: "Malformed request body.", 413: "Request body is too large.", 415: "Unsupported request content type.", 500: "Unexpected server failure.",
};

export function errorResponses(statusOf: Record<ErrorCode, number>, body: boolean): Record<number, JsonSchema> {
  const statuses = new Set([...Object.values(statusOf), ...(body ? [413, 415] : [])]);
  return Object.fromEntries([...statuses].map((status) => {
    const codes = errorCodes.filter((code) => statusOf[code] === status);
    const transportMessage = body || status === 500 ? transportMessages[status] : undefined;
    const description = [...codes.map((code) => errorMessages[code]), ...(transportMessage ? [transportMessage] : [])].join(" ");
    const refusal = {
      ...errorBodySchema,
      properties: { ...errorBodySchema.properties, code: { type: "string", enum: codes } },
    };
    const schema = !codes.length ? transportError : transportMessage ? { anyOf: [refusal, transportError] } : refusal;
    const examples = codes.map((code) => ({ code, message: errorMessages[code] }));
    return [status, output(description, { ...schema, ...(examples.length ? { examples } : {}) })];
  }));
}

const queuedTask = {
  ...taskSchema,
  properties: {
    ...taskSchema.properties as Record<string, JsonSchema>,
    callback: {
      type: "object", required: ["subscription"],
      properties: {
        subscription: { type: "string" },
        secret: { type: "string", description: "The webhook signing secret. Returned only on initial creation." },
      },
    },
  },
  examples: [{
    id: "task-1", kind: "workspace.capability.run", queue: "capabilities", workspace: "workspace-1", state: "queued",
    priority: "interactive", position: 0, attempts: 0, maxAttempts: 3, createdAt: 1767225600000,
    actor: { id: "user-1", name: "Sam", kind: "person" },
  }],
};

const validateExamples = new Ajv({ allowUnionTypes: true, addUsedSchema: false });

function sample(schema: JsonSchema, name = "example"): unknown {
  if (Array.isArray(schema.examples) && schema.examples.length) return schema.examples[0];
  if ("default" in schema) return schema.default;
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  const alternatives = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(alternatives)) return sample(alternatives[0], name);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case "object": {
      const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
      const required = (schema.required ?? []) as string[];
      const extra = Math.max(0, Number(schema.minProperties ?? 0) - required.length);
      const optional = Object.keys(properties).filter((field) => !required.includes(field)).slice(0, extra);
      return Object.fromEntries([...required, ...optional].map((field) => [field, sample(properties[field] ?? {}, field)]));
    }
    case "array": {
      const count = schema.maxItems === 0 ? 0 : Number(schema.minItems ?? 1);
      return Array.from({ length: count }, () => sample((schema.items ?? {}) as JsonSchema, name));
    }
    case "string":
      return `${name}-1`.padEnd(Number(schema.minLength ?? 0), "0").slice(0, Number(schema.maxLength ?? Infinity));
    case "number":
    case "integer":
      return schema.minimum ?? Math.min(0, Number(schema.maximum ?? 0));
    case "boolean":
      return false;
    default:
      return null;
  }
}

/** Generated examples illustrate schema shape. Only their schema constraints are checked. */
function withExamples(schema: JsonSchema): JsonSchema {
  if (schema.examples) return schema;
  const value = sample(schema);
  if (!validateExamples.validate(schema, value)) return schema;
  return {
    ...schema,
    "x-examples": { shape: { summary: "Illustrative JSON shape", value } },
  };
}

function successResponse(definition: CapabilityDefinition): JsonSchema {
  if (definition.execution === "task") return output("The accepted task and its current status. Use workspace.task.get to read its status and result.", queuedTask);
  // The registry describes the PNG, but HTTP sends the picture's bytes instead of JSON text.
  if (definition.id === "office.page.render") {
    return { description: "A PNG picture.", content: { "image/png": { schema: { type: "string", format: "binary" } } } };
  }
  return output("The capability's result.", withExamples(definition.output));
}

export function capabilityDocumentation(
  definition: CapabilityDefinition,
  errors: Record<number, JsonSchema>,
  idempotencyKey: RegExp,
): OperationDocumentation {
  const keyDescription = definition.execution === "task"
    ? "Reuse the same key to retrieve the previously queued task for this capability. Its status may have changed. A callback signing secret is returned once."
    : "Reuse the same key and input to return the saved command result for one day. Use a new key for a different call.";
  const headers = definition.kind === "command" ? {
    type: "object",
    properties: {
      "Idempotency-Key": {
        type: "string", minLength: 1, maxLength: 200, pattern: idempotencyKey.source, description: keyDescription, examples: ["command-request-1"],
      },
    },
  } : undefined;
  return {
    operationId: definition.id,
    "x-workspace-scopes": definition.requires.scopes,
    body: withExamples(definition.input),
    ...(headers ? { headers } : {}),
    response: { 200: successResponse(definition), ...errors },
  };
}

export function catalogDocumentation(errors: Record<number, JsonSchema>): OperationDocumentation {
  return {
    operationId: "workspace.capability.catalog",
    querystring: { type: "object", properties: {
      prefix: { type: "string", description: "Limit the catalog to this capability namespace." },
      ids: { type: "string", description: "Return full definitions only for these 1 to 50 comma-separated capability IDs." },
      availability: { type: "string", description: "Comma-separated list of 1 to 50 capability IDs. Returns only id and availability for visible entries." },
    } },
    response: {
      200: output("The caller's full catalog, or only id and availability when availability is specified.", {
        type: "array",
        items: {
          type: "object", required: ["id", "availability"],
          anyOf: [
            { required: ["version", "module", "description", "kind", "input", "output", "channels", "acts", "requires"] },
            { maxProperties: 2 },
          ],
          properties: {
            id: { type: "string" }, version: { type: "integer" }, module: { type: "string" }, description: { type: "string" },
            kind: { type: "string", enum: ["query", "command"] }, input: { type: "object" }, output: { type: "object" },
            channels: { type: "array", items: { type: "string", enum: ["http", "mcp", "cli", "automation"] } },
            acts: capabilityActsSchema,
            requires: { type: "object", required: ["scopes"], properties: { scopes: { type: "array", items: { type: "string" } } } },
            availability: {
              type: "object", required: ["state"],
              properties: {
                state: { type: "string", enum: ["ready", "not_enabled", "not_configured", "unavailable", "unsupported"] },
                reason: { type: "string" },
              },
            },
          },
        },
      }),
      ...errors,
    },
  };
}
