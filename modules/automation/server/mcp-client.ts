import { createHash } from "node:crypto";
import type { ExternalRecordReference } from "@open-workspace/core/resource";
import type { JsonSchema } from "@open-workspace/core/capability";
import { mcpProviderFor } from "@open-workspace/automation-contracts/connectors";
import { WorkspaceError } from "@open-workspace/core/errors";
import { retryAfter, type AddressRules } from "@open-workspace/server-core/subscriptions/webhooks";
import { RetryLater } from "@open-workspace/server-core/tasks";
import { outsideRecords } from "./outside-records.ts";
import { send, Unreachable, type OutsideRequest, type OutsideTransport } from "./outside.ts";

/*
 * The workspace as the client of an outside MCP server (X8; AGF-022). The MCP SDK's client speaks the protocol and its
 * OAuth functions sign in as the MCP specification describes; every request they make goes through `guardedFetch`,
 * which is the transport outside connections for flows use (outside.ts): https, or plain HTTP to this machine for the
 * tests; never a loopback, link-local or reserved address; private networks only where the deployment allows; the
 * host resolved again for each request; no redirect followed; the answer read up to a megabyte.
 *
 * The SDK is loaded when a connector is first reached, never with the server's first module.
 */

/** A fetch, as the SDK takes one. */
export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** A tool as the server listed it. */
export interface ListedTool {
  name: string;
  title?: string;
  description?: string;
  input: JsonSchema;
  /** It declared itself read-only (`annotations.readOnlyHint`). Silence means it writes. */
  reads: boolean;
}

/** What the workspace presents to the server: a bearer token or a key in a header, or nothing. */
export type Presented = { header: string; value: string } | undefined;

/** The server refused what was presented, or wants a sign-in: the person signs in again. */
export class SignInNeeded extends Error {
  readonly status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

/** What identifies a tool as an administrator allowed it: its title, description, input and whether it reads. */
export function fingerprint(tool: Pick<ListedTool, "title" | "description" | "input" | "reads">): string {
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical((value as Record<string, unknown>)[key])])) : value;
  return createHash("sha256").update(JSON.stringify(canonical({ title: tool.title ?? "", description: tool.description ?? "", input: tool.input, reads: tool.reads }))).digest("hex");
}

/**
 * A fetch over the guarded transport. A GET that asks for a stream of events is answered 405 here: the workspace
 * calls a tool and reads its answer, and never keeps a stream open to a server.
 */
export function guardedFetch(options: { rules(): Promise<AddressRules>; transport?: OutsideTransport; timeoutMs: number; seen?(status: number): void; authorize?(): Promise<void> }): FetchLike {
  const transport = options.transport ?? send;
  return async (input, init = {}) => {
    const request = typeof input === "string" || input instanceof URL ? undefined : input as unknown as Request;
    const url = request ? request.url : String(input);
    const method = (init.method ?? request?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init.headers ?? request?.headers).forEach((value, name) => { headers[name] = value; });
    if (method === "GET" && /text\/event-stream/i.test(headers.accept ?? "")) return new Response(null, { status: 405 });
    const given = init.body;
    const body = given === undefined || given === null ? undefined : typeof given === "string" ? given : given instanceof URLSearchParams ? given.toString() : String(given);
    const authorize = options.authorize;
    let answer;
    try {
      const rules = await options.rules();
      if (authorize) await authorize();
      answer = await transport({ method: method as OutsideRequest["method"], url, headers, ...(body !== undefined ? { body } : {}), timeoutMs: options.timeoutMs, rules, ...(init.signal ? { signal: init.signal } : {}) });
    } catch (error) {
      if (error instanceof RetryLater || (authorize && error instanceof WorkspaceError)) throw error;
      throw error instanceof Unreachable ? error : new Unreachable(error instanceof Error ? error.message : String(error));
    }
    options.seen?.(answer.status);
    const status = answer.status >= 200 && answer.status <= 599 ? answer.status : 502;
    const out = new Headers();
    for (const [name, value] of Object.entries(answer.headers)) {
      if (Array.isArray(value)) for (const each of value) out.append(name, each);
      else if (typeof value === "string") out.set(name, value);
    }
    const empty = status === 204 || status === 205 || status === 304 || method === "HEAD";
    return new Response(empty ? null : answer.text, { status, headers: out });
  };
}

const sdk = () => Promise.all([
  import("@modelcontextprotocol/sdk/client/index.js"),
  import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
]);
export const oauthSdk = () => import("@modelcontextprotocol/sdk/client/auth.js");

export interface McpClientOptions {
  rules(): Promise<AddressRules>;
  transport?: OutsideTransport;
  /** How long one request may take. */
  timeoutMs?: number;
  now?(): number;
}

/** What a tool answered: its structured content, or its text, and whether it said it failed. */
export interface ToolAnswer { data: unknown; isError: boolean; records?: ExternalRecordReference[] }

// These names belong to this adapter. Only the resources protocol is invoked for them.
const listResources = "mcp:resources/list";
const readResource = "mcp:resources/read";
const resourceTools: ListedTool[] = [
  { name: listResources, title: "List resources", description: "List the remote resources this account can read, with their names and URIs.", reads: true,
    input: { type: "object", additionalProperties: false, properties: { cursor: { type: "string", maxLength: 2048 } } } },
  { name: readResource, title: "Read resource", description: "Read the text of a resource URI through this account at its registered MCP server.", reads: true,
    input: { type: "object", additionalProperties: false, required: ["uri"], properties: { uri: { type: "string", minLength: 1, maxLength: 2048 } } } },
];

function quotaError(data: unknown, text: string) {
  function field(value: unknown, key: string) {
    return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
  }
  return [field(data, "code"), field(field(data, "error"), "code"), text].some(value =>
    value === 429 || (typeof value === "string" && /\b(?:rate ?limit(?:ed|ing)?|too many requests|quota exceeded)\b/i.test(value.replace(/[_-]/g, " "))));
}

export function createMcpClient(options: McpClientOptions) {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const now = options.now ?? Date.now;
  const sendRequest = options.transport ?? send;
  // Only hold the grant digest and a deadline. Never share sessions, payloads
  // or credentials. Use the same bucket ceiling as incoming webhook limits.
  const cooldowns = new Map<string, number>();

  function checkCooldown(grant: string) {
    const until = cooldowns.get(grant);
    if (until === undefined) return;
    const remaining = until - now();
    if (remaining > 0) throw new RetryLater("The search service asked to wait.", remaining);
    cooldowns.delete(grant);
  }

  function defer(grant: string, header: string | string[] | undefined) {
    const at = now();
    // Follow the HTTP connector's Retry-After policy, including its bounds.
    const wait = retryAfter(Array.isArray(header) ? header[0] : header, at);
    const until = at + Math.min(Math.max(wait ?? 30_000, 1000), 24 * 60 * 60 * 1000);
    if (!cooldowns.has(grant) && cooldowns.size >= 10_000) {
      for (const [key, deadline] of cooldowns) if (deadline <= at) cooldowns.delete(key);
      const oldest = cooldowns.keys().next().value;
      if (oldest !== undefined && cooldowns.size >= 10_000) cooldowns.delete(oldest);
    }
    cooldowns.set(grant, Math.max(until, cooldowns.get(grant) ?? 0));
  }

  /** Scoped to one connector operation. Never share a transport or its credentials across runs. */
  async function open(address: string, presented: Presented, extraHeaders?: Record<string, string>, searchGrant?: string) {
    if (searchGrant) checkCooldown(searchGrant);
    const [{ Client }, { StreamableHTTPClientTransport }] = await sdk();
    // A search gets one network budget across initialization, discovery
    // and invocation. Do not replay a POST on an ambiguous transport error.
    const deadline = now() + timeoutMs;
    // A 202 may finish the HTTP exchange while the SDK still waits for
    // the JSON-RPC response. Bound both waits by the same deadline.
    function budget() {
      if (!searchGrant) return undefined;
      checkCooldown(searchGrant);
      const remaining = deadline - now();
      if (remaining <= 0) throw new Unreachable("The search deadline expired.");
      return { timeout: Math.min(timeoutMs, remaining) };
    }
    const search: OutsideTransport = searchGrant ? async request => {
      const answer = await sendRequest({ ...request, timeoutMs: budget()!.timeout });
      const header = answer.headers["retry-after"];
      if (answer.status === 429 || (answer.status === 503 && header !== undefined)) {
        defer(searchGrant, header);
        checkCooldown(searchGrant);
      }
      if (answer.truncated || now() >= deadline) throw new Unreachable("The search did not return a complete response in time.");
      return answer;
    } : sendRequest;
    let refused = 0;
    const network: Parameters<typeof guardedFetch>[0] = { rules: options.rules, transport: search, timeoutMs, seen: (status) => { if (status === 401 || status === 403) refused = status; } };
    const mergedHeaders: Record<string, string> = { ...(extraHeaders ?? {}), ...(presented ? { [presented.header]: presented.value } : {}) };
    const hasHeaders = Object.keys(mergedHeaders).length > 0;
    const transport = new StreamableHTTPClientTransport(new URL(address), {
      fetch: guardedFetch(network), redirect: "error", ...(hasHeaders ? { requestInit: { headers: mergedHeaders } } : {}),
    } as ConstructorParameters<typeof StreamableHTTPClientTransport>[1]);
    const client = new Client({ name: "open-workspace", version: "1.0.0" }, { capabilities: {} });
    async function request<T>(work: () => Promise<T>, authorize?: () => Promise<void>): Promise<T> {
      try {
        if (authorize) network.authorize = authorize;
        return await work();
      } catch (error) {
        if (refused) throw new SignInNeeded(refused === 401 ? "The service did not take the sign-in: it ended or was never given." : "The service refused the sign-in for this.", refused);
        if (searchGrant && !(error instanceof WorkspaceError)) checkCooldown(searchGrant);
        if (error instanceof Unreachable || (error instanceof Error && error.cause instanceof Unreachable)) throw new RetryLater(`The MCP server could not be reached: ${error.message}`, 30_000, { unavailable: true });
        if (error instanceof WorkspaceError || error instanceof RetryLater) throw error;
        throw new WorkspaceError("unavailable", "The MCP server failed to complete the request.", { retryable: true });
      } finally {
        delete network.authorize;
      }
    }

    const close = () => client.close().catch(() => undefined);
    try {
      await request(() => client.connect(transport, budget()));
    } catch (error) {
      await close();
      throw error;
    }

    async function list(): Promise<ListedTool[]> {
      const capabilities = client.getServerCapabilities();
      const listed = capabilities?.resources ? [...resourceTools] : [];
      if (!capabilities?.tools) return listed;
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined, budget());
        for (const tool of page.tools) {
          if (tool.name === listResources || tool.name === readResource) continue;
          listed.push({
            name: tool.name, ...(tool.title ? { title: tool.title } : {}), ...(tool.description ? { description: tool.description } : {}),
            input: (tool.inputSchema ?? { type: "object" }) as JsonSchema, reads: tool.annotations?.readOnlyHint === true,
          });
        }
        cursor = page.nextCursor;
      } while (cursor && listed.length < 1000);
      return listed;
    }

    async function invoke(name: string, args: Record<string, unknown>, metadata?: Record<string, unknown>): Promise<ToolAnswer> {
      if (name === listResources) {
        const page = await client.listResources(typeof args.cursor === "string" ? { cursor: args.cursor } : undefined, budget());
        const records = outsideRecords(undefined, page.resources.map(resource => ({ ...resource, type: "resource_link" })));
        return { data: page, records, isError: false };
      }
      if (name === readResource) {
        if (typeof args.uri !== "string" || !args.uri || args.uri.length > 2048) throw new WorkspaceError("invalid_input", "Choose a resource URI from this service.");
        const result = await client.readResource({ uri: args.uri }, budget());
        const contents = result.contents.flatMap(resource => "text" in resource ? [{ uri: resource.uri, mimeType: resource.mimeType, text: resource.text }] : []);
        if (!contents.length) throw new WorkspaceError("invalid_input", "This resource has no text the secretary can read.");
        const records = outsideRecords(undefined, contents.map(resource => ({ type: "resource", resource })));
        return { data: { contents }, records, isError: false };
      }
      const meta = metadata && Object.keys(metadata).length ? metadata : undefined;
      const result = await client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) }, undefined, budget()) as { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean };
      const text = (result.content ?? []).filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n");
      let data: unknown = result.structuredContent;
      if (data === undefined) {
        try { data = text ? JSON.parse(text) : null; } catch { data = text; }
      }
      // Some providers report a quota error inside a successful HTTP
      // exchange. Never match against a successful page or take a delay
      // from untrusted prose.
      if (searchGrant && result.isError && quotaError(data, text)) {
        defer(searchGrant, undefined);
        checkCooldown(searchGrant);
      }
      const records = result.isError ? [] : outsideRecords(data, result.content);
      return { data, isError: result.isError === true, ...(records.length ? { records } : {}) };
    }

    return {
      close,
      tools: () => request(list),
      call: (name: string, args: Record<string, unknown>, authorize?: () => Promise<void>, meta?: Record<string, unknown>) =>
        request(() => invoke(name, args, meta), authorize),
    };
  }

  return {
    open,
    /** Register only a public PKCE client. Ignore credentials for managing the registration itself. */
    async registerPublicClient(address: string, redirectUri: string): Promise<string> {
      const origin = mcpProviderFor({ kind: "mcp", address })?.registrationOrigin;
      if (!origin) throw new WorkspaceError("invalid_input", "This service requires an OAuth client ID.");
      const { discoverOAuthServerInfo, registerClient } = await oauthSdk();
      const fetchFn = guardedFetch({ ...options, timeoutMs });
      try {
        const info = await discoverOAuthServerInfo(address, { fetchFn });
        const metadata = info.authorizationServerMetadata;
        if (metadata?.registration_endpoint && new URL(metadata.registration_endpoint).origin === origin &&
            metadata.token_endpoint_auth_methods_supported?.includes("none")) {
          const client = await registerClient(info.authorizationServerUrl, {
            metadata, fetchFn,
            clientMetadata: {
              client_name: "Open Workspace", redirect_uris: [redirectUri],
              grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none",
            },
          });
          const publicClient = !client.client_secret && (!client.token_endpoint_auth_method || client.token_endpoint_auth_method === "none");
          if (publicClient && client.client_id.trim() && client.client_id.length <= 300) return client.client_id;
        }
      } catch {
        // Provider errors can include registration credentials. Keep them out of user-visible errors and logs.
      }
      throw new WorkspaceError("not_configured", "Automatic registration failed. Check the provider's app policy or enter your own OAuth client ID.");
    },
    /** The server's tools, every page of them, at most a thousand. */
    async tools(address: string, presented: Presented, callOptions?: { headers?: Record<string, string> }) {
      const session = await open(address, presented, callOptions?.headers);
      try { return await session.tools(); } finally { await session.close(); }
    },

    async call(address: string, presented: Presented, name: string, args: Record<string, unknown>, authorize?: () => Promise<void>,
      callOptions?: { headers?: Record<string, string>; meta?: Record<string, unknown> }) {
      const session = await open(address, presented, callOptions?.headers);
      try { return await session.call(name, args, authorize, callOptions?.meta); } finally { await session.close(); }
    },

    /** A fetch for the OAuth requests, over the same guarded transport. */
    fetch: (): FetchLike => guardedFetch({ rules: options.rules, ...(options.transport ? { transport: options.transport } : {}), timeoutMs }),
  };
}

export type McpClient = ReturnType<typeof createMcpClient>;
