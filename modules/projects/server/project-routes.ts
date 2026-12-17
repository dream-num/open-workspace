import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { API } from "@open-workspace/core/api";
import { PROJECT_CAPABILITIES } from "@open-workspace/core/projects";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { contextFor, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ServerContext } from "@open-workspace/server-core/module";

/*
 * Authenticated HTTP routes for Project access, Projects, Asynchronous Advisor,
 * and Post-Decision Watches (ADR 0122).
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
  request.log.error(error, "Unhandled projects route error.");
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

  // --- Shared Project access ---

  app.get(`${API}/projects/identity/me`, {
    preHandler: allow("read", { pipeline: true }),
    schema: { tags: ["projects"], summary: "Read caller's live Project access snapshot" },
  }, async (request, reply) => {
    try {
      return await exec(request, PROJECT_CAPABILITIES.identityMe, {});
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  // --- Projects collection ---

  app.get<{ Querystring: { state?: string; role?: string; scope?: string; memberId?: string; limit?: string } }>(`${API}/projects/p`, {
    preHandler: allow("read", { pipeline: true }),
    schema: { tags: ["projects"], summary: "List Projects visible to caller (mine, shared, or team)" },
  }, async (request, reply) => {
    try {
      const q = request.query;
      const limit = q.limit ? Number(q.limit) : undefined;
      return await exec(request, PROJECT_CAPABILITIES.goalList, {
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

  app.post<{ Body: Record<string, unknown> }>(`${API}/projects/p`, {
    preHandler: allow("write", { pipeline: true }),
    schema: { tags: ["projects"], summary: "Create a Project" },
  }, async (request, reply) => {
    try {
      const created = await exec(request, PROJECT_CAPABILITIES.goalCreate, asPlainBody(request.body));
      return reply.code(201).send(created);
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  // --- Single Project ---

  app.get<{ Params: { projectId: string } }>(`${API}/projects/p/:projectId`, {
    preHandler: allow("read", { pipeline: true }),
    schema: { tags: ["projects"], summary: "Get a Project" },
  }, async (request, reply) => {
    try {
      return await exec(request, PROJECT_CAPABILITIES.goalGet, { projectId: request.params.projectId });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.patch<{ Params: { projectId: string }; Body: Record<string, unknown> }>(`${API}/projects/p/:projectId`, {
    preHandler: allow("write", { pipeline: true }),
    schema: { tags: ["projects"], summary: "Update a Project" },
  }, async (request, reply) => {
    try {
      return await exec(request, PROJECT_CAPABILITIES.goalUpdate, {
        ...asPlainBody(request.body),
        projectId: request.params.projectId,
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.put<{ Params: { projectId: string }; Body: Record<string, unknown> }>(`${API}/projects/p/:projectId/participants`, {
    preHandler: allow("write", { pipeline: true }),
    schema: { tags: ["projects"], summary: "Set participants and roles on a Project" },
  }, async (request, reply) => {
    try {
      return await exec(request, PROJECT_CAPABILITIES.goalParticipantsSet, {
        ...asPlainBody(request.body),
        projectId: request.params.projectId,
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{ Params: { projectId: string }; Body: Record<string, unknown> }>(`${API}/projects/p/:projectId/bindings`, {
    preHandler: allow("write", { pipeline: true }),
    schema: { tags: ["projects"], summary: "Bind a workspace resource to a Project" },
  }, async (request, reply) => {
    try {
      const bound = await exec(request, PROJECT_CAPABILITIES.goalBind, {
        ...asPlainBody(request.body),
        projectId: request.params.projectId,
      });
      return reply.code(201).send(bound);
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.delete<{ Params: { projectId: string }; Body: Record<string, unknown> }>(`${API}/projects/p/:projectId/bindings`, {
    preHandler: allow("write", { pipeline: true }),
    schema: { tags: ["projects"], summary: "Unbind a workspace resource from a Project" },
  }, async (request, reply) => {
    try {
      return await exec(request, PROJECT_CAPABILITIES.goalUnbind, {
        ...asPlainBody(request.body),
        projectId: request.params.projectId,
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{ Params: { projectId: string }; Body: Record<string, unknown> }>(`${API}/projects/p/:projectId/archive`, {
    preHandler: allow("write", { pipeline: true }),
    schema: { tags: ["projects"], summary: "Archive a completed Project" },
  }, async (request, reply) => {
    try {
      return await exec(request, PROJECT_CAPABILITIES.goalArchive, {
        ...asPlainBody(request.body),
        projectId: request.params.projectId,
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{ Params: { projectId: string }; Body: Record<string, unknown> }>(`${API}/projects/p/:projectId/reopen`, {
    preHandler: allow("write", { pipeline: true }),
    schema: { tags: ["projects"], summary: "Reopen an archived Project" },
  }, async (request, reply) => {
    try {
      return await exec(request, PROJECT_CAPABILITIES.goalReopen, {
        ...asPlainBody(request.body),
        projectId: request.params.projectId,
      });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  // --- Asynchronous Decision Advisor ---

  app.post<{ Params: { projectId: string } }>(`${API}/projects/p/:projectId/advisor/run`, {
    preHandler: allow("write", { pipeline: true }),
    schema: { tags: ["projects"], summary: "Run the Decision Advisor on a Project" },
  }, async (request, reply) => {
    try {
      return await exec(request, PROJECT_CAPABILITIES.advisorRun, { projectId: request.params.projectId });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.get<{ Params: { projectId: string }; Querystring: { status?: string } }>(
    `${API}/projects/p/:projectId/advisor/findings`,
    {
      preHandler: allow("read", { pipeline: true }),
      schema: { tags: ["projects"], summary: "List Decision Advisor findings on a Project" },
    },
    async (request, reply) => {
      try {
        return await exec(request, PROJECT_CAPABILITIES.advisorFindingsList, {
          projectId: request.params.projectId,
          ...(request.query.status ? { status: request.query.status } : {}),
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.patch<{ Params: { projectId: string; findingId: string }; Body: Record<string, unknown> }>(
    `${API}/projects/p/:projectId/advisor/findings/:findingId`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: { tags: ["projects"], summary: "Update status of a Decision Advisor finding" },
    },
    async (request, reply) => {
      try {
        return await exec(request, PROJECT_CAPABILITIES.advisorFindingUpdate, {
          ...asPlainBody(request.body),
          projectId: request.params.projectId,
          findingId: request.params.findingId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  // --- Post-Decision Watches ---

  app.post<{ Params: { projectId: string }; Body: Record<string, unknown> }>(`${API}/projects/p/:projectId/watches`, {
    preHandler: allow("write", { pipeline: true }),
    schema: { tags: ["projects"], summary: "Create a post-decision watch on a Project" },
  }, async (request, reply) => {
    try {
      const watch = await exec(request, PROJECT_CAPABILITIES.watchCreate, {
        ...asPlainBody(request.body),
        projectId: request.params.projectId,
      });
      return reply.code(201).send(watch);
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.get<{ Params: { projectId: string }; Querystring: { status?: string } }>(
    `${API}/projects/p/:projectId/watches`,
    {
      preHandler: allow("read", { pipeline: true }),
      schema: { tags: ["projects"], summary: "List post-decision watches on a Project" },
    },
    async (request, reply) => {
      try {
        return await exec(request, PROJECT_CAPABILITIES.watchList, {
          projectId: request.params.projectId,
          ...(request.query.status ? { status: request.query.status } : {}),
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.post<{ Params: { projectId: string } }>(`${API}/projects/p/:projectId/watches/evaluate`, {
    preHandler: allow("write", { pipeline: true }),
    schema: { tags: ["projects"], summary: "Evaluate post-decision watches on a Project" },
  }, async (request, reply) => {
    try {
      return await exec(request, PROJECT_CAPABILITIES.watchEvaluate, { projectId: request.params.projectId });
    } catch (error) {
      return sendError(request, reply, error);
    }
  });

  app.post<{ Params: { projectId: string; watchId: string } }>(
    `${API}/projects/p/:projectId/watches/:watchId/dismiss`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: { tags: ["projects"], summary: "Dismiss a post-decision watch" },
    },
    async (request, reply) => {
      try {
        return await exec(request, PROJECT_CAPABILITIES.watchDismiss, {
          projectId: request.params.projectId,
          watchId: request.params.watchId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  // --- Flexible Project Reports (Sites, Smart Docs, Docs, Slides) ---

  app.post<{ Params: { projectId: string }; Body: Record<string, unknown> }>(
    `${API}/projects/p/:projectId/reports`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: { tags: ["projects"], summary: "Generate a Briefing Site, Smart Doc, Doc, or Slide deck from a Project" },
    },
    async (request, reply) => {
      try {
        const report = await exec(request, PROJECT_CAPABILITIES.reportGenerate, {
          ...asPlainBody(request.body),
          projectId: request.params.projectId,
        });
        return reply.code(201).send(report);
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.get<{ Params: { projectId: string } }>(
    `${API}/projects/p/:projectId/reports`,
    {
      preHandler: allow("read", { pipeline: true }),
      schema: { tags: ["projects"], summary: "List generated reports for a Project" },
    },
    async (request, reply) => {
      try {
        return await exec(request, PROJECT_CAPABILITIES.reportList, { projectId: request.params.projectId });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.get<{ Querystring: { type?: string; id?: string } }>(
    `${API}/projects/goal-reports/by-resource`,
    {
      preHandler: allow("read", { pipeline: true }),
      schema: { tags: ["projects"], summary: "Look up generated Project report metadata by workspace resource" },
    },
    async (request, reply) => {
      try {
        const type = request.query.type?.trim();
        const id = request.query.id?.trim();
        if (!type || !id) {
          throw new WorkspaceError("invalid_input", "Query parameters 'type' and 'id' are required.");
        }
        return await exec(request, PROJECT_CAPABILITIES.reportForResource, {
          resource: { type, id },
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  // --- Unified Authorization Sharing & OA Approval Initiation ---

  app.get<{ Params: { projectId: string } }>(
    `${API}/projects/p/:projectId/shares`,
    {
      preHandler: allow("read", { pipeline: true }),
      schema: { tags: ["projects"], summary: "List unified authorization share grants on a Project" },
    },
    async (request, reply) => {
      try {
        return await exec(request, PROJECT_CAPABILITIES.goalShareList, { projectId: request.params.projectId });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.post<{ Params: { projectId: string }; Body: Record<string, unknown> }>(
    `${API}/projects/p/:projectId/shares`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: { tags: ["projects"], summary: "Share a Project with a user, group, or department via unified authorization" },
    },
    async (request, reply) => {
      try {
        return await exec(request, PROJECT_CAPABILITIES.goalShareGrant, {
          ...asPlainBody(request.body),
          projectId: request.params.projectId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.delete<{ Params: { projectId: string }; Body: Record<string, unknown> }>(
    `${API}/projects/p/:projectId/shares`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: { tags: ["projects"], summary: "Revoke a share grant from a Project via unified authorization" },
    },
    async (request, reply) => {
      try {
        return await exec(request, PROJECT_CAPABILITIES.goalShareRevoke, {
          ...asPlainBody(request.body),
          projectId: request.params.projectId,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.post<{ Params: { projectId: string }; Body: Record<string, unknown> }>(
    `${API}/projects/p/:projectId/approvals`,
    {
      preHandler: allow("write", { pipeline: true }),
      schema: { tags: ["projects"], summary: "Start an OA approval workflow request bound to a Project" },
    },
    async (request, reply) => {
      try {
        const res = await exec(request, PROJECT_CAPABILITIES.goalApprovalStart, {
          ...asPlainBody(request.body),
          projectId: request.params.projectId,
        });
        return reply.code(201).send(res);
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );
}
