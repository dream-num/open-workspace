import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { pinnedAnchorSchema, type PinnedAnchor } from "@open-workspace/core/anchors";
import { API } from "@open-workspace/core/api";
import { QUICK_STANCE_KINDS, type QuickStanceKind } from "@open-workspace/core/decisions";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { suiteDisabledReason } from "@open-workspace/core/feature-suites";
import { contextFor, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { FeatureSuitesService } from "@open-workspace/server-core/feature-suites";
import type { ServerContext } from "@open-workspace/server-core/module";
import { DECISION_STANCE_CAPABILITIES } from "./stance-capabilities.ts";
import { STANCE_PROPOSAL_SOURCE_KINDS, type StanceProposalSourceKind } from "./stance-repository.ts";
import type { DecisionStanceService, SetStanceInput, WithdrawStanceInput } from "./stance-service.ts";

/*
 * BP90 — HTTP routes for decision stance proposals and stances (E.15, DEC-BP-115).
 * Every route enforces live identity via `allow("read")` / `allow("write")`, strict request schema
 * validation, and dispatches stance actions through `CapabilityRegistry.execute(...)` so OAuth
 * `GrantStore` grant-items, `memberAvailability`, module `isOn`, audit, and schema checks apply
 * identically across HTTP, MCP, CLI, and Flows.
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
  request.log.error(error, "Unhandled decision stance route error.");
  return reply.code(500).send({ code: "internal", message: "An internal error occurred." });
}

export function registerDecisionStanceRoutes(options: {
  app: FastifyInstance;
  allow: ServerContext["allow"];
  service: DecisionStanceService;
  capabilities: () => CapabilityRegistry | undefined;
  featureSuites?: () => FeatureSuitesService | undefined;
}) {
  const { app, allow, service, capabilities, featureSuites } = options;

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
          additionalProperties: false,
          properties: {
            sourceKind: { type: "string", enum: [...STANCE_PROPOSAL_SOURCE_KINDS] },
            sourcePrefix: { type: "string", minLength: 2, maxLength: 300 },
            sourceId: { type: "string", minLength: 1, maxLength: 300 },
            decisionId: { type: "string", minLength: 1, maxLength: 200 },
          },
        },
      },
    },
    async (request, reply) => {
      try {
        const context = contextFor(
          request.principal!,
          "http",
          (request.headers["x-request-id"] as string | undefined) ?? randomUUID(),
        );
        const { sourceKind, sourcePrefix, sourceId, decisionId } = request.query;
        if (!decisionId && !sourceKind) {
          return reply.code(400).send({ code: "invalid_input", message: "sourceKind or decisionId is required." });
        }
        if (decisionId && !sourceKind && !sourcePrefix && !sourceId) {
          const registry = capabilities();
          if (registry) {
            const listed = (await registry.execute(DECISION_STANCE_CAPABILITIES.list, { decisionId }, context)) as {
              proposals: unknown[];
            };
            return { proposals: listed.proposals };
          }
        }
        if (sourceKind && sourceId && !sourcePrefix && !decisionId) {
          const registry = capabilities();
          if (registry) {
            const listed = (await registry.execute(
              DECISION_STANCE_CAPABILITIES.list,
              { sourceKind, sourceId },
              context,
            )) as { proposals: unknown[] };
            return { proposals: listed.proposals };
          }
        }
        const suites = featureSuites?.();
        if (suites && !(await suites.isEnabled(context.workspace, "decisions.governance"))) {
          throw new WorkspaceError("not_enabled", suiteDisabledReason("decisions.governance"));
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
          additionalProperties: false,
          required: ["id"],
          properties: { id: { type: "string", minLength: 1, maxLength: 200 } },
        },
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            optionId: { type: "string", minLength: 1, maxLength: 200 },
            optionVersion: { type: "string", pattern: "^[1-9][0-9]*$" },
            includeHistory: { type: "string", enum: ["true", "false", "1", "0"] },
          },
        },
      },
    },
    async (request, reply) => {
      try {
        const context = contextFor(
          request.principal!,
          "http",
          (request.headers["x-request-id"] as string | undefined) ?? randomUUID(),
        );
        const ver = request.query.optionVersion ? Number(request.query.optionVersion) : undefined;
        const input = {
          decisionId: request.params.id,
          ...(request.query.optionId ? { optionId: request.query.optionId } : {}),
          ...(ver !== undefined && Number.isInteger(ver) && ver >= 1 ? { optionVersion: ver } : {}),
          includeHistory: request.query.includeHistory === "true" || request.query.includeHistory === "1",
        };
        const registry = capabilities();
        return registry
          ? await registry.execute(DECISION_STANCE_CAPABILITIES.list, input, context)
          : await service.listStances(context, input);
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );

  app.post<{
    Params: { id: string };
    Body: {
      optionId: string;
      optionVersion?: number;
      stance: QuickStanceKind;
      conditionText?: string;
      questionText?: string;
      anchor?: PinnedAnchor;
      proposalId?: string;
      sourcePlatform?: string;
      onBehalfOfUserId?: string;
    };
  }>(
    `${API}/decisions/:id/stances`,
    {
      preHandler: allow("write"),
      schema: {
        summary: "Record or change a stated non-voting stance on a decision option version",
        tags: ["decisions"],
        params: {
          type: "object",
          additionalProperties: false,
          required: ["id"],
          properties: { id: { type: "string", minLength: 1, maxLength: 200 } },
        },
        body: {
          type: "object",
          required: ["optionId", "stance"],
          properties: {
            optionId: { type: "string", minLength: 1, maxLength: 200 },
            optionVersion: { type: "integer", minimum: 1 },
            stance: { type: "string", enum: [...QUICK_STANCE_KINDS] },
            conditionText: { type: "string", minLength: 1, maxLength: 1000 },
            questionText: { type: "string", minLength: 1, maxLength: 1000 },
            anchor: pinnedAnchorSchema,
            proposalId: { type: "string", minLength: 1, maxLength: 200 },
            sourcePlatform: { type: "string", maxLength: 80 },
            onBehalfOfUserId: { type: "string", minLength: 1, maxLength: 200 },
          },
        },
      },
    },
    async (request, reply) => {
      try {
        const context = contextFor(
          request.principal!,
          "http",
          (request.headers["x-request-id"] as string | undefined) ?? randomUUID(),
        );
        const input: SetStanceInput = {
          ...request.body,
          decisionId: request.params.id,
        };
        const registry = capabilities();
        return registry
          ? await registry.execute(DECISION_STANCE_CAPABILITIES.set, input, context)
          : await service.setStance(context, input);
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
          additionalProperties: false,
          required: ["id"],
          properties: { id: { type: "string", minLength: 1, maxLength: 200 } },
        },
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            optionId: { type: "string", minLength: 1, maxLength: 200 },
            optionVersion: { type: "string", pattern: "^[1-9][0-9]*$" },
            onBehalfOfUserId: { type: "string", minLength: 1, maxLength: 200 },
          },
        },
      },
    },
    async (request, reply) => {
      try {
        const context = contextFor(
          request.principal!,
          "http",
          (request.headers["x-request-id"] as string | undefined) ?? randomUUID(),
        );
        const body = request.body;
        if (body !== undefined && body !== null) {
          if (typeof body !== "object" || Array.isArray(body)) {
            return reply.code(400).send({ code: "invalid_input", message: "Request body must be a JSON object." });
          }
          const allowed = new Set(["optionId", "optionVersion", "onBehalfOfUserId"]);
          for (const key of Object.keys(body)) {
            if (!allowed.has(key)) {
              return reply.code(400).send({ code: "invalid_input", message: `Unknown field: ${key}.` });
            }
          }
        }
        const optionId = body?.optionId ?? request.query.optionId ?? "";
        const qVer = request.query.optionVersion ? Number(request.query.optionVersion) : undefined;
        const optionVersion =
          body?.optionVersion ??
          (qVer !== undefined && Number.isInteger(qVer) && qVer >= 1 ? qVer : undefined);
        const onBehalfOfUserId = body?.onBehalfOfUserId ?? request.query.onBehalfOfUserId;
        if (!optionId.trim()) {
          return reply.code(400).send({ code: "invalid_input", message: "optionId is required." });
        }
        const input: WithdrawStanceInput = {
          decisionId: request.params.id,
          optionId,
          ...(optionVersion !== undefined ? { optionVersion } : {}),
          ...(onBehalfOfUserId ? { onBehalfOfUserId } : {}),
        };
        const registry = capabilities();
        return registry
          ? await registry.execute(DECISION_STANCE_CAPABILITIES.withdraw, input, context)
          : await service.withdrawStance(context, input);
      } catch (error) {
        return sendError(request, reply, error);
      }
    },
  );
}
