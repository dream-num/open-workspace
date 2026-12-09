import { API } from "@open-workspace/core/api";
import { contextFor } from "@open-workspace/server-core/capabilities";
import type { ServerContext } from "@open-workspace/server-core/module";
import type {
  OutcomeLadderService,
  RecordOutcomeStepInput,
  WithdrawOutcomeStepInput,
} from "./outcome-ladder-service.ts";

/*
 * Authenticated HTTP helper routes for Z.17 E.6 Bitemporal Decision Outcome Ladder (BP77).
 * Delegates directly to `OutcomeLadderService` so routes and capabilities share one implementation.
 */

export function registerOutcomeLadderRoutes(
  server: ServerContext,
  service: OutcomeLadderService,
): void {
  const { app, allow } = server;

  app.get<{
    Params: { id: string };
    Querystring: { asOf?: string; knownAt?: string };
  }>(`${API}/decisions/:id/outcomes`, {
    preHandler: allow("read"),
    schema: {
      summary: "List a decision's bitemporal outcome ladder steps with optional asOf and knownAt time-travel parameters",
      tags: ["decisions"],
    },
  }, async (request) => {
    const ctx = contextFor(request.principal!, "http", request.id);
    return service.listSteps(ctx, {
      decisionId: request.params.id,
      ...(request.query.asOf ? { asOf: request.query.asOf } : {}),
      ...(request.query.knownAt ? { knownAt: request.query.knownAt } : {}),
    });
  });

  app.post<{
    Params: { id: string };
    Body: Omit<RecordOutcomeStepInput, "decisionId">;
  }>(`${API}/decisions/:id/outcomes/steps`, {
    preHandler: allow("write"),
    schema: {
      summary: "Record or advance a step on a decision's bitemporal outcome ladder",
      tags: ["decisions"],
    },
  }, async (request) => {
    const ctx = contextFor(request.principal!, "http", request.id);
    return service.recordStep(ctx, {
      ...(request.body ?? {}),
      decisionId: request.params.id,
    } as RecordOutcomeStepInput);
  });

  app.post<{
    Params: { id: string };
    Body: Omit<WithdrawOutcomeStepInput, "decisionId">;
  }>(`${API}/decisions/:id/outcomes/withdraw`, {
    preHandler: allow("write"),
    schema: {
      summary: "Bitemporally withdraw or reverse a recorded step on a decision's outcome ladder",
      tags: ["decisions"],
    },
  }, async (request) => {
    const ctx = contextFor(request.principal!, "http", request.id);
    return service.withdrawStep(ctx, {
      ...(request.body ?? {}),
      decisionId: request.params.id,
    } as WithdrawOutcomeStepInput);
  });
}
