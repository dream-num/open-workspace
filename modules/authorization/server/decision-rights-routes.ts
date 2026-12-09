import {
  AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES,
  DECISION_CAPABILITIES,
} from "@open-workspace/core/decisions";
import { isWorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { contextFor } from "@open-workspace/server-core/capabilities";
import type { DecisionRightsQuery } from "@open-workspace/server-core/decisions";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { FastifyReply } from "fastify";
import type {
  DecisionRightsService,
  GrantAgentDecisionDelegationInput,
  UpsertDecisionRightsRuleInput,
} from "./decision-rights-service.ts";

/*
 * HTTP routes for Unified Authorization Decision Rights (BP74).
 * Every route asks identity through `context.allow(...)` and executes the exact same service as capabilities & MCP.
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

export function registerDecisionRightsRoutes(server: ServerContext, service: DecisionRightsService): void {
  const { app, allow } = server;

  app.get<{ Querystring: { decisionTypeId?: string; departmentId?: string } }>(
    "/workspace-api/authorization/decision-rights",
    {
      preHandler: allow("read", { instead: AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.list }),
      schema: {
        tags: ["authorization"],
        summary: "List unified authorization decision-rights rules",
      },
    },
    async (request, reply) =>
      handle(reply, async () => {
        const ctx = contextFor(request.principal!, "page", request.id);
        return { rules: await service.listRules(ctx, request.query ?? {}) };
      }),
  );

  app.get<{ Params: { id: string } }>(
    "/workspace-api/authorization/decision-rights/:id",
    {
      preHandler: allow("read", { instead: AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.get }),
      schema: {
        tags: ["authorization"],
        summary: "Get one decision-rights rule by id",
      },
    },
    async (request, reply) =>
      handle(reply, async () => {
        const ctx = contextFor(request.principal!, "page", request.id);
        return service.getRule(ctx, request.params.id);
      }),
  );

  app.post<{ Body: UpsertDecisionRightsRuleInput }>(
    "/workspace-api/authorization/decision-rights",
    {
      preHandler: allow("write", { instead: AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.upsert }),
      schema: {
        tags: ["authorization"],
        summary: "Create or update a decision-rights rule",
      },
    },
    async (request, reply) =>
      handle(reply, async () => {
        const ctx = contextFor(request.principal!, "page", request.id);
        return service.upsertRule(ctx, request.body);
      }),
  );

  app.delete<{ Params: { id: string } }>(
    "/workspace-api/authorization/decision-rights/:id",
    {
      preHandler: allow("write", { instead: AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.delete }),
      schema: {
        tags: ["authorization"],
        summary: "Delete a decision-rights rule",
      },
    },
    async (request, reply) =>
      handle(reply, async () => {
        const ctx = contextFor(request.principal!, "page", request.id);
        return service.deleteRule(ctx, request.params.id);
      }),
  );

  app.get<{ Querystring: { decisionTypeId?: string; departmentId?: string } }>(
    "/workspace-api/authorization/decision-rights/export.csv",
    {
      preHandler: allow("read", { instead: AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.exportCsv }),
      schema: {
        tags: ["authorization"],
        summary: "Export decision-rights rules as CSV",
      },
    },
    async (request, reply) =>
      handle(reply, async () => {
        const ctx = contextFor(request.principal!, "page", request.id);
        return service.exportCsv(ctx, request.query ?? {});
      }),
  );

  app.post<{ Body: { csv: string; dryRun?: boolean } }>(
    "/workspace-api/authorization/decision-rights/import.csv",
    {
      preHandler: allow("write", { instead: AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.importCsv }),
      schema: {
        tags: ["authorization"],
        summary: "Validate or import decision-rights rules from CSV",
      },
    },
    async (request, reply) =>
      handle(reply, async () => {
        const ctx = contextFor(request.principal!, "page", request.id);
        return service.importCsv(ctx, request.body);
      }),
  );

  app.post<{ Body: DecisionRightsQuery }>(
    "/workspace-api/authorization/decision-rights/who-decides",
    {
      preHandler: allow("read", { instead: DECISION_CAPABILITIES.rightsWhoDecides }),
      schema: {
        tags: ["authorization"],
        summary: "Evaluate who decides for a draft decision or query",
      },
    },
    async (request, reply) =>
      handle(reply, async () => {
        const ctx = contextFor(request.principal!, "page", request.id);
        return service.whoDecides(ctx, request.body);
      }),
  );

  app.get<{ Querystring: { delegatingUserId?: string; agentId?: string; decisionTypeId?: string; status?: "active" | "revoked" | "expired" } }>(
    "/workspace-api/authorization/decision-rights/delegations",
    {
      preHandler: allow("read", { instead: AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.delegationList }),
      schema: {
        tags: ["authorization"],
        summary: "List AX1 agent decision delegations",
      },
    },
    async (request, reply) =>
      handle(reply, async () => {
        const ctx = contextFor(request.principal!, "page", request.id);
        return { delegations: await service.listDelegations(ctx, request.query ?? {}) };
      }),
  );

  app.post<{ Body: GrantAgentDecisionDelegationInput }>(
    "/workspace-api/authorization/decision-rights/delegations",
    {
      preHandler: allow("write", { instead: AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.delegationGrant }),
      schema: {
        tags: ["authorization"],
        summary: "Grant or update an AX1 agent decision delegation",
      },
    },
    async (request, reply) =>
      handle(reply, async () => {
        const ctx = contextFor(request.principal!, "page", request.id);
        return service.grantDelegation(ctx, request.body);
      }),
  );

  app.delete<{ Params: { id: string } }>(
    "/workspace-api/authorization/decision-rights/delegations/:id",
    {
      preHandler: allow("write", { instead: AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.delegationRevoke }),
      schema: {
        tags: ["authorization"],
        summary: "Revoke an AX1 agent decision delegation",
      },
    },
    async (request, reply) =>
      handle(reply, async () => {
        const ctx = contextFor(request.principal!, "page", request.id);
        return service.revokeDelegation(ctx, request.params.id);
      }),
  );
}
