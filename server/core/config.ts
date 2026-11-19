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
  /** How people sign in (server/core/identity.ts). `local` is the one way there is today. */
  auth: string;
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
    database: env.WORKSPACE_DATABASE?.trim() || "sqlite",
    testing: env.WORKSPACE_TESTING === "1",
    licensed: Boolean(env.UNIVER_LICENSE?.trim() && env.UNIVER_LICENSE_KEY?.trim()),
  };
}
