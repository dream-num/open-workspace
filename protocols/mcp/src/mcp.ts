import { agentRequest, agentTools } from "@open-workspace/server-core/agent-access";
import type { IncomingMessage } from "node:http";
import { routes } from "@open-workspace/core/api";
import { toolName } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { errorForChannel, isWorkspaceError, WorkspaceError, type ErrorBody } from "@open-workspace/core/errors";
import type { AuthenticateTaskBearer } from "@open-workspace/server-core/task-credentials";
import { contextFor, Picture, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { withInboundTrace } from "@open-workspace/server-core/trace-propagation";
import { withInboundOtelGenAi } from "@open-workspace/server-core/outside-health-telemetry";
import { NO_ORGANIZATION, WHOLE_FILE, type ServerContext } from "@open-workspace/server-core/module";
import { continuation, createResultStore, textOf } from "./results.ts";
import { skillText, type ServerSkills, type SkillReader } from "@open-workspace/server-core/server-skills";
import { skillEntry } from "./skills.ts";
import { chosenToolsets, listedIn, UnknownToolset } from "./toolsets.ts";
import { BadCursor, IDEMPOTENCY_ARGUMENT, PICTURE_LIMIT, contentOf, pageOf, refusalOf, toolsOf } from "./tools.ts";

export { loadInstructions, mcpSkills, skillCapabilities, skillUri } from "./skills.ts";
export { createResultStore, resultCapabilities, RESULT_LIMIT } from "./results.ts";
export { coreCapabilities, toolsetsOf } from "./toolsets.ts";

/*
 * The Model Context Protocol endpoint: where an AI assistant or any other MCP client finds the capabilities of
 * the server's modules, as tools, and calls them through the same pipeline as every other way in. It speaks Streamable
 * HTTP and keeps no session: each POST carries one request and is answered with JSON, so it works the same behind a
 * proxy or with several servers.
 *
 * A caller sees the tools its principal has the scope for and that can run now, of the toolsets its address names
 * (`?toolsets=core,flows`, `core` when it names none, AGF-017), in pages in the order of their names (MCP-06). A
 * toolset chooses what is listed, never what is allowed: any tool the caller may use can be called by its name. The
 * list is made again for every request, from the modules its organization has on and what its token allows now;
 * without sessions there is no stream to tell a client the list changed, so a client that kept an old list is refused
 * the tools that went, with the reason (MCP-04, AT-29).
 *
 * The server gives agents the way to work with it (AGF-018): its instructions, and skills by the skills extension
 * (SEP-2640) and as resources, versioned with the server (skills.ts), each listed and read only by a caller it is
 * for: a skill for administrators does not exist for anyone else (X9). A refusal is a tool result with `isError` and
 * the error as its structured content, its hint naming tools (AGF-019); a missing or expired sign-in is HTTP 401 with
 * WWW-Authenticate, so the client signs in again. A command's tool takes an `idempotencyKey`, and an answer longer
 * than 100,000 characters is cut with a cursor (AGF-020, results.ts).
 *
 * In a workspace of one's own the caller is the local person, and the endpoint accepts requests addressed to this
 * machine only, which keeps a web page elsewhere from reaching it through the browser. In a workspace with accounts a
 * program presents a token the workspace gave it for a person (K1, modules/identity/server/apps.ts); without one it
 * is told where to get one, as the MCP authorization specification has it (RFC 9728).
 */

// The SDK loads with the first MCP request, so a server whose packages predate it still starts.
const sdk = () => Promise.all([
  import("@modelcontextprotocol/sdk/server/index.js"),
  import("@modelcontextprotocol/sdk/server/streamableHttp.js"),
  import("@modelcontextprotocol/sdk/types.js"),
]);

const failure = (message: string, id: unknown = null, code = -32000, data?: ErrorBody) => ({ jsonrpc: "2.0", error: { code, message, ...(data && { data }) }, id });
const signIn = (message: string) => failure(message, null, -32000, errorForChannel(new WorkspaceError("unauthenticated", message), "mcp"));
const text = (value: string) => ({ type: "text" as const, text: value });

/** The skills extension's id, as SEP-2640 has servers declare it. */
export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
/** The idempotency keys a tool takes, as the HTTP header does. */
// A connector needs the MCP handshake and catalog to call tools. Execution still verifies its task reach.
const taskMethods = new Set(["initialize", "notifications/initialized", "ping", "tools/list", "tools/call"]);
const KEY = /^[A-Za-z0-9._:/-]{1,200}$/;

export interface McpOptions {
  taskBearer?: AuthenticateTaskBearer;
  /** The server's version, which MCP's server information and the skills carry. */
  version: string;
  /** What every client is told first: the server's instructions, capabilities named by their ids. */
  instructions: string;
  /** The server's skills, which each part adds its own to; asked with the caller for every request. */
  skills: ServerSkills;
  results: ReturnType<typeof createResultStore>;
  /** Optional check for BP57 org-wide specialist admin standing when resolving admin-only server skills. */
  hasAdminAccess?: (context: ExecutionContext) => Promise<boolean>;
  /** Optional headers added to hijacked MCP responses (for example HSTS on encrypted transport). */
  responseHeaders?: (request: IncomingMessage, workspace: string) => Promise<Record<string, string>>;
}

export function serveTools({ app, config, identify }: ServerContext, registry: CapabilityRegistry, options: McpOptions) {
  const hosts = [...new Set([config.host, "127.0.0.1", "localhost", "[::1]"])].map((host) => `${host}:${config.port}`);
  // With accounts, programs reach the server at the address people open it at.
  const page = config.auth !== "local" && config.url && URL.canParse(config.url) ? new URL(config.url) : undefined;
  if (page) hosts.push(page.host);
  const challenge = page ? `Bearer resource_metadata="${page.origin}${routes.resourceMetadata}${routes.mcp}"` : undefined;
  const instructions = skillText(options.instructions, "mcp");
  /** The skills the caller is told of, as MCP serves them. Read for each request: parts add theirs as they start. */
  const skillsFor = (reader: SkillReader) => options.skills.for(reader).map((skill) => ({ skill, entry: skillEntry(skill), text: skillText(skill.text, "mcp") }));
  // The toolsets there are: one per module that has capabilities, and the ones made across them.
  const modules = () => new Set(registry.definitions().map((definition) => definition.module));

  const schema = {
    summary: "Model Context Protocol endpoint", tags: ["mcp"],
    description: "Streamable HTTP without sessions: each POST carries one JSON-RPC request. `toolsets` chooses the tools listed: core when absent, agent for on-demand discovery and paged context, others by module or purpose, or all.",
    querystring: { type: "object", properties: { toolsets: { type: "string", description: "The toolsets to list, separated by commas, such as core,flows, or all." } } },
  };
  const address = page?.origin ?? new URL(config.url ?? `http://localhost:${config.port}`).origin;
  app.get<{ Params: { ticket: string } }>(`${routes.mcp}/downloads/:ticket`, { schema: { hide: true } }, async (request, reply) => {
    if (!request.headers.host || !hosts.includes(request.headers.host)) return reply.code(403).send(failure("This Host is not allowed."));
    let principal;
    try {
      principal = await identify(request.raw) ?? await options.taskBearer?.(request.raw);
    } catch (error) {
      if (!isWorkspaceError(error)) throw error;
      return reply.code(error.code === "unavailable" ? 503 : 403).header("Cache-Control", "no-store").send(failure(error.message, null, -32000, errorForChannel(error, "mcp")));
    }
    if (!principal) {
      if (challenge) reply.header("WWW-Authenticate", challenge);
      return reply.code(401).send(signIn("Sign in to download this result."));
    }
    request.principal = principal;
    if (!principal.workspace) return reply.code(403).send(failure(NO_ORGANIZATION));
    try {
      const picture = await options.results.download(request.params.ticket, contextFor(principal, "mcp", request.id), registry);
      return reply.header("Cache-Control", "private, no-store").header("Content-Disposition", "attachment")
        .header("X-Content-Type-Options", "nosniff").type(picture.mimeType).send(Buffer.from(picture.bytes));
    } catch (error) {
      if (!isWorkspaceError(error)) throw error;
      return reply.code(error.code === "forbidden" ? 403 : 404).send(errorForChannel(error, "http"));
    }
  });
  for (const url of [routes.mcp, `${routes.mcp}/:toolset`]) {
    app.post<{ Querystring: { toolsets?: string }; Params: { toolset?: string } }>(url, { bodyLimit: WHOLE_FILE, schema }, async (request, reply) => {
      if (!request.headers.host || !hosts.includes(request.headers.host)) return reply.code(403).send(failure("This Host is not allowed."));
      const message = (request.body ?? {}) as { id?: unknown; method?: unknown; params?: Record<string, unknown> };
      let principal;
      try {
        principal = await identify(request.raw) ?? (typeof message.method === "string" && taskMethods.has(message.method)
          ? await options.taskBearer?.(request.raw) : undefined);
      } catch (error) {
        if (!isWorkspaceError(error)) throw error;
        return reply.code(error.code === "unavailable" ? 503 : 403).header("Cache-Control", "no-store").send(failure(error.message, message.id ?? null, -32000, errorForChannel(error, "mcp")));
      }
      if (!principal) {
        if (challenge) reply.header("WWW-Authenticate", challenge);
        return reply.code(401).send(signIn(challenge ? "Sign in through the workspace's authorization server: its address is in WWW-Authenticate." : "Sign in to use the workspace."));
      }
      request.principal = principal;
      if (!principal.workspace) return reply.code(403).send(failure(NO_ORGANIZATION));
      if (principal.via?.audienceRefused) {
        return reply.code(403).send(failure(
          "Your organization restricts this outside app or agent to specific people, groups, or departments.",
          message.id ?? null,
          -32000,
        ));
      }
      const selection = [request.params.toolset, request.query.toolsets].filter(Boolean).join(",");
      const compact = selection === "agent";
      let chosen: ReturnType<typeof chosenToolsets>;
      try {
        chosen = compact ? "all" : chosenToolsets(selection || undefined, modules());
      } catch (error) {
        if (error instanceof UnknownToolset) return reply.code(400).send(failure(error.message, message.id ?? null, -32602));
        throw error;
      }
      const context = withInboundTrace(contextFor(principal, "mcp", request.id), request.headers);
      const baseSkillReader: SkillReader = { scopes: principal.scopes, role: principal.workspace.role, ...(principal.via ? { delegation: principal.via } : {}) };
      const needsSkills = ["skills/list", "skills/get", "resources/list", "resources/read"].includes(String(message.method));
      const specialistAdmin = needsSkills && (!principal.via || principal.via.administer === true)
        && Boolean(options.hasAdminAccess && await options.hasAdminAccess(context).catch(() => false));
      const skills = needsSkills ? skillsFor(specialistAdmin ? { ...baseSkillReader, adminAccess: true } : baseSkillReader) : [];
      // The skills extension's methods, which the SDK does not know: answered here, as the extension defines them.
      if (message.method === "skills/list") {
        return reply.send({ jsonrpc: "2.0", id: message.id ?? null, result: { skills: skills.map(({ entry }) => entry) } });
      }
      if (message.method === "skills/get") {
        const found = skills.find(({ entry }) => entry.uri === message.params?.uri);
        return reply.send(found ? { jsonrpc: "2.0", id: message.id ?? null, result: { skill: found.entry } }
          : failure(`There is no skill at ${String(message.params?.uri)}. skills/list lists the skills there are.`, message.id ?? null, -32602));
      }
      const [{ Server }, { StreamableHTTPServerTransport }, { CallToolRequestSchema, ErrorCode, ListResourcesRequestSchema, ListToolsRequestSchema, McpError, ReadResourceRequestSchema }] = await sdk().catch(() => []);
      if (!Server) return reply.code(503).send(failure("The MCP SDK is not installed. Run `pnpm install` and start the server again."));

      // A direct call only needs its own availability check. Compact discovery resolves the catalog inside the reader.
      const listing = !compact && message.method === "tools/list";
      const target = !compact && message.method === "tools/call"
        ? registry.definitions().find(entry => toolName(entry.id) === message.params?.name) : undefined;
      const catalog = listing ? await registry.catalog(context) : target ? await registry.catalog(context, [target.id]) : [];
      const listed = listing ? toolsOf(catalog.filter(entry => listedIn(entry, chosen))) : [];
      const title = principal.workspace.name ? `Open Workspace — ${principal.workspace.name}` : "Open Workspace";
      const server = new Server({ name: "open-workspace", title, version: options.version }, {
        capabilities: { tools: {}, resources: {}, extensions: { [SKILLS_EXTENSION]: {} } },
        instructions: compact ? "Use find_workspace_tools, describe_workspace_tool and call_workspace_tool. List skills with read_workspace_context before selecting a skill. Follow next with offset. " + instructions : instructions,
      });
      server.setRequestHandler(ListToolsRequestSchema, ({ params }) => {
        try {
          if (compact) return { tools: agentTools };
          const page = pageOf(listed, params?.cursor);
          return { tools: page.tools.map(({ id, ...tool }) => tool), ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
        } catch (error) {
          if (error instanceof BadCursor) throw new McpError(ErrorCode.InvalidParams, error.message);
          throw error;
        }
      });
      // Each skill is a resource; MCP's resource reading is how a client that knows the extension loads one.
      server.setRequestHandler(ListResourcesRequestSchema, () => ({
        resources: skills.map(({ skill, entry, text: body }) => ({ uri: entry.uri, name: skill.name, description: skill.description, mimeType: "text/markdown", size: Buffer.byteLength(body) })),
      }));
      server.setRequestHandler(ReadResourceRequestSchema, ({ params }) => {
        const found = skills.find(({ entry }) => entry.uri === params.uri);
        // -32002 is MCP's "resource not found".
        if (!found) throw new McpError(-32002, `There is no resource ${params.uri}. resources/list lists the ones there are.`);
        return { contents: [{ uri: params.uri, mimeType: "text/markdown", text: found.text }] };
      });
      server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
        if (compact) {
          try {
            const caller = withInboundOtelGenAi(context, {
              headers: request.headers as Record<string, unknown>, meta: (params as { _meta?: unknown })._meta,
            });
            const result = await agentRequest(registry, options.results, caller, params.name, params.arguments ?? {});
            return { content: [text(textOf(result))] };
          } catch (error) {
            if (isWorkspaceError(error) && error.code !== "internal") return refusalOf(error);
            app.log.error(error, "Unhandled agent tool error.");
            return refusalOf({ code: "internal", message: "An internal error occurred." });
          }
        }
        const known = catalog.find(entry => toolName(entry.id) === params.name);
        if (known && !known.channels.includes("mcp")) {
          return refusalOf({ code: "unsupported", message: `${params.name} is not offered to MCP clients here.${known.leftOut?.mcp ? ` ${known.leftOut.mcp}` : ""}`, detail: { state: "left_out" } });
        }
        if (known && known.availability.state !== "ready") {
          const state = known.availability.state;
          return refusalOf({ code: state, message: known.availability.reason ?? `${params.name} cannot run now.`, detail: { state } });
        }
        // Discovery omits tools outside the caller's scopes. An explicit call to a public tool still goes through admission.
        const entry = known ?? registry.definitions().find(def => !def.administrative && def.channels.includes("mcp") && toolName(def.id) === params.name);
        if (!entry) return refusalOf({ code: "not_found", message: `There is no tool called ${params.name}.`, hint: "List the tools with tools/list; add ?toolsets=all to the address to list every one." });
        // Only the caller chooses a key. Read cursors have their own authorization and never repeat a command.
        const command = entry.kind === "command";
        const own = IDEMPOTENCY_ARGUMENT in ((entry.input.properties ?? {}) as Record<string, unknown>);
        const { [IDEMPOTENCY_ARGUMENT]: given, ...rest } = (params.arguments ?? {}) as Record<string, unknown>;
        const call = own ? (params.arguments ?? {}) : rest;
        if (command && !own && given !== undefined && (typeof given !== "string" || !KEY.test(given))) {
          return refusalOf({ code: "invalid_input", message: "An idempotencyKey is 1 to 200 letters, digits and the marks - _ . : /.", detail: { fields: [IDEMPOTENCY_ARGUMENT] } });
        }
        const key = command && !own && typeof given === "string" ? given : undefined;
        let completed = false;
        try {
          const callContext = withInboundOtelGenAi(
            { ...context, ...(key ? { idempotencyKey: key } : {}) },
            { headers: request.headers as Record<string, unknown>, meta: (params as { _meta?: unknown })._meta },
          );
          const output = await registry.execute(entry.id, call, callContext);
          completed = true;
          if (output instanceof Picture) {
            if (output.bytes.byteLength <= PICTURE_LIMIT) return { content: contentOf(output) };
            const file = await options.results.offer(output, entry.kind, entry.id, call, context, registry);
            if (!("download" in file) || !file.download) throw new Error("The server could not create a download.");
            const download = new URL(`${routes.mcp}/downloads/${file.download}`, address).href;
            return { content: [text(download)], structuredContent: { download, mimeType: output.mimeType, bytes: output.bytes.byteLength } };
          }
          // The next part of a cut answer is its text, and a note while more remains.
          if (entry.id === "workspace.result.continue") {
            const part = output as { text: string; truncated: boolean; cursor?: string; length: number };
            return { content: [text(part.text), ...(part.cursor ? [text(continuation(part.cursor, part.length))] : [])], structuredContent: { truncated: part.truncated, ...(part.cursor ? { cursor: part.cursor } : {}), length: part.length } };
          }
          const answer = textOf(output);
          const part = await options.results.offer(output, entry.kind, entry.id, call, context, registry);
          if (!("cursor" in part) || !part.cursor) return { content: [text(answer)] };
          return { content: [text(part.text), text(continuation(part.cursor, part.length!))], structuredContent: { truncated: true, cursor: part.cursor!, length: part.length! } };
        } catch (error) {
          // A tool that fails tells the caller why and what to do, as MCP asks, instead of failing the request.
          if (completed && command) {
            const message = "The command completed. Its result could not be retained. Read the resource through its authorized read operation.";
            return { content: [text(message)], structuredContent: { completed: true, retained: false } };
          }
          if (isWorkspaceError(error) && error.code !== "internal") return refusalOf(error);
          app.log.error(error, "Unhandled MCP tool error.");
          return refusalOf({ code: "internal", message: "An internal error occurred." });
        }
      });

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined, enableJsonResponse: true, enableDnsRebindingProtection: true, allowedHosts: hosts,
      });
      // The SDK's transport writes the answer itself, on Node's own request and response.
      if (options.responseHeaders) {
        for (const [name, value] of Object.entries(await options.responseHeaders(request.raw, principal.workspace.id))) {
          if (!reply.raw.hasHeader(name)) reply.raw.setHeader(name, value);
        }
      }
      reply.hijack();
      reply.raw.on("close", () => { void transport.close(); void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
    });
  }
  // Without sessions there is no stream to open and nothing to end.
  app.route({
    method: ["GET", "DELETE"], url: routes.mcp, schema: { hide: true },
    handler: (_request, reply) => reply.code(405).header("Allow", "POST").send(failure("Use POST.")),
  });
}
