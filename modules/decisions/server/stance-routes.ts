import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { API } from "@open-workspace/core/api";
import { isWorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { contextFor } from "@open-workspace/server-core/capabilities";
import type { ServerContext } from "@open-workspace/server-core/module";
import { STANCE_PROPOSAL_SOURCE_KINDS, type StanceProposalSourceKind } from "./stance-repository.ts";
import type { DecisionStanceService, SetStanceInput, WithdrawStanceInput } from "./stance-service.ts";

/*
 * BP90 — HTTP routes for decision stance proposals and stances (E.15, DEC-BP-115).
 * Every route enforces live identity via `allow("read")` / `allow("write")` and calls the exact
 * same `DecisionStanceService` implementation served over MCP, CLI, and Flows.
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
  request.log.error(error, "Unhandled decision stance route error.");
  return reply.code(500).send({ code: "internal", message: "An internal error occurred." });
}

export function registerDecisionStanceRoutes(options: {
  app: FastifyInstance;
  allow: ServerContext["allow"];
  service: DecisionStanceService;
}) {
  const { app, allow, service } = options;

  app.get<{
    Querystring: {
      sourceKind?: StanceProposalSourceKind;
      sourcePrefix?: string;
      sourceId?: string;
      decisionId?: string;
    };
  }>(
    `${API}/decisions/stance-proposals`,
    {
      preHandler: allow("read"),
      schema: {
        summary: "List visible linked stance proposals for one container (conversation, document, minutes, or decision)",
        tags: ["decisions"],
        querystring: {
          type: "object",
          properties: {
            sourceKind: { type: "string", enum: [...STANCE_PROPOSAL_SOURCE_KINDS] },
            sourcePrefix: { type: "string", minLength: 1, maxLength: 300 },
            sourceId: { type: "string", minLength: 1, maxLength: 300 },
            decisionId: { type: "string", minLength: 1, maxLength: 200 },
          },
        },
      },
    },
    async (request, reply) => {
      try {
        const context = contextFor(request.principal!, "http", (request.headers["x-request-id"] as string | undefined) ?? randomUUID());
        const { sourceKind, sourcePrefix, sourceId, decisionId } = request.query;
        if (!decisionId && !sourceKind) {
          return reply.code(400).send({ code: "invalid_input", message: "sourceKind or decisionId is required." });
        }
        const proposals = await service.listProposalsForContainer(context, {
          sourceKind: sourceKind ?? "chat_message",
          ...(sourcePrefix ? { sourcePrefix } : {}),
          ...(sourceId ? { sourceId } : {}),
          ...(decisionId ? { decisionId } : {}),
        });
        return { proposals };
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.get<{
    Params: { id: string };
    Querystring: { optionId?: string; optionVersion?: string; includeHistory?: string };
  }>(
    `${API}/decisions/:id/stances`,
    {
      preHandler: allow("read"),
      schema: {
        summary: "List stated stances and resolved decider notice for one decision",
        tags: ["decisions"],
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", minLength: 1, maxLength: 200 } },
        },
        querystring: {
          type: "object",
          properties: {
            optionId: { type: "string", minLength: 1, maxLength: 200 },
            optionVersion: { type: "string" },
            includeHistory: { type: "string" },
          },
        },
      },
    },
    async (request, reply) => {
      try {
        const context = contextFor(request.principal!, "http", (request.headers["x-request-id"] as string | undefined) ?? randomUUID());
        const ver = request.query.optionVersion ? Number(request.query.optionVersion) : undefined;
        return await service.listStances(context, {
          decisionId: request.params.id,
          ...(request.query.optionId ? { optionId: request.query.optionId } : {}),
          ...(ver !== undefined && Number.isInteger(ver) && ver >= 1 ? { optionVersion: ver } : {}),
          includeHistory: request.query.includeHistory === "true" || request.query.includeHistory === "1",
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.post<{
    Params: { id: string };
    Body: Omit<SetStanceInput, "decisionId">;
  }>(
    `${API}/decisions/:id/stances`,
    {
      preHandler: allow("write"),
      schema: {
        summary: "Record or change a stated non-voting stance on a decision option version",
        tags: ["decisions"],
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", minLength: 1, maxLength: 200 } },
        },
      },
    },
    async (request, reply) => {
      try {
        const context = contextFor(request.principal!, "http", (request.headers["x-request-id"] as string | undefined) ?? randomUUID());
        return await service.setStance(context, {
          ...request.body,
          decisionId: request.params.id,
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.delete<{
    Params: { id: string };
    Querystring: { optionId?: string; optionVersion?: string; onBehalfOfUserId?: string };
    Body?: Partial<Omit<WithdrawStanceInput, "decisionId">>;
  }>(
    `${API}/decisions/:id/stances`,
    {
      preHandler: allow("write"),
      schema: {
        summary: "Withdraw the caller's active stance on a decision option version bitemporally",
        tags: ["decisions"],
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", minLength: 1, maxLength: 200 } },
        },
        querystring: {
          type: "object",
          properties: {
            optionId: { type: "string", minLength: 1, maxLength: 200 },
            optionVersion: { type: "string" },
            onBehalfOfUserId: { type: "string", minLength: 1, maxLength: 200 },
          },
        },
      },
    },
    async (request, reply) => {
      try {
        const context = contextFor(request.principal!, "http", (request.headers["x-request-id"] as string | undefined) ?? randomUUID());
        const optionId = request.body?.optionId ?? request.query.optionId ?? "";
        const qVer = request.query.optionVersion ? Number(request.query.optionVersion) : undefined;
        const optionVersion = request.body?.optionVersion ?? (qVer !== undefined && Number.isInteger(qVer) && qVer >= 1 ? qVer : undefined);
        const onBehalfOfUserId = request.body?.onBehalfOfUserId ?? request.query.onBehalfOfUserId;
        if (!optionId.trim()) {
          return reply.code(400).send({ code: "invalid_input", message: "optionId is required." });
        }
        return await service.withdrawStance(context, {
          decisionId: request.params.id,
          optionId,
          ...(optionVersion !== undefined ? { optionVersion } : {}),
          ...(onBehalfOfUserId ? { onBehalfOfUserId } : {}),
        });
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );
}
