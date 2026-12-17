import { agentRequest, agentTools, type createResultStore } from "@open-workspace/server-core/agent-access";
import { MAX_AVAILABILITY_IDS, routes } from "@open-workspace/core/api";
import { CAPABILITY_ID } from "@open-workspace/core/capability";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { errorForChannel, isWorkspaceError, WorkspaceError, type ErrorBody, type ErrorCode } from "@open-workspace/core/errors";
import type { AuthenticateTaskBearer } from "@open-workspace/server-core/task-credentials";
import { contextFor, Picture, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { withInboundTrace } from "@open-workspace/server-core/trace-propagation";
import { withInboundOtelGenAi } from "@open-workspace/server-core/outside-health-telemetry";
import { WHOLE_FILE, type ServerContext } from "@open-workspace/server-core/module";
import { capabilityDocumentation, catalogDocumentation, errorResponses } from "./openapi.ts";

/*
 * The capabilities over HTTP. Each capability that names the channel `http` gets a route of its own,
 * POST /workspace-api/capabilities/<id>, whose body is its input: a query takes its input in the body too,
 * because inputs can be nested. GET /workspace-api/capabilities is the catalog a caller may use, each entry with
 * whether it can run now and why not. The routes carry the capabilities' schemas, so the OpenAPI document at
 * /workspace-api/openapi.json describes them.
 *
 * A route checks nothing itself and decides nothing: the pipeline does (server-core, capabilities.ts). This is
 * only how a request becomes a call and an answer becomes a response.
 */

/** The status each kind of refusal is sent with. */
export const statusOf: Record<ErrorCode, number> = {
  invalid_input: 400, unauthenticated: 401, forbidden: 403, not_found: 404, conflict: 409, precondition_failed: 412,
  unsupported: 501, not_enabled: 403, not_configured: 503, unavailable: 503, rate_limited: 429, internal: 500,
};

const refusal = (code: ErrorCode, message: string): ErrorBody => errorForChannel(new WorkspaceError(code, message), "http");

/** What an Idempotency-Key may be. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:/-]{1,200}$/;
const compress = promisify(gzip);

function acceptsGzip(header: string | undefined) {
  return header?.split(",").some(value => {
    const match = /^gzip(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/i.exec(value.trim());
    return match && (match[1] === undefined || Number(match[1]) > 0);
  });
}

export function serveCapabilities({ app, identify }: Pick<ServerContext, "app" | "identify">, registry: CapabilityRegistry, taskBearer?: AuthenticateTaskBearer, results?: ReturnType<typeof createResultStore>) {
  const catalog = catalogDocumentation(errorResponses(statusOf, false));
  const errors = errorResponses(statusOf, true);
  // The CLI's compact protocol retains the CLI channel for every underlying operation.
  if (results) app.post<{ Body: { tool?: string; arguments?: unknown } }>(routes.capabilities, {
    bodyLimit: WHOLE_FILE,
    schema: {
      operationId: "workspace.agent.request", summary: "List the agent tools or run one with CLI permissions", tags: ["capabilities"],
      body: { type: "object", additionalProperties: false, properties: {
        tool: { type: "string", enum: agentTools.map(tool => tool.name) }, arguments: { type: "object" },
      } },
    },
  }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    try {
      const principal = await identify(request.raw) ?? await taskBearer?.(request.raw);
      if (!principal) return reply.code(401).send(refusal("unauthenticated", "Sign in to use the workspace."));
      request.principal = principal;
      if (request.headers["x-workspace-client"] !== "cli") return reply.code(400).send(refusal("invalid_input", "Use the CLI channel."));
      const context = withInboundOtelGenAi(withInboundTrace(contextFor(principal, "cli", request.id), request.headers), { headers: request.headers });
      const { tool, arguments: args } = request.body;
      if (!tool) return reply.send(agentTools);
      const value = await agentRequest(registry, results, context, tool, args ?? {});
      return reply.type("application/json").send(JSON.stringify(value));
    } catch (error) {
      if (!isWorkspaceError(error)) throw error;
      if (error.code === "internal") return reply.code(500).send(refusal("internal", "An internal error occurred."));
      return reply.code(statusOf[error.code]).send(errorForChannel(error, "http"));
    }
  });

  app.get<{ Querystring: { availability?: string; ids?: string; prefix?: string } }>(routes.capabilities, {
    schema: { summary: "The capabilities the caller may use", description: "Each with its schemas, the channels it is served over, and whether it can run now.", tags: ["capabilities"] },
    config: { swaggerTransform: ({ schema, url }) => ({ schema: { ...schema, ...catalog }, url }) },
  }, async (request, reply) => {
    try {
      const principal = await identify(request.raw);
      if (!principal) return reply.code(401).send(refusal("unauthenticated", "Sign in to use the workspace."));
      request.principal = principal;
      reply.header("Cache-Control", "no-store");
      const context = withInboundTrace(contextFor(principal, "http", request.id), request.headers);
      const selection = request.query.availability ?? request.query.ids;
      if (selection !== undefined) {
        const ids = typeof selection === "string" ? selection.split(",") : [];
        if (!ids.length || ids.length > MAX_AVAILABILITY_IDS || ids.some(id => !CAPABILITY_ID.test(id))) {
          return reply.code(400).send(refusal("invalid_input", "Choose 1 to 50 comma-separated capability IDs."));
        }
        const entries = await registry.catalog(context, ids);
        return reply.send(request.query.availability === undefined ? entries : entries.map(({ id, availability }) => ({ id, availability })));
      }
      const prefix = request.query.prefix;
      if (prefix !== undefined && (typeof prefix !== "string" || !prefix)) {
        return reply.code(400).send(refusal("invalid_input", "Choose a capability prefix."));
      }
      const ids = prefix ? registry.definitions().map(entry => entry.id).filter(id => id === prefix || id.startsWith(prefix + ".")) : undefined;
      const entries = await registry.catalog(context, ids);
      const vary = reply.getHeader("Vary");
      reply.header("Vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
      if (!acceptsGzip(request.headers["accept-encoding"])) return reply.send(entries);
      const body = await compress(JSON.stringify(entries));
      return reply.type("application/json").header("Content-Encoding", "gzip").send(body);
    } catch (error) {
      if (!isWorkspaceError(error)) throw error;
      if (error.code === "internal") {
        request.log.error(error, "Capability catalog failed with an internal error.");
        return reply.code(500).header("Cache-Control", "no-store").send(refusal("internal", "An internal error occurred."));
      }
      return reply.code(statusOf[error.code]).header("Cache-Control", "no-store").send(errorForChannel(error, "http"));
    }
  });

  for (const definition of registry.definitions().filter((entry) => entry.channels.includes("http"))) {
    app.post<{ Body: unknown }>(routes.capability(definition.id), {
      bodyLimit: WHOLE_FILE,
      schema: { summary: definition.description.split(/(?<=\.)\s/)[0], description: definition.description, tags: [definition.module], body: definition.input },
      // Response schemas describe the wire without installing Fastify response serializers on these routes.
      config: { swaggerTransform: ({ schema, url }) => ({ schema: { ...schema, ...capabilityDocumentation(definition, errors, IDEMPOTENCY_KEY) }, url }) },
      // The schema is here for the description of the interface. The pipeline checks the input, the same way for every channel.
      validatorCompiler: () => (data) => ({ value: data }),
    }, async (request, reply) => {
      try {
        const principal = await identify(request.raw) ?? await taskBearer?.(request.raw);
        if (!principal) return reply.code(401).send(refusal("unauthenticated", "Sign in to use the workspace."));
        request.principal = principal;
        // A program that may send a command twice names it with a key; the second answer is the first's (decision 0021).
        const key = request.headers["idempotency-key"];
        const keyed = typeof key === "string" && IDEMPOTENCY_KEY.test(key) ? { idempotencyKey: key } : {};
        if (key !== undefined && !keyed.idempotencyKey) return reply.code(400).send(refusal("invalid_input", "An Idempotency-Key is 1 to 200 letters, digits and the marks - _ . : /."));
        const channel = request.headers["x-workspace-client"] === "cli" ? "cli" : "http";
        const execContext = withInboundOtelGenAi(
          withInboundTrace({ ...contextFor(principal, channel, request.id), ...keyed }, request.headers),
          { headers: request.headers as Record<string, unknown> },
        );
        const output = await registry.execute(definition.id, request.body ?? {}, execContext);
        if (output instanceof Picture) return reply.header("Cache-Control", "no-store").type(output.mimeType).send(Buffer.from(output.bytes));
        return reply.header("Cache-Control", "no-store").type("application/json").send(JSON.stringify(output ?? null));
      } catch (error) {
        if (!isWorkspaceError(error)) throw error;
        if (error.code === "internal") {
          request.log.error(error, "Capability failed with an internal error.");
          return reply.code(500).header("Cache-Control", "no-store").send(refusal("internal", "An internal error occurred."));
        }
        return reply.code(statusOf[error.code]).header("Cache-Control", "no-store").send(errorForChannel(error, "http"));
      }
    });
  }
}
