import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { API } from "@open-workspace/core/api";
import { DECISION_CAPABILITIES } from "@open-workspace/core/decisions";
import { isWorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { contextFor, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { DecisionReviewStatus, DecisionReviewVerdict } from "./governance-repository.ts";
import type { UpsertDecisionTypeInput } from "./types-service.ts";

/*
 * BP76 — REST routes for Decision Types, Post-Decision Reviews, Context Completeness,
 * Value Measures, and Retention/Legal Holds.
 *
 * Every route enforces live identity via `allow("read")` / `allow("write")` and dispatches
 * exclusively through `CapabilityRegistry.execute(...)` so authorization, admin privileges,
 * audit logging, availability checks, and schema validation apply identically across HTTP, MCP, CLI, and Flows.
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
  request.log.error(error, "Unhandled decision governance route error.");
  return reply.code(500).send({ code: "internal", message: "An internal error occurred." });
}

export function registerDecisionGovernanceRoutes(options: {
  app: FastifyInstance;
  allow: ServerContext["allow"];
  capabilities: () => CapabilityRegistry | undefined;
}): void {
  const { app, allow, capabilities } = options;

  async function dispatch(
    request: FastifyRequest,
    reply: FastifyReply,
    capabilityId: string,
    input: Record<string, unknown>,
  ) {
    try {
      const registry = capabilities();
      if (!registry) {
        return reply.code(503).send({ code: "unavailable", message: "Capability registry is not ready." });
      }
      const context = contextFor(
        request.principal!,
        "http",
        (request.headers["x-request-id"] as string | undefined) ?? randomUUID(),
      );
      return await registry.execute(capabilityId, input, context);
    } catch (error) {
      return sendError(request, reply, error);
    }
  }

  // ---------------------------------------------------------------------------
  // Decision Types
  // ---------------------------------------------------------------------------
  app.get<{ Querystring: { enabledOnly?: string; starterOnly?: string } }>(
    `${API}/decisions/types`,
    {
      preHandler: allow("read"),
      schema: {
        summary: "List configured organization decision types",
        tags: ["decisions"],
      },
    },
    (request, reply) =>
      dispatch(request, reply, DECISION_CAPABILITIES.typeList, {
        ...(request.query.enabledOnly === "true" || request.query.enabledOnly === "1" ? { enabledOnly: true } : {}),
        ...(request.query.starterOnly === "true" || request.query.starterOnly === "1" ? { starterOnly: true } : {}),
      }),
  );

  app.get<{ Params: { id: string } }>(
    `${API}/decisions/types/:id`,
    {
      preHandler: allow("read"),
      schema: {
        summary: "Get one organization decision type by id or slug",
        tags: ["decisions"],
      },
    },
    (request, reply) => dispatch(request, reply, DECISION_CAPABILITIES.typeGet, { id: request.params.id }),
  );

  app.post<{ Body: UpsertDecisionTypeInput }>(
    `${API}/decisions/types`,
    {
      preHandler: allow("write"),
      schema: {
        summary: "Create or update an organization decision type",
        tags: ["decisions"],
      },
    },
    (request, reply) => dispatch(request, reply, DECISION_CAPABILITIES.typeUpsert, (request.body ?? {}) as unknown as Record<string, unknown>),
  );

  app.post<{ Body: { locale?: string; overwriteExisting?: boolean } }>(
    `${API}/decisions/types/seed-starters`,
    {
      preHandler: allow("write"),
      schema: {
        summary: "Seed the 11 standard translated starter decision types",
        tags: ["decisions"],
      },
    },
    (request, reply) => dispatch(request, reply, DECISION_CAPABILITIES.typeSeedStarters, (request.body ?? {}) as Record<string, unknown>),
  );

  app.delete<{ Params: { id: string } }>(
    `${API}/decisions/types/:id`,
    {
      preHandler: allow("write"),
      schema: {
        summary: "Delete an organization decision type by id or slug",
        tags: ["decisions"],
      },
    },
    (request, reply) => dispatch(request, reply, DECISION_CAPABILITIES.typeDelete, { id: request.params.id }),
  );

  // ---------------------------------------------------------------------------
  // Post-Decision Reviews
  // ---------------------------------------------------------------------------
  app.get<{ Querystring: { decisionId?: string; status?: DecisionReviewStatus; limit?: string } }>(
    `${API}/decisions/reviews`,
    {
      preHandler: allow("read"),
      schema: {
        summary: "List post-decision reviews visible to the caller",
        tags: ["decisions"],
      },
    },
    (request, reply) => {
      const limitNum = request.query.limit ? Number(request.query.limit) : undefined;
      return dispatch(request, reply, DECISION_CAPABILITIES.reviewList, {
        ...(request.query.decisionId ? { decisionId: request.query.decisionId } : {}),
        ...(request.query.status ? { status: request.query.status } : {}),
        ...(limitNum !== undefined && Number.isInteger(limitNum) && limitNum > 0 ? { limit: limitNum } : {}),
      });
    },
  );

  app.post<{ Body: { asOf?: string | number; decisionId?: string; broughtForwardReason?: string } }>(
    `${API}/decisions/reviews/trigger-due`,
    {
      preHandler: allow("write"),
      schema: {
        summary: "Trigger due post-decision reviews and send P2 owner attention items",
        tags: ["decisions"],
      },
    },
    (request, reply) => dispatch(request, reply, DECISION_CAPABILITIES.reviewTriggerDue, (request.body ?? {}) as Record<string, unknown>),
  );

  app.get<{ Params: { reviewId: string } }>(
    `${API}/decisions/reviews/:reviewId`,
    {
      preHandler: allow("read"),
      schema: {
        summary: "Read one post-decision review record",
        tags: ["decisions"],
      },
    },
    (request, reply) => dispatch(request, reply, DECISION_CAPABILITIES.reviewGet, { reviewId: request.params.reviewId }),
  );

  app.post<{ Params: { reviewId: string }; Body: { verdict: DecisionReviewVerdict; lessonsLearned: string } }>(
    `${API}/decisions/reviews/:reviewId/complete`,
    {
      preHandler: allow("write"),
      schema: {
        summary: "Complete a due post-decision review with verdict and lessons learned",
        tags: ["decisions"],
      },
    },
    (request, reply) =>
      dispatch(request, reply, DECISION_CAPABILITIES.reviewComplete, {
        reviewId: request.params.reviewId,
        ...(request.body ?? {}),
      }),
  );

  app.post<{ Params: { id: string }; Body: { dueAt?: string | number; reviewPeriodDays?: number; broughtForwardReason?: string } }>(
    `${API}/decisions/:id/reviews`,
    {
      preHandler: allow("write"),
      schema: {
        summary: "Schedule or update a post-decision review for one decision",
        tags: ["decisions"],
      },
    },
    (request, reply) =>
      dispatch(request, reply, DECISION_CAPABILITIES.reviewSchedule, {
        decisionId: request.params.id,
        ...(request.body ?? {}),
      }),
  );

  app.get<{ Params: { id: string } }>(
    `${API}/decisions/:id/reviews`,
    {
      preHandler: allow("read"),
      schema: {
        summary: "List post-decision reviews for one decision",
        tags: ["decisions"],
      },
    },
    (request, reply) => dispatch(request, reply, DECISION_CAPABILITIES.reviewList, { decisionId: request.params.id }),
  );

  // ---------------------------------------------------------------------------
  // Context Completeness
  // ---------------------------------------------------------------------------
  app.get<{ Params: { id: string } }>(
    `${API}/decisions/:id/completeness`,
    {
      preHandler: allow("read"),
      schema: {
        summary: "Evaluate live context completeness and known outside-workspace gaps for a decision",
        tags: ["decisions"],
      },
    },
    (request, reply) => dispatch(request, reply, DECISION_CAPABILITIES.contextCompleteness, { decisionId: request.params.id }),
  );

  // ---------------------------------------------------------------------------
  // Value Measures (Admin Reporting, S.1 Protected)
  // ---------------------------------------------------------------------------
  app.get<{
    Querystring: {
      decisionTypeId?: string;
      departmentId?: string;
      processId?: string;
      from?: string;
      to?: string;
      includeDescendants?: string;
    };
  }>(
    `${API}/decisions/measures/summary`,
    {
      preHandler: allow("read"),
      schema: {
        summary: "Read aggregate S.1-protected decision value measures by type, department, and process",
        tags: ["decisions"],
      },
    },
    (request, reply) =>
      dispatch(request, reply, DECISION_CAPABILITIES.measuresSummary, {
        ...(request.query.decisionTypeId ? { decisionTypeId: request.query.decisionTypeId } : {}),
        ...(request.query.departmentId ? { departmentId: request.query.departmentId } : {}),
        ...(request.query.processId ? { processId: request.query.processId } : {}),
        ...(request.query.from ? { from: request.query.from } : {}),
        ...(request.query.to ? { to: request.query.to } : {}),
        ...(request.query.includeDescendants !== undefined
          ? { includeDescendants: request.query.includeDescendants !== "false" && request.query.includeDescendants !== "0" }
          : {}),
      }),
  );

  // ---------------------------------------------------------------------------
  // Retention & Legal Holds
  // ---------------------------------------------------------------------------
  app.get<{ Querystring: { decisionId?: string; projectId?: string; activeOnly?: string } }>(
    `${API}/decisions/governance/holds`,
    {
      preHandler: allow("read"),
      schema: {
        summary: "List decision and project legal holds with pinned material versions",
        tags: ["decisions"],
      },
    },
    (request, reply) =>
      dispatch(request, reply, DECISION_CAPABILITIES.governanceHoldList, {
        ...(request.query.decisionId ? { decisionId: request.query.decisionId } : {}),
        ...(request.query.projectId ? { projectId: request.query.projectId } : {}),
        ...(request.query.activeOnly === "true" || request.query.activeOnly === "1" ? { activeOnly: true } : {}),
      }),
  );

  app.post<{ Body: { decisionId?: string; projectId?: string; retentionRuleId?: string; reason: string; name?: string } }>(
    `${API}/decisions/governance/holds`,
    {
      preHandler: allow("write"),
      schema: {
        summary: "Place a BP21-integrated legal hold on a decision or project",
        tags: ["decisions"],
      },
    },
    (request, reply) => dispatch(request, reply, DECISION_CAPABILITIES.governanceHoldPlace, (request.body ?? {}) as Record<string, unknown>),
  );

  app.post<{ Params: { holdId: string }; Body: { releaseReason?: string } }>(
    `${API}/decisions/governance/holds/:holdId/release`,
    {
      preHandler: allow("write"),
      schema: {
        summary: "Release an active decision or project legal hold",
        tags: ["decisions"],
      },
    },
    (request, reply) =>
      dispatch(request, reply, DECISION_CAPABILITIES.governanceHoldRelease, {
        holdRecordId: request.params.holdId,
        ...(request.body ?? {}),
      }),
  );

  app.post<{ Body: { decisionId: string; materialResourceId?: string; materialRevision?: string; asOf?: string | number } }>(
    `${API}/decisions/governance/retention/check`,
    {
      preHandler: allow("read"),
      schema: {
        summary: "Check whether a decision and its pinned material versions are protected by an active hold or retention rule",
        tags: ["decisions"],
      },
    },
    (request, reply) => dispatch(request, reply, DECISION_CAPABILITIES.governanceRetentionCheck, (request.body ?? {}) as Record<string, unknown>),
  );
}
