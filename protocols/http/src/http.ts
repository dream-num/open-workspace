import type { FastifyReply } from "fastify";
import { routes } from "@open-workspace/core/api";
import { errorBody, isWorkspaceError, type ErrorBody } from "@open-workspace/core/errors";
import { contextFor, Picture, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { WHOLE_FILE, type ServerContext } from "@open-workspace/server-core/module";
import { statusOf } from "./describe.ts";

export { describeCapabilities, exampleOf, refusalsOf, statusOf, type OpenApiDocument } from "./describe.ts";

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

const signIn = (): ErrorBody => errorBody({ code: "unauthenticated", message: "Sign in to use the workspace.", hint: "Sign in, or sign in again: an access token runs out and can be taken back." });

/**
 * A refusal as HTTP sends it: the status of its kind, the body with whatever it carries (AGF-019), and Retry-After when
 * it says how long to wait.
 */
function refuse(reply: FastifyReply, error: Pick<ErrorBody, "code" | "message"> & Partial<ErrorBody>) {
  const body = errorBody(error);
  if (body.retryAfter !== undefined) reply.header("Retry-After", String(Math.max(0, Math.ceil(body.retryAfter))));
  return reply.code(statusOf[body.code]).send(body);
}

/** What an Idempotency-Key may be. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:/-]{1,200}$/;

export function serveCapabilities({ app, identify }: ServerContext, registry: CapabilityRegistry) {
  app.get(routes.capabilities, {
    schema: { summary: "The capabilities the caller may use", description: "Each with its schemas, the channels it is served over, and whether it can run now.", tags: ["capabilities"] },
  }, async (request, reply) => {
    const principal = await identify(request.raw);
    if (!principal) return reply.code(401).send(signIn());
    try {
      return reply.header("Cache-Control", "no-store").send(await registry.catalog(contextFor(principal, "http", request.id)));
    } catch (error) {
      if (!isWorkspaceError(error)) throw error;
      return refuse(reply, error);
    }
  });

  for (const definition of registry.definitions().filter((entry) => entry.channels.includes("http"))) {
    app.post<{ Body: unknown }>(routes.capability(definition.id), {
      bodyLimit: WHOLE_FILE,
      schema: { summary: definition.description.split(/(?<=\.)\s/)[0], description: definition.description, tags: [definition.module], body: definition.input },
      // The schema is here for the description of the interface. The pipeline checks the input, the same way for every channel.
      validatorCompiler: () => (data) => ({ value: data }),
    }, async (request, reply) => {
      const principal = await identify(request.raw);
      if (!principal) return reply.code(401).send(signIn());
      try {
        // A program that may send a command twice names it with a key; the second answer is the first's (decision 0021).
        const key = request.headers["idempotency-key"];
        const keyed = typeof key === "string" && IDEMPOTENCY_KEY.test(key) ? { idempotencyKey: key } : {};
        if (key !== undefined && !keyed.idempotencyKey) {
          return refuse(reply, { code: "invalid_input", message: "An Idempotency-Key is 1 to 200 letters, digits and the marks - _ . : /.", detail: { fields: ["Idempotency-Key"] } });
        }
        const output = await registry.execute(definition.id, request.body ?? {}, { ...contextFor(principal, "http", request.id), ...keyed });
        if (output instanceof Picture) return reply.type(output.mimeType).send(Buffer.from(output.bytes));
        return reply.type("application/json").send(JSON.stringify(output ?? null));
      } catch (error) {
        if (!isWorkspaceError(error)) throw error;
        return refuse(reply, error);
      }
    });
  }
}
