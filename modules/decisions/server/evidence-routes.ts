import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { API } from "@open-workspace/core/api";
import type { EvidenceAssertion, EvidenceKind } from "@open-workspace/core/decisions";
import { isWorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { contextFor } from "@open-workspace/server-core/capabilities";
import type { ServerContext } from "@open-workspace/server-core/module";
import type {
  AddEvidenceCommandInput,
  ConfirmEvidenceCommandInput,
  DecisionEvidenceService,
  WithdrawEvidenceCommandInput,
} from "./evidence-service.ts";
import type { DecisionAnchorResolver } from "./knowledge-decision-anchor.ts";

/*
 * Authenticated HTTP routes for Decision Evidence & `decision` Anchor resolution (BP89).
 * Every route enforces identity via `allow("read")` / `allow("write")` and delegates to the
 * exact same service implementation as the capabilities served over HTTP, MCP, CLI, and Flows.
 */

const HTTP_STATUS: Record<ErrorCode, number> = {
  invalid_input: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  precondition_failed: 412,
  unsupported: 415,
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
  request.log.error(error, "Unhandled decision evidence route error.");
  return reply.code(500).send({ code: "internal", message: "An internal error occurred." });
}

function requestContext(request: FastifyRequest) {
  return contextFor(
    request.principal!,
    "http",
    (request.headers["x-request-id"] as string | undefined) ?? randomUUID(),
  );
}

export function registerEvidenceRoutes(options: {
  app: FastifyInstance;
  allow: ServerContext["allow"];
  evidenceService: DecisionEvidenceService;
  anchorResolver: DecisionAnchorResolver;
}) {
  const { app, allow, evidenceService, anchorResolver } = options;

  app.get<{
    Params: { decisionId: string };
    Querystring: {
      asOf?: string;
      knownAt?: string;
      kind?: EvidenceKind;
      optionId?: string;
      optionVersion?: string;
      assertion?: EvidenceAssertion;
      includeSuperseded?: string;
      limit?: string;
    };
  }>(`${API}/decisions/:decisionId/evidence`, {
    preHandler: allow("read"),
    schema: {
      tags: ["decisions"],
      summary: "List bitemporal evidence items and same-source origin groups for one decision",
    },
  }, async (request, reply) => {
    try {
      const ctx = requestContext(request);
      const q = request.query;
      const parsedVer = q.optionVersion !== undefined ? Number(q.optionVersion) : undefined;
      const parsedLimit = q.limit !== undefined ? Number(q.limit) : undefined;
      return await evidenceService.listEvidenceDetailed(ctx, {
        decisionId: request.params.decisionId,
        ...(q.asOf ? { asOf: q.asOf } : {}),
        ...(q.knownAt ? { knownAt: q.knownAt } : {}),
        ...(q.kind ? { kind: q.kind } : {}),
        ...(q.optionId ? { optionId: q.optionId } : {}),
        ...(parsedVer !== undefined && Number.isInteger(parsedVer) ? { optionVersion: parsedVer } : {}),
        ...(q.assertion ? { assertion: q.assertion } : {}),
        ...(q.includeSuperseded === "true" || q.includeSuperseded === "1" ? { includeSuperseded: true } : {}),
        ...(parsedLimit !== undefined && Number.isInteger(parsedLimit) ? { limit: parsedLimit } : {}),
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{
    Params: { decisionId: string };
    Body: Omit<AddEvidenceCommandInput, "decisionId">;
  }>(`${API}/decisions/:decisionId/evidence`, {
    preHandler: allow("write"),
    schema: {
      tags: ["decisions"],
      summary: "Attach a revision-pinned bitemporal evidence item to a decision",
    },
  }, async (request, reply) => {
    try {
      const ctx = requestContext(request);
      const body = (request.body ?? {}) as Omit<AddEvidenceCommandInput, "decisionId">;
      return await evidenceService.addEvidence(ctx, {
        ...body,
        decisionId: request.params.decisionId,
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  // Strictly scoped to the authenticated caller's own inferred positions (E.3, E.14).
  // Never accepts any userId / authorId query parameter.
  app.get<{ Querystring: { limit?: string } }>(`${API}/decisions/evidence/my-inferred`, {
    preHandler: allow("read"),
    schema: {
      tags: ["decisions"],
      summary: "List pending inferred positions attributed to the signed-in caller across readable decisions",
    },
  }, async (request, reply) => {
    try {
      const ctx = requestContext(request);
      const parsedLimit = request.query.limit !== undefined ? Number(request.query.limit) : undefined;
      const items = await evidenceService.listMyInferredPositions(
        ctx,
        parsedLimit !== undefined && Number.isInteger(parsedLimit) ? parsedLimit : undefined,
      );
      return { items };
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.get<{ Params: { evidenceId: string } }>(`${API}/decisions/evidence/:evidenceId/explain`, {
    preHandler: allow("read"),
    schema: {
      tags: ["decisions"],
      summary: "Explain W3C PROV-O lineage, root origin, and restatements of an evidence item",
    },
  }, async (request, reply) => {
    try {
      const ctx = requestContext(request);
      return await evidenceService.explainEvidence(ctx, request.params.evidenceId);
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{
    Params: { evidenceId: string };
    Body: Omit<ConfirmEvidenceCommandInput, "evidenceId">;
  }>(`${API}/decisions/evidence/:evidenceId/confirm`, {
    preHandler: allow("write"),
    schema: {
      tags: ["decisions"],
      summary: "Confirm or reject an inferred evidence item as the author concerned",
    },
  }, async (request, reply) => {
    try {
      const ctx = requestContext(request);
      const body = (request.body ?? {}) as Omit<ConfirmEvidenceCommandInput, "evidenceId">;
      return await evidenceService.confirmEvidence(ctx, {
        ...body,
        evidenceId: request.params.evidenceId,
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{
    Params: { evidenceId: string };
    Body: Omit<WithdrawEvidenceCommandInput, "evidenceId">;
  }>(`${API}/decisions/evidence/:evidenceId/withdraw`, {
    preHandler: allow("write"),
    schema: {
      tags: ["decisions"],
      summary: "Bitemporally withdraw an evidence item without overwriting history",
    },
  }, async (request, reply) => {
    try {
      const ctx = requestContext(request);
      const body = (request.body ?? {}) as Omit<WithdrawEvidenceCommandInput, "evidenceId">;
      return await evidenceService.withdrawEvidence(ctx, {
        ...body,
        evidenceId: request.params.evidenceId,
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.get<{
    Params: { decisionId: string };
    Querystring: { option?: string; version?: string; revision?: string };
  }>(`${API}/decisions/:decisionId/anchor`, {
    preHandler: allow("read"),
    schema: {
      tags: ["decisions"],
      summary: "Resolve a pinned decision PassageAnchor under the caller's live permissions",
    },
  }, async (request, reply) => {
    try {
      const ctx = requestContext(request);
      const q = request.query;
      const version = q.version !== undefined ? Number(q.version) : undefined;
      return await anchorResolver.resolve(ctx, {
        decisionId: request.params.decisionId,
        ...(q.option ? { optionId: q.option } : {}),
        ...(version !== undefined && Number.isInteger(version) && version >= 1 ? { version } : {}),
        ...(q.revision ? { revision: q.revision } : {}),
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });
}
