import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { API } from "@open-workspace/core/api";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { contextFor, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ServerContext } from "@open-workspace/server-core/module";
import { POLICY_CAPABILITIES } from "./policy-capabilities.ts";

/*
 * BP84-Lite — Authenticated HTTP Routes for Policies in Force Lite.
 *
 * Every route enforces live identity via `allow("read" | "write", { pipeline: true })`
 * and dispatches exclusively through `CapabilityRegistry.execute(...)`.
 * Static policy routes are registered before `:policyId` / `:decisionId` parameter routes.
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
  request.log.error(error, "Unhandled decision policies route error.");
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

export function registerPolicyRoutes(options: {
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

  // --- Static policy paths first ---

  app.post<{ Body: Record<string, unknown> }>(`${API}/decisions/policies/drafts`, {
    preHandler: allow("write", { pipeline: true }),
    schema: {
      tags: ["decisions"],
      summary: "Create a draft policy version linked to a Drive file",
    },
  }, async (request, reply) => {
    try {
      const body = asPlainBody(request.body);
      const created = await exec(request, POLICY_CAPABILITIES.createDraft, body);
      return reply.code(201).send(created);
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.get<{
    Querystring: { asOf?: string; slug?: string; departmentId?: string; decisionTypeId?: string; query?: string };
  }>(`${API}/decisions/policies/in-force`, {
    preHandler: allow("read", { pipeline: true }),
    schema: {
      tags: ["decisions"],
      summary: "List approved locked policies in force as of an optional date",
    },
  }, async (request, reply) => {
    try {
      const q = request.query;
      return await exec(request, POLICY_CAPABILITIES.inForce, {
        ...(q.asOf ? { asOf: q.asOf } : {}),
        ...(q.slug ? { slug: q.slug } : {}),
        ...(q.departmentId ? { departmentId: q.departmentId } : {}),
        ...(q.decisionTypeId ? { decisionTypeId: q.decisionTypeId } : {}),
        ...(q.query ? { query: q.query } : {}),
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.get<{
    Querystring: { asOf?: string; query?: string };
  }>(`${API}/decisions/policies/mine`, {
    preHandler: allow("read", { pipeline: true }),
    schema: {
      tags: ["decisions"],
      summary: "List active in-force policies applicable to the caller's organization and departments",
    },
  }, async (request, reply) => {
    try {
      const q = request.query;
      return await exec(request, POLICY_CAPABILITIES.mine, {
        ...(q.asOf ? { asOf: q.asOf } : {}),
        ...(q.query ? { query: q.query } : {}),
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{ Body: Record<string, unknown> }>(`${API}/decisions/policies/answer`, {
    preHandler: allow("read", { pipeline: true }),
    schema: {
      tags: ["decisions"],
      summary: "Answer a date-aware policy question strictly from the policy version in force on asOf",
    },
  }, async (request, reply) => {
    try {
      const body = asPlainBody(request.body);
      return await exec(request, POLICY_CAPABILITIES.answerForDate, body);
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  // --- Parameterized policy routes ---

  app.patch<{ Params: { policyId: string }; Body: Record<string, unknown> }>(
    `${API}/decisions/policies/:policyId/draft`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Update a draft policy version (refuses locked immutable versions)",
      },
    },
    async (request, reply) => {
      try {
        const body = asPlainBody(request.body);
        return await exec(request, POLICY_CAPABILITIES.updateDraft, {
          ...body,
          policyId: request.params.policyId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.post<{ Params: { policyId: string }; Body: Record<string, unknown> }>(
    `${API}/decisions/policies/:policyId/approve-lock`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Approve and lock a draft policy version with an effectiveFrom date",
      },
    },
    async (request, reply) => {
      try {
        const body = asPlainBody(request.body);
        return await exec(request, POLICY_CAPABILITIES.approveAndLock, {
          ...body,
          policyId: request.params.policyId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.post<{ Params: { policyId: string } }>(
    `${API}/decisions/policies/:policyId/opened`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Record that the caller opened a policy version so the Updated badge clears",
      },
    },
    async (request, reply) => {
      try {
        return await exec(request, POLICY_CAPABILITIES.markOpened, {
          policyId: request.params.policyId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.get<{ Params: { policyId: string } }>(
    `${API}/decisions/policies/:policyId`,
    {
      preHandler: allow("read", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Read a single policy version by id under caller department isolation",
      },
    },
    async (request, reply) => {
      try {
        return await exec(request, POLICY_CAPABILITIES.get, {
          policyId: request.params.policyId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  // --- Decision Policy Pinning & Exceptions ---

  app.get<{ Params: { decisionId: string } }>(
    `${API}/decisions/:decisionId/policies`,
    {
      preHandler: allow("read", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "List pinned policy versions and exceptions on a readable decision",
      },
    },
    async (request, reply) => {
      try {
        return await exec(request, POLICY_CAPABILITIES.listPins, {
          decisionId: request.params.decisionId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.post<{ Params: { decisionId: string }; Body: Record<string, unknown> }>(
    `${API}/decisions/:decisionId/policies/pin`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Pin an approved in-force policy version onto a decision (with optional exception)",
      },
    },
    async (request, reply) => {
      try {
        const body = asPlainBody(request.body);
        const created = await exec(request, POLICY_CAPABILITIES.pinToDecision, {
          ...body,
          decisionId: request.params.decisionId,
        });
        return reply.code(201).send(created);
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.post<{ Params: { decisionId: string }; Body: Record<string, unknown> }>(
    `${API}/decisions/:decisionId/policies/exception`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["decisions"],
        summary: "Record an above-limit one-off exception against an in-force policy version on a decision",
      },
    },
    async (request, reply) => {
      try {
        const body = asPlainBody(request.body);
        const created = await exec(request, POLICY_CAPABILITIES.recordException, {
          ...body,
          decisionId: request.params.decisionId,
        });
        return reply.code(201).send(created);
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );
}
