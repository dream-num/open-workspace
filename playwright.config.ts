import { defineConfig } from "@playwright/test";

const baseURL = "http://127.0.0.1:4382";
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
    // The workspace server converts Office files; the preview proxies its routes.
    {
      // The tests empty the workspace before each case; only a server started for them lets them.
      command: "pnpm serve",
      // Sites' pages come from an origin apart from the page's (tests/sites.spec.ts): another host name for this server.
      env: { WORKSPACE_DATA: ".data/test-workspace", WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "200", WORKSPACE_URL: baseURL, WORKSPACE_SITES_ORIGIN: "http://localhost:3010" },
      url: "http://127.0.0.1:3010/workspace-api/server",
      reuseExistingServer: !process.env.CI,
    },
    // tests/accounts.spec.ts: a stand-in for a company directory, a second workspace server that signs people
    // in with it and keeps its data apart, and the page in front of that server. That server also keeps accounts
    // of its own beside the directory (tests/own-accounts.spec.ts, K7).
    {
      command: "node tests/support/oidc-provider.mjs",
      env: { PORT: "3011", CLIENT_ID: "workspace", CLIENT_SECRET: "only-for-tests" },
      url: "http://127.0.0.1:3011/.well-known/openid-configuration",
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
        PORT: "3012", WORKSPACE_DATA: ".data/test-accounts", WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "200", WORKSPACE_AUTH: "accounts", WORKSPACE_URL: "http://127.0.0.1:4383",
        WORKSPACE_SITES_ORIGIN: "http://localhost:3012",
        ...accountsDatabase,
        ...(process.env.PLAYWRIGHT_ACCOUNTS_S3_BUCKET ? { WORKSPACE_S3_BUCKET: process.env.PLAYWRIGHT_ACCOUNTS_S3_BUCKET } : {}),
        WORKSPACE_OIDC_ISSUER: "http://127.0.0.1:3011", WORKSPACE_OIDC_CLIENT_ID: "workspace", WORKSPACE_OIDC_CLIENT_SECRET: "only-for-tests",
        WORKSPACE_OIDC_NAME: "Test directory", WORKSPACE_OIDC_DOMAINS: "example.com",
        WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:3013", WORKSPACE_CHAT_MATRIX_JWT_KEY: "only-for-tests-chat-key",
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
