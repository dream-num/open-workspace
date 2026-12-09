import { API } from "@open-workspace/core/api";
import { WorkspaceError } from "@open-workspace/core/errors";
import { DECISION_OUTCOME_CAPABILITIES } from "@open-workspace/core/outcomes-stages";
import { contextFor, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ServerContext } from "@open-workspace/server-core/module";

/*
 * Authenticated HTTP helper routes for Z.17 E.6 Bitemporal Decision Outcome Ladder (BP77).
 * Dispatches every call through `CapabilityRegistry.execute(...)` with `{ pipeline: true }` so AJV
 * schema validation, `audited: true`, `GrantStore` grant-items, `memberAvailability`, and `isOn`
 * apply identically to HTTP, MCP, CLI, and Flows.
 */

export function registerOutcomeLadderRoutes(
  server: ServerContext,
  capabilities: () => CapabilityRegistry | undefined,
): void {
  const { app, allow } = server;

  function requireRegistry(): CapabilityRegistry {
    const registry = capabilities();
    if (!registry) {
      throw new WorkspaceError("unavailable", "Capability registry is not available.");
    }
    return registry;
  }

  app.get<{
    Params: { id: string };
    Querystring: { asOf?: string; knownAt?: string };
  }>(`${API}/decisions/:id/outcomes`, {
    preHandler: allow("read", { pipeline: true }),
    schema: {
      summary: "List a decision's bitemporal outcome ladder steps with optional asOf and knownAt time-travel parameters",
      tags: ["decisions"],
    },
  }, async (request) => {
    const ctx = contextFor(request.principal!, "http", request.id);
    return requireRegistry().execute(
      DECISION_OUTCOME_CAPABILITIES.list,
      {
        decisionId: request.params.id,
        ...(request.query.asOf ? { asOf: request.query.asOf } : {}),
        ...(request.query.knownAt ? { knownAt: request.query.knownAt } : {}),
      },
      ctx,
    );
  });

  app.post<{
    Params: { id: string };
    Body: Record<string, unknown>;
  }>(`${API}/decisions/:id/outcomes/steps`, {
    preHandler: allow("write", { pipeline: true }),
    schema: {
      summary: "Record or advance a step on a decision's bitemporal outcome ladder",
      tags: ["decisions"],
    },
  }, async (request) => {
    const ctx = contextFor(request.principal!, "http", request.id);
    const body = request.body && typeof request.body === "object" && !Array.isArray(request.body)
      ? request.body
      : {};
    return requireRegistry().execute(
      DECISION_OUTCOME_CAPABILITIES.recordStep,
      {
        ...body,
        decisionId: request.params.id,
      },
      ctx,
    );
  });

  app.post<{
    Params: { id: string };
    Body: Record<string, unknown>;
  }>(`${API}/decisions/:id/outcomes/withdraw`, {
    preHandler: allow("write", { pipeline: true }),
    schema: {
      summary: "Bitemporally withdraw or reverse a recorded step on a decision's outcome ladder",
      tags: ["decisions"],
    },
  }, async (request) => {
    const ctx = contextFor(request.principal!, "http", request.id);
    const body = request.body && typeof request.body === "object" && !Array.isArray(request.body)
      ? request.body
      : {};
    return requireRegistry().execute(
      DECISION_OUTCOME_CAPABILITIES.withdrawStep,
      {
        ...body,
        decisionId: request.params.id,
      },
      ctx,
    );
  });
}
