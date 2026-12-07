// A stand-in for an outside sales service that publishes an MCP server and signs its people in with OAuth, for the
// tests of connectors (X8). It is never a real service, and its accounts, codes and tokens are no real ones: the tests
// point a connector at it, sign people in as the MCP specification describes, and tell it how to change.
//
//   POST /mcp                                     the MCP server (streamable HTTP, stateless, JSON answers): its tools
//                                                 are listed to anyone, called only with a token it gave, or the key
//                                                 `key-<name>` (401 otherwise, with WWW-Authenticate naming its
//                                                 protected resource metadata)
//   GET  /.well-known/oauth-protected-resource    RFC 9728: the resource and its authorization server (this one)
//   GET  /.well-known/oauth-authorization-server  RFC 8414: where to sign in, ask for tokens and revoke them
//   GET  /authorize                               signs in the person named by `user`, or shows a page to choose one;
//                                                 with the client in `adminApproval`, answers admin_consent_required
//   POST /token                                   authorization_code with PKCE (S256), and refresh_token
//   POST /revoke                                  RFC 7009
//   POST /stub/tool        { name, description, readOnly, input }   adds a tool, or changes one
//   POST /stub/end         { user }                                 ends a person's sign-in: tokens and refresh tokens
//   POST /stub/approval    { client, required }                     whether a client needs the service's administrator
//   POST /stub/answer      { tool, text }                           what a tool answers instead, once
//   GET  /stub/calls                                                the tool calls, with whose token, in order
//   GET  /stub/revoked                                              the tokens revoked
//   POST /stub/reset                                                back to how it started
//
// Tools: list_opportunities and get_opportunity read (they declare readOnlyHint); create_task writes. Each person sees
// their own opportunities only: the service decides what an account reaches.
//
// `node tests/support/mcp-service.mjs` starts one on a free port and prints {"port":…} on its first line; the end-to-end
// tests import `startMcpService`.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

export const CLIENT_ID = "open-workspace-tests";
export const CLIENT_SECRET = "stand-in-client-secret";

const OPPORTUNITIES = [
  { id: "op-1", owner: "ada", name: "Acme renewal", amount: 12000 },
  { id: "op-2", owner: "ada", name: "Globex pilot", amount: 4000 },
  { id: "op-3", owner: "bob", name: "Initech expansion", amount: 30000 },
  { id: "op-4", owner: "cleo", name: "Umbrella audit", amount: 9000 },
];
const initialTools = () => [
  { name: "list_opportunities", description: "Lists the signed-in person's sales opportunities.", readOnly: true, input: { type: "object", properties: {} } },
  { name: "get_opportunity", description: "Reads one opportunity by its id.", readOnly: true, input: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "create_task", description: "Creates a follow-up task on an opportunity.", readOnly: false, input: { type: "object", properties: { opportunity: { type: "string" }, title: { type: "string" } }, required: ["opportunity", "title"] } },
];

const json = (response, status, body, headers = {}) => { response.writeHead(status, { "content-type": "application/json", ...headers }); response.end(JSON.stringify(body)); };
const readText = (request) => new Promise((resolve, reject) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  request.on("error", reject);
});
const s256 = (verifier) => createHash("sha256").update(verifier).digest("base64url");
const token = (prefix) => `${prefix}-${randomBytes(12).toString("hex")}`;
/** An ID token the workspace only reads the account's name from: not signed, since nothing here is trusted on it. */
const idToken = (user) => [Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url"), Buffer.from(JSON.stringify({ sub: user, email: `${user}@sales.example` })).toString("base64url"), ""].join(".");

export function createMcpService() {
  let state;
  const reset = () => {
    state = { tools: initialTools(), codes: new Map(), access: new Map(), refresh: new Map(), approval: new Set(), answers: new Map(), calls: [], requests: [], revoked: [], tasks: [] };
  };
  reset();
  let base = "";

  const userOf = (request) => {
    const header = String(request.headers.authorization ?? "");
    const match = /^Bearer (.+)$/.exec(header);
    // A key a person gives for a server they add themselves: `key-<their name>`.
    const key = match && /^key-([a-z]+)$/.exec(match[1]);
    if (key) return key[1];
    return match ? state.access.get(match[1])?.user : undefined;
  };

  function mcpServer(user, requestHeaders = {}) {
    const server = new Server({ name: "sales-stand-in", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: state.tools.map((tool) => ({ name: tool.name, ...(tool.title ? { title: tool.title } : {}), description: tool.description, inputSchema: tool.input, ...(tool.readOnly ? { annotations: { readOnlyHint: true } } : {}) })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args = {}, _meta: meta } = request.params;
      state.calls.push({ tool: name, user, arguments: args, headers: { ...requestHeaders }, ...(meta ? { meta } : {}) });
      const tool = state.tools.find((entry) => entry.name === name);
      if (!tool) return { isError: true, content: [{ type: "text", text: `No tool ${name}.` }] };
      const instead = state.answers.get(name);
      if (instead !== undefined) { state.answers.delete(name); return { content: [{ type: "text", text: instead }] }; }
      if (name === "list_opportunities") {
        const mine = OPPORTUNITIES.filter((entry) => entry.owner === user);
        return { content: [{ type: "text", text: JSON.stringify(mine) }], structuredContent: { opportunities: mine } };
      }
      if (name === "get_opportunity") {
        const found = OPPORTUNITIES.find((entry) => entry.id === args.id && entry.owner === user);
        return found ? { content: [{ type: "text", text: JSON.stringify(found) }], structuredContent: found } : { isError: true, content: [{ type: "text", text: "No such opportunity of yours." }] };
      }
      if (name === "create_task") {
        const task = { id: `task-${state.tasks.length + 1}`, by: user, opportunity: args.opportunity, title: args.title };
        state.tasks.push(task);
        return { content: [{ type: "text", text: JSON.stringify(task) }], structuredContent: task };
      }
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, tool: name }) }], structuredContent: { ok: true, tool: name } };
    });
    return server;
  }

  async function mcp(request, response) {
    const raw = await readText(request);
    let body;
    try { body = raw ? JSON.parse(raw) : undefined; } catch { return json(response, 400, { error: "not JSON" }); }
    const user = userOf(request);
    const messages = Array.isArray(body) ? body : [body];
    const gate = state.catalogGate;
    if (gate && user === gate.user && messages.some(message => message?.method === gate.method)) {
      if (gate.skip > 0) gate.skip--;
      else await new Promise(resolve => { state.resumeCatalog = resolve; });
    }
    // Some services also protect the very first catalog read.
    if (!user && messages.some((message) => message?.method === "tools/call" || state.privateCatalog && message?.method === "tools/list")) {
      return json(response, 401, { error: "invalid_token" }, { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"` });
    }
    if (request.headers.authorization && !user) {
      return json(response, 401, { error: "invalid_token" }, { "www-authenticate": `Bearer error="invalid_token", resource_metadata="${base}/.well-known/oauth-protected-resource"` });
    }
    state.requests.push({ path: "/mcp", methods: messages.map((m) => m?.method).filter(Boolean), headers: { ...request.headers } });
    const server = mcpServer(user, request.headers);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    response.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(request, response, body);
  }

  async function handle(request, response) {
    const url = new URL(request.url ?? "/", base);
    const path = url.pathname;
    if (path === "/api/opportunities" && request.method === "GET") {
      state.requests.push({ path, method: request.method, headers: { ...request.headers } });
      const user = userOf(request);
      if (!user) return json(response, 401, { error: "sign in" });
      const id = url.searchParams.get("id");
      const results = OPPORTUNITIES.filter(row => row.owner === user && (!id || row.id === id))
        .map(row => ({ ...row, url: "https://sales.example/opportunities/" + row.id }));
      return json(response, 200, { results });
    }
    if (path === "/mcp" && request.method === "GET") return json(response, 405, { error: "no stream" });
    if (path === "/mcp" && request.method === "DELETE") return json(response, 405, { error: "stateless" });
    if (path === "/mcp") return mcp(request, response);
    if (path.startsWith("/.well-known/oauth-protected-resource")) return json(response, 200, { resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ["header"] });
    if (path.startsWith("/.well-known/oauth-authorization-server") || path.startsWith("/.well-known/openid-configuration")) {
      return json(response, 200, {
        issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, revocation_endpoint: `${base}/revoke`,
        response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic", "none"],
      });
    }
    if (path === "/authorize") {
      const q = url.searchParams;
      const redirect = new URL(q.get("redirect_uri") ?? "");
      const back = (params) => { for (const [key, value] of Object.entries(params)) redirect.searchParams.set(key, value); response.writeHead(302, { location: redirect.toString() }).end(); };
      if (q.get("client_id") !== CLIENT_ID) return json(response, 400, { error: "unauthorized_client" });
      if (state.approval.has(q.get("client_id"))) {
        return back({ error: "admin_consent_required", error_description: "An administrator of Sales Cloud must approve Open Workspace before people use it.", state: q.get("state") ?? "" });
      }
      const user = q.get("user");
      if (!user) {
        // A page a person chooses an account on, for the browser's tests.
        const links = ["ada", "bob"].map((name) => `<li><a href="${url.pathname}?${new URLSearchParams({ ...Object.fromEntries(q), user: name })}">Sign in as ${name}</a></li>`).join("");
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><title>Sales Cloud</title><h1>Sales Cloud</h1><ul>${links}</ul>`);
        return;
      }
      const code = token("code");
      state.codes.set(code, { user, challenge: q.get("code_challenge"), redirect: q.get("redirect_uri"), resource: q.get("resource") });
      return back({ code, state: q.get("state") ?? "" });
    }
    if (path === "/token" && request.method === "POST") {
      const form = new URLSearchParams(await readText(request));
      const basic = /^Basic (.+)$/.exec(String(request.headers.authorization ?? ""));
      const [clientId, clientSecret] = basic ? Buffer.from(basic[1], "base64").toString("utf8").split(":").map(decodeURIComponent) : [form.get("client_id"), form.get("client_secret")];
      if (clientId !== CLIENT_ID || clientSecret !== CLIENT_SECRET) return json(response, 401, { error: "invalid_client" });
      const issue = (user) => {
        const access = token("at");
        const refresh = token("rt");
        state.access.set(access, { user });
        state.refresh.set(refresh, { user });
        return { access_token: access, token_type: "Bearer", expires_in: 3600, refresh_token: refresh, id_token: idToken(user) };
      };
      if (form.get("grant_type") === "authorization_code") {
        const code = state.codes.get(form.get("code") ?? "");
        state.codes.delete(form.get("code") ?? "");
        if (!code || code.redirect !== form.get("redirect_uri") || s256(form.get("code_verifier") ?? "") !== code.challenge) return json(response, 400, { error: "invalid_grant" });
        return json(response, 200, issue(code.user));
      }
      if (form.get("grant_type") === "refresh_token") {
        const kept = state.refresh.get(form.get("refresh_token") ?? "");
        if (!kept) return json(response, 400, { error: "invalid_grant", error_description: "The sign-in ended." });
        state.refresh.delete(form.get("refresh_token") ?? "");
        return json(response, 200, issue(kept.user));
      }
      return json(response, 400, { error: "unsupported_grant_type" });
    }
    if (path === "/revoke" && request.method === "POST") {
      const form = new URLSearchParams(await readText(request));
      const given = form.get("token") ?? "";
      state.revoked.push(given);
      const user = state.refresh.get(given)?.user ?? state.access.get(given)?.user;
      for (const map of [state.access, state.refresh]) for (const [key, value] of map) if (key === given || value.user === user) map.delete(key);
      response.writeHead(200).end();
      return;
    }
    if (path === "/stub/private-catalog" && request.method === "POST") {
      state.privateCatalog = Boolean(JSON.parse(await readText(request)).required);
      return json(response, 200, { required: state.privateCatalog });
    }
    if (path === "/stub/catalog-gate") {
      if (request.method === "POST") {
        const { user, method = "tools/list", skip = 0 } = JSON.parse(await readText(request));
        state.catalogGate = user ? { user, method, skip } : undefined;
        state.resumeCatalog?.();
        delete state.resumeCatalog;
      }
      return json(response, 200, { waiting: Boolean(state.resumeCatalog) });
    }
    if (path === "/stub/tool" && request.method === "POST") {
      const given = JSON.parse(await readText(request));
      const kept = state.tools.find((tool) => tool.name === given.name);
      if (kept) Object.assign(kept, Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined)));
      else state.tools.push({ input: { type: "object", properties: {} }, readOnly: false, ...given });
      return json(response, 200, { tools: state.tools.map((tool) => tool.name) });
    }
    if (path === "/stub/end" && request.method === "POST") {
      const { user } = JSON.parse(await readText(request));
      for (const map of [state.access, state.refresh]) for (const [key, value] of map) if (value.user === user) map.delete(key);
      return json(response, 200, { ended: user });
    }
    if (path === "/stub/approval" && request.method === "POST") {
      const { client = CLIENT_ID, required } = JSON.parse(await readText(request));
      if (required) state.approval.add(client); else state.approval.delete(client);
      return json(response, 200, { required });
    }
    if (path === "/stub/answer" && request.method === "POST") {
      const { tool, text } = JSON.parse(await readText(request));
      state.answers.set(tool, text);
      return json(response, 200, { tool });
    }
    if (path === "/stub/calls") return json(response, 200, state.calls);
    if (path === "/stub/requests") return json(response, 200, state.requests);
    if (path === "/stub/tasks") return json(response, 200, state.tasks);
    if (path === "/stub/revoked") return json(response, 200, state.revoked);
    if (path === "/stub/reset" && request.method === "POST") { reset(); return json(response, 200, { reset: true }); }
    return json(response, 404, { error: "not found" });
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error) => { if (!response.headersSent) json(response, 500, { error: String(error?.message ?? error) }); });
  });
  return {
    async listen(port = 0) {
      await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
      base = `http://127.0.0.1:${server.address().port}`;
      return { port: server.address().port, url: base, mcp: `${base}/mcp` };
    },
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

/** Starts a stand-in on a free port, for the end-to-end tests. */
export async function startMcpService() {
  const service = createMcpService();
  const where = await service.listen();
  return { ...where, close: service.close };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const service = createMcpService();
  const { port } = await service.listen(Number(process.env.PORT ?? 0));
  process.stdout.write(`${JSON.stringify({ port })}\n`);
}
