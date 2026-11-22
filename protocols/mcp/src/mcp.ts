import { randomUUID } from "node:crypto";
import { routes } from "@open-workspace/core/api";
import { toolName } from "@open-workspace/core/capability";
import { hintFor, isWorkspaceError } from "@open-workspace/core/errors";
import { contextFor, Picture, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { NO_ORGANIZATION, WHOLE_FILE, type ServerContext } from "@open-workspace/server-core/module";
import { continuation, cut, offsetOf, textOf } from "./results.ts";
import { skillEntry, skillText, type Skill } from "./skills.ts";
import { chosenToolsets, listedIn, UnknownToolset } from "./toolsets.ts";
import { BadCursor, IDEMPOTENCY_ARGUMENT, PICTURE_LIMIT, contentOf, pageOf, refusalOf, toolsOf } from "./tools.ts";

export { loadSkills, skillCapabilities, skillUri, type Skill } from "./skills.ts";
export { resultCapabilities, RESULT_LIMIT } from "./results.ts";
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
 * (SEP-2640) and as resources, versioned with the server (skills.ts). A refusal is a tool result with `isError` and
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

const failure = (message: string, id: unknown = null, code = -32000) => ({ jsonrpc: "2.0", error: { code, message }, id });
const text = (value: string) => ({ type: "text" as const, text: value });

/** The skills extension's id, as SEP-2640 has servers declare it. */
export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
/** The idempotency keys a tool takes, as the HTTP header does. */
const KEY = /^[A-Za-z0-9._:/-]{1,200}$/;

export interface McpOptions {
  /** The server's version, which MCP's server information and the skills carry. */
  version: string;
  /** What every client is told first: the server's instructions, capabilities named by their ids. */
  instructions: string;
  skills: Skill[];
}

export function serveTools({ app, config, identify }: ServerContext, registry: CapabilityRegistry, options: McpOptions) {
  const hosts = [...new Set([config.host, "127.0.0.1", "localhost", "[::1]"])].map((host) => `${host}:${config.port}`);
  // With accounts, programs reach the server at the address people open it at.
  const page = config.auth !== "local" && config.url && URL.canParse(config.url) ? new URL(config.url) : undefined;
  if (page) hosts.push(page.host);
  const challenge = page ? `Bearer resource_metadata="${page.origin}${routes.resourceMetadata}${routes.mcp}"` : undefined;
  const instructions = hintFor(options.instructions, "mcp");
  const skills = options.skills.map((skill) => ({ skill, entry: skillEntry(skill), text: skillText(skill.text, "mcp") }));
  // The toolsets there are: one per module that has capabilities, and the ones made across them.
  const modules = () => new Set(registry.definitions().map((definition) => definition.module));

  const schema = {
    summary: "Model Context Protocol endpoint", tags: ["mcp"],
    description: "Streamable HTTP without sessions: each POST carries one JSON-RPC request. `toolsets` chooses the tools listed: core when absent, others by module or purpose, or all.",
    querystring: { type: "object", properties: { toolsets: { type: "string", description: "The toolsets to list, separated by commas, such as core,flows, or all." } } },
  };
  app.post<{ Querystring: { toolsets?: string } }>(routes.mcp, { bodyLimit: WHOLE_FILE, schema }, async (request, reply) => {
    const principal = await identify(request.raw);
    if (!principal) {
      if (challenge) reply.header("WWW-Authenticate", challenge);
      return reply.code(401).send(failure(challenge ? "Sign in through the workspace's authorization server: its address is in WWW-Authenticate." : "Sign in to use the workspace."));
    }
    if (!principal.workspace) return reply.code(403).send(failure(NO_ORGANIZATION));
    const message = (request.body ?? {}) as { id?: unknown; method?: unknown; params?: Record<string, unknown> };
    let chosen: ReturnType<typeof chosenToolsets>;
    try {
      chosen = chosenToolsets(request.query.toolsets, modules());
    } catch (error) {
      if (error instanceof UnknownToolset) return reply.code(400).send(failure(error.message, message.id ?? null, -32602));
      throw error;
    }
    // The skills extension's methods, which the SDK does not know: answered here, as the extension defines them, to
    // the same addresses the SDK's transport answers.
    if ((message.method === "skills/list" || message.method === "skills/get") && !hosts.includes(String(request.headers.host))) {
      return reply.code(403).send(failure(`Invalid Host header: ${String(request.headers.host)}`, message.id ?? null));
    }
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

    const context = contextFor(principal, "mcp", request.id);
    const catalog = await registry.catalog(context);
    const offered = toolsOf(catalog);
    const listed = offered.filter((tool) => listedIn(catalog.find((entry) => entry.id === tool.id)!, chosen));
    const server = new Server({ name: "open-workspace", version: options.version }, {
      capabilities: { tools: {}, resources: {}, extensions: { [SKILLS_EXTENSION]: {} } },
      instructions,
    });
    server.setRequestHandler(ListToolsRequestSchema, ({ params }) => {
      try {
        const page = pageOf(listed, params?.cursor);
        return { tools: page.tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })), ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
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
      const tool = offered.find((candidate) => candidate.name === params.name);
      if (!tool) {
        // A tool a client listed before, or one it guessed: why it is not there now, when the catalog knows.
        const known = catalog.find((entry) => toolName(entry.id) === params.name);
        if (known && !known.channels.includes("mcp")) {
          return refusalOf({ code: "unsupported", message: `${params.name} is not offered to MCP clients here.${known.leftOut?.mcp ? ` ${known.leftOut.mcp}` : ""}`, detail: { state: "left_out" } });
        }
        if (known && known.availability.state !== "ready") {
          const state = known.availability.state;
          return refusalOf({ code: state, message: known.availability.reason ?? `${params.name} cannot run now.`, detail: { state } });
        }
        return refusalOf(known ? { code: "unsupported", message: `${params.name} is not offered to MCP clients here.` }
          : { code: "not_found", message: `There is no tool called ${params.name}.`, hint: "List the tools with tools/list; add ?toolsets=all to the address to list every one." });
      }
      // A command's key: the agent's, to send it again without doing it twice, or one of the call's own, so that an
      // answer cut for its length continues from the key rather than by doing the command again.
      const entry = catalog.find((each) => each.id === tool.id)!;
      const command = entry.kind === "command";
      const own = IDEMPOTENCY_ARGUMENT in ((entry.input.properties ?? {}) as Record<string, unknown>);
      const { [IDEMPOTENCY_ARGUMENT]: given, ...rest } = (params.arguments ?? {}) as Record<string, unknown>;
      const call = own ? (params.arguments ?? {}) : rest;
      if (command && !own && given !== undefined && (typeof given !== "string" || !KEY.test(given))) {
        return refusalOf({ code: "invalid_input", message: "An idempotencyKey is 1 to 200 letters, digits and the marks - _ . : /.", detail: { fields: [IDEMPOTENCY_ARGUMENT] } });
      }
      const key = command ? (!own && typeof given === "string" ? given : `mcp:${randomUUID()}`) : undefined;
      try {
        const output = await registry.execute(tool.id, call, { ...context, ...(key ? { idempotencyKey: key } : {}) });
        if (output instanceof Picture) {
          if (output.bytes.byteLength <= PICTURE_LIMIT) return { content: contentOf(output) };
          return refusalOf({ code: "unsupported", message: `The picture is ${output.bytes.byteLength} bytes, more than the ${PICTURE_LIMIT} a tool result carries.`, hint: "Ask for a smaller part of it." });
        }
        // The next part of a cut answer is its text, and a note while more remains.
        if (tool.id === "workspace.result.continue") {
          const part = output as { text: string; truncated: boolean; cursor?: string; length: number };
          const end = part.cursor ? offsetOf(part.cursor) : part.length;
          return { content: [text(part.text), ...(part.cursor ? [text(continuation(part.cursor, part.length, end))] : [])], structuredContent: { truncated: part.truncated, ...(part.cursor ? { cursor: part.cursor } : {}), length: part.length } };
        }
        const answer = textOf(output);
        const part = cut(answer, { id: tool.id, input: call, ...(key ? { key } : {}) });
        if (!part.truncated) return { content: [text(answer)] };
        return { content: [text(part.text), text(continuation(part.cursor!, part.length!, part.text.length))], structuredContent: { truncated: true, cursor: part.cursor!, length: part.length! } };
      } catch (error) {
        // A tool that fails tells the caller why and what to do, as MCP asks, instead of failing the request.
        if (isWorkspaceError(error)) return refusalOf(error);
        return refusalOf({ code: "internal", message: error instanceof Error ? error.message : String(error) });
      }
    });

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, enableJsonResponse: true, enableDnsRebindingProtection: true, allowedHosts: hosts,
    });
    // The SDK's transport writes the answer itself, on Node's own request and response.
    reply.hijack();
    reply.raw.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(request.raw, reply.raw, request.body);
  });
  // Without sessions there is no stream to open and nothing to end.
  app.route({
    method: ["GET", "DELETE"], url: routes.mcp, schema: { hide: true },
    handler: (_request, reply) => reply.code(405).header("Allow", "POST").send(failure("Use POST.")),
  });
}
