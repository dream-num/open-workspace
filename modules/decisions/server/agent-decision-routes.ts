import { DECISION_CAPABILITIES } from "@open-workspace/core/decisions";
import { isWorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { contextFor } from "@open-workspace/server-core/capabilities";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { FastifyReply } from "fastify";
import type {
  AgentDecideInput,
  AgentDecisionService,
  ReopenAgentDecisionInput,
  ReviewAgentDecisionInput,
} from "./agent-decision-service.ts";

/*
 * HTTP routes for Delegated Agent Decisions (BP74).
 * Every route guards identity via `context.allow(...)` and runs the exact same service as capabilities & MCP.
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

export function registerAgentDecisionRoutes(server: ServerContext, service: AgentDecisionService): void {
  const { app, allow } = server;

  app.get<{ Querystring: { includePendingReviews?: string; limit?: string } }>(
    "/workspace-api/decisions/agent/unreviewed",
    {
      preHandler: allow("read", { instead: DECISION_CAPABILITIES.agentListUnreviewed }),
      schema: {
        tags: ["decisions"],
        summary: "List unreviewed automatic agent decisions and pending agent decision reviews",
      },
    },
    async (request, reply) =>
      handle(reply, async () => {
        const ctx = contextFor(request.principal!, "page", request.id);
        const includePendingReviews = request.query?.includePendingReviews !== "false";
        const limit = request.query?.limit ? Number(request.query.limit) : undefined;
        return service.listUnreviewedAgentDecisions(ctx, {
          includePendingReviews,
          ...(limit && Number.isFinite(limit) ? { limit } : {}),
        });
      }),
  );

  app.post<{ Body: AgentDecideInput }>(
    "/workspace-api/decisions/agent/decide",
    {
      preHandler: allow("write", { instead: DECISION_CAPABILITIES.agentDecide }),
      schema: {
        tags: ["decisions"],
        summary: "Execute a delegated agent decision within unified decision rights",
      },
    },
    async (request, reply) =>
      handle(reply, async () => {
        const ctx = contextFor(request.principal!, "page", request.id);
        return service.agentDecide(ctx, request.body);
      }),
  );

  app.post<{ Body: ReviewAgentDecisionInput }>(
    "/workspace-api/decisions/agent/review",
    {
      preHandler: allow("write", { instead: DECISION_CAPABILITIES.agentReview }),
      schema: {
        tags: ["decisions"],
        summary: "Confirm or decline a pending with_review agent decision as a human reviewer",
      },
    },
    async (request, reply) =>
      handle(reply, async () => {
        const ctx = contextFor(request.principal!, "page", request.id);
        return service.reviewAgentDecision(ctx, request.body);
      }),
  );

  app.post<{ Body: ReopenAgentDecisionInput }>(
    "/workspace-api/decisions/agent/reopen",
    {
      preHandler: allow("write", { instead: DECISION_CAPABILITIES.agentReopen }),
      schema: {
        tags: ["decisions"],
        summary: "Reopen a decision made by an agent without review",
      },
    },
    async (request, reply) =>
      handle(reply, async () => {
        const ctx = contextFor(request.principal!, "page", request.id);
        return service.reopenAgentDecision(ctx, request.body);
      }),
  );
}
