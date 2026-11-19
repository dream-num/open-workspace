import { resolve } from "node:path";

/** Everything the server takes from its environment, read in one place. */
export interface Config {
  host: string;
  port: number;
  /** Where the server keeps what it stores. Each module has its own files or folder inside. */
  data: string;
  /** The built render page that draws file covers (`pnpm build:render`). */
  renderPage: string;
  /** Passed to the render page at start so covers carry no watermark. It is never written into built files. */
  browserLicense: string | undefined;
  /** How people sign in: `local` for a workspace of one's own, `oidc` for accounts (server/core/identity.ts). */
  auth: string;
  /**
   * The address people open the workspace at, such as https://workspace.example.com. A way of signing in sends
   * the browser away and back to it, and a session counts only for requests from pages at this address.
   */
  url: string | undefined;
  /**
   * The OpenID Connect provider people sign in with when `auth` is `oidc`. `name` is what the sign-in page
   * calls it. With `domains`, only people with a verified address at one of them are let in. The secret
   * stays on the server.
   */
  oidc: { issuer: string | undefined; clientId: string | undefined; clientSecret: string | undefined; name: string | undefined; domains: string[] };
  /** Which database holds the workspace's own data. `sqlite` is the one there is today. */
  database: string;
  /** Adds what the end-to-end tests need, such as emptying the workspace between cases. Never set otherwise. */
  testing: boolean;
  /** Whether a Univer server license pair is set. The SDK reads the pair itself; it never leaves the server. */
  licensed: boolean;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    host: env.HOST ?? "127.0.0.1",
    port: Number(env.PORT ?? 3010),
    data: resolve(env.WORKSPACE_DATA ?? ".data"),
    renderPage: env.WORKSPACE_RENDER_PAGE ?? resolve(import.meta.dirname, "../../dist-render"),
    browserLicense: env.VITE_UNIVER_LICENSE?.trim() || undefined,
    auth: env.WORKSPACE_AUTH?.trim() || "local",
    url: env.WORKSPACE_URL?.trim() || undefined,
    oidc: {
      issuer: env.WORKSPACE_OIDC_ISSUER?.trim() || undefined,
      clientId: env.WORKSPACE_OIDC_CLIENT_ID?.trim() || undefined,
      clientSecret: env.WORKSPACE_OIDC_CLIENT_SECRET?.trim() || undefined,
      name: env.WORKSPACE_OIDC_NAME?.trim() || undefined,
      domains: (env.WORKSPACE_OIDC_DOMAINS ?? "").split(",").map((domain) => domain.trim().toLowerCase()).filter(Boolean),
    },
    database: env.WORKSPACE_DATABASE?.trim() || "sqlite",
    testing: env.WORKSPACE_TESTING === "1",
    licensed: Boolean(env.UNIVER_LICENSE?.trim() && env.UNIVER_LICENSE_KEY?.trim()),
  };
}
