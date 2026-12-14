import { DECISION_GOAL_CAPABILITIES } from "@open-workspace/core/decision-goals";
import {
  AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES,
  DECISION_CAPABILITIES,
} from "@open-workspace/core/decisions";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { contextFor, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { DecisionRightsQuery } from "@open-workspace/server-core/decisions";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { FastifyReply, FastifyRequest } from "fastify";
import type {
  GrantAgentDecisionDelegationInput,
  UpsertDecisionRightsRuleInput,
} from "./decision-rights-service.ts";

/*
 * HTTP routes for Unified Authorization Decision Rights (BP74).
 * Every route guards identity via `allow(..., { pipeline: true })` and executes through the unified
 * capability pipeline (`CapabilityRegistry.execute`), enforcing identical validation, OAuth/admin
 * checks, availability guards, and audit logging across REST, capabilities, and MCP.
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

export function registerDecisionRightsRoutes(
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

  app.get<{ Querystring: { decisionTypeId?: string; departmentId?: string } }>(
    "/workspace-api/authorization/decision-rights",
    {
      preHandler: allow("read", { pipeline: true }),
      schema: {
        tags: ["authorization"],
        summary: "List unified authorization decision-rights rules",
      },
    },
    async (request, reply) =>
      handle(reply, () => run(request, AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.list, request.query ?? {})),
  );

  app.get<{ Querystring: { decisionTypeId?: string; departmentId?: string } }>(
    "/workspace-api/authorization/decision-rights/export.csv",
    {
      preHandler: allow("read", { pipeline: true }),
      schema: {
        tags: ["authorization"],
        summary: "Export decision-rights rules as CSV",
      },
    },
    async (request, reply) =>
      handle(reply, () => run(request, AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.exportCsv, request.query ?? {})),
  );

  app.post<{ Body: { csv: string; dryRun?: boolean } }>(
    "/workspace-api/authorization/decision-rights/import.csv",
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["authorization"],
        summary: "Validate or import decision-rights rules from CSV",
      },
    },
    async (request, reply) =>
      handle(reply, () => run(request, AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.importCsv, request.body)),
  );

  app.post<{ Body: DecisionRightsQuery }>(
    "/workspace-api/authorization/decision-rights/who-decides",
    {
      preHandler: allow("read", { pipeline: true }),
      schema: {
        tags: ["authorization"],
        summary: "Evaluate who decides for a draft decision or query",
      },
    },
    async (request, reply) =>
      handle(reply, () => run(request, DECISION_CAPABILITIES.rightsWhoDecides, request.body)),
  );

  app.get<{ Querystring: { delegatingUserId?: string; agentId?: string; decisionTypeId?: string; status?: "active" | "revoked" | "expired" } }>(
    "/workspace-api/authorization/decision-rights/delegations",
    {
      preHandler: allow("read", { pipeline: true }),
      schema: {
        tags: ["authorization"],
        summary: "List AX1 agent decision delegations",
      },
    },
    async (request, reply) =>
      handle(reply, () => run(request, AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.delegationList, request.query ?? {})),
  );

  app.post<{ Body: GrantAgentDecisionDelegationInput }>(
    "/workspace-api/authorization/decision-rights/delegations",
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["authorization"],
        summary: "Grant or update an AX1 agent decision delegation",
      },
    },
    async (request, reply) =>
      handle(reply, () => run(request, AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.delegationGrant, request.body)),
  );

  app.delete<{ Params: { id: string } }>(
    "/workspace-api/authorization/decision-rights/delegations/:id",
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["authorization"],
        summary: "Revoke an AX1 agent decision delegation",
      },
    },
    async (request, reply) =>
      handle(reply, () => run(request, AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.delegationRevoke, { id: request.params.id })),
  );

  app.get<{ Params: { id: string } }>(
    "/workspace-api/authorization/decision-rights/:id",
    {
      preHandler: allow("read", { pipeline: true }),
      schema: {
        tags: ["authorization"],
        summary: "Get one decision-rights rule by id",
      },
    },
    async (request, reply) =>
      handle(reply, () => run(request, AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.get, { id: request.params.id })),
  );

  app.post<{ Body: UpsertDecisionRightsRuleInput }>(
    "/workspace-api/authorization/decision-rights",
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["authorization"],
        summary: "Create or update a decision-rights rule",
      },
    },
    async (request, reply) =>
      handle(reply, () => run(request, AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.upsert, request.body)),
  );

  app.get(
    "/workspace-api/authorization/goal-policy",
    {
      preHandler: allow("read", { pipeline: true }),
      schema: {
        tags: ["authorization"],
        summary: "Read the organization Decision Goal initiation policy",
      },
    },
    async (request, reply) =>
      handle(reply, () => run(request, DECISION_GOAL_CAPABILITIES.policyGet, {})),
  );

  app.put<{ Body: Record<string, unknown> }>(
    "/workspace-api/authorization/goal-policy",
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["authorization"],
        summary: "Update the organization Decision Goal initiation policy",
      },
    },
    async (request, reply) =>
      handle(reply, () => run(request, DECISION_GOAL_CAPABILITIES.policySet, request.body ?? {})),
  );

  app.delete<{ Params: { id: string } }>(
    "/workspace-api/authorization/decision-rights/:id",
    {
      preHandler: allow("write", { pipeline: true }),
      schema: {
        tags: ["authorization"],
        summary: "Delete a decision-rights rule",
      },
    },
    async (request, reply) =>
      handle(reply, () => run(request, AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.delete, { id: request.params.id })),
  );
}
