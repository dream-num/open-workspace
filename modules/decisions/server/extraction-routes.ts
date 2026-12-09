import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { API } from "@open-workspace/core/api";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { EVIDENCE_EXTRACTION_CAPABILITIES } from "@open-workspace/core/knowledge";
import { contextFor, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ServerContext } from "@open-workspace/server-core/module";

/*
 * Authenticated HTTP routes for Decision Extraction Intake Inbox (BP92).
 * Every route enforces identity via `allow("read")` and dispatches strictly through
 * `CapabilityRegistry.execute(...)`.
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
  request.log.error(error, "Unhandled decision extraction route error.");
  return reply.code(500).send({ code: "internal", message: "An internal error occurred." });
}

function parseOptionalInt(raw: string | undefined, name: string, min = 1): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min) {
    throw new WorkspaceError("invalid_input", `${name} must be an integer >= ${min}.`);
  }
  return parsed;
}

export function registerExtractionRoutes(options: {
  app: FastifyInstance;
  allow: ServerContext["allow"];
  capabilities: () => CapabilityRegistry | undefined;
}) {
  const { app, allow, capabilities } = options;

  const exec = async (request: FastifyRequest, input: Record<string, unknown>) => {
    const registry = capabilities();
    if (!registry) {
      throw new WorkspaceError("unavailable", "Capability registry is not available.");
    }
    const channel = request.headers["x-workspace-client"] === "cli" ? "cli" : "http";
    const ctx = contextFor(
      request.principal!,
      channel,
      (request.headers["x-request-id"] as string | undefined) ?? request.id ?? randomUUID(),
    );
    return registry.execute(EVIDENCE_EXTRACTION_CAPABILITIES.inbox, input, ctx);
  };

  app.get<{
    Params: { decisionId: string };
    Querystring: { includeResolved?: string; limit?: string };
  }>(`${API}/decisions/:decisionId/extraction-inbox`, {
    preHandler: allow("read", { pipeline: true }),
    schema: {
      tags: ["decisions"],
      summary: "List inferred evidence extraction proposals and batched review state for one decision",
    },
  }, async (request, reply) => {
    try {
      const q = request.query;
      const limit = parseOptionalInt(q.limit, "limit", 1);
      return await exec(request, {
        decisionId: request.params.decisionId,
        ...(q.includeResolved === "true" || q.includeResolved === "1" ? { includeResolved: true } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.get<{
    Querystring: { includeResolved?: string; limit?: string };
  }>(`${API}/decisions/extraction-inbox`, {
    preHandler: allow("read", { pipeline: true }),
    schema: {
      tags: ["decisions"],
      summary: "List inferred evidence extraction proposals attributed to or owned by the signed-in caller",
    },
  }, async (request, reply) => {
    try {
      const q = request.query;
      const limit = parseOptionalInt(q.limit, "limit", 1);
      return await exec(request, {
        ...(q.includeResolved === "true" || q.includeResolved === "1" ? { includeResolved: true } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });
}
