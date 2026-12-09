import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { API } from "@open-workspace/core/api";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { contextFor, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ServerContext } from "@open-workspace/server-core/module";
import { DECISION_TIME_CAPABILITIES } from "./time-capabilities.ts";

/*
 * BP83-Lite — Authenticated REST routes for Lightweight Time in Decisions.
 *
 * Every route enforces live identity via `allow("read", { pipeline: true })` /
 * `allow("write", { pipeline: true })` and dispatches exclusively through
 * `CapabilityRegistry.execute(...)` so schemas, OAuth grants, availability,
 * and ACL checks apply identically across HTTP, MCP, CLI, and Flows.
 */

const HTTP_STATUS: Record<ErrorCode, number> = {
  invalid_input: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  precondition_failed: 412,
  unsupported: 501,
  not_enabled: 403,
  not_configured: 503,
  unavailable: 503,
  rate_limited: 429,
  internal: 500,
};

function sendError(request: FastifyRequest, reply: FastifyReply, error: unknown) {
  reply.header("Cache-Control", "no-store");
  if (isWorkspaceError(error) && error.code !== "internal") {
    const body = error.toBody();
    const code = HTTP_STATUS[error.code] ?? 500;
    if (body.retryAfter !== undefined) reply.header("Retry-After", String(body.retryAfter));
    return reply.code(code).send(body);
  }
  request.log.error(error, "Unhandled decision time route error.");
  return reply.code(500).send({ code: "internal", message: "An internal error occurred." });
}

function requestContext(request: FastifyRequest) {
  const channel = request.headers["x-workspace-client"] === "cli" ? "cli" : "http";
  return contextFor(
    request.principal!,
    channel,
    (request.headers["x-request-id"] as string | undefined) ?? randomUUID(),
  );
}

function asPlainBody(body: unknown): Record<string, unknown> {
  if (body === undefined || body === null || body === "") return {};
  if (typeof body !== "object" || Array.isArray(body)) {
    throw new WorkspaceError("invalid_input", "Request body must be a JSON object.");
  }
  return body as Record<string, unknown>;
}

export function registerDecisionTimeRoutes(options: {
  app: FastifyInstance;
  allow: ServerContext["allow"];
  capabilities: () => CapabilityRegistry | undefined;
}): void {
  const { app, allow, capabilities } = options;

  const exec = async (request: FastifyRequest, capId: string, input: Record<string, unknown>) => {
    const registry = capabilities();
    if (!registry) {
      throw new WorkspaceError("unavailable", "Capability registry is not available.");
    }
    return registry.execute(capId, input, requestContext(request));
  };

  // Static route registered before `:decisionId` parameterized routes.
  app.post<{ Body: Record<string, unknown> }>(
    `${API}/decisions/time/check-due`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Evaluate approaching deadlines/option closings (P0) and lapsing validity windows (P2)",
      },
    },
    async (request, reply) => {
      try {
        const body = asPlainBody(request.body);
        return await exec(request, DECISION_TIME_CAPABILITIES.checkDue, body);
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.get<{ Params: { decisionId: string }; Querystring: { asOf?: string } }>(
    `${API}/decisions/:decisionId/time`,
    {
      preHandler: allow("read", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Read resolved deadline, validity window, supersession links, and linked tasks for a decision",
      },
    },
    async (request, reply) => {
      try {
        return await exec(request, DECISION_TIME_CAPABILITIES.get, {
          decisionId: request.params.decisionId,
          ...(request.query.asOf ? { asOf: request.query.asOf } : {}),
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.put<{ Params: { decisionId: string }; Body: Record<string, unknown> }>(
    `${API}/decisions/:decisionId/time`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Set deadline, P0 elevation lead hours, validity window, renewal lead days, and supersedes link",
      },
    },
    async (request, reply) => {
      try {
        const body = asPlainBody(request.body);
        return await exec(request, DECISION_TIME_CAPABILITIES.set, {
          ...body,
          decisionId: request.params.decisionId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.post<{ Params: { decisionId: string }; Body: Record<string, unknown> }>(
    `${API}/decisions/:decisionId/time/tasks`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Link an existing workspace to-do task to a decision after verifying live ACLs",
      },
    },
    async (request, reply) => {
      try {
        const body = asPlainBody(request.body);
        return await exec(request, DECISION_TIME_CAPABILITIES.linkTask, {
          ...body,
          decisionId: request.params.decisionId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );
}
