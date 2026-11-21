import { routes } from "@open-workspace/core/api";
import { contextFor, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { NO_ORGANIZATION, WHOLE_FILE, type ServerContext } from "@open-workspace/server-core/module";
import { toolName } from "@open-workspace/core/capability";
import { BadCursor, contentOf, pageOf, toolsOf } from "./tools.ts";

/*
 * The Model Context Protocol endpoint: where an AI assistant or any other MCP client finds the capabilities of
 * the server's modules, as tools, and calls them through the same pipeline as every other way in. It speaks Streamable HTTP and keeps no session: each POST carries one
 * request and is answered with JSON, so it works the same behind a proxy or with several servers.
 *
 * A caller sees the tools its principal has the scope for and that can run now, and no others, in pages in the order
 * of their names (MCP-06). The list is made again for every request, from the modules its organization has on and
 * what its token allows now; without sessions there is no stream to tell a client the list changed, so a client
 * that kept an old list is refused the tools that went, with the reason (MCP-04, AT-29). In a workspace of one's own the
 * caller is the local person, and the endpoint accepts requests addressed to this machine only, which keeps
 * a web page elsewhere from reaching it through the browser. In a workspace with accounts a program presents a
 * token the workspace gave it for a person (K1, modules/identity/server/apps.ts); without one it is told where to
 * get one, as the MCP authorization specification has it (RFC 9728).
 */

// The SDK loads with the first MCP request, so a server whose packages predate it still starts.
const sdk = () => Promise.all([
  import("@modelcontextprotocol/sdk/server/index.js"),
  import("@modelcontextprotocol/sdk/server/streamableHttp.js"),
  import("@modelcontextprotocol/sdk/types.js"),
]);

const failure = (message: string) => ({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });
const text = (value: string) => ({ type: "text" as const, text: value });

export function serveTools({ app, config, identify }: ServerContext, registry: CapabilityRegistry) {
  const hosts = [...new Set([config.host, "127.0.0.1", "localhost", "[::1]"])].map((host) => `${host}:${config.port}`);
  // With accounts, programs reach the server at the address people open it at.
  const page = config.auth !== "local" && config.url && URL.canParse(config.url) ? new URL(config.url) : undefined;
  if (page) hosts.push(page.host);
  const challenge = page ? `Bearer resource_metadata="${page.origin}${routes.resourceMetadata}${routes.mcp}"` : undefined;

  const schema = { summary: "Model Context Protocol endpoint", description: "Streamable HTTP without sessions: each POST carries one JSON-RPC request.", tags: ["mcp"] };
  app.post(routes.mcp, { bodyLimit: WHOLE_FILE, schema }, async (request, reply) => {
    const principal = await identify(request.raw);
    if (!principal) {
      if (challenge) reply.header("WWW-Authenticate", challenge);
      return reply.code(401).send(failure(challenge ? "Sign in through the workspace's authorization server: its address is in WWW-Authenticate." : "Sign in to use the workspace."));
    }
    if (!principal.workspace) return reply.code(403).send(failure(NO_ORGANIZATION));
    const [{ Server }, { StreamableHTTPServerTransport }, { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError }] = await sdk().catch(() => []);
    if (!Server) return reply.code(503).send(failure("The MCP SDK is not installed. Run `pnpm install` and start the server again."));

    const context = contextFor(principal, "mcp", request.id);
    const catalog = await registry.catalog(context);
    const offered = toolsOf(catalog);
    const server = new Server({ name: "open-workspace", version: "0.1.0" }, {
      capabilities: { tools: {} },
      instructions: "Tools of an Open Workspace server, named after the module that offers them. drive_file_list gives the files and their ids, and the other tools take those ids. The tools that start with drive_ organize files the way a person does in Drive. office_document_create makes a file for one of the editors, and the tools that start with office_sheet_ and office_doc_ read and change what is in spreadsheets and documents. Presentations, smart tables and whiteboards can be made and organized; what is in them cannot be changed from here yet. Deleting for good is left to people.",
    });
    server.setRequestHandler(ListToolsRequestSchema, ({ params }) => {
      try {
        const page = pageOf(offered, params?.cursor);
        return { tools: page.tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })), ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
      } catch (error) {
        if (error instanceof BadCursor) throw new McpError(ErrorCode.InvalidParams, error.message);
        throw error;
      }
    });
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const tool = offered.find((candidate) => candidate.name === params.name);
      if (!tool) {
        // A tool a client listed before, or one it guessed: why it is not there now, when the catalog knows.
        const known = catalog.find((entry) => toolName(entry.id) === params.name);
        const why = known && !known.channels.includes("mcp") ? `${params.name} is not offered to MCP clients here.${known.leftOut?.mcp ? ` ${known.leftOut.mcp}` : ""}`
          : known && known.availability.state !== "ready" ? known.availability.reason ?? `${params.name} cannot run now.`
          : known ? `${params.name} is not offered to MCP clients here.` : `There is no tool called ${params.name}.`;
        return { isError: true, content: [text(why)] };
      }
      try {
        return { content: contentOf(await registry.execute(tool.id, params.arguments ?? {}, context)) };
      } catch (error) {
        // A tool that fails tells the caller why, as MCP asks, instead of failing the request.
        return { isError: true, content: [text(error instanceof Error ? error.message : String(error))] };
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
