import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { API } from "@open-workspace/core/api";
import { DECISION_GOAL_CAPABILITIES } from "@open-workspace/core/decision-goals";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { contextFor, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ServerContext } from "@open-workspace/server-core/module";

/*
 * Authenticated HTTP routes for Decision Identity, Decision Goals, Asynchronous Advisor,
 * and Post-Decision Watches (ADR 0117).
 *
 * Every route requires live identity (`allow("read" | "write", { pipeline: true })`)
 * and dispatches exclusively through `CapabilityRegistry.execute(...)`.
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
  request.log.error(error, "Unhandled decision goals route error.");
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

export function registerGoalRoutes(options: {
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

  // --- Shared Decision Identity ---

  app.get(`${API}/decisions/identity/me`, {
    preHandler: allow("read", { pipeline: true }),
    schema: { tags: ["decisions"], summary: "Read caller's live Decision Identity snapshot" },
  }, async (request, reply) => {
    try {
      return await exec(request, DECISION_GOAL_CAPABILITIES.identityMe, {});
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  // --- Decision Goals collection ---

  app.get<{ Querystring: { state?: string; role?: string; scope?: string; memberId?: string; limit?: string } }>(`${API}/decisions/goals`, {
    preHandler: allow("read", { pipeline: true }),
    schema: { tags: ["decisions"], summary: "List Decision Goals visible to caller (mine, shared, or team)" },
  }, async (request, reply) => {
    try {
      const q = request.query;
      const limit = q.limit ? Number(q.limit) : undefined;
      return await exec(request, DECISION_GOAL_CAPABILITIES.goalList, {
        ...(q.state ? { state: q.state } : {}),
        ...(q.role ? { role: q.role } : {}),
        ...(q.scope ? { scope: q.scope } : {}),
        ...(q.memberId ? { memberId: q.memberId } : {}),
        ...(limit && Number.isFinite(limit) ? { limit: Math.trunc(limit) } : {}),
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{ Body: Record<string, unknown> }>(`${API}/decisions/goals`, {
    preHandler: allow("write", { pipeline: true }),
    schema: { tags: ["decisions"], summary: "Create a Decision Goal" },
  }, async (request, reply) => {
    try {
      const created = await exec(request, DECISION_GOAL_CAPABILITIES.goalCreate, asPlainBody(request.body));
      return reply.code(201).send(created);
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  // --- Single Decision Goal ---

  app.get<{ Params: { goalId: string } }>(`${API}/decisions/goals/:goalId`, {
    preHandler: allow("read", { pipeline: true }),
    schema: { tags: ["decisions"], summary: "Get a Decision Goal" },
  }, async (request, reply) => {
    try {
      return await exec(request, DECISION_GOAL_CAPABILITIES.goalGet, { goalId: request.params.goalId });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.patch<{ Params: { goalId: string }; Body: Record<string, unknown> }>(`${API}/decisions/goals/:goalId`, {
    preHandler: allow("write", { pipeline: true }),
    schema: { tags: ["decisions"], summary: "Update a Decision Goal" },
  }, async (request, reply) => {
    try {
      return await exec(request, DECISION_GOAL_CAPABILITIES.goalUpdate, {
        ...asPlainBody(request.body),
        goalId: request.params.goalId,
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.put<{ Params: { goalId: string }; Body: Record<string, unknown> }>(`${API}/decisions/goals/:goalId/participants`, {
    preHandler: allow("write", { pipeline: true }),
    schema: { tags: ["decisions"], summary: "Set participants and roles on a Decision Goal" },
  }, async (request, reply) => {
    try {
      return await exec(request, DECISION_GOAL_CAPABILITIES.goalParticipantsSet, {
        ...asPlainBody(request.body),
        goalId: request.params.goalId,
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{ Params: { goalId: string }; Body: Record<string, unknown> }>(`${API}/decisions/goals/:goalId/bindings`, {
    preHandler: allow("write", { pipeline: true }),
    schema: { tags: ["decisions"], summary: "Bind a workspace resource to a Decision Goal" },
  }, async (request, reply) => {
    try {
      const bound = await exec(request, DECISION_GOAL_CAPABILITIES.goalBind, {
        ...asPlainBody(request.body),
        goalId: request.params.goalId,
      });
      return reply.code(201).send(bound);
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.delete<{ Params: { goalId: string }; Body: Record<string, unknown> }>(`${API}/decisions/goals/:goalId/bindings`, {
    preHandler: allow("write", { pipeline: true }),
    schema: { tags: ["decisions"], summary: "Unbind a workspace resource from a Decision Goal" },
  }, async (request, reply) => {
    try {
      return await exec(request, DECISION_GOAL_CAPABILITIES.goalUnbind, {
        ...asPlainBody(request.body),
        goalId: request.params.goalId,
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{ Params: { goalId: string }; Body: Record<string, unknown> }>(`${API}/decisions/goals/:goalId/archive`, {
    preHandler: allow("write", { pipeline: true }),
    schema: { tags: ["decisions"], summary: "Archive a completed Decision Goal" },
  }, async (request, reply) => {
    try {
      return await exec(request, DECISION_GOAL_CAPABILITIES.goalArchive, {
        ...asPlainBody(request.body),
        goalId: request.params.goalId,
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{ Params: { goalId: string }; Body: Record<string, unknown> }>(`${API}/decisions/goals/:goalId/reopen`, {
    preHandler: allow("write", { pipeline: true }),
    schema: { tags: ["decisions"], summary: "Reopen an archived Decision Goal" },
  }, async (request, reply) => {
    try {
      return await exec(request, DECISION_GOAL_CAPABILITIES.goalReopen, {
        ...asPlainBody(request.body),
        goalId: request.params.goalId,
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  // --- Asynchronous Decision Advisor ---

  app.post<{ Params: { goalId: string } }>(`${API}/decisions/goals/:goalId/advisor/run`, {
    preHandler: allow("write", { pipeline: true }),
    schema: { tags: ["decisions"], summary: "Run the Decision Advisor on a Decision Goal" },
  }, async (request, reply) => {
    try {
      return await exec(request, DECISION_GOAL_CAPABILITIES.advisorRun, { goalId: request.params.goalId });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.get<{ Params: { goalId: string }; Querystring: { status?: string } }>(
    `${API}/decisions/goals/:goalId/advisor/findings`,
    {
      preHandler: allow("read", { pipeline: true }),
      schema: { tags: ["decisions"], summary: "List Decision Advisor findings on a Decision Goal" },
    },
    async (request, reply) => {
      try {
        return await exec(request, DECISION_GOAL_CAPABILITIES.advisorFindingsList, {
          goalId: request.params.goalId,
          ...(request.query.status ? { status: request.query.status } : {}),
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.patch<{ Params: { goalId: string; findingId: string }; Body: Record<string, unknown> }>(
    `${API}/decisions/goals/:goalId/advisor/findings/:findingId`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: { tags: ["decisions"], summary: "Update status of a Decision Advisor finding" },
    },
    async (request, reply) => {
      try {
        return await exec(request, DECISION_GOAL_CAPABILITIES.advisorFindingUpdate, {
          ...asPlainBody(request.body),
          goalId: request.params.goalId,
          findingId: request.params.findingId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  // --- Post-Decision Watches ---

  app.post<{ Params: { goalId: string }; Body: Record<string, unknown> }>(`${API}/decisions/goals/:goalId/watches`, {
    preHandler: allow("write", { pipeline: true }),
    schema: { tags: ["decisions"], summary: "Create a post-decision watch on a Decision Goal" },
  }, async (request, reply) => {
    try {
      const watch = await exec(request, DECISION_GOAL_CAPABILITIES.watchCreate, {
        ...asPlainBody(request.body),
        goalId: request.params.goalId,
      });
      return reply.code(201).send(watch);
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.get<{ Params: { goalId: string }; Querystring: { status?: string } }>(
    `${API}/decisions/goals/:goalId/watches`,
    {
      preHandler: allow("read", { pipeline: true }),
      schema: { tags: ["decisions"], summary: "List post-decision watches on a Decision Goal" },
    },
    async (request, reply) => {
      try {
        return await exec(request, DECISION_GOAL_CAPABILITIES.watchList, {
          goalId: request.params.goalId,
          ...(request.query.status ? { status: request.query.status } : {}),
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.post<{ Params: { goalId: string } }>(`${API}/decisions/goals/:goalId/watches/evaluate`, {
    preHandler: allow("write", { pipeline: true }),
    schema: { tags: ["decisions"], summary: "Evaluate post-decision watches on a Decision Goal" },
  }, async (request, reply) => {
    try {
      return await exec(request, DECISION_GOAL_CAPABILITIES.watchEvaluate, { goalId: request.params.goalId });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{ Params: { goalId: string; watchId: string } }>(
    `${API}/decisions/goals/:goalId/watches/:watchId/dismiss`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: { tags: ["decisions"], summary: "Dismiss a post-decision watch" },
    },
    async (request, reply) => {
      try {
        return await exec(request, DECISION_GOAL_CAPABILITIES.watchDismiss, {
          goalId: request.params.goalId,
          watchId: request.params.watchId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  // --- Flexible Decision Goal Reports (Sites, Smart Docs, Docs, Slides) ---

  app.post<{ Params: { goalId: string }; Body: Record<string, unknown> }>(
    `${API}/decisions/goals/:goalId/reports`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: { tags: ["decisions"], summary: "Generate a Briefing Site, Smart Doc, Doc, or Slide deck from a Decision Goal" },
    },
    async (request, reply) => {
      try {
        const report = await exec(request, DECISION_GOAL_CAPABILITIES.reportGenerate, {
          ...asPlainBody(request.body),
          goalId: request.params.goalId,
        });
        return reply.code(201).send(report);
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.get<{ Params: { goalId: string } }>(
    `${API}/decisions/goals/:goalId/reports`,
    {
      preHandler: allow("read", { pipeline: true }),
      schema: { tags: ["decisions"], summary: "List generated reports for a Decision Goal" },
    },
    async (request, reply) => {
      try {
        return await exec(request, DECISION_GOAL_CAPABILITIES.reportList, { goalId: request.params.goalId });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.get<{ Querystring: { type?: string; id?: string } }>(
    `${API}/decisions/goal-reports/by-resource`,
    {
      preHandler: allow("read", { pipeline: true }),
      schema: { tags: ["decisions"], summary: "Look up generated Decision Goal report metadata by workspace resource" },
    },
    async (request, reply) => {
      try {
        const type = request.query.type?.trim();
        const id = request.query.id?.trim();
        if (!type || !id) {
          throw new WorkspaceError("invalid_input", "Query parameters 'type' and 'id' are required.");
        }
        return await exec(request, DECISION_GOAL_CAPABILITIES.reportForResource, {
          resource: { type, id },
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  // --- Unified Authorization Sharing & OA Approval Initiation ---

  app.get<{ Params: { goalId: string } }>(
    `${API}/decisions/goals/:goalId/shares`,
    {
      preHandler: allow("read", { pipeline: true }),
      schema: { tags: ["decisions"], summary: "List unified authorization share grants on a Decision Goal" },
    },
    async (request, reply) => {
      try {
        return await exec(request, DECISION_GOAL_CAPABILITIES.goalShareList, { goalId: request.params.goalId });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.post<{ Params: { goalId: string }; Body: Record<string, unknown> }>(
    `${API}/decisions/goals/:goalId/shares`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: { tags: ["decisions"], summary: "Share a Decision Goal with a user, group, or department via unified authorization" },
    },
    async (request, reply) => {
      try {
        return await exec(request, DECISION_GOAL_CAPABILITIES.goalShareGrant, {
          ...asPlainBody(request.body),
          goalId: request.params.goalId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.delete<{ Params: { goalId: string }; Body: Record<string, unknown> }>(
    `${API}/decisions/goals/:goalId/shares`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: { tags: ["decisions"], summary: "Revoke a share grant from a Decision Goal via unified authorization" },
    },
    async (request, reply) => {
      try {
        return await exec(request, DECISION_GOAL_CAPABILITIES.goalShareRevoke, {
          ...asPlainBody(request.body),
          goalId: request.params.goalId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.post<{ Params: { goalId: string }; Body: Record<string, unknown> }>(
    `${API}/decisions/goals/:goalId/approvals`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: { tags: ["decisions"], summary: "Start an OA approval workflow request bound to a Decision Goal" },
    },
    async (request, reply) => {
      try {
        const res = await exec(request, DECISION_GOAL_CAPABILITIES.goalApprovalStart, {
          ...asPlainBody(request.body),
          goalId: request.params.goalId,
        });
        return reply.code(201).send(res);
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );
}
