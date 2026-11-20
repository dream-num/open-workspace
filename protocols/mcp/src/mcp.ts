import { routes } from "../../../platform/core/src/api.ts";
import { WHOLE_FILE, type ServerContext, type Tool, type ToolOutput } from "../../../platform/server-core/src/module.ts";

/*
 * The Model Context Protocol endpoint: where an AI assistant or any other MCP client finds the tools of the
 * server's modules and calls them. It speaks Streamable HTTP and keeps no session: each POST carries one
 * request and is answered with JSON, so it works the same behind a proxy or with several servers.
 *
 * A caller sees the tools its principal has the scope for and no others. In a workspace of one's own the
 * caller is the local person, and the endpoint accepts requests addressed to this machine only, which keeps
 * a web page elsewhere from reaching it through the browser. In a workspace with accounts a program has no
 * way to say who it acts for yet, so it is turned away: the tokens for that are the next step (identity.ts).
 */

// The SDK loads with the first MCP request, so a server whose packages predate it still starts.
const sdk = () => Promise.all([
  import("@modelcontextprotocol/sdk/server/index.js"),
  import("@modelcontextprotocol/sdk/server/streamableHttp.js"),
  import("@modelcontextprotocol/sdk/types.js"),
]);

const failure = (message: string) => ({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });
const text = (value: string) => ({ type: "text" as const, text: value });

function content(output: ToolOutput) {
  if ("image" in output) {
    const picture = { type: "image" as const, data: Buffer.from(output.image).toString("base64"), mimeType: output.mimeType };
    return output.text ? [text(output.text), picture] : [picture];
  }
  return [text(output.text)];
}

export function serveTools({ app, config, identify }: ServerContext, tools: () => Tool[]) {
  const hosts = [...new Set([config.host, "127.0.0.1", "localhost", "[::1]"])].map((host) => `${host}:${config.port}`);

  const schema = { summary: "Model Context Protocol endpoint", description: "Streamable HTTP without sessions: each POST carries one JSON-RPC request.", tags: ["mcp"] };
  app.post(routes.mcp, { bodyLimit: WHOLE_FILE, schema }, async (request, reply) => {
    const principal = await identify(request.raw);
    if (!principal) return reply.code(401).send(failure("Sign in to use the workspace."));
    const [{ Server }, { StreamableHTTPServerTransport }, { CallToolRequestSchema, ListToolsRequestSchema }] = await sdk().catch(() => []);
    if (!Server) return reply.code(503).send(failure("The MCP SDK is not installed. Run `pnpm install` and start the server again."));

    const offered = tools().filter((tool) => principal.scopes.includes(tool.scope));
    const server = new Server({ name: "open-workspace", version: "0.1.0" }, {
      capabilities: { tools: {} },
      instructions: "Tools of an Open Workspace server. files_list gives the files and their ids, and the other tools take those ids. The tools named file_ and folder_ organize files the way a person does in Drive. document_create makes a file for one of the editors, and the tools named sheet_ and doc_ read and change what is in spreadsheets and documents. Presentations, smart tables and whiteboards can be made and organized; what is in them cannot be changed from here yet. Deleting for good is left to people.",
    });
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: offered.map(({ name, description, input }) => ({ name, description, inputSchema: input })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const tool = offered.find((candidate) => candidate.name === params.name);
      if (!tool) return { isError: true, content: [text(`There is no tool called ${params.name}.`)] };
      try {
        return { content: content(await tool.call(params.arguments ?? {}, principal)) };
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
