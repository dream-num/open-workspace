import { DECISION_CAPABILITIES } from "@open-workspace/core/decisions";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { contextFor, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { FastifyReply, FastifyRequest } from "fastify";
import type {
  AgentDecideInput,
  ReopenAgentDecisionInput,
  ReviewAgentDecisionInput,
} from "./agent-decision-service.ts";

/*
 * HTTP routes for Delegated Agent Decisions (BP74).
 * Every route guards identity via `allow(..., { pipeline: true })` and dispatches through the
 * unified capability pipeline (`CapabilityRegistry.execute`) so OAuth/MCP callers and browser pages
 * share identical validation, availability guards, admission rules, and audit logging.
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

async function handle<T>(reply: FastifyReply, work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (isWorkspaceError(error)) {
      return reply.code(HTTP_STATUS[error.code]).send(error.toBody());
    }
    throw error;
  }
}

export function registerAgentDecisionRoutes(
  server: ServerContext,
  registry: () => CapabilityRegistry | undefined,
): void {
  const { app, allow } = server;

  function run(request: FastifyRequest, capabilityId: string, input: unknown) {
    const reg = registry();
    if (!reg) throw new WorkspaceError("unavailable", "Capability pipeline is unavailable.");
    const channel = request.headers["x-workspace-client"] === "cli" ? "cli" : "http";
    const ctx = contextFor(request.principal!, channel, request.id);
    return reg.execute(capabilityId, input ?? {}, ctx);
  }

  app.get<{ Querystring: { includePendingReviews?: string; limit?: string } }>(
    "/workspace-api/decisions/agent/unreviewed",
    {
      preHandler: allow("read", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "List unreviewed automatic agent decisions and pending agent decision reviews",
      },
    },
    async (request, reply) =>
      handle(reply, () => {
        const includePendingReviews = request.query?.includePendingReviews !== "false";
        const limit = request.query?.limit ? Number(request.query.limit) : undefined;
        return run(request, DECISION_CAPABILITIES.agentListUnreviewed, {
          includePendingReviews,
          ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
        });
      }),
  );

  app.post<{ Body: AgentDecideInput }>(
    "/workspace-api/decisions/agent/decide",
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Execute a delegated agent decision within unified decision rights",
      },
    },
    async (request, reply) =>
      handle(reply, () => run(request, DECISION_CAPABILITIES.agentDecide, request.body)),
  );

  app.post<{ Body: ReviewAgentDecisionInput }>(
    "/workspace-api/decisions/agent/review",
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Confirm or decline a pending with_review agent decision as a human reviewer",
      },
    },
    async (request, reply) =>
      handle(reply, () => run(request, DECISION_CAPABILITIES.agentReview, request.body)),
  );

  app.post<{ Body: ReopenAgentDecisionInput }>(
    "/workspace-api/decisions/agent/reopen",
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Reopen a decision made by an agent without review",
      },
    },
    async (request, reply) =>
      handle(reply, () => run(request, DECISION_CAPABILITIES.agentReopen, request.body)),
  );
}
