import { Ajv } from "ajv";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import { errorCodes, type ErrorCode } from "@open-workspace/core/errors";
import { taskSchema } from "@open-workspace/server-core/tasks/capabilities";

/** The subset of the Fastify schema used only to describe the public interface. */
interface OperationDocumentation {
  operationId: string;
  response: Record<number, JsonSchema>;
  description?: string;
  body?: JsonSchema;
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
      type: "object", required: ["code", "message"], additionalProperties: false,
      properties: { code: { type: "string", enum: codes }, message: { type: "string" } },
    };
    const schema = !codes.length ? transportError : transportMessage ? { anyOf: [refusal, transportError] } : refusal;
    const examples = codes.map((code) => ({ code, message: errorMessages[code] }));
    return [status, output(description, { ...schema, ...(examples.length ? { examples } : {}) })];
  }));
}

const folder = {
  id: "folder-1", name: "Plans", kind: "folder", parentId: null,
  createdAt: 1767225600000, modifiedAt: 1767225600000,
};

interface Examples {
  request: unknown[];
  response?: unknown[];
  paging?: string;
}

const byId = "Omit the cursor on the first request. For the next request keep the filters and pass the last item's ID.";
const byTime = "Omit before on the first request. For the next request keep the filters and pass the last item's time as before.";

const examples: Record<string, Examples> = {
  "drive.folder.create": { request: [{ name: folder.name }], response: [folder] },
  "drive.admin.file.search": {
    request: [{ limit: 1 }, { limit: 1, after: folder.id }],
    response: [[{ ...folder, owner: { id: "user-1" }, path: [], trashed: false }], []],
    paging: `${byId} Pass it as after. The response is an array. A short or empty page marks the end of a stable results list.`,
  },
  "workspace.event.list": {
    request: [{ limit: 1 }, { limit: 1, after: "event-1" }],
    response: [{
      events: [{
        specversion: "1.0", id: "event-1", source: "/workspaces/workspace-1/modules/drive", type: "files.file.changed",
        time: "2026-01-01T00:00:00.000Z", data: { id: folder.id, kind: folder.kind, fields: ["name"] },
        workspace: "workspace-1", module: "drive", actorid: "user-1", correlationid: "request-1",
      }], cursor: "event-1", more: true,
    }, { events: [], cursor: "event-2", more: false }],
    paging: "Omit after on the first request. While more is true, keep the filters and send the response's cursor as after, even if events is empty. An expired cursor returns precondition_failed (HTTP 412). To start again from retained events, omit after.",
  },
  "workspace.subscription.list": { request: [{ limit: 2 }, { limit: 2, before: "subscription-2" }], paging: `${byId} Pass it as before.` },
  "workspace.delivery.list": {
    request: [{ subscription: "subscription-1", limit: 2 }, { subscription: "subscription-1", limit: 2, before: "delivery-2" }],
    paging: `${byId} Pass it as before.`,
  },
  "admin.audit.list": { request: [{ limit: 2 }, { limit: 2, before: "audit-2" }], paging: `${byId} Pass it as before.` },
  "admin.event.list": { request: [{ limit: 2 }, { limit: 2, before: "event-2" }], paging: `${byId} Pass it as before.` },
  "admin.task.list": { request: [{ limit: 2 }, { limit: 2, before: 1767225600000 }], paging: byTime },
  "models.usage.list": { request: [{ limit: 2 }, { limit: 2, before: 1767225600000 }], paging: byTime },
};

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
      return Object.fromEntries(required.map((field) => [field, sample(properties[field] ?? {}, field)]));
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

/** A shape example uses synthetic values and is only shown if it satisfies the capability's JSON Schema. */
function withExamples(schema: JsonSchema, documented?: unknown[]): JsonSchema {
  if (documented) return { ...schema, examples: documented };
  if (schema.examples) return schema;
  const value = sample(schema);
  return validateExamples.validate(schema, value) ? { ...schema, examples: [value] } : schema;
}

function successResponse(definition: CapabilityDefinition, example?: Examples): JsonSchema {
  if (definition.execution === "task") return output("The task as queued. Use workspace.task.get to read its status and result.", queuedTask);
  // The registry describes the PNG, but HTTP sends the picture's bytes instead of JSON text.
  if (definition.id === "office.page.render") {
    return { description: "A PNG picture.", content: { "image/png": { schema: { type: "string", format: "binary" } } } };
  }
  return output("The capability's result.", withExamples(definition.output, example?.response));
}

export function capabilityDocumentation(
  definition: CapabilityDefinition,
  errors: Record<number, JsonSchema>,
  idempotencyKey: RegExp,
): OperationDocumentation {
  const example = examples[definition.id];
  const keyDescription = definition.execution === "task"
    ? "Reuse the same key to retrieve the previously queued task for this capability. Its status may have changed. A callback signing secret is returned once."
    : "Reuse the same key and input to return the saved command result for one day. Use a new key for a different call.";
  const headers = definition.kind === "command" ? {
    type: "object",
    properties: {
      "Idempotency-Key": {
        type: "string", minLength: 1, maxLength: 200, pattern: idempotencyKey.source, description: keyDescription, examples: ["folder-create-1"],
      },
    },
  } : undefined;
  const notes = [`Requires the following scopes: ${definition.requires.scopes.join(", ")}.`];
  if (!(definition.input.required as string[] | undefined)?.length) notes.push("Send an empty object when no arguments are needed.");
  if (example?.paging) notes.push(example.paging);
  return {
    operationId: definition.id, description: [definition.description, ...notes].join("\n\n"),
    body: withExamples(definition.input, example?.request),
    ...(headers ? { headers } : {}),
    response: { 200: successResponse(definition, example), ...errors },
  };
}

export function catalogDocumentation(errors: Record<number, JsonSchema>): OperationDocumentation {
  return {
    operationId: "workspace.capability.catalog",
    response: {
      200: output("Capabilities available to the caller, with their definitions and current availability.", {
        type: "array",
        items: {
          type: "object", required: ["id", "version", "module", "description", "kind", "input", "output", "channels", "requires", "availability"],
          properties: {
            id: { type: "string" }, version: { type: "integer" }, module: { type: "string" }, description: { type: "string" },
            kind: { type: "string", enum: ["query", "command"] }, input: { type: "object" }, output: { type: "object" },
            channels: { type: "array", items: { type: "string", enum: ["http", "mcp", "cli", "automation"] } },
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
