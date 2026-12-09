import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { API } from "@open-workspace/core/api";
import { DECISION_CAPABILITIES, type EvidenceAssertion, type EvidenceKind } from "@open-workspace/core/decisions";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { contextFor, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ServerContext } from "@open-workspace/server-core/module";

/*
 * Authenticated HTTP routes for Decision Evidence & `decision` Anchor resolution (BP89).
 * Every route enforces identity via `allow("read")` / `allow("write")` and dispatches through
 * `CapabilityRegistry.execute(...)` so AJV schema validation, `audited: true`, `GrantStore`,
 * `memberAvailability`, and EN3 restore-hold gates apply uniformly across HTTP, MCP, CLI, and Flows.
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

export function registerEvidenceRoutes(options: {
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
      const q = request.query;
      const optionVersion = parseOptionalInt(q.optionVersion, "optionVersion", 1);
      const limit = parseOptionalInt(q.limit, "limit", 1);
      return await exec(request, DECISION_CAPABILITIES.evidenceList, {
        decisionId: request.params.decisionId,
        ...(q.asOf ? { asOf: q.asOf } : {}),
        ...(q.knownAt ? { knownAt: q.knownAt } : {}),
        ...(q.kind ? { kind: q.kind } : {}),
        ...(q.optionId ? { optionId: q.optionId } : {}),
        ...(optionVersion !== undefined ? { optionVersion } : {}),
        ...(q.assertion ? { assertion: q.assertion } : {}),
        ...(q.includeSuperseded === "true" || q.includeSuperseded === "1" ? { includeSuperseded: true } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{
    Params: { decisionId: string };
    Body: Record<string, unknown>;
  }>(`${API}/decisions/:decisionId/evidence`, {
    preHandler: allow("write"),
    schema: {
      tags: ["decisions"],
      summary: "Attach a revision-pinned bitemporal evidence item to a decision",
    },
  }, async (request, reply) => {
    try {
      const body = asPlainBody(request.body);
      return await exec(request, DECISION_CAPABILITIES.evidenceAdd, {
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
      const limit = parseOptionalInt(request.query.limit, "limit", 1);
      return await exec(request, "decisions.evidence.mine", {
        ...(limit !== undefined ? { limit } : {}),
      });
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
      return await exec(request, DECISION_CAPABILITIES.evidenceExplain, {
        evidenceId: request.params.evidenceId,
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{
    Params: { evidenceId: string };
    Body: Record<string, unknown>;
  }>(`${API}/decisions/evidence/:evidenceId/confirm`, {
    preHandler: allow("write"),
    schema: {
      tags: ["decisions"],
      summary: "Confirm or reject an inferred evidence item as the author concerned",
    },
  }, async (request, reply) => {
    try {
      const body = asPlainBody(request.body);
      return await exec(request, DECISION_CAPABILITIES.evidenceConfirm, {
        ...body,
        evidenceId: request.params.evidenceId,
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{
    Params: { evidenceId: string };
    Body: Record<string, unknown>;
  }>(`${API}/decisions/evidence/:evidenceId/withdraw`, {
    preHandler: allow("write"),
    schema: {
      tags: ["decisions"],
      summary: "Bitemporally withdraw an evidence item without overwriting history",
    },
  }, async (request, reply) => {
    try {
      const body = asPlainBody(request.body);
      return await exec(request, DECISION_CAPABILITIES.evidenceWithdraw, {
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
      const q = request.query;
      const version = parseOptionalInt(q.version, "version", 1);
      return await exec(request, "decisions.anchor.resolve", {
        decisionId: request.params.decisionId,
        ...(q.option ? { optionId: q.option } : {}),
        ...(version !== undefined ? { version } : {}),
        ...(q.revision ? { revision: q.revision } : {}),
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });
}
