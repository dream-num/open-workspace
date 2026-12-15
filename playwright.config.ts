import type { PlaywrightTestProject } from "@playwright/test";
import { defineConfig } from "@playwright/test";

const directoryPort = process.env.PLAYWRIGHT_DIRECTORY_PORT ?? "3011";
const directoryURL = `http://127.0.0.1:${directoryPort}`;
const testPort = process.env.PLAYWRIGHT_SERVER_PORT ?? "3010";
const testServer = `http://127.0.0.1:${testPort}`;
const previewPort = Number(process.env.PLAYWRIGHT_PREVIEW_PORT ?? 4382);
const accountsPort = Number(process.env.PLAYWRIGHT_ACCOUNTS_PORT ?? 3012);
const accountsPreviewPort = Number(process.env.PLAYWRIGHT_ACCOUNTS_PREVIEW_PORT ?? 4383);
const baseURL = `http://127.0.0.1:${previewPort}`;
const desktopViewport = { width: 1440, height: 900 };
const desktopProjects = {
  chrome: { name: "chrome", use: { browserName: "chromium", channel: "chrome", viewport: desktopViewport } },
  chromium: { name: "chromium", use: { browserName: "chromium", viewport: desktopViewport } },
  msedge: { name: "msedge", use: { browserName: "chromium", channel: "msedge", viewport: desktopViewport } },
  firefox: { name: "firefox", use: { browserName: "firefox", viewport: desktopViewport } },
  webkit: { name: "webkit", use: { browserName: "webkit", viewport: desktopViewport } },
} satisfies Record<string, PlaywrightTestProject>;
type DesktopBrowserKey = keyof typeof desktopProjects;
const browserAliases = new Map<string, DesktopBrowserKey>([
  ["chrome", "chrome"],
  ["chromium", "chromium"],
  ["edge", "msedge"],
  ["msedge", "msedge"],
  ["firefox", "firefox"],
  ["safari", "webkit"],
  ["webkit", "webkit"],
]);

/**
 * Default `pnpm test:e2e` and `--list` stay on desktop Chrome alone for speed. Passing `--project=<browser>` or
 * `WORKSPACE_E2E_BROWSER=chrome|chromium|msedge|firefox|webkit|all` selects any supported desktop browser (BP39).
 */
function selectedProjects(): PlaywrightTestProject[] {
  const raw = process.env.WORKSPACE_E2E_BROWSER?.trim().toLowerCase();
  if (!raw) {
    const explicitProjectFlag =
      process.env.WORKSPACE_E2E_ALL_PROJECTS === "1" ||
      process.argv.some((arg) => arg === "--project" || arg.startsWith("--project="));
    if (explicitProjectFlag) {
      // Propagate to worker processes, which do not inherit CLI flags in process.argv.
      process.env.WORKSPACE_E2E_ALL_PROJECTS = "1";
      return Object.values(desktopProjects);
    }
    return [desktopProjects.chrome];
  }
  if (raw === "all") {
    return [desktopProjects.chrome, desktopProjects.msedge, desktopProjects.firefox, desktopProjects.webkit];
  }
  const tokens = raw.split(",").map((entry) => entry.trim()).filter(Boolean);
  if (!tokens.length) {
    throw new Error(`Invalid WORKSPACE_E2E_BROWSER "${raw}". Expected one of: chrome, chromium, msedge (edge), firefox, webkit (safari), or all.`);
  }
  const picked: PlaywrightTestProject[] = [];
  const seen = new Set<DesktopBrowserKey>();
  for (const token of tokens) {
    const key = browserAliases.get(token);
    if (!key) {
      throw new Error(`Unknown WORKSPACE_E2E_BROWSER "${token}". Expected one of: chrome, chromium, msedge (edge), firefox, webkit (safari), or all.`);
    }
    if (!seen.has(key)) {
      seen.add(key);
      picked.push(desktopProjects[key]);
    }
  }
  return picked;
}
// The test servers are on this machine. With a proxy set in the shell, the check whether a server is up went to the
// proxy, and the servers were never started; loopback addresses are kept away from it, for the tests' own requests too.
for (const name of ["NO_PROXY", "no_proxy"]) {
  const kept = (process.env[name] ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  process.env[name] = [...new Set([...kept, "127.0.0.1", "localhost", "::1"])].join(",");
}
// With WORKSPACE_DATABASE=postgres and WORKSPACE_DATABASE_URL set, the servers keep their data in PostgreSQL: the
// first in the database the address names, the second, with accounts, in the one beside it named `<name>_accounts`.
// `pnpm postgres` starts one with both.
const accountsDatabase = ((): Record<string, string> => {
  if (process.env.WORKSPACE_DATABASE !== "postgres" || !process.env.WORKSPACE_DATABASE_URL) return {};
  const address = new URL(process.env.WORKSPACE_DATABASE_URL);
  address.pathname = `${address.pathname}_accounts`;
  return { WORKSPACE_DATABASE_URL: address.toString() };
})();
const e2ePackEnv = process.env.WORKSPACE_E2E_PACK ? { WORKSPACE_INTERFACE_PACK: process.env.WORKSPACE_E2E_PACK } : {};
const reuseServer = !process.env.CI && !process.env.WORKSPACE_E2E_PACK;
export default defineConfig({
  testDir: "./tests",
  // Tests within one shard share its servers and database, so their workspace changes run in sequence.
  workers: 1,
  // On CI a failure is tried once more and reported as flaky if it then passes, so one slow moment does not fail a
  // run; the report says which.
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [
    ["github"], ["list"],
    // A shard can run multiple Playwright steps. Keep each HTML report and its trace attachments.
    ["html", { open: "never", outputFolder: `playwright-report/${process.env.GITHUB_ACTION || ""}` }],
    ["./.github/scripts/playwright-failures.ts"],
  ] : "list",
  use: { baseURL, viewport: desktopViewport, trace: process.env.CI ? "on-first-retry" : "off" },
  projects: selectedProjects(),
  webServer: [
    {
      command: `pnpm preview --host 127.0.0.1 --port ${previewPort} --strictPort`,
      env: { WORKSPACE_SERVER: testServer },
      url: baseURL,
      reuseExistingServer: !process.env.CI && !process.env.PLAYWRIGHT_PREVIEW_PORT,
    },
    // The workspace server converts Office files; the preview proxies its routes.
    {
      // The tests empty the workspace before each case; only a server started for them lets them.
      command: "pnpm serve",
      // Sites' pages come from an origin apart from the page's (tests/sites.spec.ts): another host name for this server.
      env: { PORT: testPort, WORKSPACE_DATA: ".data/test-workspace", WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "200", WORKSPACE_URL: baseURL, WORKSPACE_SITES_ORIGIN: `http://localhost:${testPort}`, ...e2ePackEnv },
      url: `${testServer}/workspace-api/server`,
      reuseExistingServer: reuseServer && !process.env.PLAYWRIGHT_SERVER_PORT,
    },
    // tests/accounts.spec.ts: a stand-in for a company directory, a second workspace server that signs people
    // in with it and keeps its data apart, and the page in front of that server. That server also keeps accounts
    // of its own beside the directory (tests/own-accounts.spec.ts, K7).
    {
      command: "node tests/support/oidc-provider.mjs",
      env: { PORT: directoryPort, CLIENT_ID: "workspace", CLIENT_SECRET: "only-for-tests" },
      url: `${directoryURL}/.well-known/openid-configuration`,
      reuseExistingServer: !process.env.CI,
    },
    // tests/chat.spec.ts: Chat's homeserver, run apart as Tuwunel is in a deployment: the pinned release where it can be
    // fetched and run here, the Matrix stand-in otherwise (tests/support/matrix.mjs). The server with accounts uses it.
    {
      command: "node tests/support/matrix.mjs",
      env: { PORT: "3013", MATRIX_JWT_KEY: "only-for-tests-chat-key", MATRIX_DATA: ".data/test-matrix" },
      url: "http://127.0.0.1:3013/_matrix/client/versions",
      timeout: 180_000,
      reuseExistingServer: !process.env.CI,
    },
    {
      // Hedy administers this deployment (tests/organizations.spec.ts). Naming her is refused once she is, which is fine.
      command: process.platform === "win32"
        ? "pnpm --silent admin:first hedy@example.com > NUL 2>&1 & pnpm serve"
        : "pnpm --silent admin:first hedy@example.com > /dev/null 2>&1; pnpm serve",
      env: {
        PORT: String(accountsPort), WORKSPACE_DATA: ".data/test-accounts", WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "200", WORKSPACE_AUTH: "accounts", WORKSPACE_URL: `http://127.0.0.1:${accountsPreviewPort}`,
        WORKSPACE_SITES_ORIGIN: `http://localhost:${accountsPort}`,
        ...e2ePackEnv,
        ...accountsDatabase,
        ...(process.env.PLAYWRIGHT_ACCOUNTS_S3_BUCKET ? { WORKSPACE_S3_BUCKET: process.env.PLAYWRIGHT_ACCOUNTS_S3_BUCKET } : {}),
        WORKSPACE_OIDC_ISSUER: directoryURL, WORKSPACE_OIDC_CLIENT_ID: "workspace", WORKSPACE_OIDC_CLIENT_SECRET: "only-for-tests",
        WORKSPACE_OIDC_NAME: "Test directory", WORKSPACE_OIDC_DOMAINS: "example.com",
        WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:3013", WORKSPACE_CHAT_MATRIX_JWT_KEY: "only-for-tests-chat-key",
      },
      url: `http://127.0.0.1:${accountsPort}/workspace-api/server`,
      reuseExistingServer: reuseServer && !process.env.PLAYWRIGHT_ACCOUNTS_PORT,
    },
    {
      command: `pnpm preview --host 127.0.0.1 --port ${accountsPreviewPort} --strictPort`,
      env: { WORKSPACE_SERVER: `http://127.0.0.1:${accountsPort}` },
      url: `http://127.0.0.1:${accountsPreviewPort}`,
      reuseExistingServer: !process.env.CI && !process.env.PLAYWRIGHT_ACCOUNTS_PREVIEW_PORT,
    },
  ],
});
