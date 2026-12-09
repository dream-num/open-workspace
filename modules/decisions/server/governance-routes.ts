import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { API } from "@open-workspace/core/api";
import { DECISION_CAPABILITIES } from "@open-workspace/core/decisions";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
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

function plainObjectBody(body: unknown): Record<string, unknown> {
  if (body === undefined || body === null || body === "") return {};
  if (typeof body !== "object" || Array.isArray(body)) {
    throw new WorkspaceError("invalid_input", "Request body must be a JSON object.");
  }
  return body as Record<string, unknown>;
}

function parsePositiveIntQuery(raw: string | undefined, name: string, max = 500): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new WorkspaceError("invalid_input", `Query parameter "${name}" must be a positive integer.`);
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 1 || num > max) {
    throw new WorkspaceError("invalid_input", `Query parameter "${name}" must be an integer between 1 and ${max}.`);
  }
  return num;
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
    input: Record<string, unknown> | (() => Record<string, unknown>),
  ) {
    try {
      const resolvedInput = typeof input === "function" ? input() : input;
      const registry = capabilities();
      if (!registry) {
        return reply.code(503).send({ code: "unavailable", message: "Capability registry is not ready." });
      }
      const context = contextFor(
        request.principal!,
        "http",
        (request.headers["x-request-id"] as string | undefined) ?? randomUUID(),
      );
      return await registry.execute(capabilityId, resolvedInput, context);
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
      preHandler: allow("read", { pipeline: true }),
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
      preHandler: allow("read", { pipeline: true }),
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
      preHandler: allow("write", { pipeline: true }),
      schema: {
        summary: "Create or update an organization decision type",
        tags: ["decisions"],
      },
    },
    (request, reply) => dispatch(request, reply, DECISION_CAPABILITIES.typeUpsert, () => plainObjectBody(request.body)),
  );

  app.post<{ Body: { locale?: string; overwriteExisting?: boolean } }>(
    `${API}/decisions/types/seed-starters`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        summary: "Seed the 11 standard translated starter decision types",
        tags: ["decisions"],
      },
    },
    (request, reply) => dispatch(request, reply, DECISION_CAPABILITIES.typeSeedStarters, () => plainObjectBody(request.body)),
  );

  app.delete<{ Params: { id: string } }>(
    `${API}/decisions/types/:id`,
    {
      preHandler: allow("write", { pipeline: true }),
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
      preHandler: allow("read", { pipeline: true }),
      schema: {
        summary: "List post-decision reviews visible to the caller",
        tags: ["decisions"],
      },
    },
    (request, reply) =>
      dispatch(request, reply, DECISION_CAPABILITIES.reviewList, () => {
        const limitNum = parsePositiveIntQuery(request.query.limit, "limit", 200);
        return {
          ...(request.query.decisionId ? { decisionId: request.query.decisionId } : {}),
          ...(request.query.status ? { status: request.query.status } : {}),
          ...(limitNum !== undefined ? { limit: limitNum } : {}),
        };
      }),
  );

  app.post<{ Body: { asOf?: string | number; decisionId?: string; broughtForwardReason?: string } }>(
    `${API}/decisions/reviews/trigger-due`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        summary: "Trigger due post-decision reviews and send P2 owner attention items",
        tags: ["decisions"],
      },
    },
    (request, reply) => dispatch(request, reply, DECISION_CAPABILITIES.reviewTriggerDue, () => plainObjectBody(request.body)),
  );

  app.get<{ Params: { reviewId: string } }>(
    `${API}/decisions/reviews/:reviewId`,
    {
      preHandler: allow("read", { pipeline: true }),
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
      preHandler: allow("write", { pipeline: true }),
      schema: {
        summary: "Complete a due post-decision review with verdict and lessons learned",
        tags: ["decisions"],
      },
    },
    (request, reply) =>
      dispatch(request, reply, DECISION_CAPABILITIES.reviewComplete, () => ({
        ...plainObjectBody(request.body),
        reviewId: request.params.reviewId,
      })),
  );

  app.post<{ Params: { id: string }; Body: { dueAt?: string | number; reviewPeriodDays?: number; broughtForwardReason?: string } }>(
    `${API}/decisions/:id/reviews`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        summary: "Schedule or update a post-decision review for one decision",
        tags: ["decisions"],
      },
    },
    (request, reply) =>
      dispatch(request, reply, DECISION_CAPABILITIES.reviewSchedule, () => ({
        ...plainObjectBody(request.body),
        decisionId: request.params.id,
      })),
  );

  app.get<{ Params: { id: string } }>(
    `${API}/decisions/:id/reviews`,
    {
      preHandler: allow("read", { pipeline: true }),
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
      preHandler: allow("read", { pipeline: true }),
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
      preHandler: allow("read", { pipeline: true }),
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
      preHandler: allow("read", { pipeline: true }),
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
      preHandler: allow("write", { pipeline: true }),
      schema: {
        summary: "Place a BP21-integrated legal hold on a decision or project",
        tags: ["decisions"],
      },
    },
    (request, reply) => dispatch(request, reply, DECISION_CAPABILITIES.governanceHoldPlace, () => plainObjectBody(request.body)),
  );

  app.post<{ Params: { holdId: string }; Body: { releaseReason?: string } }>(
    `${API}/decisions/governance/holds/:holdId/release`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        summary: "Release an active decision or project legal hold",
        tags: ["decisions"],
      },
    },
    (request, reply) =>
      dispatch(request, reply, DECISION_CAPABILITIES.governanceHoldRelease, () => ({
        ...plainObjectBody(request.body),
        holdRecordId: request.params.holdId,
      })),
  );

  app.post<{ Body: { decisionId: string; materialResourceId?: string; materialRevision?: string; asOf?: string | number } }>(
    `${API}/decisions/governance/retention/check`,
    {
      preHandler: allow("read", { pipeline: true }),
      schema: {
        summary: "Check whether a decision and its pinned material versions are protected by an active hold or retention rule",
        tags: ["decisions"],
      },
    },
    (request, reply) => dispatch(request, reply, DECISION_CAPABILITIES.governanceRetentionCheck, () => plainObjectBody(request.body)),
  );
}
