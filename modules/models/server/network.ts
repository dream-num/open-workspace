import { WorkspaceError } from "@open-workspace/core/errors";
import { Agent, EnvHttpProxyAgent, ProxyAgent, type Dispatcher } from "undici";
import type { ModelConnection } from "./repository.ts";

export interface ModelTransport {
  dispatcher: Dispatcher;
  send: typeof fetch;
}

export type ModelNetwork = ReturnType<typeof modelNetwork>;

function validatedProxy(value: unknown) {
  if (typeof value === "string") {
    const url = URL.parse(value);
    if (url && ["http:", "https:", "socks5:"].includes(url.protocol) && url.hostname
      && !url.search && !url.hash && (!url.pathname || url.pathname === "/")
      && (url.protocol !== "socks5:" || url.port)) return value;
  }
  throw new Error("Invalid model proxy configuration.");
}

/** Deployment operators supply destinations. Only opaque profile names enter the catalog. */
export function modelNetwork(
  config: { profiles?: string; httpsProxy?: string; noProxy?: string } = {},
  localProxy?: () => Promise<string | undefined>,
) {
  const profiles = new Map<string, string>();
  if (config.profiles?.trim()) {
    try {
      const parsed = JSON.parse(config.profiles);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      for (const [name, value] of Object.entries(parsed)) {
        if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(name) || ["default", "direct", "system", "macos"].includes(name)) throw new Error();
        profiles.set(name, validatedProxy(value));
      }
    } catch {
      throw new Error("WORKSPACE_MODEL_PROXIES must map distinct profile names to HTTP, HTTPS or SOCKS5 proxy URLs.");
    }
  }
  const routes = ["default", "direct", ...(config.httpsProxy ? ["system"] : []), ...profiles.keys()];
  const pools = new Map<string, ModelTransport>();
  let reading: Promise<string | undefined> | undefined;
  let activeProxy: string | undefined;
  function discover() {
    // Coalesce concurrent lookups without polling idle deployments or keeping stale ports.
    return reading ??= localProxy!().finally(() => { reading = undefined; });
  }
  async function availableRoutes() {
    return localProxy && await discover() ? [...routes, "macos"] : routes;
  }
  function validate(route: string, address: string, privateConnection: boolean) {
    if (!routes.includes(route) && !(route === "macos" && localProxy)) throw new WorkspaceError("invalid_input", "This model network route is unavailable.");
    if (route === "default" || route === "direct") return;
    const url = URL.parse(address);
    if (privateConnection || !url || url.protocol !== "https:" || url.username || url.password) {
      throw new WorkspaceError("invalid_input", "A proxy requires a public HTTPS model connection.");
    }
  }
  async function transport(connection: Pick<ModelConnection, "limits" | "private">, address: string) {
    const route = connection.limits.route ?? "default";
    validate(route, address, connection.private);
    if (route === "default") return;
    if (route === "macos") {
      const proxy = await discover();
      if (activeProxy !== proxy) {
        const previous = pools.get(route);
        pools.delete(route);
        if (previous) void previous.dispatcher.close().catch(() => {});
        activeProxy = proxy;
      }
      if (!proxy) throw new WorkspaceError("unavailable", "The server's local macOS proxy is unavailable.");
    }
    const existing = pools.get(route);
    if (existing) return existing;
    // Conversational turns often arrive after the default idle timeout. Reuse
    // warm tunnels across pauses, still respecting shorter server timeouts.
    const keepAlive = { keepAliveTimeout: 30_000, keepAliveMaxTimeout: 60_000 };
    let dispatcher: Dispatcher;
    try {
      if (route === "direct") dispatcher = new Agent(keepAlive);
      else if (route === "system") {
        const proxy = validatedProxy(config.httpsProxy);
        dispatcher = new EnvHttpProxyAgent({ ...keepAlive, httpsProxy: proxy, httpProxy: proxy, noProxy: config.noProxy ?? "" });
      } else dispatcher = new ProxyAgent({ ...keepAlive, uri: route === "macos" ? activeProxy! : profiles.get(route)! });
    } catch {
      throw new WorkspaceError("unavailable", "The model proxy could not be initialized.");
    }
    // Keep native Response, FormData and streams compatible with the provider SDKs.
    // Forbid redirects so the credentials and request body stay on the configured target.
    const send: typeof fetch = (input, init) => {
      const request: RequestInit = { ...init, redirect: "error" };
      // Node bundles a different version of the Undici dispatcher declarations.
      Object.assign(request, { dispatcher });
      return fetch(input, request);
    };
    const result = { dispatcher, send };
    pools.set(route, result);
    return result;
  }
  return {
    availableRoutes, validate, transport,
    async close() {
      await Promise.all([...pools.values()].map(pool => pool.dispatcher.close()));
      pools.clear();
    },
  };
}
