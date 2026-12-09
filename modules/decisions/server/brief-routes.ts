import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { API } from "@open-workspace/core/api";
import type { DecisionScope } from "@open-workspace/core/decisions";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { contextFor, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ServerContext } from "@open-workspace/server-core/module";
import { DECISION_BRIEF_CAPABILITIES } from "./brief-capabilities.ts";

/*
 * BP75 — Authenticated HTTP routes for Decision Briefs, Bitemporal Rationale,
 * Rights-Filtered Precedent Search, and Structured Conditions.
 *
 * Every route enforces live identity via `allow("read", { pipeline: true })` / `allow("write", { pipeline: true })`
 * and dispatches exclusively through `CapabilityRegistry.execute(...)` so OAuth grants, AJV schemas,
 * `memberAvailability`, module `isOn`, and restore-hold gates apply uniformly across channels.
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
  request.log.error(error, "Unhandled decision brief/precedent route error.");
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
  if (body === undefined || body === null) return {};
  if (typeof body !== "object" || Array.isArray(body)) {
    throw new WorkspaceError("invalid_input", "Request body must be a JSON object.");
  }
  return body as Record<string, unknown>;
}

function parseOptionalInt(raw: string | undefined, name: string, min = 1): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min) {
    throw new WorkspaceError("invalid_input", `${name} must be an integer >= ${min}.`);
  }
  return parsed;
}

export function registerBriefRoutes(options: {
  app: FastifyInstance;
  allow: ServerContext["allow"];
  capabilities: () => CapabilityRegistry | undefined;
}) {
  const { app, allow, capabilities } = options;

  const exec = async (request: FastifyRequest, capId: string, input: Record<string, unknown>) => {
    const registry = capabilities();
    if (!registry) {
      throw new WorkspaceError("unavailable", "Capability registry is not available.");
    }
    return registry.execute(capId, input, requestContext(request));
  };

  // --- Precedents & Recurring Exceptions (register static paths before :decisionId param routes!) ---

  app.get<{
    Querystring: {
      query?: string;
      typeId?: string;
      projectId?: string;
      entityIds?: string;
      knownAt?: string;
      inForceAsOf?: string;
      scope?: DecisionScope;
      excludeDecisionId?: string;
      limit?: string;
    };
  }>(`${API}/decisions/precedents`, {
    preHandler: allow("read", { pipeline: true }),
    schema: {
      tags: ["decisions"],
      summary: "Search rights-filtered past decisions with E.5 scope labels and explicit conditions",
    },
  }, async (request, reply) => {
    try {
      const q = request.query;
      const limit = parseOptionalInt(q.limit, "limit", 1);
      const entityIds = q.entityIds
        ? q.entityIds.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;
      return await exec(request, DECISION_BRIEF_CAPABILITIES.precedentSearch, {
        query: q.query ?? "",
        ...(q.typeId ? { typeId: q.typeId } : {}),
        ...(q.projectId ? { projectId: q.projectId } : {}),
        ...(entityIds?.length ? { entityIds } : {}),
        ...(q.knownAt ? { knownAt: q.knownAt } : {}),
        ...(q.inForceAsOf ? { inForceAsOf: q.inForceAsOf } : {}),
        ...(q.scope ? { scope: q.scope } : {}),
        ...(q.excludeDecisionId ? { excludeDecisionId: q.excludeDecisionId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{ Body: Record<string, unknown> }>(`${API}/decisions/precedents/search`, {
    preHandler: allow("read", { pipeline: true }),
    schema: {
      tags: ["decisions"],
      summary: "Search rights-filtered past decisions with structured filters and bitemporal knownAt",
    },
  }, async (request, reply) => {
    try {
      const body = asPlainBody(request.body);
      return await exec(request, DECISION_BRIEF_CAPABILITIES.precedentSearch, {
        query: typeof body.query === "string" ? body.query : "",
        ...body,
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.get<{
    Querystring: { policyId?: string; windowDays?: string; threshold?: string };
  }>(`${API}/decisions/precedents/exceptions`, {
    preHandler: allow("read", { pipeline: true }),
    schema: {
      tags: ["decisions"],
      summary: "Count recurring one-off policy exceptions across readable decisions for policy review",
    },
  }, async (request, reply) => {
    try {
      const q = request.query;
      const windowDays = parseOptionalInt(q.windowDays, "windowDays", 1);
      const threshold = parseOptionalInt(q.threshold, "threshold", 1);
      return await exec(request, DECISION_BRIEF_CAPABILITIES.precedentExceptionCount, {
        policyId: q.policyId ?? "",
        ...(windowDays !== undefined ? { windowDays } : {}),
        ...(threshold !== undefined ? { threshold } : {}),
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  // --- Decision Briefs (Z.4) ---

  app.post<{ Params: { decisionId: string }; Body: Record<string, unknown> }>(
    `${API}/decisions/:decisionId/briefs`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Generate or submit a one-page decision brief under the caller's live rights",
      },
    },
    async (request, reply) => {
      try {
        const body = asPlainBody(request.body);
        return await exec(request, DECISION_BRIEF_CAPABILITIES.briefGenerate, {
          ...body,
          decisionId: request.params.decisionId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.get<{ Params: { decisionId: string }; Querystring: { limit?: string } }>(
    `${API}/decisions/:decisionId/briefs`,
    {
      preHandler: allow("read", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "List decision briefs generated for the current reader",
      },
    },
    async (request, reply) => {
      try {
        const limit = parseOptionalInt(request.query.limit, "limit", 1);
        return await exec(request, DECISION_BRIEF_CAPABILITIES.briefList, {
          decisionId: request.params.decisionId,
          ...(limit !== undefined ? { limit } : {}),
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.get<{ Params: { decisionId: string } }>(
    `${API}/decisions/:decisionId/brief`,
    {
      preHandler: allow("read", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Read the latest decision brief generated for the current reader",
      },
    },
    async (request, reply) => {
      try {
        return await exec(request, DECISION_BRIEF_CAPABILITIES.briefGet, {
          decisionId: request.params.decisionId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.get<{ Params: { decisionId: string; briefId: string } }>(
    `${API}/decisions/:decisionId/briefs/:briefId`,
    {
      preHandler: allow("read", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Read one decision brief by id under the caller's live rights",
      },
    },
    async (request, reply) => {
      try {
        return await exec(request, DECISION_BRIEF_CAPABILITIES.briefGet, {
          decisionId: request.params.decisionId,
          briefId: request.params.briefId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.post<{ Params: { decisionId: string }; Body: Record<string, unknown> }>(
    `${API}/decisions/:decisionId/brief/share`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Share a decision brief by regenerating it strictly under the recipient's live rights",
      },
    },
    async (request, reply) => {
      try {
        const body = asPlainBody(request.body);
        return await exec(request, DECISION_BRIEF_CAPABILITIES.briefShare, {
          ...body,
          decisionId: request.params.decisionId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.post<{ Params: { decisionId: string; briefId: string }; Body: Record<string, unknown> }>(
    `${API}/decisions/:decisionId/briefs/:briefId/share`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Share a specific decision brief version by regenerating under the recipient's live rights",
      },
    },
    async (request, reply) => {
      try {
        const body = asPlainBody(request.body);
        return await exec(request, DECISION_BRIEF_CAPABILITIES.briefShare, {
          ...body,
          decisionId: request.params.decisionId,
          briefId: request.params.briefId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  // --- Rationale Drafting & Bitemporal History (Z.5) ---

  app.post<{ Params: { decisionId: string }; Body: Record<string, unknown> }>(
    `${API}/decisions/:decisionId/rationale/draft`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Draft 1-2 sentences of decision rationale from authorized context when a model is configured",
      },
    },
    async (request, reply) => {
      try {
        const body = asPlainBody(request.body);
        return await exec(request, DECISION_BRIEF_CAPABILITIES.rationaleDraft, {
          ...body,
          decisionId: request.params.decisionId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.post<{ Params: { decisionId: string }; Body: Record<string, unknown> }>(
    `${API}/decisions/:decisionId/rationale`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Record or edit a decision's rationale as a new bitemporal version",
      },
    },
    async (request, reply) => {
      try {
        const body = asPlainBody(request.body);
        return await exec(request, DECISION_BRIEF_CAPABILITIES.rationaleRecord, {
          ...body,
          decisionId: request.params.decisionId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.get<{
    Params: { decisionId: string };
    Querystring: { asOf?: string; knownAt?: string; includeSuperseded?: string };
  }>(
    `${API}/decisions/:decisionId/rationale/history`,
    {
      preHandler: allow("read", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Read bitemporal rationale version history for a decision",
      },
    },
    async (request, reply) => {
      try {
        const q = request.query;
        return await exec(request, DECISION_BRIEF_CAPABILITIES.rationaleHistory, {
          decisionId: request.params.decisionId,
          ...(q.asOf ? { asOf: q.asOf } : {}),
          ...(q.knownAt ? { knownAt: q.knownAt } : {}),
          ...(q.includeSuperseded === "true" || q.includeSuperseded === "1"
            ? { includeSuperseded: true }
            : q.includeSuperseded === "false" || q.includeSuperseded === "0"
              ? { includeSuperseded: false }
              : {}),
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  // --- Structured Conditions (Z.17 E.5) ---

  app.get<{
    Params: { decisionId: string };
    Querystring: { optionId?: string; optionVersion?: string; knownAt?: string; includeSuperseded?: string; watchableOnly?: string };
  }>(
    `${API}/decisions/:decisionId/conditions`,
    {
      preHandler: allow("read", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "List structured explicit conditions on a decision with E.5 scope labels",
      },
    },
    async (request, reply) => {
      try {
        const q = request.query;
        const optionVersion = parseOptionalInt(q.optionVersion, "optionVersion", 1);
        return await exec(request, DECISION_BRIEF_CAPABILITIES.conditionList, {
          decisionId: request.params.decisionId,
          ...(q.optionId ? { optionId: q.optionId } : {}),
          ...(optionVersion !== undefined ? { optionVersion } : {}),
          ...(q.knownAt ? { knownAt: q.knownAt } : {}),
          ...(q.includeSuperseded === "true" || q.includeSuperseded === "1" ? { includeSuperseded: true } : {}),
          ...(q.watchableOnly === "true" || q.watchableOnly === "1" ? { watchableOnly: true } : {}),
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.post<{ Params: { decisionId: string }; Body: Record<string, unknown> }>(
    `${API}/decisions/:decisionId/conditions`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Add an explicit structured condition with watchability and E.5 scope to a decision",
      },
    },
    async (request, reply) => {
      try {
        const body = asPlainBody(request.body);
        return await exec(request, DECISION_BRIEF_CAPABILITIES.conditionAdd, {
          ...body,
          decisionId: request.params.decisionId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );
}
