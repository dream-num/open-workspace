import { defineConfig } from "@playwright/test";

const baseURL = "http://127.0.0.1:4382";
const covers = "http://127.0.0.1:3013";
// With WORKSPACE_DATABASE=postgres and WORKSPACE_DATABASE_URL set, the servers keep their data in PostgreSQL: the
// first in the database the address names, the second, with accounts, in the one beside it named `<name>_accounts`.
// `pnpm postgres` starts one with both.
const accountsDatabase = ((): Record<string, string> => {
  if (process.env.WORKSPACE_DATABASE !== "postgres" || !process.env.WORKSPACE_DATABASE_URL) return {};
  const address = new URL(process.env.WORKSPACE_DATABASE_URL);
  address.pathname = `${address.pathname}_accounts`;
  return { WORKSPACE_DATABASE_URL: address.toString() };
})();
export default defineConfig({
  testDir: "./tests",
  // Tests within one shard share its servers and database, so their workspace changes run in sequence.
  workers: 1,
  // On CI a failure is tried once more and reported as flaky if it then passes, so one slow moment does not fail a
  // run; the report says which.
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL, channel: "chrome", viewport: { width: 1440, height: 900 } },
  webServer: [
    {
      command: "pnpm preview --host 127.0.0.1 --port 4382 --strictPort",
      url: baseURL,
      reuseExistingServer: !process.env.CI,
    },
    // The optional covers service (services/covers, decision 0016), installed from its own lockfile and started with
    // the render page the build made; both workspace servers draw their covers with it.
    {
      command: "pnpm --dir services/covers install --frozen-lockfile --prefer-offline --silent && pnpm --dir services/covers start",
      env: { PORT: "3013", COVERS_RENDER_PAGE: "../../dist-render" },
      url: "http://127.0.0.1:3013/health",
      reuseExistingServer: !process.env.CI,
    },
    // The workspace server converts Office files; the preview proxies its routes.
    {
      // The tests empty the workspace before each case; only a server started for them lets them.
      command: "pnpm serve",
      env: { WORKSPACE_DATA: ".data/test-workspace", WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "200", WORKSPACE_COVERS_SERVICE_URL: covers },
      url: "http://127.0.0.1:3010/workspace-api/server",
      reuseExistingServer: !process.env.CI,
    },
    // tests/accounts.spec.ts: a stand-in for a company directory, a second workspace server that signs people
    // in with it and keeps its data apart, and the page in front of that server.
    {
      command: "node tests/support/oidc-provider.mjs",
      env: { PORT: "3011", CLIENT_ID: "workspace", CLIENT_SECRET: "only-for-tests" },
      url: "http://127.0.0.1:3011/.well-known/openid-configuration",
      reuseExistingServer: !process.env.CI,
    },
    {
      // Hedy administers this deployment (tests/organizations.spec.ts). Naming her is refused once she is, which is fine.
      command: process.platform === "win32"
        ? "pnpm --silent admin:first hedy@example.com > NUL 2>&1 & pnpm serve"
        : "pnpm --silent admin:first hedy@example.com > /dev/null 2>&1; pnpm serve",
      env: {
        PORT: "3012", WORKSPACE_DATA: ".data/test-accounts", WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "200", WORKSPACE_AUTH: "oidc", WORKSPACE_URL: "http://127.0.0.1:4383",
        WORKSPACE_COVERS_SERVICE_URL: covers,
        ...accountsDatabase,
        WORKSPACE_OIDC_ISSUER: "http://127.0.0.1:3011", WORKSPACE_OIDC_CLIENT_ID: "workspace", WORKSPACE_OIDC_CLIENT_SECRET: "only-for-tests",
        WORKSPACE_OIDC_NAME: "Test directory", WORKSPACE_OIDC_DOMAINS: "example.com",
      },
      url: "http://127.0.0.1:3012/workspace-api/server",
      reuseExistingServer: !process.env.CI,
    },
    {
      command: "pnpm preview --host 127.0.0.1 --port 4383 --strictPort",
      env: { WORKSPACE_SERVER: "http://127.0.0.1:3012" },
      url: "http://127.0.0.1:4383",
      reuseExistingServer: !process.env.CI,
    },
  ],
});
